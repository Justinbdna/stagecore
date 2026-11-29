import * as THREE from 'three';
import {
  createServiceToken,
  type IStageModule,
  type StageEngineContext,
} from '../core/types';

export type CameraRigMode = 'fps' | 'tps';

export interface BasicCameraRigOptions {
  readonly mode?: CameraRigMode;
  readonly target?: THREE.Object3D | null;
  readonly eyeHeight?: number;
  readonly thirdPersonDistance?: number;
  readonly thirdPersonHeightOffset?: number;
  readonly minFloorY?: number;
  readonly initialYaw?: number;
  readonly initialPitch?: number;
  readonly maxPitchDeg?: number;
}

export const CAMERA_RIG_TOKEN = createServiceToken<BasicCameraRig>(
  'stagecore:basic-camera-rig',
);

/**
 * Rig caméra minimaliste première/troisième personne (FPS / TPS).
 * Expose un `yaw` propre pour garantir une projection planaire stricte X/Z
 * dans `BasicCharacterController`.
 */
export class BasicCameraRig implements IStageModule {
  public readonly id = 'stagecore:basic-camera-rig';
  public readonly priority = 30;

  private mode: CameraRigMode;
  private target: THREE.Object3D | null;
  private readonly eyeHeight: number;
  private readonly thirdPersonDistance: number;
  private readonly thirdPersonHeightOffset: number;
  private readonly minFloorY: number;
  private readonly maxPitchRad: number;

  private yaw: number;
  private pitch: number;
  private enabled = true;

  // Objets pré-alloués hors boucle (0 allocation GC par frame).
  private readonly euler = new THREE.Euler(0, 0, 0, 'YXZ');
  private readonly pivotPos = new THREE.Vector3();
  private readonly offset = new THREE.Vector3();

  public constructor(options: BasicCameraRigOptions = {}) {
    this.mode = options.mode ?? 'fps';
    this.target = options.target ?? null;
    this.eyeHeight = options.eyeHeight ?? 1.65;
    this.thirdPersonDistance = options.thirdPersonDistance ?? 5.5;
    this.thirdPersonHeightOffset = options.thirdPersonHeightOffset ?? 0.35;
    this.minFloorY = options.minFloorY ?? 0.3;
    this.yaw = options.initialYaw ?? 0;
    this.pitch = options.initialPitch ?? 0;
    this.maxPitchRad = THREE.MathUtils.degToRad(options.maxPitchDeg ?? 85);
  }

  public getMode(): CameraRigMode {
    return this.mode;
  }

  public setMode(mode: CameraRigMode): void {
    this.mode = mode;
    this.syncTargetVisibility();
  }

  public toggleMode(): CameraRigMode {
    this.setMode(this.mode === 'fps' ? 'tps' : 'fps');
    return this.mode;
  }

  public setTarget(target: THREE.Object3D | null): void {
    this.target = target;
    this.syncTargetVisibility();
  }

  public setEnabled(enabled: boolean): void {
    this.enabled = enabled;
    if (enabled) {
      this.syncTargetVisibility();
    } else if (this.target) {
      this.target.visible = true;
    }
  }

  public isEnabled(): boolean {
    return this.enabled;
  }

  public getYaw(): number {
    return this.yaw;
  }

  public getPitch(): number {
    return this.pitch;
  }

  public setOrientation(yaw: number, pitch: number): void {
    this.yaw = yaw;
    this.pitch = Math.max(-this.maxPitchRad, Math.min(this.maxPitchRad, pitch));
  }

  public onInit(ctx: StageEngineContext): void {
    ctx.registerService(CAMERA_RIG_TOKEN, this);
    this.syncTargetVisibility();
    this.applyCameraTransform(ctx.camera);
  }

  public onUpdate(_dt: number, _alpha: number, ctx: StageEngineContext): void {
    if (!this.enabled) return;

    if (ctx.input.isActionJustPressed('toggleCamera')) {
      this.toggleMode();
    }

    if (ctx.input.lookX !== 0 || ctx.input.lookY !== 0) {
      this.yaw -= ctx.input.lookX;
      this.pitch = Math.max(
        -this.maxPitchRad,
        Math.min(this.maxPitchRad, this.pitch - ctx.input.lookY),
      );
    }

    this.applyCameraTransform(ctx.camera);
  }

  public onDispose(): void {
    if (this.target) {
      this.target.visible = true;
    }
  }

  private syncTargetVisibility(): void {
    if (!this.target) return;
    this.target.visible = this.mode === 'tps';
  }

  private applyCameraTransform(camera: THREE.PerspectiveCamera): void {
    if (this.target) {
      this.pivotPos.copy(this.target.position);
      this.pivotPos.y += this.eyeHeight;
    } else {
      this.pivotPos.set(0, this.eyeHeight, 0);
    }

    if (this.mode === 'fps') {
      camera.position.copy(this.pivotPos);
      this.euler.set(this.pitch, this.yaw, 0, 'YXZ');
      camera.quaternion.setFromEuler(this.euler);
      return;
    }

    // Troisième personne : orbite derrière le personnage sans jamais passer sous le sol.
    this.euler.set(this.pitch, this.yaw, 0, 'YXZ');
    this.offset.set(0, this.thirdPersonHeightOffset, this.thirdPersonDistance);
    this.offset.applyEuler(this.euler);

    camera.position.copy(this.pivotPos).add(this.offset);
    if (camera.position.y < this.minFloorY) {
      camera.position.y = this.minFloorY;
    }
    camera.lookAt(this.pivotPos);
  }
}
