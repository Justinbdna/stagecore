import * as THREE from 'three';
import { describe, expect, it, vi } from 'vitest';
import { MemoryManager } from '../src/core/MemoryManager';
import {
  DistanceCuller,
  InstancedBatcher,
  parseBlenderScene,
  PortalCuller,
} from '../src/world';

function createCamera(
  pos: [number, number, number],
  lookAt: [number, number, number],
): THREE.PerspectiveCamera {
  const camera = new THREE.PerspectiveCamera(70, 16 / 9, 0.1, 200);
  camera.position.set(pos[0], pos[1], pos[2]);
  camera.lookAt(lookAt[0], lookAt[1], lookAt[2]);
  camera.updateMatrixWorld(true);
  camera.updateProjectionMatrix();
  return camera;
}

function countInstancedMeshes(root: THREE.Object3D): THREE.InstancedMesh[] {
  const result: THREE.InstancedMesh[] = [];
  root.traverse((node) => {
    if ((node as { isInstancedMesh?: boolean }).isInstancedMesh === true) {
      result.push(node as THREE.InstancedMesh);
    }
  });
  return result;
}

describe('InstancedBatcher (local par secteur)', () => {
  it('regroupe 10 meshes dans SEC_Hall et 5 meshes identiques dans SEC_Couloir en 2 InstancedMesh distincts', () => {
    const root = new THREE.Group();
    const sharedGeom = new THREE.BoxGeometry(1, 2, 1);
    const sharedMat = new THREE.MeshStandardMaterial({ color: 0x58a6ff });

    const secHall = new THREE.Group();
    secHall.name = 'SEC_Hall';
    for (let i = 0; i < 10; i++) {
      const m = new THREE.Mesh(sharedGeom, sharedMat);
      m.position.set(i * 2, 1, 0);
      secHall.add(m);
    }

    const secCouloir = new THREE.Group();
    secCouloir.name = 'SEC_Couloir';
    for (let i = 0; i < 5; i++) {
      const m = new THREE.Mesh(sharedGeom, sharedMat);
      m.position.set(i * 2, 1, -12);
      secCouloir.add(m);
    }

    root.add(secHall, secCouloir);

    const graph = parseBlenderScene(root, { devWarnings: false });
    const batcher = new InstancedBatcher({ minInstances: 2 });
    const stats = batcher.batchGraph(graph);

    const hallInstanced = countInstancedMeshes(secHall);
    const couloirInstanced = countInstancedMeshes(secCouloir);

    expect(hallInstanced).toHaveLength(1);
    expect(hallInstanced[0]?.count).toBe(10);

    expect(couloirInstanced).toHaveLength(1);
    expect(couloirInstanced[0]?.count).toBe(5);

    // Jamais fusionnés entre deux secteurs : les deux InstancedMesh sont distincts.
    expect(hallInstanced[0]).not.toBe(couloirInstanced[0]);

    expect(stats.sectorsProcessed).toBe(2);
    expect(stats.meshesBatched).toBe(15);
    expect(stats.instancedMeshesCreated).toBe(2);
    expect(stats.drawCallsSaved).toBe(13);
  });

  it('respecte userData.noBatch = true et préserve les InstancedMesh existants (EXT_mesh_gpu_instancing)', () => {
    const root = new THREE.Group();
    const geom = new THREE.BoxGeometry(1, 1, 1);
    const mat = new THREE.MeshBasicMaterial();

    const secHall = new THREE.Group();
    secHall.name = 'SEC_Hall';

    // 3 meshes éligibles
    for (let i = 0; i < 3; i++) {
      const m = new THREE.Mesh(geom, mat);
      m.position.set(i * 2, 0, 0);
      secHall.add(m);
    }

    // 2 meshes marqués noBatch = true
    const noBatchA = new THREE.Mesh(geom, mat);
    noBatchA.name = 'DynamicDoorA';
    noBatchA.userData = { noBatch: true };
    const noBatchB = new THREE.Mesh(geom, mat);
    noBatchB.name = 'DynamicDoorB';
    noBatchB.userData = { noBatch: true };
    secHall.add(noBatchA, noBatchB);

    // 1 InstancedMesh déjà exporté depuis Blender (Alt+D)
    const preInstanced = new THREE.InstancedMesh(geom, mat, 4);
    preInstanced.name = 'BlenderAltD_Chairs';
    secHall.add(preInstanced);

    root.add(secHall);

    const graph = parseBlenderScene(root, { devWarnings: false });
    const batcher = new InstancedBatcher({ minInstances: 2 });
    const stats = batcher.batchGraph(graph);

    expect(stats.meshesBatched).toBe(3);
    expect(stats.instancedMeshesCreated).toBe(1);
    expect(stats.existingInstancedMeshes).toBe(1);
    expect(stats.drawCallsSaved).toBe(2);

    // Les objets noBatch et l'InstancedMesh natif restent présents dans secHall
    expect(secHall.children).toContain(noBatchA);
    expect(secHall.children).toContain(noBatchB);
    expect(secHall.children).toContain(preInstanced);
  });

  it("enregistre les InstancedMesh sous 'sector:<zoneId>' et libère proprement via MemoryManager.releaseScope", () => {
    const root = new THREE.Group();
    const hallGeom = new THREE.BoxGeometry(1, 1, 1);
    const hallMat = new THREE.MeshBasicMaterial();
    const couloirGeom = new THREE.SphereGeometry(0.5);
    const couloirMat = new THREE.MeshBasicMaterial();

    const hallGeomDispose = vi.spyOn(hallGeom, 'dispose');
    const hallMatDispose = vi.spyOn(hallMat, 'dispose');
    const couloirGeomDispose = vi.spyOn(couloirGeom, 'dispose');

    const secHall = new THREE.Group();
    secHall.name = 'SEC_Hall';
    for (let i = 0; i < 4; i++) {
      secHall.add(new THREE.Mesh(hallGeom, hallMat));
    }

    const secCouloir = new THREE.Group();
    secCouloir.name = 'SEC_Couloir';
    for (let i = 0; i < 3; i++) {
      secCouloir.add(new THREE.Mesh(couloirGeom, couloirMat));
    }

    root.add(secHall, secCouloir);

    const memory = new MemoryManager();
    const graph = parseBlenderScene(root, { devWarnings: false });
    const batcher = new InstancedBatcher();
    batcher.batchGraph(graph, memory);

    expect(memory.hasScope('sector:Hall')).toBe(true);
    expect(memory.hasScope('sector:Couloir')).toBe(true);

    memory.releaseScope('sector:Hall');

    expect(memory.hasScope('sector:Hall')).toBe(false);
    expect(memory.hasScope('sector:Couloir')).toBe(true);
    expect(hallGeomDispose).toHaveBeenCalledTimes(1);
    expect(hallMatDispose).toHaveBeenCalledTimes(1);
    expect(couloirGeomDispose).not.toHaveBeenCalled();
  });
});

