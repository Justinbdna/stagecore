import * as THREE from 'three';
import { describe, expect, it, vi } from 'vitest';
import { EngineLoop } from '../src/core/EngineLoop';
import { EventBus } from '../src/core/EventBus';
import { InputManager } from '../src/core/InputManager';
import { MemoryManager } from '../src/core/MemoryManager';
import { RendererManager } from '../src/core/RendererManager';
import type {
  IInputState,
  ServiceToken,
  StageEngineContext,
} from '../src/core/types';
import { BasicCameraRig } from '../src/modules/BasicCameraRig';
import { BasicCharacterController } from '../src/modules/BasicCharacterController';

describe('EventBus', () => {
  it('supports on, unsubscribe, once, safe mid-emit removal, and clear', () => {
    const bus = new EventBus();
    const received: string[] = [];

    const offResize = bus.on('engine:resize', ({ width, height }) => {
      received.push(`resize:${width}x${height}`);
    });
    bus.once('engine:ready', () => {
      received.push('ready-once');
    });

    bus.emit('engine:ready');
    bus.emit('engine:ready');
    bus.emit('engine:resize', { width: 1280, height: 720, dpr: 1.5 });

    offResize();
    bus.emit('engine:resize', { width: 800, height: 600, dpr: 1 });

    expect(received).toEqual(['ready-once', 'resize:1280x720']);
    expect(bus.listenerCount()).toBe(0);

    // Unsubscribe inside listener must not skip sibling listener
    const calls: string[] = [];
    let unsubA: () => void = () => {};
    unsubA = bus.on('sector:changed', () => {
      calls.push('A');
      unsubA();
    });
    bus.on('sector:changed', () => {
      calls.push('B');
    });

    bus.emit('sector:changed', { previous: null, current: 'hall' });
    expect(calls).toEqual(['A', 'B']);

    bus.clear();
    expect(bus.listenerCount()).toBe(0);
  });
});

describe('EngineLoop', () => {
  it('runs identical fixed steps over 1 second at 60 Hz and 120 Hz ProMotion', () => {
    const simulate = (hz: number) => {
      let fixedSteps = 0;
      let position = 0;
      const alphas: number[] = [];

      const loop = new EngineLoop(
        {
          onFixedUpdate: (fixedDt) => {
            fixedSteps++;
            position += 6 * fixedDt;
          },
          onUpdate: (_dt, alpha) => {
            alphas.push(alpha);
          },
          onRender: () => {},
        },
        { fixedDt: 1 / 60 },
      );

      for (let i = 0; i < hz; i++) {
        loop.tick(1 / hz);
      }
      return { fixedSteps, position, alphas };
    };

    const run60 = simulate(60);
    const run120 = simulate(120);

    expect(run60.fixedSteps).toBe(60);
    expect(run120.fixedSteps).toBe(60);
    expect(run60.position).toBeCloseTo(run120.position, 6);
    // À 120 Hz, les frames impaires produisent un alpha ~ 0.5 avant le prochain fixed step
    expect(run120.alphas[0]).toBeCloseTo(0.5, 5);
  });

  it('clamps huge frame spikes to prevent spiral of death', () => {
    let steps = 0;
    const loop = new EngineLoop(
      {
        onFixedUpdate: () => {
          steps++;
        },
        onUpdate: () => {},
        onRender: () => {},
      },
      { fixedDt: 1 / 60, maxFrameDt: 0.1, maxSubSteps: 4 },
    );

    const result = loop.tick(5.0);
    expect(result.steps).toBe(4);
    expect(steps).toBe(4);
    expect(result.alpha).toBeGreaterThanOrEqual(0);
    expect(result.alpha).toBeLessThanOrEqual(1);
  });
});

