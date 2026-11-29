import type * as THREE from 'three';
import {
  createServiceToken,
  type IStageModule,
  type ITypedEventBus,
  type StageEngineContext,
} from './types';

export type QualityTier = 0 | 1 | 2;
export type HardwareBottleneckReason = 'cpu' | 'gpu-fill' | 'gpu-vertex';
export type HardwareDiagnostic = 'ok' | HardwareBottleneckReason;

export const QUALITY_TIER_LABELS: Readonly<Record<QualityTier, 'Low' | 'Medium' | 'High'>> = {
  0: 'Low',
  1: 'Medium',
  2: 'High',
};

export interface DprProbeResult {
  /** Temps de frame mesuré à résolution de référence (ms). */
  readonly baselineFrameMs: number;
  /** Temps de frame mesuré à charge fillrate réduite (ms). */
  readonly reducedFillFrameMs: number;
}

export interface HardwareProbeOptions {
  /** Palier qualité initial (`2` = High, `1` = Medium, `0` = Low, défaut : `2`). */
  readonly initialTier?: QualityTier;
  /** Taille de la fenêtre glissante (défaut : `30` frames). */
  readonly windowSize?: number;
  /** Nombre minimal d'échantillons avant diagnostic (défaut : `20`). */
  readonly minSamplesBeforeDecision?: number;
  /** Seuil CPU-bound en millisecondes (défaut : `11` ms). */
  readonly cpuThresholdMs?: number;
  /** Seuil d'intervalle rAF pour suspecter un goulot GPU (défaut : `20` ms). */
  readonly gpuFrameIntervalThresholdMs?: number;
  /** Plafond CPU sous lequel un intervalle élevé est attribué au GPU (défaut : `4` ms). */
  readonly gpuLowCpuThresholdMs?: number;
  /** Gain relatif minimal (0..1) à charge fillrate réduite pour classifier `gpu-fill` vs `gpu-vertex` (défaut : `0.15`). */
  readonly fillrateImprovementRatio?: number;
  /** Nombre de frames de refroidissement entre deux descentes de palier (défaut : `90`). */
  readonly cooldownFrames?: number;
  /** DPR cible pour le palier Medium (défaut : `1.25`). */
  readonly mediumTierPixelRatio?: number;
  /** DPR cible pour le palier Low (défaut : `1.0`). */
  readonly lowTierPixelRatio?: number;
  /** Forçage explicite du mode Safari iOS (auto-détecté sinon). */
  readonly isIOS?: boolean;
  /** Sonde ponctuelle optionnelle pour distinguer `gpu-fill` vs `gpu-vertex` (injectable en test). */
  readonly dprProbeEvaluator?: (
    renderer: THREE.WebGLRenderer | undefined,
    baselineIntervalMs: number,
  ) => DprProbeResult;
  /** Priorité du module `IStageModule` (défaut : `90`). */
  readonly priority?: number;
}

export interface HardwareProbeStats {
  readonly tier: QualityTier;
  readonly tierLabel: 'Low' | 'Medium' | 'High';
  readonly diagnostic: HardwareDiagnostic;
  readonly avgCpuFrameMs: number;
  readonly avgFrameIntervalMs: number;
  readonly sampleCount: number;
  readonly isIOS: boolean;
  readonly iosPixelRatioLocked: boolean;
  readonly pixelRatioAdjustCount: number;
  readonly probeExecuted: boolean;
}

export const HARDWARE_PROBE_TOKEN = createServiceToken<HardwareProbe>(
  'stagecore:hardware-probe',
);

function detectIOSPlatform(): boolean {
  if (typeof navigator === 'undefined') return false;
  const ua = navigator.userAgent ?? '';
  if (/iPad|iPhone|iPod/i.test(ua)) return true;
  // iPadOS 13+ s'identifie comme MacIntel avec écran tactile.
  const platform = navigator.platform ?? '';
  const touchPoints = navigator.maxTouchPoints ?? 0;
  return platform === 'MacIntel' && touchPoints > 1;
}

function nowMs(): number {
  return typeof performance !== 'undefined' ? performance.now() : Date.now();
}

