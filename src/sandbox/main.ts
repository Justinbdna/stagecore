import * as THREE from 'three';
import {
  DebugOverlay,
  HardwareProbe,
  QUALITY_TIER_LABELS,
  StageEngine,
  type QualityTier,
} from '../core';
import {
  BVHColliderRegistry,
  CameraRig,
  CharacterController,
} from '../modules';
import { SpatialAudio, type ProceduralBeaconHandle } from '../modules/audio';
import { RapierVehicleModule } from '../modules/rapier';
import { DialogueBridge } from '../modules/ui';
import { DistanceCuller, InstancedBatcher, PortalCuller } from '../world';

const STRESS_SCOPE = 'sandbox:stress';
const SECRET_DOOR_PORTAL_ID = 'PRT_Couloir__SalleSecrete';

function createProceduralCanvasTexture(seed: number): THREE.CanvasTexture {
  const canvas = document.createElement('canvas');
  canvas.width = 128;
  canvas.height = 128;
  const ctx = canvas.getContext('2d');
  if (ctx) {
    const hue = (seed * 47) % 360;
    ctx.fillStyle = `hsl(${hue}, 65%, 45%)`;
    ctx.fillRect(0, 0, 128, 128);
    ctx.fillStyle = `hsl(${(hue + 180) % 360}, 60%, 28%)`;
    for (let y = 0; y < 128; y += 32) {
      for (let x = 0; x < 128; x += 32) {
        if (((x + y) / 32) % 2 === 0) {
          ctx.fillRect(x, y, 32, 32);
        }
      }
    }
  }
  const texture = new THREE.CanvasTexture(canvas);
  texture.colorSpace = THREE.SRGBColorSpace;
  texture.needsUpdate = true;
  return texture;
}

function createProceduralAvatar(): THREE.Group {
  const avatar = new THREE.Group();
  avatar.name = 'SandboxAvatar';

  const body = new THREE.Mesh(
    new THREE.CapsuleGeometry(0.35, 0.9, 6, 12),
    new THREE.MeshStandardMaterial({ color: 0x58a6ff, roughness: 0.45 }),
  );
  body.position.y = 0.85;
  avatar.add(body);

  const visor = new THREE.Mesh(
    new THREE.BoxGeometry(0.42, 0.16, 0.2),
    new THREE.MeshStandardMaterial({ color: 0x0d1117, roughness: 0.2 }),
  );
  visor.position.set(0, 1.38, -0.28);
  avatar.add(visor);

  return avatar;
}

function createProceduralVehicle(): {
  chassisRoot: THREE.Group;
  wheelMeshes: [THREE.Object3D, THREE.Object3D, THREE.Object3D, THREE.Object3D];
} {
  const chassisRoot = new THREE.Group();
  chassisRoot.name = 'SandboxVehicle';

  const body = new THREE.Mesh(
    new THREE.BoxGeometry(1.9, 0.6, 4.0),
    new THREE.MeshStandardMaterial({
      color: 0xf85149,
      roughness: 0.35,
      metalness: 0.45,
    }),
  );
  chassisRoot.add(body);

  const cabin = new THREE.Mesh(
    new THREE.BoxGeometry(1.5, 0.55, 1.9),
    new THREE.MeshStandardMaterial({
      color: 0x0d1117,
      roughness: 0.2,
      metalness: 0.6,
    }),
  );
  cabin.position.set(0, 0.52, 0.15);
  chassisRoot.add(cabin);

  const wheelGeom = new THREE.CylinderGeometry(0.38, 0.38, 0.28, 16);
  wheelGeom.rotateZ(Math.PI / 2);
  const wheelMat = new THREE.MeshStandardMaterial({
    color: 0x161b22,
    roughness: 0.85,
  });

  const wheels: THREE.Object3D[] = [];
  for (let i = 0; i < 4; i++) {
    const wheel = new THREE.Mesh(wheelGeom, wheelMat);
    wheel.name = `VehicleWheel_${i}`;
    chassisRoot.add(wheel);
    wheels.push(wheel);
  }

  return {
    chassisRoot,
    wheelMeshes: [wheels[0]!, wheels[1]!, wheels[2]!, wheels[3]!],
  };
}

function createWall(
  width: number,
  height: number,
  depth: number,
  x: number,
  y: number,
  z: number,
  material: THREE.Material,
): THREE.Mesh {
  const mesh = new THREE.Mesh(new THREE.BoxGeometry(width, height, depth), material);
  mesh.position.set(x, y, z);
  return mesh;
}

function createVolumeBox(
  name: string,
  width: number,
  height: number,
  depth: number,
  x: number,
  y: number,
  z: number,
  priority = 0,
): THREE.Mesh {
  const mesh = new THREE.Mesh(
    new THREE.BoxGeometry(width, height, depth),
    new THREE.MeshBasicMaterial({ visible: false }),
  );
  mesh.name = name;
  mesh.position.set(x, y, z);
  mesh.userData = { priority };
  return mesh;
}

function createPortalQuad(
  name: string,
  width: number,
  height: number,
  x: number,
  y: number,
  z: number,
  isOpen = true,
): THREE.Mesh {
  const mesh = new THREE.Mesh(
    new THREE.PlaneGeometry(width, height),
    new THREE.MeshBasicMaterial({ side: THREE.DoubleSide }),
  );
  mesh.name = name;
  mesh.position.set(x, y, z);
  mesh.userData = { twoSided: true, isOpen };
  return mesh;
}

interface ProceduralWorldResult {
  readonly root: THREE.Group;
  readonly secretDoorMesh: THREE.Mesh;
}