describe('DistanceCuller (coopération PortalCuller)', () => {
  it('masque les PROP_ au-delà de la distance configurée, les réaffiche en approchant et ignore les secteurs masqués', () => {
    const root = new THREE.Group();

    const secHall = new THREE.Group();
    secHall.name = 'SEC_Hall';
    const hallFloor = new THREE.Mesh(new THREE.BoxGeometry(20, 4, 20), new THREE.MeshBasicMaterial());
    secHall.add(hallFloor);

    const nearProp = new THREE.Mesh(new THREE.BoxGeometry(0.4, 0.4, 0.4), new THREE.MeshBasicMaterial());
    nearProp.name = 'PROP_NearLamp';
    nearProp.position.set(0, 1, -4);
    nearProp.userData = { cullDistance: 10 };

    const farProp = new THREE.Mesh(new THREE.BoxGeometry(0.4, 0.4, 0.4), new THREE.MeshBasicMaterial());
    farProp.name = 'PROP_FarCrate';
    farProp.position.set(0, 1, -18);
    farProp.userData = { cullDistance: 10 };

    secHall.add(nearProp, farProp);

    const secSecret = new THREE.Group();
    secSecret.name = 'SEC_SalleSecrete';
    const secretFloor = new THREE.Mesh(new THREE.BoxGeometry(10, 4, 10), new THREE.MeshBasicMaterial());
    secretFloor.position.set(0, 0, -25);
    secSecret.add(secretFloor);

    const secretProp = new THREE.Mesh(new THREE.BoxGeometry(0.4, 0.4, 0.4), new THREE.MeshBasicMaterial());
    secretProp.name = 'PROP_SecretRelic';
    secretProp.position.set(0, 1, -25);
    secretProp.userData = { cullDistance: 100 };
    secSecret.add(secretProp);

    // Volume & portail fermé pour que PortalCuller masque SEC_SalleSecrete
    const volHall = new THREE.Mesh(new THREE.BoxGeometry(20, 6, 20), new THREE.MeshBasicMaterial());
    volHall.name = 'VOL_Hall';
    const volSecret = new THREE.Mesh(new THREE.BoxGeometry(10, 6, 10), new THREE.MeshBasicMaterial());
    volSecret.name = 'VOL_SalleSecrete';
    volSecret.position.set(0, 0, -25);
    const closedPortal = new THREE.Mesh(new THREE.PlaneGeometry(3, 3), new THREE.MeshBasicMaterial());
    closedPortal.name = 'PRT_Hall__SalleSecrete';
    closedPortal.position.set(0, 1.5, -10);
    closedPortal.userData = { twoSided: true, isOpen: false };

    root.add(secHall, secSecret, volHall, volSecret, closedPortal);

    const portalCuller = new PortalCuller();
    const graph = portalCuller.loadFromScene(root, { devWarnings: false });

    const distanceCuller = new DistanceCuller({ defaultCullDistance: 15 });
    const registeredCount = distanceCuller.loadFromGraph(graph);
    expect(registeredCount).toBe(3);

    // 1. Caméra à z = 0 dans SEC_Hall : nearProp (4 m <= 10 m) visible, farProp (18 m > 10 m) masqué,
    //    secretProp dans SEC_SalleSecrete (masqué par PortalCuller) ignoré.
    const camStart = createCamera([0, 1.6, 0], [0, 1.6, -20]);
    portalCuller.evaluate(camStart, true);
    expect(secHall.visible).toBe(true);
    expect(secSecret.visible).toBe(false);

    const stats1 = distanceCuller.evaluate(camStart, true);
    expect(nearProp.visible).toBe(true);
    expect(farProp.visible).toBe(false);
    expect(stats1.evaluatedProps).toBe(2);
    expect(stats1.propsVisible).toBe(1);
    expect(stats1.propsCulled).toBe(1);
    expect(stats1.propsSkippedBySector).toBe(1);

    // 2. La caméra s'approche de farProp (z = -12 -> distance 6 m <= 10 m) : farProp réapparaît.
    const camCloser = createCamera([0, 1.6, -12], [0, 1.6, -20]);
    const stats2 = distanceCuller.evaluate(camCloser, true);
    expect(farProp.visible).toBe(true);
    expect(nearProp.visible).toBe(true); // 8 m <= 10 m
    expect(stats2.propsCulled).toBe(0);

    // 3. Resserrement dynamique via distanceScale (0.5 -> seuil effectif 5 m) : les deux sont masqués.
    distanceCuller.setDistanceScale(0.5);
    const stats3 = distanceCuller.evaluate(camCloser, true);
    expect(nearProp.visible).toBe(false);
    expect(farProp.visible).toBe(false);
    expect(stats3.propsCulled).toBe(2);
  });
});
