import * as THREE from 'three';
import {
  createServiceToken,
  type IStageModule,
  type StageEngineContext,
} from '../../core/types';
import type { ParsedWorldGraph } from '../../world/types';

/**
 * État étendu incluant l'état non-standard Safari iOS / WebKit `"interrupted"`
 * (WebKit Bug #231105).
 */
export type ExtendedAudioContextState = AudioContextState | 'interrupted';

export interface AudioParamLike {
  value: number;
  setValueAtTime?(value: number, startTime: number): AudioParamLike;
  linearRampToValueAtTime?(value: number, endTime: number): AudioParamLike;
}

export interface AudioListenerLike {
  positionX?: AudioParamLike;
  positionY?: AudioParamLike;
  positionZ?: AudioParamLike;
  forwardX?: AudioParamLike;
  forwardY?: AudioParamLike;
  forwardZ?: AudioParamLike;
  upX?: AudioParamLike;
  upY?: AudioParamLike;
  upZ?: AudioParamLike;
  setPosition?(x: number, y: number, z: number): void;
  setOrientation?(
    fx: number,
    fy: number,
    fz: number,
    ux: number,
    uy: number,
    uz: number,
  ): void;
}

export interface GainNodeLike {
  readonly gain: AudioParamLike;
  connect(destination: unknown): unknown;
  disconnect(): void;
}

export interface PannerNodeLike {
  panningModel: PanningModelType;
  distanceModel: DistanceModelType;
  refDistance: number;
  maxDistance: number;
  rolloffFactor: number;
  positionX?: AudioParamLike;
  positionY?: AudioParamLike;
  positionZ?: AudioParamLike;
  setPosition?(x: number, y: number, z: number): void;
  connect(destination: unknown): unknown;
  disconnect(): void;
}

export interface OscillatorNodeLike {
  type: OscillatorType;
  readonly frequency: AudioParamLike;
  connect(destination: unknown): unknown;
  disconnect(): void;
  start(when?: number): void;
  stop(when?: number): void;
}

export interface AudioContextLike {
  readonly state: ExtendedAudioContextState;
  readonly currentTime: number;
  readonly destination: unknown;
  readonly listener: AudioListenerLike;
  resume(): Promise<void>;
  suspend(): Promise<void>;
  close(): Promise<void>;
  createGain(): GainNodeLike;
  createPanner(): PannerNodeLike;
  createOscillator(): OscillatorNodeLike;
}

export interface SpatialAudioOptions {
  /** Gain principal (0..1, défaut : `0.85`). */
  readonly masterVolume?: number;
  /** Durée de la rampe de transition du gain ambiant lors d'un changement de secteur (défaut : `0.35` s). */
  readonly sectorRampSeconds?: number;
  /** Modèle de spatialisation par défaut (`'HRTF'` ou `'equalpower'`, défaut : `'HRTF'`). */
  readonly panningModel?: PanningModelType;
  /** Fabrique d'`AudioContext` injectable (utile pour les tests Vitest headless). */
  readonly audioContextFactory?: () => AudioContextLike | null;
  /** Priorité du module `IStageModule` (défaut : `60`). */
  readonly priority?: number;
}

export interface PositionalSourceOptions {
  readonly id: string;
  /** Objet Three.js suivi dynamiquement ou position fixe. */
  readonly target?: THREE.Object3D;
  readonly position?: THREE.Vector3;
  readonly refDistance?: number;
  readonly maxDistance?: number;
  readonly rolloffFactor?: number;
  readonly panningModel?: PanningModelType;
  /** Connecte la source au bus ambiant (modulé par `'sector:changed'`) ou directement au master. */
  readonly useAmbientBus?: boolean;
}

export interface PositionalSourceHandle {
  readonly id: string;
  readonly panner: PannerNodeLike;
  readonly inputGain: GainNodeLike;
  setPosition(x: number, y: number, z: number): void;
  setVolume(volume: number): void;
  dispose(): void;
}

export interface ProceduralBeaconHandle extends PositionalSourceHandle {
  readonly isPlaying: boolean;
  start(): void;
  stop(): void;
  toggle(): boolean;
}

interface InternalSourceRecord {
  readonly id: string;
  readonly panner: PannerNodeLike;
  readonly inputGain: GainNodeLike;
  readonly target: THREE.Object3D | null;
  readonly fixedPosition: THREE.Vector3;
  readonly cleanup?: () => void;
}