/**
 * Construit une architecture procédurale multi-pièces respectant strictement
 * les conventions Blender StageCore (`SEC_`, `PRT_`, `COL_`, `VOL_`) :
 * - `SEC_Hall` : z in [-6, +12]
 * - `SEC_Couloir` : z in [-18, -6]
 * - `SEC_SalleSecrete` : z in [-30, -18]
 * - `SEC_Piste` : z in [+12, +92] (cour extérieure véhicule 80 x 80 m)
 */
function buildProceduralWorld(): ProceduralWorldResult {
  const world = new THREE.Group();
  world.name = 'SandboxWorld';

  const wallHeight = 4.2;
  const wallY = wallHeight * 0.5;

  // --- Secteur 1 : SEC_Hall ---
  const secHall = new THREE.Group();
  secHall.name = 'SEC_Hall';
  secHall.userData = { ambientGain: 1.0 };

  const hallFloor = new THREE.Mesh(
    new THREE.PlaneGeometry(24, 18),
    new THREE.MeshStandardMaterial({ color: 0x161b22, roughness: 0.9 }),
  );
  hallFloor.rotation.x = -Math.PI / 2;
  hallFloor.position.set(0, 0, 3);
  secHall.add(hallFloor);

  const hallGrid = new THREE.GridHelper(24, 24, 0x388bfd, 0x30363d);
  hallGrid.position.set(0, 0.01, 3);
  secHall.add(hallGrid);

  const hallWallMat = new THREE.MeshStandardMaterial({
    color: 0x26303d,
    roughness: 0.75,
  });
  // Murs latéraux et mur sud du Hall
  secHall.add(createWall(0.5, wallHeight, 18, -12, wallY, 3, hallWallMat));
  secHall.add(createWall(0.5, wallHeight, 18, 12, wallY, 3, hallWallMat));
  // Mur sud du Hall avec ouverture centrale (largeur 8 m) vers SEC_Piste
  secHall.add(createWall(8, wallHeight, 0.5, -8, wallY, 12, hallWallMat));
  secHall.add(createWall(8, wallHeight, 0.5, 8, wallY, 12, hallWallMat));
  secHall.add(createWall(8, 1.0, 0.5, 0, 3.7, 12, hallWallMat));
  // Mur nord du Hall avec ouverture centrale (largeur 4 m) vers SEC_Couloir
  secHall.add(createWall(10, wallHeight, 0.5, -7, wallY, -6, hallWallMat));
  secHall.add(createWall(10, wallHeight, 0.5, 7, wallY, -6, hallWallMat));
  secHall.add(createWall(4, 1.0, 0.5, 0, 3.7, -6, hallWallMat));

  const pillarGeom = new THREE.BoxGeometry(1.1, 3.6, 1.1);
  const pillarMat = new THREE.MeshStandardMaterial({
    color: 0x2ea043,
    roughness: 0.55,
  });
  const bollardGeom = new THREE.CylinderGeometry(0.18, 0.22, 0.85, 10);
  const bollardMat = new THREE.MeshStandardMaterial({
    color: 0x58a6ff,
    roughness: 0.4,
    metalness: 0.35,
  });
  const lampGeom = new THREE.BoxGeometry(0.9, 0.14, 0.35);
  const lampMat = new THREE.MeshStandardMaterial({
    color: 0xf0f6fc,
    emissive: 0x388bfd,
    emissiveIntensity: 0.7,
    roughness: 0.3,
  });
  const propCrateGeom = new THREE.BoxGeometry(0.45, 0.45, 0.45);
  const propCrateMat = new THREE.MeshStandardMaterial({
    color: 0xd29922,
    roughness: 0.6,
  });

  // Piliers, plots et luminaires répétitifs dans SEC_Hall (batchés localement)
  const hallPillarPositions: ReadonlyArray<readonly [number, number]> = [
    [-8, -3],
    [8, -3],
    [-8, 3],
    [8, 3],
    [-8, 9],
    [8, 9],
  ];
  for (let i = 0; i < hallPillarPositions.length; i++) {
    const pos = hallPillarPositions[i]!;
    const pillar = new THREE.Mesh(pillarGeom, pillarMat);
    pillar.position.set(pos[0], 1.8, pos[1]);
    secHall.add(pillar);
  }

  for (let i = 0; i < 16; i++) {
    const side = i % 2 === 0 ? -3.4 : 3.4;
    const z = -4.5 + Math.floor(i / 2) * 2.0;
    const bollard = new THREE.Mesh(bollardGeom, bollardMat);
    bollard.position.set(side, 0.425, z);
    secHall.add(bollard);
  }

  for (let i = 0; i < 6; i++) {
    const lamp = new THREE.Mesh(lampGeom, lampMat);
    lamp.position.set((i % 2 === 0 ? -4.5 : 4.5), 3.9, -3 + Math.floor(i / 2) * 5);
    secHall.add(lamp);
  }

  // Rampe inclinée & 2 plateformes de saut dans SEC_Hall (visuels + COL_ correspondants)
  const rampMat = new THREE.MeshStandardMaterial({
    color: 0x388bfd,
    roughness: 0.5,
  });
  const platformMat = new THREE.MeshStandardMaterial({
    color: 0xa371f7,
    roughness: 0.45,
  });

  const rampVisual = new THREE.Mesh(new THREE.BoxGeometry(3.2, 0.25, 5.2), rampMat);
  rampVisual.position.set(5.5, 0.75, 2.5);
  rampVisual.rotation.x = THREE.MathUtils.degToRad(18);
  secHall.add(rampVisual);

  const platform1Visual = new THREE.Mesh(new THREE.BoxGeometry(3.2, 0.3, 3.2), platformMat);
  platform1Visual.position.set(5.5, 1.55, -1.5);
  secHall.add(platform1Visual);

  const platform2Visual = new THREE.Mesh(new THREE.BoxGeometry(3.0, 0.3, 3.0), platformMat);
  platform2Visual.position.set(1.2, 2.35, -1.5);
  secHall.add(platform2Visual);

  // Balise audio spatiale procédurale & borne interactive dans SEC_Hall
  const audioBeaconMesh = new THREE.Mesh(
    new THREE.SphereGeometry(0.32, 16, 12),
    new THREE.MeshStandardMaterial({
      color: 0x3fb950,
      emissive: 0x1a7f37,
      emissiveIntensity: 0.9,
      roughness: 0.25,
    }),
  );
  audioBeaconMesh.name = 'AudioBeaconVisual';
  audioBeaconMesh.position.set(3.2, 1.4, 3.0);
  audioBeaconMesh.userData = { noBatch: true };
  secHall.add(audioBeaconMesh);

  const terminalMesh = new THREE.Mesh(
    new THREE.BoxGeometry(0.8, 1.5, 0.6),
    new THREE.MeshStandardMaterial({
      color: 0x58a6ff,
      emissive: 0x1f6feb,
      emissiveIntensity: 0.95,
      roughness: 0.3,
    }),
  );
  terminalMesh.name = 'InteractiveTerminalVisual';
  terminalMesh.position.set(2.4, 0.75, 5.5);
  terminalMesh.userData = { noBatch: true };
  secHall.add(terminalMesh);

  // Petits props PROP_ dans SEC_Hall soumis au DistanceCuller
  for (let i = 0; i < 8; i++) {
    const crate = new THREE.Mesh(propCrateGeom, propCrateMat);
    crate.name = `PROP_HallCrate_${i}`;
    crate.position.set(-10 + (i % 4) * 6.5, 0.225, i < 4 ? -4.2 : 10.2);
    crate.userData = { cullDistance: 13 };
    secHall.add(crate);
  }
  world.add(secHall);

  // --- Secteur 2 : SEC_Couloir ---
  const secCouloir = new THREE.Group();
  secCouloir.name = 'SEC_Couloir';
  secCouloir.userData = { ambientGain: 0.7 };

  const couloirFloor = new THREE.Mesh(
    new THREE.PlaneGeometry(8, 12),
    new THREE.MeshStandardMaterial({ color: 0x1c2128, roughness: 0.85 }),
  );
  couloirFloor.rotation.x = -Math.PI / 2;
  couloirFloor.position.set(0, 0, -12);
  secCouloir.add(couloirFloor);

  const couloirWallMat = new THREE.MeshStandardMaterial({
    color: 0x30363d,
    roughness: 0.65,
  });
  secCouloir.add(createWall(0.5, wallHeight, 12, -4, wallY, -12, couloirWallMat));
  secCouloir.add(createWall(0.5, wallHeight, 12, 4, wallY, -12, couloirWallMat));
  // Mur nord du Couloir avec ouverture vers SEC_SalleSecrete
  secCouloir.add(createWall(2.2, wallHeight, 0.5, -2.9, wallY, -18, couloirWallMat));
  secCouloir.add(createWall(2.2, wallHeight, 0.5, 2.9, wallY, -18, couloirWallMat));
  secCouloir.add(createWall(3.6, 1.0, 0.5, 0, 3.7, -18, couloirWallMat));

  // Porte verrouillable visuelle (touche E ou panneau Debug)
  const secretDoorMesh = new THREE.Mesh(
    new THREE.BoxGeometry(3.6, 3.2, 0.25),
    new THREE.MeshStandardMaterial({
      color: 0xd29922,
      roughness: 0.35,
      metalness: 0.4,
    }),
  );
  secretDoorMesh.name = 'SecretDoorVisual';
  secretDoorMesh.position.set(0, 1.6, -18);
  secretDoorMesh.visible = false; // Ouverte par défaut
  secCouloir.add(secretDoorMesh);

  const couloirArch = new THREE.Mesh(
    new THREE.TorusGeometry(1.6, 0.16, 12, 32),
    new THREE.MeshStandardMaterial({
      color: 0x58a6ff,
      roughness: 0.35,
      metalness: 0.3,
    }),
  );
  couloirArch.position.set(0, 2.1, -12);
  secCouloir.add(couloirArch);

  // Plots & luminaires identiques dans SEC_Couloir (batchés séparément de SEC_Hall)
  for (let i = 0; i < 10; i++) {
    const side = i % 2 === 0 ? -3.0 : 3.0;
    const z = -7.5 - Math.floor(i / 2) * 2.2;
    const bollard = new THREE.Mesh(bollardGeom, bollardMat);
    bollard.position.set(side, 0.425, z);
    secCouloir.add(bollard);
  }
  for (let i = 0; i < 4; i++) {
    const lamp = new THREE.Mesh(lampGeom, lampMat);
    lamp.position.set(0, 3.9, -8 - i * 2.8);
    secCouloir.add(lamp);
  }
  for (let i = 0; i < 4; i++) {
    const crate = new THREE.Mesh(propCrateGeom, propCrateMat);
    crate.name = `PROP_CouloirDetail_${i}`;
    crate.position.set(i % 2 === 0 ? -2.4 : 2.4, 0.225, -8.5 - Math.floor(i / 2) * 6.5);
    crate.userData = { cullDistance: 12 };
    secCouloir.add(crate);
  }
  world.add(secCouloir);

  // --- Secteur 3 : SEC_SalleSecrete ---
  const secSecret = new THREE.Group();
  secSecret.name = 'SEC_SalleSecrete';
  secSecret.userData = { ambientGain: 0.45 };

  const secretFloor = new THREE.Mesh(
    new THREE.PlaneGeometry(14, 12),
    new THREE.MeshStandardMaterial({ color: 0x1a1625, roughness: 0.8 }),
  );
  secretFloor.rotation.x = -Math.PI / 2;
  secretFloor.position.set(0, 0, -24);
  secSecret.add(secretFloor);

  const secretWallMat = new THREE.MeshStandardMaterial({
    color: 0x3b2c59,
    roughness: 0.55,
  });
  secSecret.add(createWall(0.5, wallHeight, 12, -7, wallY, -24, secretWallMat));
  secSecret.add(createWall(0.5, wallHeight, 12, 7, wallY, -24, secretWallMat));
  secSecret.add(createWall(14, wallHeight, 0.5, 0, wallY, -30, secretWallMat));
  secSecret.add(createWall(3.0, wallHeight, 0.5, -5.5, wallY, -18, secretWallMat));
  secSecret.add(createWall(3.0, wallHeight, 0.5, 5.5, wallY, -18, secretWallMat));

  const artifact = new THREE.Mesh(
    new THREE.OctahedronGeometry(1.3, 0),
    new THREE.MeshStandardMaterial({
      color: 0xf0883e,
      emissive: 0x5a280a,
      roughness: 0.25,
      metalness: 0.6,
    }),
  );
  artifact.position.set(0, 2.0, -24);
  secSecret.add(artifact);
  world.add(secSecret);

  // --- Secteur 4 : SEC_Piste (cour extérieure véhicule 80 x 80 m) ---
  const secPiste = new THREE.Group();
  secPiste.name = 'SEC_Piste';
  secPiste.userData = { ambientGain: 1.0 };

  const pisteFloor = new THREE.Mesh(
    new THREE.PlaneGeometry(80, 80),
    new THREE.MeshStandardMaterial({ color: 0x161b22, roughness: 0.92 }),
  );
  pisteFloor.rotation.x = -Math.PI / 2;
  pisteFloor.position.set(0, 0, 52);
  secPiste.add(pisteFloor);

  const pisteGrid = new THREE.GridHelper(80, 40, 0x2ea043, 0x21262d);
  pisteGrid.position.set(0, 0.01, 52);
  secPiste.add(pisteGrid);

  const pisteWallMat = new THREE.MeshStandardMaterial({
    color: 0x21262d,
    roughness: 0.85,
  });
  secPiste.add(createWall(0.5, wallHeight, 80, -40, wallY, 52, pisteWallMat));
  secPiste.add(createWall(0.5, wallHeight, 80, 40, wallY, 52, pisteWallMat));
  secPiste.add(createWall(80, wallHeight, 0.5, 0, wallY, 92, pisteWallMat));
  secPiste.add(createWall(28, wallHeight, 0.5, -26, wallY, 12, pisteWallMat));
  secPiste.add(createWall(28, wallHeight, 0.5, 26, wallY, 12, pisteWallMat));

  const pisteRamp = new THREE.Mesh(
    new THREE.BoxGeometry(8, 0.3, 10),
    new THREE.MeshStandardMaterial({ color: 0xf0883e, roughness: 0.5 }),
  );
  pisteRamp.position.set(0, 0.85, 42);
  pisteRamp.rotation.x = THREE.MathUtils.degToRad(-12);
  secPiste.add(pisteRamp);

  const coneGeom = new THREE.CylinderGeometry(0.15, 0.32, 0.9, 10);
  const coneMat = new THREE.MeshStandardMaterial({
    color: 0xf0883e,
    roughness: 0.45,
  });
  const slalomCoords: ReadonlyArray<readonly [number, number]> = [
    [-12, 26],
    [12, 26],
    [-16, 56],
    [16, 56],
    [-12, 74],
    [12, 74],
  ];
  for (let i = 0; i < slalomCoords.length; i++) {
    const coord = slalomCoords[i];
    if (!coord) continue;
    const cone = new THREE.Mesh(coneGeom, coneMat);
    cone.position.set(coord[0], 0.45, coord[1]);
    secPiste.add(cone);
  }
  world.add(secPiste);

  // --- Portails `PRT_` ---
  world.add(createPortalQuad('PRT_Hall__Couloir', 4.0, 3.2, 0, 1.6, -6, true));
  world.add(createPortalQuad(SECRET_DOOR_PORTAL_ID, 3.6, 3.2, 0, 1.6, -18, true));
  world.add(createPortalQuad('PRT_Hall__Piste', 8.0, 3.2, 0, 1.6, 12, true));

  // --- Volumes d'appartenance caméra `VOL_` ---
  world.add(createVolumeBox('VOL_Hall', 24, 6, 18, 0, 3, 3, 1));
  world.add(createVolumeBox('VOL_Couloir', 8, 6, 12, 0, 3, -12, 2));
  world.add(createVolumeBox('VOL_SalleSecrete', 14, 6, 12, 0, 3, -24, 2));
  world.add(createVolumeBox('VOL_Piste', 80, 12, 80, 0, 6, 52, 1));

  // --- Colliders statiques `COL_` (masqués dès le parsing, exploités par BVHColliderRegistry) ---
  const colMat = new THREE.MeshBasicMaterial();
  const addColliderBox = (
    name: string,
    w: number,
    h: number,
    d: number,
    x: number,
    y: number,
    z: number,
    surfaceTag: string,
    rotX = 0,
  ): void => {
    const mesh = new THREE.Mesh(new THREE.BoxGeometry(w, h, d), colMat);
    mesh.name = name;
    mesh.position.set(x, y, z);
    mesh.rotation.x = rotX;
    mesh.userData = { surfaceTag };
    world.add(mesh);
  };

  // Sols
  addColliderBox('COL_Hall', 24, 0.4, 18, 0, -0.2, 3, 'stone');
  addColliderBox('COL_Couloir', 8, 0.4, 12, 0, -0.2, -12, 'metal');
  addColliderBox('COL_SalleSecrete', 14, 0.4, 12, 0, -0.2, -24, 'obsidian');
  addColliderBox('COL_Piste', 80, 0.4, 80, 0, -0.2, 52, 'asphalt');

  // Murs principaux du Hall, Couloir, SalleSecrete et Piste (collisions & anti-clipping caméra)
  addColliderBox('COL_Hall__West', 0.5, wallHeight, 18, -12, wallY, 3, 'wall');
  addColliderBox('COL_Hall__East', 0.5, wallHeight, 18, 12, wallY, 3, 'wall');
  addColliderBox('COL_Hall__SouthL', 8, wallHeight, 0.5, -8, wallY, 12, 'wall');
  addColliderBox('COL_Hall__SouthR', 8, wallHeight, 0.5, 8, wallY, 12, 'wall');
  addColliderBox('COL_Hall__NorthL', 10, wallHeight, 0.5, -7, wallY, -6, 'wall');
  addColliderBox('COL_Hall__NorthR', 10, wallHeight, 0.5, 7, wallY, -6, 'wall');
  addColliderBox('COL_Couloir__West', 0.5, wallHeight, 12, -4, wallY, -12, 'wall');
  addColliderBox('COL_Couloir__East', 0.5, wallHeight, 12, 4, wallY, -12, 'wall');
  addColliderBox('COL_SalleSecrete__West', 0.5, wallHeight, 12, -7, wallY, -24, 'wall');
  addColliderBox('COL_SalleSecrete__East', 0.5, wallHeight, 12, 7, wallY, -24, 'wall');
  addColliderBox('COL_SalleSecrete__North', 14, wallHeight, 0.5, 0, wallY, -30, 'wall');
  addColliderBox('COL_SalleSecrete__SouthL', 5.2, wallHeight, 0.5, -4.4, wallY, -18, 'wall');
  addColliderBox('COL_SalleSecrete__SouthR', 5.2, wallHeight, 0.5, 4.4, wallY, -18, 'wall');
  addColliderBox('COL_Piste__West', 0.5, wallHeight, 80, -40, wallY, 52, 'wall');
  addColliderBox('COL_Piste__East', 0.5, wallHeight, 80, 40, wallY, 52, 'wall');
  addColliderBox('COL_Piste__South', 80, wallHeight, 0.5, 0, wallY, 92, 'wall');
  addColliderBox('COL_Piste__NorthL', 28, wallHeight, 0.5, -26, wallY, 12, 'wall');
  addColliderBox('COL_Piste__NorthR', 28, wallHeight, 0.5, 26, wallY, 12, 'wall');
  addColliderBox(
    'COL_Piste__Ramp',
    8,
    0.3,
    10,
    0,
    0.85,
    42,
    'ramp',
    THREE.MathUtils.degToRad(-12),
  );

  // Rampe inclinée & 2 plateformes de saut
  addColliderBox(
    'COL_Hall__Ramp',
    3.2,
    0.25,
    5.2,
    5.5,
    0.75,
    2.5,
    'ramp',
    THREE.MathUtils.degToRad(18),
  );
  addColliderBox('COL_Hall__Platform1', 3.2, 0.3, 3.2, 5.5, 1.55, -1.5, 'platform');
  addColliderBox('COL_Hall__Platform2', 3.0, 0.3, 3.0, 1.2, 2.35, -1.5, 'platform');

  return { root: world, secretDoorMesh };
}