describe('MemoryManager', () => {
  it('returns tracked counts to 0 across 10 scoped load/unload cycles and zeroes offscreen 2D canvases', () => {
    const bus = new EventBus();
    const memory = new MemoryManager(bus);
    const purgeEvents: Array<{
      geometries: number;
      textures: number;
      scope: string;
    }> = [];

    bus.on('memory:purged', (payload) => {
      purgeEvents.push(payload);
    });

    for (let cycle = 0; cycle < 10; cycle++) {
      const group = new THREE.Group();
      const geomDisposes: Array<ReturnType<typeof vi.spyOn>> = [];
      const matDisposes: Array<ReturnType<typeof vi.spyOn>> = [];
      const texDisposes: Array<ReturnType<typeof vi.spyOn>> = [];
      const mockCanvases: Array<{ width: number; height: number }> = [];

      for (let i = 0; i < 4; i++) {
        const geom = new THREE.BoxGeometry(1, 1, 1);
        const mockCanvas = {
          width: 128,
          height: 128,
          getContext: () => ({}),
        };
        const tex = new THREE.Texture(mockCanvas as unknown as TexImageSource);
        const mat = new THREE.MeshStandardMaterial({ map: tex });

        geomDisposes.push(vi.spyOn(geom, 'dispose'));
        matDisposes.push(vi.spyOn(mat, 'dispose'));
        texDisposes.push(vi.spyOn(tex, 'dispose'));
        mockCanvases.push(mockCanvas);

        group.add(new THREE.Mesh(geom, mat));
      }

      memory.trackObject3D(group, 'stress:cycle');

      const loaded = memory.getCounts();
      expect(loaded.geometries).toBe(4);
      expect(loaded.materials).toBe(4);
      expect(loaded.textures).toBe(4);
      expect(loaded.scopes).toBe(1);

      memory.releaseScope('stress:cycle');

      for (const spy of geomDisposes) expect(spy).toHaveBeenCalledTimes(1);
      for (const spy of matDisposes) expect(spy).toHaveBeenCalledTimes(1);
      for (const spy of texDisposes) expect(spy).toHaveBeenCalledTimes(1);
      for (const canvas of mockCanvases) {
        expect(canvas.width).toBe(0);
        expect(canvas.height).toBe(0);
      }

      const after = memory.getCounts();
      expect(after.geometries).toBe(0);
      expect(after.materials).toBe(0);
      expect(after.textures).toBe(0);
      expect(after.total).toBe(0);
      expect(after.scopes).toBe(0);
    }

    expect(purgeEvents).toHaveLength(10);
    expect(purgeEvents[9]).toEqual({
      geometries: 4,
      textures: 4,
      scope: 'stress:cycle',
    });
  });

  it('preserves resources shared across scopes until the last referencing scope is released', () => {
    const memory = new MemoryManager();
    const sharedGeom = new THREE.BoxGeometry(1, 1, 1);
    const disposeSpy = vi.spyOn(sharedGeom, 'dispose');

    memory.track(sharedGeom, 'scope:a');
    memory.track(sharedGeom, 'scope:b');

    memory.releaseScope('scope:a');
    expect(disposeSpy).not.toHaveBeenCalled();
    expect(memory.getCounts().geometries).toBe(1);

    memory.releaseScope('scope:b');
    expect(disposeSpy).toHaveBeenCalledTimes(1);
    expect(memory.getCounts().total).toBe(0);
  });
});

describe('BasicCharacterController (planar X/Z projection)', () => {
  it('never flies upward when moving forward while looking straight up at +80 degrees', () => {
    const scene = new THREE.Scene();
    const camera = new THREE.PerspectiveCamera(70, 16 / 9, 0.1, 100);
    const events = new EventBus();
    const memory = new MemoryManager(events);
    const services = new Map<symbol, unknown>();

    const input: IInputState = {
      moveX: 0,
      moveY: 1, // Avancer plein gaz
      lookX: 0,
      lookY: 0,
      isActionPressed: () => false,
      isActionJustPressed: () => false,
    };

    const ctx: StageEngineContext = {
      scene,
      renderer: {} as THREE.WebGLRenderer,
      camera,
      events,
      memory,
      input,
      registerService: <T>(token: ServiceToken<T>, instance: T) => {
        services.set(token, instance);
      },
      getService: <T>(token: ServiceToken<T>) =>
        services.get(token) as T | undefined,
    };

    const controller = new BasicCharacterController({
      initialPosition: new THREE.Vector3(0, 0, 0),
      moveSpeed: 6,
    });
    const rig = new BasicCameraRig({
      mode: 'fps',
      target: controller.root,
      initialYaw: 0,
      initialPitch: THREE.MathUtils.degToRad(80), // Regard vers le plafond
    });

    controller.onInit(ctx);
    rig.onInit(ctx);

    for (let i = 0; i < 60; i++) {
      controller.onFixedUpdate(1 / 60, ctx);
    }
    controller.onUpdate(1 / 60, 1, ctx);

    const pos = controller.getPosition();
    expect(pos.y).toBe(0);
    expect(pos.z).toBeCloseTo(-6, 5);
    expect(pos.x).toBeCloseTo(0, 5);
  });
});

