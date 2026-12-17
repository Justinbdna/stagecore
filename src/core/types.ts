import type * as THREE from 'three';

/**
 * Carte d'événements du noyau StageCore.
 * Extensible côté application via TypeScript declaration merging :
 *
 * ```ts
 * declare module '@stagecore/engine/core' {
 *   interface StageEventMap {
 *     'pickup:collected': { score: number };
 *   }
 * }
 * ```
 */
export interface StageEventMap {
  'engine:ready': void;
  'engine:resize': { width: number; height: number; dpr: number };
  'engine:contextLost': void;
  'engine:contextRestored': void;
  'sector:changed': { previous: string | null; current: string };
  'hardware:tierChanged': { reason: 'cpu' | 'gpu-fill' | 'gpu-vertex'; level: number };
  'memory:purged': { geometries: number; textures: number; scope: string };
}

export interface ITypedEventBus<TEvents extends object = StageEventMap> {
  on<K extends keyof TEvents>(
    event: K,
    handler: (payload: TEvents[K]) => void,
  ): () => void;
  once<K extends keyof TEvents>(
    event: K,
    handler: (payload: TEvents[K]) => void,
  ): () => void;
  emit<K extends keyof TEvents>(
    event: K,
    ...args: TEvents[K] extends void ? [] : [payload: TEvents[K]]
  ): void;
  clear(): void;
}

export interface DisposableResource {
  dispose(): void;
}

export type TrackableResource =
  | THREE.BufferGeometry
  | THREE.Material
  | THREE.Texture
  | DisposableResource;

export interface MemoryCounts {
  readonly geometries: number;
  readonly materials: number;
  readonly textures: number;
  readonly disposables: number;
  readonly total: number;
  readonly scopes: number;
}

export interface IMemoryManager {
  track<T extends TrackableResource>(resource: T, scope?: string): T;
  trackObject3D(root: THREE.Object3D, scope?: string): void;
  releaseScope(scope: string): void;
  disposeAll(): void;
}

export interface IInputState {
  readonly moveX: number; // [-1..1] fusion clavier + Nipple.js + stick gauche gamepad
  readonly moveY: number; // [-1..1] (+1 avant, -1 arrière)
  readonly lookX: number; // delta ou vitesse de rotation horizontale (yaw)
  readonly lookY: number; // delta ou vitesse de rotation verticale (pitch)
  isActionPressed(action: string): boolean;
  isActionJustPressed(action: string): boolean;
}

export type ServiceToken<T> = symbol & { readonly __type?: T };

export function createServiceToken<T>(description: string): ServiceToken<T> {
  return Symbol(description) as ServiceToken<T>;
}

export interface StageEngineContext {
  readonly scene: THREE.Scene;
  readonly renderer: THREE.WebGLRenderer;
  readonly camera: THREE.PerspectiveCamera;
  readonly events: ITypedEventBus;
  readonly memory: IMemoryManager;
  readonly input: IInputState;
  registerService<T>(token: ServiceToken<T>, instance: T): void;
  getService<T>(token: ServiceToken<T>): T | undefined;
}

export interface IStageModule {
  readonly id: string;
  readonly priority?: number; // Ex: Input = 0, Physics = 10, Character = 20, Camera = 30
  onInit?(ctx: StageEngineContext): void | Promise<void>;
  onFixedUpdate?(fixedDt: number, ctx: StageEngineContext): void;
  onUpdate?(dt: number, alpha: number, ctx: StageEngineContext): void;
  onResize?(width: number, height: number, ctx: StageEngineContext): void;
  onDispose?(ctx: StageEngineContext): void;
}
