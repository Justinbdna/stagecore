import * as THREE from 'three';
import { describe, expect, it, vi } from 'vitest';
import { EventBus } from '../src/core/EventBus';
import { MemoryManager } from '../src/core/MemoryManager';
import type { IInputState, ServiceToken, StageEngineContext } from '../src/core/types';
import {
  DynamicInstancePool,
  ORBITAL_CAMERA_RIG_TOKEN,
  OrbitalCameraRig,
  POINTER_GESTURE_TOKEN,
  PointerGestureController,
} from '../src/modules/map';

function createMockElement(width = 800, height = 600) {
  const listeners = new Map<string, Set<EventListener>>();
  const element = {
    style: { touchAction: '' },
    clientWidth: width,
    clientHeight: height,
    getBoundingClientRect: () => ({
      left: 0,
      top: 0,
      width,
      height,
      right: width,
      bottom: height,
      x: 0,
      y: 0,
      toJSON: () => ({}),
    }),
    setPointerCapture: vi.fn(),
    releasePointerCapture: vi.fn(),
    addEventListener: vi.fn((type: string, fn: EventListener) => {
      let bucket = listeners.get(type);
      if (!bucket) {
        bucket = new Set();
        listeners.set(type, bucket);
      }
      bucket.add(fn);
    }),
    removeEventListener: vi.fn((type: string, fn: EventListener) => {
      listeners.get(type)?.delete(fn);
    }),
    dispatch(type: string, eventInit: Record<string, unknown>) {
      const evt = {
        type,
        preventDefault: vi.fn(),
        ...eventInit,
      };
      const bucket = listeners.get(type);
      if (bucket) {
        for (const fn of bucket) {
          fn(evt as unknown as Event);
        }
      }
      return evt;
    },
    listenerCount(type: string): number {
      return listeners.get(type)?.size ?? 0;
    },
    totalListenerCount(): number {
      let total = 0;
      for (const bucket of listeners.values()) {
        total += bucket.size;
      }
      return total;
    },
  };

  return element;
}

function createMockStageContext(
  domElement?: HTMLElement,
  camera = new THREE.PerspectiveCamera(50, 800 / 600, 0.1, 500),
) {
  const events = new EventBus();
  const memory = new MemoryManager(events);
  const services = new Map<symbol, unknown>();
  const scene = new THREE.Scene();

  const input: IInputState = {
    moveX: 0,
    moveY: 0,
    lookX: 0,
    lookY: 0,
    isActionPressed: () => false,
    isActionJustPressed: () => false,
  };

  const ctx: StageEngineContext = {
    scene,
    renderer: { domElement } as unknown as THREE.WebGLRenderer,
    camera,
    events,
    memory,
    input,
    registerService<T>(token: ServiceToken<T>, instance: T) {
      services.set(token, instance);
    },
    getService<T>(token: ServiceToken<T>): T | undefined {
      return services.get(token) as T | undefined;
    },
  };

  return { ctx, events, memory, camera, services };
}

