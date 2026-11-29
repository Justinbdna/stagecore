export interface EngineLoopCallbacks {
  readonly onBeforeFrame?: (dt: number) => void;
  readonly onFixedUpdate: (fixedDt: number) => void;
  readonly onUpdate: (dt: number, alpha: number) => void;
  readonly onRender: () => void;
}

export interface EngineLoopOptions {
  /** Pas fixe en secondes (par défaut 1 / 60). */
  readonly fixedDt?: number;
  /** Plafond d'un delta brut de frame en secondes (anti-spike après pause/onglet). */
  readonly maxFrameDt?: number;
  /** Nombre maximal de sous-pas fixes exécutés par frame (anti-spiral of death). */
  readonly maxSubSteps?: number;
}

/**
 * Boucle de jeu à pas de temps fixe découplée du rendu avec fraction
 * d'interpolation `alpha` dans `[0, 1]`, garantissant un comportement
 * physique identique sur dalles 60 Hz et 120 Hz ProMotion.
 */
export class EngineLoop {
  public readonly fixedDt: number;
  public readonly maxFrameDt: number;
  public readonly maxSubSteps: number;

  private readonly callbacks: EngineLoopCallbacks;
  private accumulator = 0;
  private running = false;
  private rafId: number | null = null;
  private lastTimestampMs: number | null = null;
  private lastCpuFrameMs = 0;
  private lastFrameIntervalMs = 0;
  private readonly handleVisibilityChange: () => void;

  public constructor(
    callbacks: EngineLoopCallbacks,
    options: EngineLoopOptions = {},
  ) {
    this.callbacks = callbacks;
    this.fixedDt = options.fixedDt ?? 1 / 60;
    this.maxFrameDt = options.maxFrameDt ?? 0.1;
    this.maxSubSteps = options.maxSubSteps ?? 5;

    this.handleVisibilityChange = () => {
      if (typeof document !== 'undefined' && document.hidden) {
        this.lastTimestampMs = null;
      }
    };
  }

  public get isRunning(): boolean {
    return this.running;
  }

  public get cpuFrameMs(): number {
    return this.lastCpuFrameMs;
  }

  public get frameIntervalMs(): number {
    return this.lastFrameIntervalMs;
  }

  public start(): void {
    if (this.running) return;
    this.running = true;
    this.lastTimestampMs = null;

    if (typeof document !== 'undefined') {
      document.addEventListener('visibilitychange', this.handleVisibilityChange);
    }

    this.scheduleNextFrame();
  }

  public stop(): void {
    if (!this.running) return;
    this.running = false;

    if (this.rafId !== null && typeof cancelAnimationFrame === 'function') {
      cancelAnimationFrame(this.rafId);
    }
    this.rafId = null;
    this.lastTimestampMs = null;

    if (typeof document !== 'undefined') {
      document.removeEventListener(
        'visibilitychange',
        this.handleVisibilityChange,
      );
    }
  }

  public resetAccumulator(): void {
    this.accumulator = 0;
    this.lastTimestampMs = null;
  }

  /**
   * Avance la boucle d'un delta brut en secondes.
   * Exposé publiquement pour permettre des tests déterministes 60 Hz / 120 Hz.
   */
  public tick(rawFrameDtSeconds: number): { steps: number; alpha: number } {
    const startMs =
      typeof performance !== 'undefined' ? performance.now() : Date.now();

    const clampedDt = Math.min(Math.max(rawFrameDtSeconds, 0), this.maxFrameDt);
    this.callbacks.onBeforeFrame?.(clampedDt);
    this.accumulator += clampedDt;

    let steps = 0;
    while (
      this.accumulator >= this.fixedDt - 1e-9 &&
      steps < this.maxSubSteps
    ) {
      this.callbacks.onFixedUpdate(this.fixedDt);
      this.accumulator = Math.max(0, this.accumulator - this.fixedDt);
      steps++;
    }

    // Anti-spiral of death : si la limite de sous-pas est atteinte, purge le surplus.
    if (steps === this.maxSubSteps && this.accumulator >= this.fixedDt) {
      this.accumulator = this.accumulator % this.fixedDt;
    }

    const alpha = Math.min(1, Math.max(0, this.accumulator / this.fixedDt));
    this.callbacks.onUpdate(clampedDt, alpha);
    this.callbacks.onRender();

    const endMs =
      typeof performance !== 'undefined' ? performance.now() : Date.now();
    this.lastCpuFrameMs = endMs - startMs;

    return { steps, alpha };
  }

  private scheduleNextFrame(): void {
    if (!this.running || typeof requestAnimationFrame !== 'function') return;
    this.rafId = requestAnimationFrame(this.onAnimationFrame);
  }

  private readonly onAnimationFrame = (nowMs: number): void => {
    if (!this.running) return;
    this.rafId = null;

    if (typeof document !== 'undefined' && document.hidden) {
      this.lastTimestampMs = null;
      this.scheduleNextFrame();
      return;
    }

    if (this.lastTimestampMs === null) {
      this.lastTimestampMs = nowMs;
      this.scheduleNextFrame();
      return;
    }

    const intervalMs = Math.max(0, nowMs - this.lastTimestampMs);
    this.lastTimestampMs = nowMs;
    this.lastFrameIntervalMs = intervalMs;

    this.tick(intervalMs / 1000);
    this.scheduleNextFrame();
  };
}