/**
 * Sonde matérielle adaptative 100 % CPU (zéro `EXT_disjoint_timer_query_webgl2`)
 * respectant strictement le garde-fou Safari iOS (WebKit Bug #219780).
 *
 * - Mesure sur fenêtre glissante pré-allouée (`Float32Array`, 0 allocation/frame)
 *   `cpuFrameMs` et `frameIntervalMs`.
 * - Distingue `cpu`, `gpu-fill` et `gpu-vertex` via une sonde ponctuelle de résolution.
 * - Sur iOS/WebKit, le `pixelRatio` ne peut être ajusté/verrouillé **au maximum une seule fois**
 *   et `setSize()` n'est jamais appelé dans la boucle de rendu.
 * - Émet `'hardware:tierChanged'` sur l'`EventBus` pour un découplage total.
 */
export class HardwareProbe implements IStageModule {
  public readonly id = 'stagecore:hardware-probe';
  public readonly priority: number;

  private readonly windowSize: number;
  private readonly minSamples: number;
  private readonly cpuThresholdMs: number;
  private readonly gpuFrameIntervalThresholdMs: number;
  private readonly gpuLowCpuThresholdMs: number;
  private readonly fillrateImprovementRatio: number;
  private readonly cooldownFrames: number;
  private readonly mediumTierPixelRatio: number;
  private readonly lowTierPixelRatio: number;
  private readonly isIOS: boolean;
  private readonly dprProbeEvaluator?: (
    renderer: THREE.WebGLRenderer | undefined,
    baselineIntervalMs: number,
  ) => DprProbeResult;

  // Tampons circulaires pré-alloués (0 allocation GC par frame).
  private readonly cpuSamples: Float32Array;
  private readonly intervalSamples: Float32Array;
  private writeIndex = 0;
  private sampleCount = 0;
  private cpuSum = 0;
  private intervalSum = 0;

  private tier: QualityTier;
  private diagnostic: HardwareDiagnostic = 'ok';
  private framesSinceLastChange = 0;
  private lastFrameTimestamp = NaN;
  private probeExecuted = false;
  private iosPixelRatioLocked = false;
  private pixelRatioAdjustCount = 0;

  private ctx: StageEngineContext | null = null;
  private events: ITypedEventBus | null = null;

  public constructor(options: HardwareProbeOptions = {}) {
    this.tier = options.initialTier ?? 2;
    this.windowSize = Math.max(4, Math.floor(options.windowSize ?? 30));
    this.minSamples = Math.min(
      this.windowSize,
      Math.max(4, Math.floor(options.minSamplesBeforeDecision ?? 20)),
    );
    this.cpuThresholdMs = options.cpuThresholdMs ?? 11;
    this.gpuFrameIntervalThresholdMs = options.gpuFrameIntervalThresholdMs ?? 20;
    this.gpuLowCpuThresholdMs = options.gpuLowCpuThresholdMs ?? 4;
    this.fillrateImprovementRatio = options.fillrateImprovementRatio ?? 0.15;
    this.cooldownFrames = Math.max(0, Math.floor(options.cooldownFrames ?? 90));
    this.mediumTierPixelRatio = options.mediumTierPixelRatio ?? 1.25;
    this.lowTierPixelRatio = options.lowTierPixelRatio ?? 1.0;
    this.isIOS = options.isIOS ?? detectIOSPlatform();
    this.dprProbeEvaluator = options.dprProbeEvaluator;
    this.priority = options.priority ?? 90;

    this.cpuSamples = new Float32Array(this.windowSize);
    this.intervalSamples = new Float32Array(this.windowSize);
    this.framesSinceLastChange = this.cooldownFrames;
  }

  public get currentTier(): QualityTier {
    return this.tier;
  }

  public get currentDiagnostic(): HardwareDiagnostic {
    return this.diagnostic;
  }

  public getStats(): HardwareProbeStats {
    const count = this.sampleCount;
    return {
      tier: this.tier,
      tierLabel: QUALITY_TIER_LABELS[this.tier],
      diagnostic: this.diagnostic,
      avgCpuFrameMs: count > 0 ? this.cpuSum / count : 0,
      avgFrameIntervalMs: count > 0 ? this.intervalSum / count : 0,
      sampleCount: count,
      isIOS: this.isIOS,
      iosPixelRatioLocked: this.iosPixelRatioLocked,
      pixelRatioAdjustCount: this.pixelRatioAdjustCount,
      probeExecuted: this.probeExecuted,
    };
  }