export const SPATIAL_AUDIO_TOKEN = createServiceToken<SpatialAudio>(
  'stagecore:spatial-audio',
);

function defaultAudioContextFactory(): AudioContextLike | null {
  if (typeof window === 'undefined') return null;
  const win = window as unknown as {
    AudioContext?: new () => AudioContextLike;
    webkitAudioContext?: new () => AudioContextLike;
  };
  const Ctor = win.AudioContext ?? win.webkitAudioContext;
  if (!Ctor) return null;
  return new Ctor();
}

function setParamSmooth(
  param: AudioParamLike | undefined,
  value: number,
  currentTime: number,
  rampSeconds: number,
): void {
  if (!param) return;
  if (
    rampSeconds > 0 &&
    typeof param.setValueAtTime === 'function' &&
    typeof param.linearRampToValueAtTime === 'function'
  ) {
    param.setValueAtTime(param.value, currentTime);
    param.linearRampToValueAtTime(value, currentTime + rampSeconds);
  } else {
    param.value = value;
  }
}

/**
 * Module optionnel d'audio spatial 3D (Web Audio API) blindé pour **Safari iOS**.
 *
 * - Isolé sous `@stagecore/engine/modules/audio` (**0 octet** dans le noyau pur si non importé).
 * - Gère explicitement l'état WebKit `"interrupted"` (`visibilitychange` : `suspend()` → `resume()`,
 *   + déverrouillage sur geste utilisateur `touchend`, `pointerup`, `keydown`).
 * - Synchronise l'`AudioListener` sur la caméra sans allocation par frame.
 * - Module le gain ambiant en douceur lors de `'sector:changed'`.
 */
export class SpatialAudio implements IStageModule {
  public readonly id = 'stagecore:spatial-audio';
  public readonly priority: number;

  private readonly masterVolume: number;
  private readonly sectorRampSeconds: number;
  private readonly defaultPanningModel: PanningModelType;
  private readonly audioContextFactory: () => AudioContextLike | null;

  private audioCtx: AudioContextLike | null = null;
  private masterGain: GainNodeLike | null = null;
  private ambientGain: GainNodeLike | null = null;
  private currentAmbientTarget = 1.0;

  private readonly sectorAmbientGains = new Map<string, number>();
  private readonly sources = new Map<string, InternalSourceRecord>();

  private unsubscribeSector: (() => void) | null = null;
  private domListenersBound = false;
  private disposed = false;
  private recovering = false;

  // Vecteurs pré-alloués hors boucle (0 allocation GC par frame).
  private readonly camPos = new THREE.Vector3();
  private readonly camForward = new THREE.Vector3();
  private readonly camUp = new THREE.Vector3();
  private readonly sourceWorldPos = new THREE.Vector3();

  public constructor(options: SpatialAudioOptions = {}) {
    this.masterVolume = options.masterVolume ?? 0.85;
    this.sectorRampSeconds = Math.max(0, options.sectorRampSeconds ?? 0.35);
    this.defaultPanningModel = options.panningModel ?? 'HRTF';
    this.audioContextFactory =
      options.audioContextFactory ?? defaultAudioContextFactory;
    this.priority = options.priority ?? 60;
  }

  public get state(): ExtendedAudioContextState | 'uninitialized' {
    return this.audioCtx ? this.audioCtx.state : 'uninitialized';
  }

  public get ambientGainValue(): number {
    return this.currentAmbientTarget;
  }

  public get sourceCount(): number {
    return this.sources.size;
  }

  /**
   * Initialise paresseusement l'`AudioContext` et les bus master / ambiant.
   */
  public ensureContext(): AudioContextLike | null {
    if (this.disposed) return null;
    if (this.audioCtx) return this.audioCtx;

    const ctx = this.audioContextFactory();
    if (!ctx) return null;

    this.audioCtx = ctx;
    this.masterGain = ctx.createGain();
    this.masterGain.gain.value = this.masterVolume;
    this.masterGain.connect(ctx.destination);

    this.ambientGain = ctx.createGain();
    this.ambientGain.gain.value = this.currentAmbientTarget;
    this.ambientGain.connect(this.masterGain);

    return ctx;
  }