function buildStressGroup(cycleIndex: number): THREE.Group {
  const group = new THREE.Group();
  group.name = `ScopedStressGroup_${cycleIndex}`;

  const count = 16;
  const radius = 4.2;
  for (let i = 0; i < count; i++) {
    const angle = (i / count) * Math.PI * 2;
    const geom =
      i % 2 === 0
        ? new THREE.BoxGeometry(0.8, 0.8, 0.8)
        : new THREE.IcosahedronGeometry(0.5, 1);
    const tex = createProceduralCanvasTexture(cycleIndex * 31 + i);
    const mat = new THREE.MeshStandardMaterial({
      map: tex,
      roughness: 0.5,
    });
    const mesh = new THREE.Mesh(geom, mat);
    mesh.position.set(
      Math.cos(angle) * radius,
      0.7 + (i % 3) * 0.5,
      Math.sin(angle) * radius + 2,
    );
    group.add(mesh);
  }

  return group;
}

async function bootstrap(): Promise<void> {
  const canvas = document.querySelector<HTMLCanvasElement>('#stagecore-canvas');
  if (!canvas) {
    throw new Error('Canvas #stagecore-canvas introuvable.');
  }

  const touchZone = document.querySelector<HTMLElement>('#stagecore-touch-zone');
  const statusEl = document.querySelector<HTMLElement>('#sandbox-status');
  const setStatus = (text: string): void => {
    if (statusEl) statusEl.textContent = text;
  };

  const engine = new StageEngine({
    canvas,
    touchZone,
    maxPixelRatio: 1.5,
    fixedDt: 1 / 60,
    pointerLockOnClick: true,
  });

  engine.scene.background = new THREE.Color(0x0d1117);
  engine.scene.fog = new THREE.Fog(0x0d1117, 35, 115);

  // Lumières basiques
  const hemiLight = new THREE.HemisphereLight(0xc9d1d9, 0x21262d, 1.4);
  engine.scene.add(hemiLight);

  const dirLight = new THREE.DirectionalLight(0xffffff, 2.2);
  dirLight.position.set(12, 20, 10);
  engine.scene.add(dirLight);

  // Monde procédural multi-secteurs & avatar
  const { root: worldGroup, secretDoorMesh } = buildProceduralWorld();
  engine.scene.add(worldGroup);

  const portalCuller = new PortalCuller({
    maxDepth: 5,
    enableDebugHelpers: false,
  });
  const worldGraph = portalCuller.loadFromScene(worldGroup);

  // Batching local par secteur (InstancedMesh) + culling par distance (PROP_)
  const instancedBatcher = new InstancedBatcher({ minInstances: 2 });
  const batchStats = instancedBatcher.batchGraph(worldGraph, engine.memory);

  const distanceCuller = new DistanceCuller({
    defaultCullDistance: 14,
    updateIntervalFrames: 2,
  });
  distanceCuller.loadFromGraph(worldGraph);

  const hardwareProbe = new HardwareProbe({
    initialTier: 2,
    windowSize: 30,
    minSamplesBeforeDecision: 20,
  });

  engine.events.on('hardware:tierChanged', ({ reason, level }) => {
    const tier = Math.max(0, Math.min(2, level)) as QualityTier;
    const scale = tier === 2 ? 1.0 : tier === 1 ? 0.7 : 0.45;
    distanceCuller.setDistanceScale(scale);
    setStatus(
      `Palier qualité : ${QUALITY_TIER_LABELS[tier]} (${reason}) — Distance PROP_ ×${scale.toFixed(2)}`,
    );
  });

  engine.memory.trackObject3D(worldGroup, 'sandbox:world');

  const toggleSecretDoor = (): void => {
    const nextOpen = portalCuller.togglePortal(SECRET_DOOR_PORTAL_ID);
    if (nextOpen === undefined) return;
    secretDoorMesh.visible = !nextOpen;
    setStatus(
      `Portail ${SECRET_DOOR_PORTAL_ID} ${nextOpen ? 'OUVERT' : 'FERMÉ (occlusion active)'}`,
    );
  };

  engine.events.on('sector:changed', ({ previous, current }) => {
    setStatus(
      `Secteur actif : ${current}${previous ? ` (depuis ${previous})` : ''} — Touche E : porte secrète · ² / @ / P : Debug`,
    );
  });

  const bvhRegistry = new BVHColliderRegistry();
  bvhRegistry.addColliderNodes(worldGraph.colliders);

  const avatar = createProceduralAvatar();
  engine.memory.trackObject3D(avatar, 'sandbox:player');

  const character = new CharacterController({
    root: avatar,
    colliderRegistry: bvhRegistry,
    initialPosition: new THREE.Vector3(0, 0.05, 5),
  });

  const cameraRig = new CameraRig({
    mode: 'fps',
    target: avatar,
    colliderRegistry: bvhRegistry,
    eyeHeight: 1.65,
    thirdPersonDistance: 3.6,
  });

  // Véhicule procédural Rapier3D garé dans SEC_Hall (touche F pour monter/descendre)
  const { chassisRoot: vehicleRoot, wheelMeshes } = createProceduralVehicle();
  engine.memory.trackObject3D(vehicleRoot, 'sandbox:vehicle');

  const vehicle = new RapierVehicleModule({
    vehicleId: 'sandbox-buggy',
    chassisRoot: vehicleRoot,
    wheelMeshes,
    initialPosition: new THREE.Vector3(-4, 0.9, 3),
    staticColliders: worldGraph.colliders,
  });

  engine.input.bindKey('KeyF', 'toggleVehicle');

  engine.events.on('vehicle:enter', ({ vehicleId }) => {
    setStatus(`Conduite active (${vehicleId}) — ZQSD : conduire · Espace : frein · F : sortir`);
  });
  engine.events.on('vehicle:exit', ({ vehicleId }) => {
    setStatus(`Sortie du véhicule (${vehicleId}) — Mode piéton actif`);
  });

  // --- Audio spatial (reprise Safari iOS "interrupted") & balise procédurale ---
  const spatialAudio = new SpatialAudio({ masterVolume: 0.8 });
  spatialAudio.setSectorAmbientGains(worldGraph);
  let audioBeacon: ProceduralBeaconHandle | null = null;

  const toggleAudioBeacon = (): void => {
    if (!audioBeacon) {
      audioBeacon = spatialAudio.createProceduralBeacon({
        id: 'hall-beacon',
        position: new THREE.Vector3(3.2, 1.4, 3.0),
        frequencyHz: 261.63,
        waveform: 'sine',
        volume: 0.14,
      });
    }
    const playing = audioBeacon?.toggle() ?? false;
    setStatus(
      `Balise audio spatiale ${playing ? 'ACTIVE' : 'COUPÉE'} (AudioContext: ${spatialAudio.state})`,
    );
  };

  // --- Pont UI / Dialogues 100 % découplé (HTML/CSS pur piloté par EventBus) ---
  engine.input.bindKey('KeyG', 'dialogueAction');
  const dialogueBridge = new DialogueBridge({
    defaultRadius: 4.0,
    triggerAction: 'dialogueAction',
  });
  dialogueBridge.setReferenceTarget(avatar);
  dialogueBridge.registerInteractable({
    id: 'terminal-hall',
    label: 'Borne StageCore [G]',
    position: new THREE.Vector3(2.4, 1.0, 5.5),
    radius: 4.0,
    dialogueId: 'intro-hall',
    lines: [
      {
        speaker: 'Borne StageCore',
        text: 'Bienvenue dans le Sandbox v0.3 ! Ce dialogue est 100 % découplé du moteur via EventBus.',
      },
      {
        speaker: 'Borne StageCore',
        text: 'Active la balise sonore dans le panneau Debug, teste la porte portail [E] ou conduis le buggy Rapier3D [F].',
      },
    ],
  });

  const dialogueBox = document.createElement('div');
  dialogueBox.id = 'stagecore-dialogue-hud';
  dialogueBox.style.cssText =
    'position:fixed;left:50%;bottom:96px;transform:translateX(-50%);max-width:560px;' +
    'padding:14px 18px;border-radius:10px;background:rgba(13,17,23,0.96);color:#f0f6fc;' +
    'border:2px solid #58a6ff;box-shadow:0 8px 24px rgba(0,0,0,0.6);font:500 14px/1.45 system-ui,sans-serif;z-index:9000;display:none;';
  document.body.appendChild(dialogueBox);

  engine.events.on('interact:focus', ({ label }) => {
    if (!dialogueBridge.isDialogueOpen) {
      dialogueBox.textContent = `Appuyez sur [G] — ${label}`;
      dialogueBox.style.display = 'block';
    }
  });
  engine.events.on('interact:blur', () => {
    if (!dialogueBridge.isDialogueOpen) {
      dialogueBox.style.display = 'none';
    }
  });
  const renderDialogue = (speaker: string, text: string, idx: number, total: number): void => {
    dialogueBox.textContent = `[${speaker}] ${text} (${idx + 1}/${total} — G pour continuer)`;
    dialogueBox.style.display = 'block';
  };
  engine.events.on('dialogue:open', ({ speaker, text, lineIndex, totalLines }) => {
    renderDialogue(speaker, text, lineIndex, totalLines);
  });
  engine.events.on('dialogue:advance', ({ speaker, text, lineIndex, totalLines }) => {
    renderDialogue(speaker, text, lineIndex, totalLines);
  });
  engine.events.on('dialogue:close', () => {
    dialogueBox.style.display = 'none';
  });

  let stressGroup: THREE.Group | null = null;
  let cycleCounter = 0;

  const spawnStressGroup = (): void => {
    if (stressGroup) return;
    cycleCounter++;
    stressGroup = buildStressGroup(cycleCounter);
    engine.scene.add(stressGroup);
    engine.memory.trackObject3D(stressGroup, STRESS_SCOPE);
    setStatus(
      `Scope "${STRESS_SCOPE}" chargé (cycle #${cycleCounter}) — VRAM: ${engine.rendererManager.renderer.info.memory.geometries} geom / ${engine.rendererManager.renderer.info.memory.textures} tex`,
    );
  };

  const unloadStressGroup = (): void => {
    if (!stressGroup) return;
    engine.scene.remove(stressGroup);
    stressGroup = null;
    engine.memory.releaseScope(STRESS_SCOPE);
  };

  const toggleStressGroup = (): void => {
    if (stressGroup) {
      unloadStressGroup();
    } else {
      spawnStressGroup();
    }
  };

  const runTenCycles = (): void => {
    if (stressGroup) unloadStressGroup();
    engine.rendererManager.render(engine.scene);
    const beforeGeom = engine.rendererManager.renderer.info.memory.geometries;
    const beforeTex = engine.rendererManager.renderer.info.memory.textures;

    for (let i = 0; i < 10; i++) {
      spawnStressGroup();
      engine.rendererManager.render(engine.scene);
      unloadStressGroup();
      engine.rendererManager.render(engine.scene);
    }

    const afterGeom = engine.rendererManager.renderer.info.memory.geometries;
    const afterTex = engine.rendererManager.renderer.info.memory.textures;
    const ok = beforeGeom === afterGeom && beforeTex === afterTex;

    setStatus(
      `10 cycles VRAM ${ok ? 'OK (0 fuite)' : 'FUITE DÉTECTÉE'} — Avant: ${beforeGeom}g/${beforeTex}t · Après: ${afterGeom}g/${afterTex}t`,
    );
  };

  engine.events.on('memory:purged', ({ geometries, textures, scope }) => {
    if (scope === STRESS_SCOPE) {
      const info = engine.rendererManager.renderer.info.memory;
      setStatus(
        `Scope "${scope}" purgé (-${geometries}g, -${textures}t) — VRAM active: ${info.geometries} geom / ${info.textures} tex`,
      );
    }
  });

  const debugOverlay = new DebugOverlay({
    toggleKeyCode: 'Backquote',
    altToggleKeyCodes: ['IntlBackslash', 'KeyP'],
    onNoclipChange: (enabled) => {
      cameraRig.setEnabled(!enabled);
      character.setEnabled(!enabled && !vehicle.isOccupied);
      setStatus(enabled ? 'Mode Noclip (Free-Cam) actif' : 'Mode Contrôleur actif');
    },
  });

  document.querySelector('#sandbox-debug-btn')?.addEventListener('click', () => {
    void debugOverlay.toggle();
  });

  debugOverlay
    .addToggle('Portal Culling', 'Wireframe Portals & VOL', false, (enabled) => {
      portalCuller.setDebugHelpersVisible(enabled);
    })
    .addMetric('Portal Culling', 'Active Sector', () => {
      return portalCuller.getStats().activeSectorId ?? 'Outside';
    })
    .addMetric('Portal Culling', 'Visible / Hidden', () => {
      const s = portalCuller.getStats();
      return `${s.visibleSectors} / ${s.hiddenSectors}`;
    })
    .addMetric('Portal Culling', 'BFS CPU (ms)', () => {
      return portalCuller.getStats().lastTraversalMs.toFixed(3);
    })
    .addAction('Portal Culling', 'Toggle Secret Door (E)', toggleSecretDoor)
    .addMetric('Batching & Distance', 'Draw Calls Saved', () => batchStats.drawCallsSaved)
    .addMetric(
      'Batching & Distance',
      'Instanced Meshes',
      () => batchStats.instancedMeshesCreated,
    )
    .addMetric(
      'Batching & Distance',
      'Props Culled',
      () => distanceCuller.getStats().propsCulled,
    )
    .addMetric(
      'Batching & Distance',
      'Props Skipped (Sector)',
      () => distanceCuller.getStats().propsSkippedBySector,
    )
    .addMetric('Hardware Probe', 'Quality Tier', () => hardwareProbe.getStats().tierLabel)
    .addMetric('Hardware Probe', 'Diagnostic', () => hardwareProbe.getStats().diagnostic)
    .addMetric('Hardware Probe', 'CPU Frame (ms)', () =>
      hardwareProbe.getStats().avgCpuFrameMs.toFixed(2),
    )
    .addMetric('Hardware Probe', 'Frame Interval (ms)', () =>
      hardwareProbe.getStats().avgFrameIntervalMs.toFixed(2),
    )
    .addAction('Hardware Probe', 'Simulate Tier Change', () => {
      hardwareProbe.cycleTierForDebug('gpu-vertex');
    })
    .addMetric('Camera & Noclip', 'Camera Mode', () => cameraRig.getMode().toUpperCase())
    .addMetric('Camera & Noclip', 'Grounded', () => (character.isGrounded ? 'YES' : 'NO'))
    .addMetric('Camera & Noclip', 'Camera Anti-Clip', () =>
      cameraRig.isAntiClippingActive() ? 'ACTIVE' : 'OFF',
    )
    .addMetric('Camera & Noclip', 'BVH Colliders', () => bvhRegistry.colliderCount)
    .addAction('Camera & Noclip', 'Toggle FPS / TPS (V)', () => {
    if (vehicle.isOccupied || debugOverlay.isNoclipEnabled) return;
    const nextMode = cameraRig.toggleFpsTps();
    setStatus(`Caméra basculée en mode ${nextMode.toUpperCase()}`);
    })
    .addMetric('Vehicle (Rapier3D)', 'Status', () =>
      vehicle.isOccupied ? 'DRIVING' : 'PARKED',
    )
    .addMetric('Vehicle (Rapier3D)', 'Speed (km/h)', () =>
      vehicle.speedKmh.toFixed(1),
    )
    .addAction('Vehicle (Rapier3D)', 'Enter / Exit Vehicle (F)', () => {
      vehicle.toggleOccupancy();
    })
    .addMetric('Spatial Audio & UI', 'AudioContext State', () => spatialAudio.state)
    .addAction('Spatial Audio & UI', 'Toggle Audio Beacon', toggleAudioBeacon)
    .addAction('Spatial Audio & UI', 'Interact / Advance Dialogue (G)', () => {
      if (!dialogueBridge.triggerFocused()) {
        dialogueBridge.openDialogue('intro-hall', [
          {
            speaker: 'Borne StageCore',
            text: 'Dialogue déclenché depuis le panneau Debug (0 framework UI).',
          },
        ]);
      }
    })
    .addAction('VRAM Scope Test', 'Toggle Scoped Group (L)', toggleStressGroup)
    .addAction('VRAM Scope Test', 'Run 10x Load/Unload Cycle', runTenCycles);

  // Module léger de raccourcis clavier `L` (stress VRAM), `E` (porte portail) et `F` (véhicule)
  engine
    .use(bvhRegistry)
    .use(character)
    .use(vehicle)
    .use(cameraRig)
    .use(portalCuller)
    .use(distanceCuller)
    .use(dialogueBridge)
    .use(spatialAudio)
    .use(hardwareProbe)
    .use(debugOverlay)
    .use({
      id: 'sandbox:shortcuts',
      priority: 50,
      onUpdate: (_dt, _alpha, ctx) => {
        if (ctx.input.isActionJustPressed('stressTest')) {
          toggleStressGroup();
        }
        if (ctx.input.isActionJustPressed('interact')) {
          toggleSecretDoor();
        }
        if (ctx.input.isActionJustPressed('toggleVehicle')) {
          vehicle.toggleOccupancy();
        }
        if (ctx.input.isActionJustPressed('dialogueAction') && !dialogueBridge.isDialogueOpen && !dialogueBridge.focusedInteractableId) {
          setStatus('Approchez-vous de la borne bleue (à droite du spawn) puis appuyez sur [G]');
        }
        if (character.isEnabled() && character.root.position.y < -10) {
        character.teleport(0, 0.2, 5); setStatus('Respawn joueur (sécurité anti-chute)');
      }
      if (vehicle.chassisRoot.position.y < -10) {
        vehicle.resetPosition(); setStatus('Respawn véhicule (sécurité anti-chute)');
      }
      },
    });

  await engine.start();
  setStatus(
    `Prêt (DPR verrouillé à ${engine.rendererManager.lockedPixelRatio}x) — E : porte portail · ² / @ / P : Debug`,
  );

  window.addEventListener('beforeunload', () => {
    engine.dispose();
  });
}

void bootstrap();