describe('OrbitalCameraRig', () => {
  it('clamp distance, pitch et bounds sur zoomByFactor, zoomByDelta, orbitBy et panWorld/focusOn', () => {
    const rig = new OrbitalCameraRig({
      initialDistance: 25,
      minDistance: 10,
      maxDistance: 50,
      initialPitchDeg: 45,
      minPitchDeg: 20,
      maxPitchDeg: 75,
      bounds: { minX: -15, maxX: 15, minZ: -10, maxZ: 20 },
      damping: 0,
    });
    const camera = new THREE.PerspectiveCamera(50, 1.5, 0.1, 500);

    rig.zoomByFactor(0.1);
    rig.applyTransform(camera, 1 / 60);
    expect(rig.getDistance()).toBe(10);

    rig.zoomByDelta(200);
    rig.applyTransform(camera, 1 / 60);
    expect(rig.getDistance()).toBe(50);

    rig.orbitBy(0, -10);
    rig.applyTransform(camera, 1 / 60);
    expect(rig.getPitch()).toBeCloseTo(THREE.MathUtils.degToRad(20), 6);

    rig.orbitBy(0, 10);
    rig.applyTransform(camera, 1 / 60);
    expect(rig.getPitch()).toBeCloseTo(THREE.MathUtils.degToRad(75), 6);

    rig.panWorld(100, -100);
    const clampedAfterPan = rig.getDesiredTarget();
    expect(clampedAfterPan.x).toBe(15);
    expect(clampedAfterPan.z).toBe(-10);

    rig.focusOn(-999, 999, 3, true);
    const instantTarget = rig.getTarget();
    expect(instantTarget.x).toBe(-15);
    expect(instantTarget.y).toBe(3);
    expect(instantTarget.z).toBe(20);
  });

  it('panByScreenDelta projette dans le plan X/Z aligné sur le yaw et proportionnel à la distance', () => {
    const camClose = new THREE.PerspectiveCamera(50, 16 / 9, 0.1, 500);
    const camFar = new THREE.PerspectiveCamera(50, 16 / 9, 0.1, 500);

    const rigClose = new OrbitalCameraRig({
      initialYaw: 0,
      initialDistance: 20,
      damping: 0,
    });
    const rigFar = new OrbitalCameraRig({
      initialYaw: 0,
      initialDistance: 40,
      damping: 0,
    });

    rigClose.applyTransform(camClose, 1 / 60);
    rigFar.applyTransform(camFar, 1 / 60);

    rigClose.panByScreenDelta(100, -50, 600);
    rigFar.panByScreenDelta(100, -50, 600);

    const tClose = rigClose.getDesiredTarget();
    const tFar = rigFar.getDesiredTarget();

    // À yaw = 0, glisser à droite (dx > 0) déplace la cible vers -X,
    // glisser vers le haut (dy < 0) déplace la cible vers +Z.
    expect(tClose.x).toBeLessThan(0);
    expect(tClose.z).toBeGreaterThan(0);
    expect(tFar.x).toBeCloseTo(tClose.x * 2, 5);
    expect(tFar.z).toBeCloseTo(tClose.z * 2, 5);

    // Aligné sur yaw = PI/2 (caméra sur +X regardant -X) :
    // glisser à droite déplace la cible vers +Z.
    const rigRotated = new OrbitalCameraRig({
      initialYaw: Math.PI / 2,
      initialDistance: 20,
      damping: 0,
    });
    rigRotated.applyTransform(camClose, 1 / 60);
    rigRotated.panByScreenDelta(100, 0, 600);
    const tRot = rigRotated.getDesiredTarget();
    expect(Math.abs(tRot.x)).toBeLessThan(1e-6);
    expect(tRot.z).toBeGreaterThan(0);
  });

  it('converge de manière identique à 60 Hz et 120 Hz sur applyTransform', () => {
    const rig60 = new OrbitalCameraRig({
      initialDistance: 30,
      initialYaw: 0.3,
      initialPitchDeg: 45,
      damping: 10,
    });
    const rig120 = new OrbitalCameraRig({
      initialDistance: 30,
      initialYaw: 0.3,
      initialPitchDeg: 45,
      damping: 10,
    });

    const cam60 = new THREE.PerspectiveCamera(50, 1.6, 0.1, 500);
    const cam120 = new THREE.PerspectiveCamera(50, 1.6, 0.1, 500);

    rig60.focusOn(12, -8, 1);
    rig60.orbitBy(0.6, THREE.MathUtils.degToRad(15));
    rig60.zoomByFactor(0.6);

    rig120.focusOn(12, -8, 1);
    rig120.orbitBy(0.6, THREE.MathUtils.degToRad(15));
    rig120.zoomByFactor(0.6);

    for (let i = 0; i < 30; i++) {
      rig60.applyTransform(cam60, 1 / 60);
    }
    for (let i = 0; i < 60; i++) {
      rig120.applyTransform(cam120, 1 / 120);
    }

    expect(rig60.getDistance()).toBeCloseTo(rig120.getDistance(), 5);
    expect(rig60.getYaw()).toBeCloseTo(rig120.getYaw(), 5);
    expect(rig60.getPitch()).toBeCloseTo(rig120.getPitch(), 5);
    expect(rig60.getTarget().distanceTo(rig120.getTarget())).toBeLessThan(1e-5);
    expect(cam60.position.distanceTo(cam120.position)).toBeLessThan(1e-4);
  });
});