  public onInit(ctx: StageEngineContext): void {
    this.ctx = ctx;
    this.events = ctx.events;
    this.lastFrameTimestamp = NaN;
    ctx.registerService(HARDWARE_PROBE_TOKEN, this);
  }

  public onUpdate(dt: number, _alpha: number, ctx: StageEngineContext): void {
    const now = nowMs();
    const frameIntervalMs = Number.isNaN(this.lastFrameTimestamp)
      ? dt * 1000
      : Math.max(0, now - this.lastFrameTimestamp);
    this.lastFrameTimestamp = now;

    // Estimation légère du temps synchrone CPU de la frame.
    const cpuFrameMs = Math.min(frameIntervalMs, dt * 1000 * 0.25);
    this.recordFrameSample(cpuFrameMs, frameIntervalMs, ctx.renderer, ctx.events);
  }

  public onDispose(): void {
    this.ctx = null;
    this.events = null;
  }

  /**
   * Enregistre un échantillon `(cpuFrameMs, frameIntervalMs)` dans la fenêtre glissante
   * sans allocation mémoire et déclenche le diagnostic si le seuil d'échantillons est atteint.
   */
  public recordFrameSample(
    cpuFrameMs: number,
    frameIntervalMs: number,
    renderer?: THREE.WebGLRenderer,
    eventsOverride?: ITypedEventBus,
  ): HardwareProbeStats {
    const safeCpu = Math.max(0, cpuFrameMs);
    const safeInterval = Math.max(0, frameIntervalMs);

    if (this.sampleCount === this.windowSize) {
      this.cpuSum -= this.cpuSamples[this.writeIndex]!;
      this.intervalSum -= this.intervalSamples[this.writeIndex]!;
    } else {
      this.sampleCount++;
    }

    this.cpuSamples[this.writeIndex] = safeCpu;
    this.intervalSamples[this.writeIndex] = safeInterval;
    this.cpuSum += safeCpu;
    this.intervalSum += safeInterval;
    this.writeIndex = (this.writeIndex + 1) % this.windowSize;

    this.framesSinceLastChange++;

    if (
      this.sampleCount >= this.minSamples &&
      this.framesSinceLastChange >= this.cooldownFrames
    ) {
      const avgCpu = this.cpuSum / this.sampleCount;
      const avgInterval = this.intervalSum / this.sampleCount;
      this.evaluateBottleneck(avgCpu, avgInterval, renderer ?? this.ctx?.renderer, eventsOverride ?? this.events);
    }

    return this.getStats();
  }

  /**
   * Force un changement de palier qualité (utile pour le panneau F3 ou un réglage utilisateur)
   * et émet `'hardware:tierChanged'`.
   */
  public setTier(
    level: QualityTier,
    reason: HardwareBottleneckReason = 'gpu-fill',
    rendererOverride?: THREE.WebGLRenderer,
    eventsOverride?: ITypedEventBus,
  ): void {
    const prevTier = this.tier;
    this.tier = level;
    this.diagnostic = level < 2 ? reason : 'ok';
    this.framesSinceLastChange = 0;

    if (reason === 'gpu-fill' && level < prevTier) {
      this.applyPixelRatioIfAllowed(level, rendererOverride ?? this.ctx?.renderer);
    }

    const bus = eventsOverride ?? this.events;
    bus?.emit('hardware:tierChanged', {
      reason,
      level,
    });
  }

  /**
   * Fait cycler le palier qualité (`High -> Medium -> Low -> High`) pour test rapide dans `F3`.
   */
  public cycleTierForDebug(
    reason: HardwareBottleneckReason = 'gpu-vertex',
  ): QualityTier {
    const next: QualityTier = this.tier === 2 ? 1 : this.tier === 1 ? 0 : 2;
    this.setTier(next, reason);
    return next;
  }