describe('RendererManager (webglcontextlost / webglcontextrestored)', () => {
  it('suspends rendering on context lost, restores cleanly without resizing, and detaches listeners on dispose', () => {
    const listeners = new Map<string, Set<EventListener>>();
    const addEventListener = vi.fn((type: string, listener: EventListener) => {
      let set = listeners.get(type);
      if (!set) {
        set = new Set<EventListener>();
        listeners.set(type, set);
      }
      set.add(listener);
    });
    const removeEventListener = vi.fn((type: string, listener: EventListener) => {
      listeners.get(type)?.delete(listener);
    });
    const dispatch = (type: string, event: Event) => {
      for (const listener of listeners.get(type) ?? []) {
        listener(event);
      }
    };

    const canvas = {
      addEventListener,
      removeEventListener,
    } as unknown as HTMLCanvasElement;

    const mockRenderer = {
      outputColorSpace: '',
      shadowMap: { enabled: false },
      setPixelRatio: vi.fn(),
      setSize: vi.fn(),
      render: vi.fn(),
      dispose: vi.fn(),
    };

    const events = new EventBus();
    const receivedEvents: string[] = [];
    events.on('engine:contextLost', () => receivedEvents.push('lost'));
    events.on('engine:contextRestored', () => receivedEvents.push('restored'));

    const scene = new THREE.Scene();
    const camera = new THREE.PerspectiveCamera(70, 16 / 9, 0.1, 100);
    const manager = new RendererManager({
      canvas,
      camera,
      events,
      rendererFactory: () => mockRenderer as unknown as THREE.WebGLRenderer,
    });

    expect(manager.isContextLost).toBe(false);
    expect(listeners.get('webglcontextlost')?.size).toBe(1);
    expect(listeners.get('webglcontextrestored')?.size).toBe(1);

    manager.render(scene);
    expect(mockRenderer.render).toHaveBeenCalledTimes(1);

    const preventDefault = vi.fn();
    dispatch('webglcontextlost', {
      type: 'webglcontextlost',
      preventDefault,
    } as unknown as Event);

    expect(preventDefault).toHaveBeenCalledTimes(1);
    expect(manager.isContextLost).toBe(true);
    expect(receivedEvents).toEqual(['lost']);

    manager.render(scene);
    expect(mockRenderer.render).toHaveBeenCalledTimes(1);

    dispatch('webglcontextrestored', {
      type: 'webglcontextrestored',
    } as unknown as Event);

    expect(manager.isContextLost).toBe(false);
    expect(receivedEvents).toEqual(['lost', 'restored']);
    expect(mockRenderer.setPixelRatio).toHaveBeenCalledTimes(1);
    expect(mockRenderer.setSize).toHaveBeenCalledTimes(1);

    manager.render(scene);
    expect(mockRenderer.render).toHaveBeenCalledTimes(2);

    manager.dispose();
    expect(removeEventListener).toHaveBeenCalledWith(
      'webglcontextlost',
      expect.any(Function),
    );
    expect(removeEventListener).toHaveBeenCalledWith(
      'webglcontextrestored',
      expect.any(Function),
    );
    expect(listeners.get('webglcontextlost')?.size).toBe(0);
    expect(listeners.get('webglcontextrestored')?.size).toBe(0);
    expect(mockRenderer.dispose).toHaveBeenCalledTimes(1);
  });
});

function createListenerRegistry() {
  const listeners = new Map<string, Set<EventListener>>();
  return {
    addEventListener: vi.fn((type: string, listener: EventListener) => {
      let bucket = listeners.get(type);
      if (!bucket) {
        bucket = new Set<EventListener>();
        listeners.set(type, bucket);
      }
      bucket.add(listener);
    }),
    removeEventListener: vi.fn((type: string, listener: EventListener) => {
      listeners.get(type)?.delete(listener);
    }),
    dispatch(type: string, eventInit: Record<string, unknown>) {
      const evt = { type, ...eventInit } as unknown as Event;
      for (const listener of listeners.get(type) ?? []) {
        listener(evt);
      }
    },
    count(type: string): number {
      return listeners.get(type)?.size ?? 0;
    },
    totalCount(): number {
      let total = 0;
      for (const bucket of listeners.values()) {
        total += bucket.size;
      }
      return total;
    },
  };
}