  /**
   * Charge la table `ambientGain` depuis un `ParsedWorldGraph` (`SEC_<ZoneId>`).
   */
  public setSectorAmbientGains(graph: ParsedWorldGraph): void {
    this.sectorAmbientGains.clear();
    for (const sector of graph.sectors.values()) {
      if (typeof sector.ambientGain === 'number') {
        this.sectorAmbientGains.set(sector.id, sector.ambientGain);
      }
    }
  }

  public setSectorGain(sectorId: string, gain: number): void {
    this.sectorAmbientGains.set(sectorId, Math.max(0, gain));
  }

  /**
   * Applique une transition douce du gain ambiant (`linearRampToValueAtTime`, sans clic audio).
   */
  public setAmbientGain(targetGain: number, rampSeconds = this.sectorRampSeconds): void {
    const clamped = Math.max(0, targetGain);
    this.currentAmbientTarget = clamped;
    if (!this.audioCtx || !this.ambientGain) return;
    setParamSmooth(
      this.ambientGain.gain,
      clamped,
      this.audioCtx.currentTime,
      rampSeconds,
    );
  }

  /**
   * Séquence de reprise blindée Safari iOS (`"interrupted"` / `"suspended"` -> `"running"`).
   */
  public async resumeIfNeeded(fromVisibilityChange = false): Promise<ExtendedAudioContextState | 'uninitialized'> {
    if (this.disposed) return 'closed';
    const ctx = this.ensureContext();
    if (!ctx) return 'uninitialized';

    const currentState = ctx.state;
    if (currentState === 'running' || currentState === 'closed') {
      return currentState;
    }

    if (this.recovering) return currentState;
    this.recovering = true;

    try {
      // Sur Safari iOS (WebKit Bug #231105), un AudioContext bloqué en "interrupted"
      // nécessite parfois un suspend() explicite avant resume() au retour de visibilité.
      if (currentState === 'interrupted' || fromVisibilityChange) {
        try {
          await ctx.suspend();
        } catch {
          // Ignore si le contexte refuse suspend() depuis cet état.
        }
      }
      await ctx.resume();
    } catch {
      // Silencieux si le navigateur exige un geste utilisateur supplémentaire.
    } finally {
      this.recovering = false;
    }

    return ctx.state;
  }

  /**
   * Crée une source audio positionnelle (`PannerNode` HRTF/equalpower) attachée
   * à un `THREE.Object3D` ou à une position 3D fixe.
   */
  public createPositionalSource(
    options: PositionalSourceOptions,
  ): PositionalSourceHandle | null {
    const ctx = this.ensureContext();
    if (!ctx || !this.masterGain || !this.ambientGain) return null;

    const existing = this.sources.get(options.id);
    if (existing) {
      this.removeSource(options.id);
    }

    const panner = ctx.createPanner();
    panner.panningModel = options.panningModel ?? this.defaultPanningModel;
    panner.distanceModel = 'inverse';
    panner.refDistance = options.refDistance ?? 2.0;
    panner.maxDistance = options.maxDistance ?? 40.0;
    panner.rolloffFactor = options.rolloffFactor ?? 1.2;

    const inputGain = ctx.createGain();
    inputGain.gain.value = 1.0;

    inputGain.connect(panner);
    panner.connect(
      options.useAmbientBus !== false ? this.ambientGain : this.masterGain,
    );

    const fixedPosition = options.position
      ? options.position.clone()
      : new THREE.Vector3();

    const record: InternalSourceRecord = {
      id: options.id,
      panner,
      inputGain,
      target: options.target ?? null,
      fixedPosition,
    };

    this.sources.set(options.id, record);
    this.updateSingleSourcePosition(record);

    return {
      id: options.id,
      panner,
      inputGain,
      setPosition: (x: number, y: number, z: number): void => {
        record.fixedPosition.set(x, y, z);
        this.applyPannerPosition(record.panner, x, y, z);
      },
      setVolume: (volume: number): void => {
        if (!this.audioCtx) return;
        setParamSmooth(
          record.inputGain.gain,
          Math.max(0, volume),
          this.audioCtx.currentTime,
          0.05,
        );
      },
      dispose: (): void => {
        this.removeSource(options.id);
      },
    };
  }

