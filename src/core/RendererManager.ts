import * as THREE from 'three';
import type { ITypedEventBus } from './types';

export interface RendererManagerOptions {
  readonly canvas: HTMLCanvasElement;
  readonly camera: THREE.PerspectiveCamera;
  readonly events?: ITypedEventBus;
  /** Plafond DPR verrouillé une seule fois au boot (défaut : 1.5). */
  readonly maxPixelRatio?: number;
  readonly antialias?: boolean;
  readonly shadows?: boolean;
  readonly onResize?: (width: number, height: number) => void;
  /** Fabrique optionnelle de renderer pour les tests headless (défaut : THREE.WebGLRenderer). */
  readonly rendererFactory?: (canvas: HTMLCanvasElement) => THREE.WebGLRenderer;
}

/**
 * Gère le `THREE.WebGLRenderer` moderne (`SRGBColorSpace`) avec un DPR
 * verrouillé une seule fois au démarrage.
 *
 * Garde-fou Safari iOS (WebKit Bug #219780) :
 * - Ne jamais modifier `canvas.width`/`canvas.height` ni rappeler
 *   `setPixelRatio()` dans la boucle de rendu.
 * - Redimensionnement uniquement sur vrai événement `resize` debouncé par rAF
 *   et uniquement si les dimensions CSS ont effectivement changé.
 */
export class RendererManager {
  public readonly renderer: THREE.WebGLRenderer;
  public readonly lockedPixelRatio: number;

  private readonly canvas: HTMLCanvasElement;
  private readonly camera: THREE.PerspectiveCamera;
  private readonly events?: ITypedEventBus;
  private readonly onResizeCallback?: (width: number, height: number) => void;
  private width: number;
  private height: number;
  private resizeRafId: number | null = null;
  private contextLost = false;
  private disposed = false;

  public constructor(options: RendererManagerOptions) {
    this.canvas = options.canvas;
    this.camera = options.camera;
    this.events = options.events;
    this.onResizeCallback = options.onResize;

    const maxPixelRatio = options.maxPixelRatio ?? 1.5;
    const rawDpr =
      typeof window !== 'undefined' && typeof window.devicePixelRatio === 'number'
        ? window.devicePixelRatio
        : 1;
    this.lockedPixelRatio = Math.min(Math.max(rawDpr, 1), maxPixelRatio);

    this.renderer = options.rendererFactory
      ? options.rendererFactory(options.canvas)
      : new THREE.WebGLRenderer({
          canvas: options.canvas,
          antialias: options.antialias ?? true,
          powerPreference: 'high-performance',
        });

    this.renderer.outputColorSpace = THREE.SRGBColorSpace;
    this.renderer.shadowMap.enabled = options.shadows ?? false;
    // Verrouillé une seule fois au démarrage (anti-fuite WebKit #219780).
    this.renderer.setPixelRatio(this.lockedPixelRatio);

    const initialSize = this.readViewportSize();
    this.width = initialSize.width;
    this.height = initialSize.height;
    this.applyDimensions(this.width, this.height);

    if (typeof window !== 'undefined') {
      window.addEventListener('resize', this.handleWindowResize, {
        passive: true,
      });
    }

    this.canvas.addEventListener('webglcontextlost', this.handleContextLost);
    this.canvas.addEventListener(
      'webglcontextrestored',
      this.handleContextRestored,
    );
  }

  public get isContextLost(): boolean {
    return this.contextLost;
  }

  public getViewportSize(): { width: number; height: number } {
    return { width: this.width, height: this.height };
  }

  public render(scene: THREE.Scene): void {
    if (this.disposed || this.contextLost) return;
    this.renderer.render(scene, this.camera);
  }

  /**
   * Redimensionnement explicite (hors boucle de rendu uniquement).
   * Ignoré si les dimensions sont identiques pour éviter toute réallocation inutile.
   */
  public resize(width: number, height: number): void {
    if (this.disposed) return;
    const safeW = Math.max(1, Math.floor(width));
    const safeH = Math.max(1, Math.floor(height));
    if (safeW === this.width && safeH === this.height) return;

    this.width = safeW;
    this.height = safeH;
    this.applyDimensions(safeW, safeH);
    this.onResizeCallback?.(safeW, safeH);
    this.events?.emit('engine:resize', {
      width: safeW,
      height: safeH,
      dpr: this.lockedPixelRatio,
    });
  }

  public dispose(): void {
    if (this.disposed) return;
    this.disposed = true;

    this.canvas.removeEventListener('webglcontextlost', this.handleContextLost);
    this.canvas.removeEventListener(
      'webglcontextrestored',
      this.handleContextRestored,
    );

    if (typeof window !== 'undefined') {
      window.removeEventListener('resize', this.handleWindowResize);
    }
    if (this.resizeRafId !== null && typeof cancelAnimationFrame === 'function') {
      cancelAnimationFrame(this.resizeRafId);
      this.resizeRafId = null;
    }

    this.renderer.dispose();
  }

  private readonly handleContextLost = (event: Event): void => {
    event.preventDefault();
    if (this.disposed) return;
    this.contextLost = true;
    this.events?.emit('engine:contextLost');
  };

  private readonly handleContextRestored = (): void => {
    if (this.disposed) return;
    this.contextLost = false;
    this.events?.emit('engine:contextRestored');
  };

  private readonly handleWindowResize = (): void => {
    if (this.disposed || this.resizeRafId !== null) return;
    if (typeof requestAnimationFrame !== 'function') {
      const next = this.readViewportSize();
      this.resize(next.width, next.height);
      return;
    }
    this.resizeRafId = requestAnimationFrame(() => {
      this.resizeRafId = null;
      const next = this.readViewportSize();
      this.resize(next.width, next.height);
    });
  };

  private readViewportSize(): { width: number; height: number } {
    if (typeof window === 'undefined') {
      return { width: 1280, height: 720 };
    }
    return {
      width: Math.max(1, Math.floor(window.innerWidth)),
      height: Math.max(1, Math.floor(window.innerHeight)),
    };
  }

  private applyDimensions(width: number, height: number): void {
    this.camera.aspect = width / height;
    this.camera.updateProjectionMatrix();
    this.renderer.setSize(width, height, false);
  }
}