describe('PointerGestureController', () => {
  it("passe en CameraPinchZoom si un 2e doigt arrive dans multiTouchGraceMs et n'émet jamais gesture:toolStart", () => {
    const dom = createMockElement(800, 600);
    const { ctx, events } = createMockStageContext(
      dom as unknown as HTMLElement,
    );

    const controller = new PointerGestureController({
      multiTouchGraceMs: 50,
      dragThresholdPx: 6,
    });
    const rig = new OrbitalCameraRig({ damping: 0 });
    controller.onInit(ctx);
    rig.onInit(ctx);

    expect(ctx.getService(POINTER_GESTURE_TOKEN)).toBe(controller);
    expect(ctx.getService(ORBITAL_CAMERA_RIG_TOKEN)).toBe(rig);
    expect(dom.style.touchAction).toBe('none');

    const log: string[] = [];
    events.on('gesture:toolStart', () => log.push('toolStart'));
    events.on('gesture:toolMove', () => log.push('toolMove'));
    events.on('gesture:toolEnd', () => log.push('toolEnd'));
    events.on('gesture:pan', () => log.push('pan'));
    events.on('gesture:zoom', () => log.push('zoom'));

    // Doigt 1 posé à t=1000, léger mouvement à t=1020 (< 50 ms)
    dom.dispatch('pointerdown', {
      pointerId: 1,
      pointerType: 'touch',
      button: 0,
      clientX: 300,
      clientY: 300,
      timeStamp: 1000,
    });
    dom.dispatch('pointermove', {
      pointerId: 1,
      pointerType: 'touch',
      clientX: 315,
      clientY: 300,
      timeStamp: 1020,
    });
    expect(controller.getState()).toBe('Pending');

    // Doigt 2 posé à t=1030 -> CameraPinchZoom immédiat
    dom.dispatch('pointerdown', {
      pointerId: 2,
      pointerType: 'touch',
      button: 0,
      clientX: 500,
      clientY: 300,
      timeStamp: 1030,
    });
    expect(controller.getState()).toBe('CameraPinchZoom');
    expect(controller.getActivePointerCount()).toBe(2);

    // Écartement des 2 doigts + glissement du centroïde
    dom.dispatch('pointermove', {
      pointerId: 1,
      pointerType: 'touch',
      clientX: 290,
      clientY: 320,
      timeStamp: 1045,
    });
    dom.dispatch('pointermove', {
      pointerId: 2,
      pointerType: 'touch',
      clientX: 560,
      clientY: 320,
      timeStamp: 1046,
    });

    expect(log).not.toContain('toolStart');
    expect(log).toContain('pan');
    expect(log).toContain('zoom');

    // Relâchement des deux doigts -> Idle sans outil déclenché
    dom.dispatch('pointerup', {
      pointerId: 1,
      pointerType: 'touch',
      clientX: 290,
      clientY: 320,
      timeStamp: 1080,
    });
    expect(controller.getState()).toBe('CameraPan');
    dom.dispatch('pointerup', {
      pointerId: 2,
      pointerType: 'touch',
      clientX: 560,
      clientY: 320,
      timeStamp: 1090,
    });
    expect(controller.getState()).toBe('Idle');
    expect(log).not.toContain('toolStart');

    controller.onDispose();
  });

  it('verrouille ToolAction à 1 doigt après multiTouchGraceMs + dragThresholdPx', () => {
    const dom = createMockElement(800, 600);
    const { ctx, events } = createMockStageContext(
      dom as unknown as HTMLElement,
    );

    const controller = new PointerGestureController({
      multiTouchGraceMs: 50,
      dragThresholdPx: 6,
    });
    controller.onInit(ctx);

    const sequence: string[] = [];
    events.on('gesture:toolStart', () => sequence.push('toolStart'));
    events.on('gesture:toolMove', () => sequence.push('toolMove'));
    events.on('gesture:toolEnd', () => sequence.push('toolEnd'));

    dom.dispatch('pointerdown', {
      pointerId: 10,
      pointerType: 'touch',
      button: 0,
      clientX: 400,
      clientY: 300,
      timeStamp: 2000,
    });
    // Avant la fin de la grâce (2025 < 2050) -> reste Pending
    dom.dispatch('pointermove', {
      pointerId: 10,
      pointerType: 'touch',
      clientX: 420,
      clientY: 300,
      timeStamp: 2025,
    });
    expect(controller.getState()).toBe('Pending');
    expect(sequence).toEqual([]);

    // Après 2070 (>= 50 ms et distance >= 6 px) -> ToolAction
    dom.dispatch('pointermove', {
      pointerId: 10,
      pointerType: 'touch',
      clientX: 430,
      clientY: 300,
      timeStamp: 2070,
    });
    expect(controller.getState()).toBe('ToolAction');

    dom.dispatch('pointerup', {
      pointerId: 10,
      pointerType: 'touch',
      clientX: 435,
      clientY: 300,
      timeStamp: 2090,
    });
    expect(controller.getState()).toBe('Idle');
    expect(sequence).toEqual(['toolStart', 'toolMove', 'toolEnd']);

    controller.onDispose();
  });

  it("en primaryMode: 'pan', 1 doigt déplace la caméra sans déclencher ToolAction", () => {
    const dom = createMockElement(800, 600);
    const { ctx, events } = createMockStageContext(
      dom as unknown as HTMLElement,
    );

    const controller = new PointerGestureController({
      primaryMode: 'pan',
      multiTouchGraceMs: 40,
      dragThresholdPx: 5,
    });
    const rig = new OrbitalCameraRig({ initialYaw: 0, damping: 0 });
    controller.onInit(ctx);
    rig.onInit(ctx);

    let toolEvents = 0;
    let panEvents = 0;
    events.on('gesture:toolStart', () => {
      toolEvents++;
    });
    events.on('gesture:pan', () => {
      panEvents++;
    });

    dom.dispatch('pointerdown', {
      pointerId: 1,
      pointerType: 'touch',
      button: 0,
      clientX: 400,
      clientY: 300,
      timeStamp: 100,
    });
    dom.dispatch('pointermove', {
      pointerId: 1,
      pointerType: 'touch',
      clientX: 440,
      clientY: 300,
      timeStamp: 160,
    });
    dom.dispatch('pointerup', {
      pointerId: 1,
      pointerType: 'touch',
      clientX: 440,
      clientY: 300,
      timeStamp: 180,
    });

    expect(toolEvents).toBe(0);
    expect(panEvents).toBeGreaterThanOrEqual(1);
    expect(rig.getDesiredTarget().x).not.toBe(0);

    controller.onDispose();
  });

  it('gère le bouton droit souris (CameraOrbit) et la molette (preventDefault + gesture:zoom)', () => {
    const dom = createMockElement(800, 600);
    const { ctx, events } = createMockStageContext(
      dom as unknown as HTMLElement,
    );

    const controller = new PointerGestureController();
    const rig = new OrbitalCameraRig({ initialDistance: 30, damping: 0 });
    controller.onInit(ctx);
    rig.onInit(ctx);

    let orbitCount = 0;
    let zoomFactor = 1;
    events.on('gesture:orbit', () => {
      orbitCount++;
    });
    events.on('gesture:zoom', ({ scaleFactor }) => {
      zoomFactor = scaleFactor;
    });

    dom.dispatch('pointerdown', {
      pointerId: 1,
      pointerType: 'mouse',
      button: 2,
      clientX: 200,
      clientY: 200,
      timeStamp: 10,
    });
    expect(controller.getState()).toBe('CameraOrbit');

    dom.dispatch('pointermove', {
      pointerId: 1,
      pointerType: 'mouse',
      clientX: 250,
      clientY: 210,
      timeStamp: 20,
    });
    expect(orbitCount).toBe(1);

    dom.dispatch('pointerup', {
      pointerId: 1,
      pointerType: 'mouse',
      button: 2,
      clientX: 250,
      clientY: 210,
      timeStamp: 30,
    });
    expect(controller.getState()).toBe('Idle');

    const wheelEvt = dom.dispatch('wheel', { deltaY: -120 });
    expect(wheelEvt.preventDefault).toHaveBeenCalledTimes(1);
    expect(zoomFactor).toBeLessThan(1);
    expect(rig.getDesiredDistance()).toBeLessThan(30);

    controller.onDispose();
  });

  it('raycastHorizontalPlane retourne le point monde exact au centre écran (ndc = 0, 0)', () => {
    const camera = new THREE.PerspectiveCamera(50, 16 / 9, 0.1, 500);
    const rig = new OrbitalCameraRig({
      initialTarget: new THREE.Vector3(4, 0, -3),
      initialDistance: 25,
      initialYaw: Math.PI / 6,
      initialPitchDeg: 45,
      damping: 0,
    });
    rig.applyTransform(camera, 0);

    const controller = new PointerGestureController();
    const hitPoint = new THREE.Vector3();
    const hit = controller.raycastHorizontalPlane(camera, 0, hitPoint);

    expect(hit).toBe(true);
    expect(hitPoint.x).toBeCloseTo(4, 4);
    expect(hitPoint.y).toBeCloseTo(0, 4);
    expect(hitPoint.z).toBeCloseTo(-3, 4);
  });

  it('setEnabled(false) ignore pointerdown/wheel et clôture proprement un ToolAction en cours', () => {
    const dom = createMockElement(800, 600);
    const { ctx, events } = createMockStageContext(
      dom as unknown as HTMLElement,
    );

    const controller = new PointerGestureController({
      multiTouchGraceMs: 0,
      dragThresholdPx: 5,
    });
    controller.onInit(ctx);

    const log: string[] = [];
    events.on('gesture:toolStart', () => log.push('toolStart'));
    events.on('gesture:toolMove', () => log.push('toolMove'));
    events.on('gesture:toolEnd', () => log.push('toolEnd'));
    events.on('gesture:zoom', () => log.push('zoom'));

    expect(controller.isEnabled()).toBe(true);

    // Démarre un ToolAction
    dom.dispatch('pointerdown', {
      pointerId: 1,
      pointerType: 'mouse',
      button: 0,
      clientX: 200,
      clientY: 200,
      timeStamp: 100,
    });
    dom.dispatch('pointermove', {
      pointerId: 1,
      pointerType: 'mouse',
      clientX: 220,
      clientY: 200,
      timeStamp: 120,
    });
    expect(controller.getState()).toBe('ToolAction');
    expect(log).toEqual(['toolStart', 'toolMove']);

    // Désactivation -> clôture avec toolEnd et retour en Idle
    controller.setEnabled(false);
    expect(controller.isEnabled()).toBe(false);
    expect(controller.getState()).toBe('Idle');
    expect(controller.getActivePointerCount()).toBe(0);
    expect(log).toEqual(['toolStart', 'toolMove', 'toolEnd']);

    // Nouveaux événements ignorés tant que désactivé
    dom.dispatch('pointerdown', {
      pointerId: 2,
      pointerType: 'mouse',
      button: 0,
      clientX: 300,
      clientY: 300,
      timeStamp: 200,
    });
    const wheelEvt = dom.dispatch('wheel', { deltaY: -120 });
    expect(controller.getState()).toBe('Idle');
    expect(wheelEvt.preventDefault).not.toHaveBeenCalled();
    expect(log).toEqual(['toolStart', 'toolMove', 'toolEnd']);

    // Réactivation
    controller.setEnabled(true);
    expect(controller.isEnabled()).toBe(true);
    controller.onDispose();
  });

  it('onDispose() retire tous les écouteurs DOM attachés', () => {
    const dom = createMockElement(800, 600);
    const { ctx } = createMockStageContext(dom as unknown as HTMLElement);

    const controller = new PointerGestureController();
    controller.onInit(ctx);
    expect(dom.totalListenerCount()).toBeGreaterThan(0);

    controller.onDispose();
    expect(dom.totalListenerCount()).toBe(0);
    expect(controller.getState()).toBe('Idle');
    expect(controller.getActivePointerCount()).toBe(0);
  });
});

