import * as THREE from 'three';
import { describe, expect, it } from 'vitest';
import { EventBus } from '../src/core/EventBus';
import { parseBlenderScene, PortalCuller } from '../src/world';

function createCamera(
  pos: [number, number, number],
  lookAt: [number, number, number],
  fov = 70,
): THREE.PerspectiveCamera {
  const camera = new THREE.PerspectiveCamera(fov, 16 / 9, 0.1, 200);
  camera.position.set(pos[0], pos[1], pos[2]);
  camera.lookAt(lookAt[0], lookAt[1], lookAt[2]);
  camera.updateMatrixWorld(true);
  camera.updateProjectionMatrix();
  return camera;
}

function makeRoomBox(
  name: string,
  center: [number, number, number],
  size: [number, number, number],
  userData: Record<string, unknown> = {},
): THREE.Group {
  const group = new THREE.Group();
  group.name = name;
  group.userData = userData;

  const mesh = new THREE.Mesh(
    new THREE.BoxGeometry(size[0], size[1], size[2]),
    new THREE.MeshBasicMaterial(),
  );
  mesh.position.set(center[0], center[1], center[2]);
  group.add(mesh);

  return group;
}

function makeVolume(
  name: string,
  center: [number, number, number],
  size: [number, number, number],
  priority = 0,
): THREE.Mesh {
  const mesh = new THREE.Mesh(
    new THREE.BoxGeometry(size[0], size[1], size[2]),
    new THREE.MeshBasicMaterial(),
  );
  mesh.name = name;
  mesh.position.set(center[0], center[1], center[2]);
  mesh.userData = { priority };
  return mesh;
}

function makePortal(
  name: string,
  center: [number, number, number],
  width: number,
  height: number,
  userData: Record<string, unknown> = {},
  rotationY = 0,
): THREE.Mesh {
  const mesh = new THREE.Mesh(
    new THREE.PlaneGeometry(width, height),
    new THREE.MeshBasicMaterial(),
  );
  mesh.name = name;
  mesh.position.set(center[0], center[1], center[2]);
  mesh.rotation.y = rotationY;
  mesh.userData = userData;
  return mesh;
}

describe('BlenderSceneParser', () => {
  it('parse une hiérarchie SEC_ / PRT_ / COL_ / VOL_, masque PRT_/COL_ et extrait userData', () => {
    const root = new THREE.Group();

    root.add(
      makeRoomBox('SEC_Hall', [0, 2, 0], [10, 4, 10], {
        chunkUrl: '/chunks/hall.glb',
        ambientGain: 0.85,
      }),
    );
    root.add(
      makeRoomBox('SEC_Couloir', [0, 2, -10], [6, 4, 10], {
        ambientGain: 0.6,
      }),
    );

    const portalMesh = makePortal('PRT_Hall__Couloir', [0, 2, -5], 3, 3, {
      twoSided: true,
      isOpen: false,
    });
    root.add(portalMesh);

    const colMesh = new THREE.Mesh(
      new THREE.BoxGeometry(10, 0.2, 10),
      new THREE.MeshBasicMaterial(),
    );
    colMesh.name = 'COL_Hall';
    colMesh.userData = { surfaceTag: 'marble' };
    root.add(colMesh);

    const volHall = makeVolume('VOL_Hall', [0, 2, 0], [10, 4, 10], 1);
    const volCouloir = makeVolume('VOL_Couloir', [0, 2, -10], [6, 4, 10], 2);
    root.add(volHall, volCouloir);

    const graph = parseBlenderScene(root, { devWarnings: false });

    expect(graph.warnings).toHaveLength(0);
    expect(graph.sectors.size).toBe(2);
    expect(graph.portals).toHaveLength(1);
    expect(graph.volumes).toHaveLength(2);
    expect(graph.colliders).toHaveLength(1);

    // PRT_ et COL_ doivent être masqués dès le parsing
    expect(portalMesh.visible).toBe(false);
    expect(colMesh.visible).toBe(false);
    expect(volHall.visible).toBe(false);

    // Métadonnées extras préservées
    const hall = graph.sectors.get('Hall');
    expect(hall?.chunkUrl).toBe('/chunks/hall.glb');
    expect(hall?.ambientGain).toBe(0.85);
    expect(hall?.colliders[0]?.surfaceTag).toBe('marble');

    const portal = graph.portals[0]!;
    expect(portal.fromSectorId).toBe('Hall');
    expect(portal.toSectorId).toBe('Couloir');
    expect(portal.twoSided).toBe(true);
    expect(portal.isOpen).toBe(false);
    expect(portal.vertices).toHaveLength(4);
    expect(portal.center.x).toBeCloseTo(0, 4);
    expect(portal.center.y).toBeCloseTo(2, 4);
    expect(portal.center.z).toBeCloseTo(-5, 4);
    expect(Math.abs(portal.normal.z)).toBeCloseTo(1, 4);
  });

  it('émet un avertissement explicite si la scène est aplatie ou sans SEC_', () => {
    const emptyScene = new THREE.Group();
    emptyScene.add(new THREE.Mesh(new THREE.BoxGeometry(1, 1, 1)));
    const parsedEmpty = parseBlenderScene(emptyScene, { devWarnings: false });
    expect(parsedEmpty.warnings.length).toBeGreaterThan(0);
    expect(parsedEmpty.warnings[0]).toContain('--flatten false --join false');

    const flattenedScene = new THREE.Group();
    const emptySec = new THREE.Group();
    emptySec.name = 'SEC_RoomA';
    flattenedScene.add(emptySec);
    flattenedScene.add(new THREE.Mesh(new THREE.BoxGeometry(2, 2, 2)));
    const parsedFlat = parseBlenderScene(flattenedScene, { devWarnings: false });
    expect(parsedFlat.warnings.some((w) => w.includes('aplatie'))).toBe(true);
  });
});

