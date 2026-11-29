import * as THREE from 'three';
import { DebugOverlay, StageEngine } from '../core';
import { BasicCameraRig, BasicCharacterController } from '../modules';

const STRESS_SCOPE = 'sandbox:stress';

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

function buildProceduralWorld(): THREE.Group {
  const world = new THREE.Group();
  world.name = 'SandboxWorld';

  const floor = new THREE.Mesh(
    new THREE.PlaneGeometry(80, 80),
    new THREE.MeshStandardMaterial({ color: 0x161b22, roughness: 0.9 }),
  );
  floor.rotation.x = -Math.PI / 2;
  world.add(floor);

  const grid = new THREE.GridHelper(80, 40, 0x388bfd, 0x30363d);
  grid.position.y = 0.01;
  world.add(grid);

  const pillarGeom = new THREE.BoxGeometry(1.6, 3.2, 1.6);
  const pillarMat = new THREE.MeshStandardMaterial({
    color: 0x2ea043,
    roughness: 0.55,
  });

  const positions: ReadonlyArray<readonly [number, number]> = [
    [-8, -8],
    [8, -8],
    [-8, 8],
    [8, 8],
  ];
  for (let i = 0; i < positions.length; i++) {
    const pos = positions[i];
    if (!pos) continue;
    const pillar = new THREE.Mesh(pillarGeom, pillarMat);
    pillar.position.set(pos[0], 1.6, pos[1]);
    world.add(pillar);
  }

  const centerArch = new THREE.Mesh(
    new THREE.TorusGeometry(2.4, 0.22, 14, 40),
    new THREE.MeshStandardMaterial({
      color: 0xd29922,
      roughness: 0.35,
      metalness: 0.3,
    }),
  );
  centerArch.position.set(0, 2.8, -10);
  world.add(centerArch);

  return world;
}

function buildStressGroup(cycleIndex: number): THREE.Group {
  const group = new THREE.Group();
  group.name = `ScopedStressGroup_${cycleIndex}`;

  const count = 16;
  const radius = 5.5;
  for (let i = 0; i < count; i++) {
    const angle = (i / count) * Math.PI * 2;
    const geom =
      i % 2 === 0
        ? new THREE.BoxGeometry(0.9, 0.9, 0.9)
        : new THREE.IcosahedronGeometry(0.55, 1);
    const tex = createProceduralCanvasTexture(cycleIndex * 31 + i);
    const mat = new THREE.MeshStandardMaterial({
      map: tex,
      roughness: 0.5,
    });
    const mesh = new THREE.Mesh(geom, mat);
    mesh.position.set(
      Math.cos(angle) * radius,
      0.7 + (i % 3) * 0.55,
      Math.sin(angle) * radius - 3,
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
  engine.scene.fog = new THREE.Fog(0x0d1117, 24, 72);

  // Lumières basiques
  const hemiLight = new THREE.HemisphereLight(0xc9d1d9, 0x21262d, 1.4);
  engine.scene.add(hemiLight);

  const dirLight = new THREE.DirectionalLight(0xffffff, 2.2);
  dirLight.position.set(12, 20, 10);
  engine.scene.add(dirLight);

  // Monde procédural & avatar
  const worldGroup = buildProceduralWorld();
  engine.scene.add(worldGroup);
  engine.memory.trackObject3D(worldGroup, 'sandbox:world');

  const avatar = createProceduralAvatar();
  engine.memory.trackObject3D(avatar, 'sandbox:player');

  const character = new BasicCharacterController({
    root: avatar,
    initialPosition: new THREE.Vector3(0, 0, 6),
    arenaHalfExtent: 38,
  });

  const cameraRig = new BasicCameraRig({
    mode: 'fps',
    target: avatar,
    eyeHeight: 1.65,
    thirdPersonDistance: 5.5,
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
    toggleKeyCode: 'F3',
    onNoclipChange: (enabled) => {
      cameraRig.setEnabled(!enabled);
      character.setEnabled(!enabled);
      setStatus(enabled ? 'Mode Noclip (Free-Cam) actif' : 'Mode Contrôleur actif');
    },
  });

  debugOverlay
    .addAction('VRAM Scope Test', 'Toggle Scoped Group (L)', toggleStressGroup)
    .addAction('VRAM Scope Test', 'Run 10x Load/Unload Cycle', runTenCycles)
    .addAction('Camera & Noclip', 'Toggle FPS / TPS (V)', () => {
      const nextMode = cameraRig.toggleMode();
      setStatus(`Caméra basculée en mode ${nextMode.toUpperCase()}`);
    });

  // Module léger de raccourci clavier `L` pour le stress-test VRAM même panneau F3 fermé
  engine
    .use(character)
    .use(cameraRig)
    .use(debugOverlay)
    .use({
      id: 'sandbox:shortcuts',
      priority: 50,
      onUpdate: (_dt, _alpha, ctx) => {
        if (ctx.input.isActionJustPressed('stressTest')) {
          toggleStressGroup();
        }
      },
    });

  await engine.start();
  setStatus(
    `Prêt (DPR verrouillé à ${engine.rendererManager.lockedPixelRatio}x) — F3 pour Debug/VRAM/Noclip`,
  );

  window.addEventListener('beforeunload', () => {
    engine.dispose();
  });
}

void bootstrap();