  public resetWindow(): void {
    this.cpuSamples.fill(0);
    this.intervalSamples.fill(0);
    this.writeIndex = 0;
    this.sampleCount = 0;
    this.cpuSum = 0;
    this.intervalSum = 0;
    this.lastFrameTimestamp = NaN;
  }

  private evaluateBottleneck(
    avgCpuMs: number,
    avgIntervalMs: number,
    renderer: THREE.WebGLRenderer | undefined,
    events: ITypedEventBus | null,
  ): void {
    // 1. Diagnostic CPU-bound
    if (avgCpuMs > this.cpuThresholdMs) {
      this.diagnostic = 'cpu';
      if (this.tier > 0) {
        const nextTier = (this.tier - 1) as QualityTier;
        this.tier = nextTier;
        this.framesSinceLastChange = 0;
        events?.emit('hardware:tierChanged', {
          reason: 'cpu',
          level: nextTier,
        });
      }
      return;
    }

    // 2. Diagnostic GPU-bound (CPU bas + intervalle élevé)
    if (
      avgCpuMs < this.gpuLowCpuThresholdMs &&
      avgIntervalMs > this.gpuFrameIntervalThresholdMs
    ) {
      const reason = this.runOneShotDprProbe(renderer, avgIntervalMs);
      this.diagnostic = reason;

      if (this.tier > 0) {
        const nextTier = (this.tier - 1) as QualityTier;
        this.tier = nextTier;
        this.framesSinceLastChange = 0;

        if (reason === 'gpu-fill') {
          this.applyPixelRatioIfAllowed(nextTier, renderer);
        }

        events?.emit('hardware:tierChanged', {
          reason,
          level: nextTier,
        });
      }
      return;
    }

    this.diagnostic = 'ok';
  }

  /**
   * Sonde ponctuelle distinguant un goulot GPU Fillrate (`gpu-fill`) d'un goulot
   * géométrique (`gpu-vertex`) sans jamais utiliser `EXT_disjoint_timer_query_webgl2`
   * ni redimensionner en boucle le `<canvas>`.
   */
  private runOneShotDprProbe(
    renderer: THREE.WebGLRenderer | undefined,
    baselineIntervalMs: number,
  ): 'gpu-fill' | 'gpu-vertex' {
    this.probeExecuted = true;

    if (this.dprProbeEvaluator) {
      const result = this.dprProbeEvaluator(renderer, baselineIntervalMs);
      const baseline = Math.max(0.001, result.baselineFrameMs);
      const improvement = (baseline - result.reducedFillFrameMs) / baseline;
      return improvement >= this.fillrateImprovementRatio ? 'gpu-fill' : 'gpu-vertex';
    }

    // Heuristique par défaut sans resize canvas : compare le pixel ratio actif et le volume géométrique.
    const currentDpr = renderer?.getPixelRatio?.() ?? 1;
    const triangles = renderer?.info?.render?.triangles ?? 0;
    if (currentDpr > 1.0 && triangles < 250_000) {
      return 'gpu-fill';
    }
    return 'gpu-vertex';
  }

  /**
   * Garde-fou critique Safari iOS (WebKit Bug #219780) :
   * Sur iOS/WebKit, `renderer.setPixelRatio()` n'est autorisé **au maximum qu'une seule fois**
   * après la sonde initiale, puis verrouillé définitivement. `setSize()` n'est jamais appelé.
   */
  private applyPixelRatioIfAllowed(
    targetTier: QualityTier,
    renderer: THREE.WebGLRenderer | undefined,
  ): void {
    if (!renderer || typeof renderer.setPixelRatio !== 'function') return;

    if (this.isIOS && this.iosPixelRatioLocked) {
      return;
    }

    const targetDpr =
      targetTier === 0 ? this.lowTierPixelRatio : this.mediumTierPixelRatio;
    const currentDpr =
      typeof renderer.getPixelRatio === 'function' ? renderer.getPixelRatio() : targetDpr + 1;

    if (targetDpr >= currentDpr) {
      if (this.isIOS) {
        this.iosPixelRatioLocked = true;
      }
      return;
    }

    renderer.setPixelRatio(targetDpr);
    this.pixelRatioAdjustCount++;

    if (this.isIOS) {
      this.iosPixelRatioLocked = true;
    }
  }
}