describe('InputManager (enablePointerLook)', () => {
  it("n'attache aucun écouteur pointer/mousemove et garde lookX/lookY à 0 quand enablePointerLook est false", () => {
    const mockWindow = createListenerRegistry();
    const mockDocument = {
      ...createListenerRegistry(),
      pointerLockElement: null as unknown,
      hidden: false,
      exitPointerLock: vi.fn(),
    };
    const mockTarget = {
      ...createListenerRegistry(),
      requestPointerLock: vi.fn(),
    };

    vi.stubGlobal('window', mockWindow);
    vi.stubGlobal('document', mockDocument);

    try {
      const input = new InputManager({
        targetElement: mockTarget as unknown as HTMLElement,
        enablePointerLook: false,
        pointerLockOnClick: true,
      });

      expect(mockTarget.count('pointerdown')).toBe(0);
      expect(mockDocument.count('mousemove')).toBe(0);
      expect(mockWindow.count('pointermove')).toBe(0);
      expect(mockWindow.count('pointerup')).toBe(0);
      expect(mockWindow.count('pointercancel')).toBe(0);
      expect(mockWindow.count('keydown')).toBe(1);

      input.requestPointerLock();
      expect(mockTarget.requestPointerLock).not.toHaveBeenCalled();

      mockTarget.dispatch('pointerdown', {
        pointerId: 1,
        pointerType: 'mouse',
        button: 0,
        clientX: 100,
        clientY: 100,
      });
      mockWindow.dispatch('pointermove', {
        pointerId: 1,
        pointerType: 'mouse',
        clientX: 220,
        clientY: 160,
      });
      mockDocument.dispatch('mousemove', {
        movementX: 50,
        movementY: 30,
      });

      input.poll(1 / 60);
      expect(input.lookX).toBe(0);
      expect(input.lookY).toBe(0);
      input.endFrame();

      mockWindow.dispatch('keydown', {
        code: 'KeyW',
        ctrlKey: false,
        metaKey: false,
        altKey: false,
        target: null,
      });
      input.poll(1 / 60);
      expect(input.moveY).toBe(1);

      input.dispose();
      expect(mockTarget.totalCount()).toBe(0);
      expect(mockWindow.totalCount()).toBe(0);
      expect(mockDocument.totalCount()).toBe(0);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('conserve le drag-to-look par défaut lorsque enablePointerLook est omis', () => {
    const mockWindow = createListenerRegistry();
    const mockDocument = {
      ...createListenerRegistry(),
      pointerLockElement: null as unknown,
      hidden: false,
      exitPointerLock: vi.fn(),
    };
    const mockTarget = {
      ...createListenerRegistry(),
      requestPointerLock: vi.fn(),
    };

    vi.stubGlobal('window', mockWindow);
    vi.stubGlobal('document', mockDocument);

    try {
      const input = new InputManager({
        targetElement: mockTarget as unknown as HTMLElement,
        pointerLockOnClick: false,
      });

      expect(mockTarget.count('pointerdown')).toBe(1);
      expect(mockDocument.count('mousemove')).toBe(1);
      expect(mockWindow.count('pointermove')).toBe(1);

      mockTarget.dispatch('pointerdown', {
        pointerId: 2,
        pointerType: 'mouse',
        button: 0,
        clientX: 100,
        clientY: 100,
      });
      mockWindow.dispatch('pointermove', {
        pointerId: 2,
        pointerType: 'mouse',
        clientX: 150,
        clientY: 120,
      });

      input.poll(1 / 60);
      expect(input.lookX).toBeGreaterThan(0);
      expect(input.lookY).toBeGreaterThan(0);

      input.dispose();
      expect(mockTarget.totalCount()).toBe(0);
      expect(mockWindow.totalCount()).toBe(0);
      expect(mockDocument.totalCount()).toBe(0);
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