describe('PortalCuller (BFS CPU)', () => {
  it('masque les secteurs derrière un portail fermé (isOpen: false) puis propage à ouverture', () => {
    const root = new THREE.Group();
    const secA = makeRoomBox('SEC_Hall', [0, 2, 0], [10, 4, 10]);
    const secB = makeRoomBox('SEC_Couloir', [0, 2, -10], [6, 4, 10]);
    const secC = makeRoomBox('SEC_SalleSecrete', [0, 2, -20], [10, 4, 10]);
    root.add(secA, secB, secC);

    root.add(makeVolume('VOL_Hall', [0, 2, 0], [10, 4, 10], 1));
    root.add(makeVolume('VOL_Couloir', [0, 2, -10], [6, 4, 10], 1));
    root.add(makeVolume('VOL_SalleSecrete', [0, 2, -20], [10, 4, 10], 1));

    root.add(
      makePortal('PRT_Hall__Couloir', [0, 2, -5], 3, 3, {
        twoSided: true,
        isOpen: false,
      }),
    );
    root.add(
      makePortal('PRT_Couloir__SalleSecrete', [0, 2, -15], 3, 3, {
        twoSided: true,
        isOpen: true,
      }),
    );

    const culler = new PortalCuller({ maxDepth: 5 });
    culler.loadFromScene(root, { devWarnings: false });

    const camera = createCamera([0, 1.7, 2], [0, 1.7, -20]);

    // Portail Hall -> Couloir fermé : seul SEC_Hall doit être visible.
    const statsClosed = culler.evaluate(camera, true);
    expect(statsClosed.activeSectorId).toBe('Hall');
    expect(secA.visible).toBe(true);
    expect(secB.visible).toBe(false);
    expect(secC.visible).toBe(false);

    // Ouverture dynamique du portail : les 2 portails alignés propagent la visibilité jusqu'à SalleSecrete.
    culler.setPortalOpen('PRT_Hall__Couloir', true);
    const statsOpen = culler.evaluate(camera, true);
    expect(statsOpen.visibleSectors).toBe(3);
    expect(secA.visible).toBe(true);
    expect(secB.visible).toBe(true);
    expect(secC.visible).toBe(true);
  });

  it("coupe immédiatement la branche quand le 2e portail est hors de la fenêtre NDC du 1er (angle de mur)", () => {
    const root = new THREE.Group();
    const secHall = makeRoomBox('SEC_Hall', [0, 2, 0], [10, 4, 10]);
    const secCouloir = makeRoomBox('SEC_Couloir', [0, 2, -10], [20, 4, 10]);
    const secSecret = makeRoomBox('SEC_SalleSecrete', [15, 2, -10], [10, 4, 10]);
    root.add(secHall, secCouloir, secSecret);

    root.add(makeVolume('VOL_Hall', [0, 2, 0], [10, 4, 10], 1));
    root.add(makeVolume('VOL_Couloir', [0, 2, -10], [20, 4, 10], 1));
    root.add(makeVolume('VOL_SalleSecrete', [15, 2, -10], [10, 4, 10], 1));

    // Portail étroit droit devant (x in [-1, 1], z = -5)
    root.add(
      makePortal('PRT_Hall__Couloir', [0, 2, -5], 2, 3, {
        twoSided: true,
        isOpen: true,
      }),
    );

    // Second portail placé loin à droite derrière un angle de mur (x = 9.5, z = -10)
    // Complètement hors du cône de vue traversant PRT_Hall__Couloir depuis (0, 1.7, 3).
    root.add(
      makePortal(
        'PRT_Couloir__SalleSecrete',
        [9.5, 2, -10],
        3,
        3,
        { twoSided: true, isOpen: true },
        -Math.PI / 2,
      ),
    );

    const culler = new PortalCuller({ maxDepth: 5 });
    culler.loadFromScene(root, { devWarnings: false });

    const camera = createCamera([0, 1.7, 3], [0, 1.7, -10], 60);
    const stats = culler.evaluate(camera, true);

    expect(stats.activeSectorId).toBe('Hall');
    expect(secHall.visible).toBe(true);
    expect(secCouloir.visible).toBe(true);
    expect(secSecret.visible).toBe(false);
  });

  it("émet 'sector:changed' sur l'EventBus lors du franchissement d'un secteur", () => {
    const root = new THREE.Group();
    root.add(makeRoomBox('SEC_Hall', [0, 2, 0], [10, 4, 10]));
    root.add(makeRoomBox('SEC_Couloir', [0, 2, -10], [6, 4, 10]));
    root.add(makeVolume('VOL_Hall', [0, 2, 0], [10, 4, 10], 1));
    root.add(makeVolume('VOL_Couloir', [0, 2, -10], [6, 4, 10], 2));
    root.add(makePortal('PRT_Hall__Couloir', [0, 2, -5], 3, 3, { isOpen: true }));

    const events = new EventBus();
    const transitions: Array<{ previous: string | null; current: string }> = [];
    events.on('sector:changed', (payload) => transitions.push(payload));

    const culler = new PortalCuller();
    culler.loadFromScene(root, { devWarnings: false });

    const camHall = createCamera([0, 1.7, 0], [0, 1.7, -10]);
    culler.evaluate(camHall, true, events);

    const camCouloir = createCamera([0, 1.7, -10], [0, 1.7, -20]);
    culler.evaluate(camCouloir, true, events);

    expect(transitions).toEqual([
      { previous: null, current: 'Hall' },
      { previous: 'Hall', current: 'Couloir' },
    ]);
  });

  it('prévient toute boucle infinie sur un graphe circulaire (A <-> B <-> C <-> A)', () => {
    const root = new THREE.Group();
    const secA = makeRoomBox('SEC_A', [0, 2, 0], [6, 4, 6]);
    const secB = makeRoomBox('SEC_B', [0, 2, -8], [6, 4, 6]);
    const secC = makeRoomBox('SEC_C', [0, 2, -16], [6, 4, 6]);
    root.add(secA, secB, secC);

    root.add(makeVolume('VOL_A', [0, 2, 0], [6, 4, 6], 1));
    root.add(makeVolume('VOL_B', [0, 2, -8], [6, 4, 6], 1));
    root.add(makeVolume('VOL_C', [0, 2, -16], [6, 4, 6], 1));

    // Cycle complet A <-> B <-> C <-> A tous dans l'axe de vue
    root.add(makePortal('PRT_A__B', [0, 2, -4], 4, 3, { twoSided: true, isOpen: true }));
    root.add(makePortal('PRT_B__C', [0, 2, -12], 4, 3, { twoSided: true, isOpen: true }));
    root.add(makePortal('PRT_C__A', [0, 2, -14], 4, 3, { twoSided: true, isOpen: true }));

    const culler = new PortalCuller({ maxDepth: 8 });
    culler.loadFromScene(root, { devWarnings: false });

    const camera = createCamera([0, 1.7, 1], [0, 1.7, -20]);
    const stats = culler.evaluate(camera, true);

    expect(stats.activeSectorId).toBe('A');
    expect(secA.visible).toBe(true);
    expect(secB.visible).toBe(true);
    expect(secC.visible).toBe(true);
    expect(stats.evaluatedPortals).toBeLessThan(10);
  });

  it('exécute 100 traversées BFS sur un graphe de 20 secteurs largement sous 0,5 ms / appel', () => {
    const root = new THREE.Group();
    const sectorCount = 20;

    for (let i = 0; i < sectorCount; i++) {
      const z = -i * 6;
      root.add(makeRoomBox(`SEC_S${i}`, [0, 2, z], [6, 4, 6]));
      root.add(makeVolume(`VOL_S${i}`, [0, 2, z], [6, 4, 6], 1));

      if (i > 0) {
        root.add(
          makePortal(`PRT_S${i - 1}__S${i}`, [0, 2, z + 3], 3, 3, {
            twoSided: true,
            isOpen: true,
          }),
        );
      }
      // Ajoute quelques liaisons transverses pour enrichir le graphe
      if (i >= 2 && i % 3 === 0) {
        root.add(
          makePortal(`PRT_S${i - 2}__S${i}`, [1.2, 2, z + 5], 2, 2.5, {
            twoSided: true,
            isOpen: true,
          }),
        );
      }
    }

    const culler = new PortalCuller({ maxDepth: 5 });
    culler.loadFromScene(root, { devWarnings: false });

    const camera = createCamera([0, 1.7, 1.5], [0, 1.7, -50]);

    // Warm-up JIT
    for (let i = 0; i < 10; i++) {
      culler.evaluate(camera, true);
    }

    const iterations = 100;
    const t0 = performance.now();
    for (let i = 0; i < iterations; i++) {
      culler.evaluate(camera, true);
    }
    const avgMs = (performance.now() - t0) / iterations;

    expect(avgMs).toBeLessThan(0.5);
  });
});