  /**
   * Crée une balise sonore spatiale 100 % procédurale (oscillateur Web Audio API,
   * zéro asset `.mp3`/`.wav` requis) pour tester la spatialisation 3D.
   */
  public createProceduralBeacon(
    options: PositionalSourceOptions & {
      readonly frequencyHz?: number;
      readonly waveform?: OscillatorType;
      readonly volume?: number;
    },
  ): ProceduralBeaconHandle | null {
    const base = this.createPositionalSource(options);
    if (!base) return null;

    const frequencyHz = options.frequencyHz ?? 261.63; // Do4 doux
    const waveform = options.waveform ?? 'sine';
    const volume = options.volume ?? 0.14;
    let osc: OscillatorNodeLike | null = null;

    const stopOsc = (): void => {
      if (!osc) return;
      try {
        osc.stop();
      } catch {
        // Déjà arrêté.
      }
      try {
        osc.disconnect();
      } catch {
        // Déjà déconnecté.
      }
      osc = null;
    };

    const startOsc = (): void => {
      if (osc || this.disposed) return;
      const ctx = this.ensureContext();
      if (!ctx) return;
      void this.resumeIfNeeded(false);

      const node = ctx.createOscillator();
      node.type = waveform;
      node.frequency.value = frequencyHz;
      base.inputGain.gain.value = volume;
      node.connect(base.inputGain);
      node.start();
      osc = node;
    };

    const existingRecord = this.sources.get(options.id);
    if (existingRecord) {
      this.sources.set(options.id, {
        ...existingRecord,
        cleanup: stopOsc,
      });
    }

    return {
      ...base,
      get isPlaying(): boolean {
        return osc !== null;
      },
      start: startOsc,
      stop: stopOsc,
      toggle: (): boolean => {
        if (osc) {
          stopOsc();
          return false;
        }
        startOsc();
        return true;
      },
      dispose: (): void => {
        stopOsc();
        base.dispose();
      },
    };
  }

  public removeSource(id: string): void {
    const record = this.sources.get(id);
    if (!record) return;
    this.sources.delete(id);
    record.cleanup?.();
    try {
      record.inputGain.disconnect();
      record.panner.disconnect();
    } catch {
      // Ignore si déjà déconnecté.
    }
  }

  public onInit(ctx: StageEngineContext): void {
    ctx.registerService(SPATIAL_AUDIO_TOKEN, this);

    this.unsubscribeSector = ctx.events.on('sector:changed', ({ current }) => {
      const gain = this.sectorAmbientGains.get(current);
      if (gain !== undefined) {
        this.setAmbientGain(gain);
      }
    });

    this.bindRecoveryListeners();
  }

  public onUpdate(_dt: number, _alpha: number, ctx: StageEngineContext): void {
    if (!this.audioCtx || this.disposed) return;
    this.syncListenerToCamera(ctx.camera);

    for (const record of this.sources.values()) {
      if (record.target) {
        this.updateSingleSourcePosition(record);
      }
    }
  }

  public onDispose(): void {
    if (this.disposed) return;
    this.disposed = true;

    this.unsubscribeSector?.();
    this.unsubscribeSector = null;
    this.unbindRecoveryListeners();

    const ids = Array.from(this.sources.keys());
    for (let i = 0; i < ids.length; i++) {
      this.removeSource(ids[i]!);
    }

    try {
      this.ambientGain?.disconnect();
      this.masterGain?.disconnect();
    } catch {
      // Ignore.
    }
    this.ambientGain = null;
    this.masterGain = null;

    if (this.audioCtx) {
      const ctxToClose = this.audioCtx;
      this.audioCtx = null;
      if (ctxToClose.state !== 'closed') {
        void ctxToClose.close().catch(() => {});
      }
    }
  }

