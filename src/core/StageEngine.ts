import * as THREE from 'three';
import { EngineLoop } from './EngineLoop';
import { EventBus } from './EventBus';
import { InputManager } from './InputManager';
import { MemoryManager } from './MemoryManager';
import { RendererManager } from './RendererManager';
import type {
  IStageModule,
  ServiceToken,
  StageEngineContext,
} from './types';

export interface StageEngineOptions {
  readonly canvas: HTMLCanvasElement;
  readonly fov?: number;
  readonly near?: number;
  readonly far?: number;
  /** Plafond DPR verrouillé au boot (défaut : 1.5, garde-fou Safari iOS). */
  readonly maxPixelRatio?: number;
  readonly antialias?: boolean;
  readonly shadows?: boolean;
  /** Pas fixe en secondes (défaut : 1 / 60). */
  readonly fixedDt?: number;
  readonly maxFrameDt?: number;
  readonly maxSubSteps?: number;
  /** Zone DOM optionnelle pour le joystick tactile Nipple.js. */
  readonly touchZone?: HTMLElement | null;
  readonly pointerLockOnClick?: boolean;
  readonly enablePointerLook?: boolean;
}

/**
 * Orchestrateur minimaliste orienté services (`engine.use(module)`).
 * N'importe statiquement aucun module optionnel et n'utilise aucun registre
 * basé sur des chaînes de caractères pour garantir un tree-shaking à 0 Ko.
 */
export class StageEngine {
  public readonly scene: THREE.Scene;
  public readonly camera: THREE.PerspectiveCamera;
  public readonly events: EventBus;
  public readonly memory: MemoryManager;
  public readonly input: InputManager;
  public readonly rendererManager: RendererManager;
  public readonly loop: EngineLoop;

  private readonly services = new Map<symbol, unknown>();
  private readonly modules: IStageModule[] = [];
  private readonly initializedModules = new Set<IStageModule>();
  private readonly context: StageEngineContext;
  private started = false;
  private disposed = false;

  public constructor(options: StageEngineOptions) {
    this.scene = new THREE.Scene();

    const initialAspect =
      typeof window !== 'undefined' && window.innerHeight > 0
        ? window.innerWidth / window.innerHeight
        : 16 / 9;

    this.camera = new THREE.PerspectiveCamera(
      options.fov ?? 70,
      initialAspect,
      options.near ?? 0.1,
      options.far ?? 500,
    );

    this.events = new EventBus();
    this.memory = new MemoryManager(this.events);
    this.input = new InputManager({
      targetElement: options.canvas,
      touchZone: options.touchZone,
      pointerLockOnClick: options.pointerLockOnClick ?? true,
      enablePointerLook: options.enablePointerLook ?? true,
    });

    this.rendererManager = new RendererManager({
      canvas: options.canvas,
      camera: this.camera,
      events: this.events,
      maxPixelRatio: options.maxPixelRatio ?? 1.5,
      antialias: options.antialias ?? true,
      shadows: options.shadows ?? false,
      onResize: (width, height) => {
        for (let i = 0; i < this.modules.length; i++) {
          this.modules[i]?.onResize?.(width, height, this.context);
        }
      },
    });

    this.context = {
      scene: this.scene,
      renderer: this.rendererManager.renderer,
      camera: this.camera,
      events: this.events,
      memory: this.memory,
      input: this.input,
      registerService: <T>(token: ServiceToken<T>, instance: T): void => {
        this.services.set(token, instance);
      },
      getService: <T>(token: ServiceToken<T>): T | undefined => {
        return this.services.get(token) as T | undefined;
      },
    };

    this.loop = new EngineLoop(
      {
        onBeforeFrame: (dt) => {
          this.input.poll(dt);
        },
        onFixedUpdate: (fixedDt) => {
          for (let i = 0; i < this.modules.length; i++) {
            this.modules[i]?.onFixedUpdate?.(fixedDt, this.context);
          }
        },
        onUpdate: (dt, alpha) => {
          for (let i = 0; i < this.modules.length; i++) {
            this.modules[i]?.onUpdate?.(dt, alpha, this.context);
          }
        },
        onRender: () => {
          this.rendererManager.render(this.scene);
          this.input.endFrame();
        },
      },
      {
        fixedDt: options.fixedDt,
        maxFrameDt: options.maxFrameDt,
        maxSubSteps: options.maxSubSteps,
      },
    );
  }

  public get ctx(): StageEngineContext {
    return this.context;
  }

  public use(module: IStageModule): this {
    if (this.disposed) {
      throw new Error('Cannot register a module on a disposed StageEngine.');
    }
    if (this.modules.some((m) => m.id === module.id)) {
      throw new Error(`StageEngine module "${module.id}" is already registered.`);
    }

    this.modules.push(module);
    this.modules.sort((a, b) => (a.priority ?? 0) - (b.priority ?? 0));

    if (this.started) {
      this.initializedModules.add(module);
      void module.onInit?.(this.context);
    }

    return this;
  }

  public async start(): Promise<void> {
    if (this.disposed || this.started) return;
    this.started = true;

    const snapshot = [...this.modules];
    for (let i = 0; i < snapshot.length; i++) {
      const mod = snapshot[i];
      if (!mod || this.initializedModules.has(mod)) continue;
      this.initializedModules.add(mod);
      await mod.onInit?.(this.context);
    }

    this.events.emit('engine:ready');
    this.loop.start();
  }

  public stop(): void {
    this.loop.stop();
  }

  public dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.started = false;

    this.loop.stop();

    for (let i = this.modules.length - 1; i >= 0; i--) {
      this.modules[i]?.onDispose?.(this.context);
    }
    this.modules.length = 0;
    this.initializedModules.clear();

    this.input.dispose();
    this.memory.disposeAll();
    this.rendererManager.dispose();
    this.events.clear();
    this.services.clear();
  }
}
