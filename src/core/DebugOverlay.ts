import * as THREE from 'three';
import { MemoryManager } from './MemoryManager';
import {
  createServiceToken,
  type IStageModule,
  type StageEngineContext,
} from './types';

export interface DebugOverlayOptions {
  /** Touche de bascule (défaut : 'F3'). */
  readonly toggleKeyCode?: string;
  /** Vitesse de vol en mode noclip (unités / seconde). */
  readonly noclipSpeed?: number;
  /** Callback invoqué lors de l'activation/désactivation du mode noclip. */
  readonly onNoclipChange?: (enabled: boolean) => void;
}

interface DebugCustomAction {
  readonly folder: string;
  readonly label: string;
  readonly action: () => void;
}

interface LilGuiControllerLike {
  name(label: string): LilGuiControllerLike;
  listen(): LilGuiControllerLike;
  onChange(cb: (value: unknown) => void): LilGuiControllerLike;
}

interface LilGuiLike {
  domElement: HTMLElement;
  addFolder(title: string): LilGuiLike;
  add(
    obj: object,
    prop: string,
    min?: number,
    max?: number,
    step?: number,
  ): LilGuiControllerLike;
  destroy(): void;
}

interface StatsLike {
  dom: HTMLElement;
  update(): void;
}

export const DEBUG_OVERLAY_TOKEN = createServiceToken<DebugOverlay>(
  'stagecore:debug-overlay',
);

const MAX_PITCH = THREE.MathUtils.degToRad(89);

/**
 * Panneau de diagnostic activable via `F3` (masqué par défaut).
 * Charge dynamiquement `Stats.js` et `lil-gui` uniquement à la première ouverture
 * afin de préserver un surcoût de 0 Ko au boot lorsque fermé ou non importé.
 */
export class DebugOverlay implements IStageModule {
  public readonly id = 'stagecore:debug-overlay';
  public readonly priority = 100;

  private readonly toggleKeyCode: string;
  private readonly onNoclipChange?: (enabled: boolean) => void;
  private readonly customActions: DebugCustomAction[] = [];

  private ctx: StageEngineContext | null = null;
  private visible = false;
  private initializedUI = false;
  private initializingUI = false;
  private gui: LilGuiLike | null = null;
  private stats: StatsLike | null = null;
  private customFolders = new Map<string, LilGuiLike>();

  private readonly metrics = {
    drawCalls: 0,
    triangles: 0,
    geometries: 0,
    textures: 0,
    trackedScopes: 0,
  };

  private readonly noclipState = {
    enabled: false,
    speed: 12,
  };

  // Vecteurs pré-alloués pour le mode noclip (0 allocation GC par frame).
  private readonly noclipEuler = new THREE.Euler(0, 0, 0, 'YXZ');
  private readonly noclipForward = new THREE.Vector3();
  private readonly noclipRight = new THREE.Vector3();
  private readonly noclipMove = new THREE.Vector3();

  public constructor(options: DebugOverlayOptions = {}) {
    this.toggleKeyCode = options.toggleKeyCode ?? 'F3';
    this.noclipState.speed = options.noclipSpeed ?? 12;
    this.onNoclipChange = options.onNoclipChange;
  }

  public get isVisible(): boolean {
    return this.visible;
  }

  public get isNoclipEnabled(): boolean {
    return this.noclipState.enabled;
  }

  public addAction(folder: string, label: string, action: () => void): this {
    const entry: DebugCustomAction = { folder, label, action };
    this.customActions.push(entry);
    if (this.initializedUI && this.gui) {
      this.mountCustomAction(entry);
    }
    return this;
  }

  public setNoclip(enabled: boolean): void {
    if (this.noclipState.enabled === enabled) return;
    this.noclipState.enabled = enabled;
    if (enabled && this.ctx) {
      this.noclipEuler.setFromQuaternion(this.ctx.camera.quaternion, 'YXZ');
    }
    this.onNoclipChange?.(enabled);
  }

  public async toggle(): Promise<void> {
    this.visible = !this.visible;
    if (this.visible && !this.initializedUI) {
      await this.initUI();
    }
    this.syncVisibility();
  }

  public onInit(ctx: StageEngineContext): void {
    this.ctx = ctx;
    ctx.registerService(DEBUG_OVERLAY_TOKEN, this);
    if (typeof window !== 'undefined') {
      window.addEventListener('keydown', this.handleKeyDown);
    }
  }

  public onUpdate(dt: number, _alpha: number, ctx: StageEngineContext): void {
    if (this.noclipState.enabled) {
      this.updateNoclipCamera(dt, ctx);
    }

    if (!this.visible || !this.initializedUI) return;

    this.stats?.update();
    const info = ctx.renderer.info;
    this.metrics.drawCalls = info.render.calls;
    this.metrics.triangles = info.render.triangles;
    this.metrics.geometries = info.memory.geometries;
    this.metrics.textures = info.memory.textures;
    this.metrics.trackedScopes =
      ctx.memory instanceof MemoryManager ? ctx.memory.getCounts().scopes : 0;
  }