describe('DynamicInstancePool', () => {
  it('alloue, libère et réutilise les slots via free-list et retourne -1 si saturé', () => {
    const geometry = new THREE.BoxGeometry(1, 1, 1);
    const material = new THREE.MeshBasicMaterial();
    const pool = new DynamicInstancePool({
      geometry,
      material,
      capacity: 3,
      useColors: true,
      name: 'Villagers',
    });

    const s0 = pool.allocate();
    const s1 = pool.allocate();
    const s2 = pool.allocate();
    expect([s0, s1, s2]).toEqual([0, 1, 2]);
    expect(pool.activeCount).toBe(3);
    expect(pool.allocate()).toBe(-1);

    expect(pool.release(s1)).toBe(true);
    expect(pool.release(s1)).toBe(false);
    expect(pool.isAllocated(s1)).toBe(false);
    expect(pool.activeCount).toBe(2);

    // Réutilisation du slot libéré
    const reused = pool.allocate();
    expect(reused).toBe(s1);
    expect(pool.isAllocated(reused)).toBe(true);
    expect(pool.activeCount).toBe(3);

    pool.dispose();
  });

  it('commit() ne marque needsUpdate que lorsque sale', () => {
    const geometry = new THREE.BoxGeometry(1, 1, 1);
    const material = new THREE.MeshBasicMaterial();
    const pool = new DynamicInstancePool({
      geometry,
      material,
      capacity: 4,
      useColors: true,
    });

    const initialMatrixVersion = pool.mesh.instanceMatrix.version;
    const initialColorVersion = pool.mesh.instanceColor!.version;

    // Aucun slot modifié -> aucun upload GPU
    expect(pool.commit()).toBe(false);
    expect(pool.mesh.instanceMatrix.version).toBe(initialMatrixVersion);
    expect(pool.mesh.instanceColor!.version).toBe(initialColorVersion);

    // Transformation d'un slot -> upload matrice uniquement
    const slot = pool.allocate();
    pool.setTransform(slot, 5, 1, -2, Math.PI / 2, 1.5);
    expect(pool.commit()).toBe(true);
    expect(pool.mesh.instanceMatrix.version).toBe(initialMatrixVersion + 1);
    expect(pool.mesh.instanceColor!.version).toBe(initialColorVersion);

    // Appel immédiat sans modification -> false
    expect(pool.commit()).toBe(false);
    expect(pool.mesh.instanceMatrix.version).toBe(initialMatrixVersion + 1);

    // Couleur modifiée -> upload couleur uniquement
    pool.setColor(slot, new THREE.Color(0xff4400));
    expect(pool.commit()).toBe(true);
    expect(pool.mesh.instanceMatrix.version).toBe(initialMatrixVersion + 1);
    expect(pool.mesh.instanceColor!.version).toBe(initialColorVersion + 1);

    // Libération -> matrice masquée -> upload matrice
    pool.release(slot);
    expect(pool.commit()).toBe(true);
    expect(pool.mesh.instanceMatrix.version).toBe(initialMatrixVersion + 2);

    pool.dispose();
  });

  it('trackInMemory et dispose() libèrent proprement les ressources', () => {
    const geometry = new THREE.BoxGeometry(1, 1, 1);
    const material = new THREE.MeshBasicMaterial();
    const geomDisposeSpy = vi.spyOn(geometry, 'dispose');
    const matDisposeSpy = vi.spyOn(material, 'dispose');

    const memory = new MemoryManager();
    const pool = new DynamicInstancePool({
      geometry,
      material,
      capacity: 2,
    });
    const meshDisposeSpy = vi.spyOn(pool.mesh, 'dispose');

    pool.trackInMemory(memory, 'map:units');
    expect(memory.hasScope('map:units')).toBe(true);

    pool.dispose();
    expect(geomDisposeSpy).toHaveBeenCalledTimes(1);
    expect(matDisposeSpy).toHaveBeenCalledTimes(1);
    expect(meshDisposeSpy).toHaveBeenCalledTimes(1);

    memory.releaseScope('map:units');
  });
});