  /**
   * Synchronise la position et l'orientation de l'`AudioListener` sur une caméra
   * sans aucune allocation mémoire.
   */
  public syncListenerToCamera(camera: THREE.Camera): void {
    if (!this.audioCtx) return;
    const listener = this.audioCtx.listener;
    if (!listener) return;

    camera.getWorldPosition(this.camPos);
    camera.getWorldDirection(this.camForward);
    this.camUp.copy(camera.up).applyQuaternion(camera.quaternion).normalize();

    if (listener.positionX && listener.positionY && listener.positionZ) {
      listener.positionX.value = this.camPos.x;
      listener.positionY.value = this.camPos.y;
      listener.positionZ.value = this.camPos.z;
    } else if (typeof listener.setPosition === 'function') {
      listener.setPosition(this.camPos.x, this.camPos.y, this.camPos.z);
    }

    if (
      listener.forwardX &&
      listener.forwardY &&
      listener.forwardZ &&
      listener.upX &&
      listener.upY &&
      listener.upZ
    ) {
      listener.forwardX.value = this.camForward.x;
      listener.forwardY.value = this.camForward.y;
      listener.forwardZ.value = this.camForward.z;
      listener.upX.value = this.camUp.x;
      listener.upY.value = this.camUp.y;
      listener.upZ.value = this.camUp.z;
    } else if (typeof listener.setOrientation === 'function') {
      listener.setOrientation(
        this.camForward.x,
        this.camForward.y,
        this.camForward.z,
        this.camUp.x,
        this.camUp.y,
        this.camUp.z,
      );
    }
  }

  /**
   * Attache les écouteurs `visibilitychange` + gestes utilisateur (`touchend`, `pointerup`, `keydown`).
   * Exposé aussi pour les tests unitaires avec environnement DOM simulé.
   */
  public bindRecoveryListeners(
    doc: Pick<Document, 'addEventListener' | 'removeEventListener' | 'hidden'> | undefined =
      typeof document !== 'undefined' ? document : undefined,
    win: Pick<Window, 'addEventListener' | 'removeEventListener'> | undefined =
      typeof window !== 'undefined' ? window : undefined,
  ): void {
    if (this.domListenersBound) return;
    this.domListenersBound = true;
    this.boundDoc = doc ?? null;
    this.boundWin = win ?? null;

    this.boundDoc?.addEventListener('visibilitychange', this.handleVisibilityChange);
    this.boundWin?.addEventListener('touchend', this.handleUserGesture, {
      passive: true,
    });
    this.boundWin?.addEventListener('pointerup', this.handleUserGesture, {
      passive: true,
    });
    this.boundWin?.addEventListener('keydown', this.handleUserGesture, {
      passive: true,
    });
  }

  private boundDoc: Pick<Document, 'addEventListener' | 'removeEventListener' | 'hidden'> | null =
    null;
  private boundWin: Pick<Window, 'addEventListener' | 'removeEventListener'> | null = null;

  private unbindRecoveryListeners(): void {
    if (!this.domListenersBound) return;
    this.domListenersBound = false;

    this.boundDoc?.removeEventListener('visibilitychange', this.handleVisibilityChange);
    this.boundWin?.removeEventListener('touchend', this.handleUserGesture);
    this.boundWin?.removeEventListener('pointerup', this.handleUserGesture);
    this.boundWin?.removeEventListener('keydown', this.handleUserGesture);
    this.boundDoc = null;
    this.boundWin = null;
  }

  private readonly handleVisibilityChange = (): void => {
    if (this.disposed || !this.audioCtx) return;
    if (this.boundDoc?.hidden) return;

    if (this.audioCtx.state === 'interrupted' || this.audioCtx.state === 'suspended') {
      void this.resumeIfNeeded(true);
    }
  };

  private readonly handleUserGesture = (): void => {
    if (this.disposed || !this.audioCtx) return;
    if (this.audioCtx.state !== 'running') {
      void this.resumeIfNeeded(false);
    }
  };

  private updateSingleSourcePosition(record: InternalSourceRecord): void {
    if (record.target) {
      record.target.getWorldPosition(this.sourceWorldPos);
      this.applyPannerPosition(
        record.panner,
        this.sourceWorldPos.x,
        this.sourceWorldPos.y,
        this.sourceWorldPos.z,
      );
    } else {
      this.applyPannerPosition(
        record.panner,
        record.fixedPosition.x,
        record.fixedPosition.y,
        record.fixedPosition.z,
      );
    }
  }

  private applyPannerPosition(
    panner: PannerNodeLike,
    x: number,
    y: number,
    z: number,
  ): void {
    if (panner.positionX && panner.positionY && panner.positionZ) {
      panner.positionX.value = x;
      panner.positionY.value = y;
      panner.positionZ.value = z;
    } else if (typeof panner.setPosition === 'function') {
      panner.setPosition(x, y, z);
    }
  }
}