  public onDispose(): void {
    if (typeof window !== 'undefined') {
      window.removeEventListener('keydown', this.handleKeyDown);
    }
    if (this.noclipState.enabled) {
      this.setNoclip(false);
    }
    this.gui?.destroy();
    this.gui = null;
    this.stats?.dom.remove();
    this.stats = null;
    this.customFolders.clear();
    this.initializedUI = false;
    this.ctx = null;
  }

  private readonly handleKeyDown = (event: KeyboardEvent): void => {
    if (event.code !== this.toggleKeyCode) return;
    event.preventDefault();
    void this.toggle();
  };

  private async initUI(): Promise<void> {
    if (this.initializedUI || this.initializingUI) return;
    if (typeof document === 'undefined') return;
    this.initializingUI = true;

    try {
      const [{ default: GUI }, { default: Stats }] = await Promise.all([
        import('lil-gui'),
        import('three/examples/jsm/libs/stats.module.js'),
      ]);

      const stats = new Stats() as unknown as StatsLike;
      stats.dom.style.position = 'fixed';
      stats.dom.style.top = '8px';
      stats.dom.style.left = '8px';
      stats.dom.style.zIndex = '10000';
      document.body.appendChild(stats.dom);
      this.stats = stats;

      const gui = new GUI({ title: 'StageCore Debug (F3)' }) as unknown as LilGuiLike;
      gui.domElement.style.zIndex = '10000';
      this.gui = gui;

      const perfFolder = gui.addFolder('Renderer & VRAM');
      perfFolder.add(this.metrics, 'drawCalls').name('Draw Calls').listen();
      perfFolder.add(this.metrics, 'triangles').name('Triangles').listen();
      perfFolder.add(this.metrics, 'geometries').name('Geometries').listen();
      perfFolder.add(this.metrics, 'textures').name('Textures').listen();
      perfFolder.add(this.metrics, 'trackedScopes').name('Memory Scopes').listen();

      const camFolder = gui.addFolder('Camera & Noclip');
      camFolder
        .add(this.noclipState, 'enabled')
        .name('Noclip (Free-Cam)')
        .listen()
        .onChange((val: unknown) => {
          const next = Boolean(val);
          if (next && this.ctx) {
            this.noclipEuler.setFromQuaternion(this.ctx.camera.quaternion, 'YXZ');
          }
          this.onNoclipChange?.(next);
        });
      camFolder
        .add(this.noclipState, 'speed', 2, 60, 1)
        .name('Noclip Speed');

      for (let i = 0; i < this.customActions.length; i++) {
        const entry = this.customActions[i];
        if (entry) this.mountCustomAction(entry);
      }

      this.initializedUI = true;
      this.syncVisibility();
    } finally {
      this.initializingUI = false;
    }
  }

  private mountCustomAction(entry: DebugCustomAction): void {
    if (!this.gui) return;
    let folder = this.customFolders.get(entry.folder);
    if (!folder) {
      folder = this.gui.addFolder(entry.folder);
      this.customFolders.set(entry.folder, folder);
    }
    const target = { run: entry.action };
    folder.add(target, 'run').name(entry.label);
  }

  private syncVisibility(): void {
    const display = this.visible ? 'block' : 'none';
    if (this.gui) this.gui.domElement.style.display = display;
    if (this.stats) this.stats.dom.style.display = display;
  }

  private updateNoclipCamera(dt: number, ctx: StageEngineContext): void {
    const { input, camera } = ctx;

    this.noclipEuler.y -= input.lookX;
    this.noclipEuler.x = Math.max(
      -MAX_PITCH,
      Math.min(MAX_PITCH, this.noclipEuler.x - input.lookY),
    );
    camera.quaternion.setFromEuler(this.noclipEuler);

    camera.getWorldDirection(this.noclipForward);
    this.noclipRight.crossVectors(this.noclipForward, camera.up).normalize();

    this.noclipMove.set(0, 0, 0);
    if (input.moveY !== 0) {
      this.noclipMove.addScaledVector(this.noclipForward, input.moveY);
    }
    if (input.moveX !== 0) {
      this.noclipMove.addScaledVector(this.noclipRight, input.moveX);
    }
    if (input.isActionPressed('jump')) {
      this.noclipMove.y += 1;
    }
    if (input.isActionPressed('crouch')) {
      this.noclipMove.y -= 1;
    }

    if (this.noclipMove.lengthSq() > 1e-6) {
      this.noclipMove.normalize();
      const boost = input.isActionPressed('sprint') ? 2.5 : 1;
      camera.position.addScaledVector(
        this.noclipMove,
        this.noclipState.speed * boost * dt,
      );
    }
  }
}
