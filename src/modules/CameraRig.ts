import * as THREE from 'three';
import {
  createServiceToken,
  type IStageModule,
  type StageEngineContext,
} from '../core/types';
import {
  BVH_COLLIDER_REGISTRY_TOKEN,
  createBVHRaycastHit,
  type BVHColliderRegistry,
} from './BVHColliderRegistry';

export type MultiCameraMode = 'fps' | 'tps' | 'chase' | 'free';

export interface CameraRigOptions {
  readonly mode?: MultiCameraMode;
  readonly target?: THREE.Object3D | null;
  /** Registre BVH optionnel pour l'anti-clipping mural (résolu via `ctx.getService` sinon). */
  readonly colliderRegistry?: BVHColliderRegistry;
  readonly eyeHeight?: number;
  readonly thirdPersonDistance?: number;
  readonly thirdPersonHeightOffset?: number;
  readonly shoulderOffset?: number;
  readonly chaseDistance?: number;
  readonly chaseHeight?: number;
  readonly chaseStiffness?: number;
  readonly freeMoveSpeed?: number;
  /** Marge devant le mur lors de l'anti-clipping caméra (défaut : `0.25` m). */
  readonly clipMargin?: number;
  /** Distance minimale de rapprochement anti-clipping (défaut : `0.4` m). */
  readonly minClipDistance?: number;
  readonly initialYaw?: number;
  readonly initialPitch?: number;
  readonly maxPitchDeg?: number;
  readonly priority?: number;
}

export const CAMERA_RIG_V3_TOKEN = createServiceToken<CameraRig>(
  'stagecore:camera-rig',
);

const MODE_ORDER: readonly MultiCameraMode[] = ['fps', 'tps', 'chase', 'free'];

/**
 * Rig caméra multi-modes (`fps`, `tps`, `chase`, `free`) avec **anti-clipping mural**
 * par raycast sur `BVHColliderRegistry` en modes `tps` et `chase`.
 */
export class CameraRig implements IStageModule {
  public readonly id = 'stagecore:camera-rig';
  public readonly priority: number;

  private mode: MultiCameraMode;
  private target: THREE.Object3D | null;
  private colliderRegistry: BVHColliderRegistry | null;

  private readonly eyeHeight: number;
  private readonly thirdPersonDistance: number;
  private readonly thirdPersonHeightOffset: number;
  private readonly shoulderOffset: number;
  private readonly chaseDistance: number;
  private readonly chaseHeight: number;
  private readonly chaseStiffness: number;
  private readonly freeMoveSpeed: number;
  private readonly clipMargin: number;
  private readonly minClipDistance: number;
  private readonly maxPitchRad: number;

  private yaw: number;
  private pitch: number;
  private enabled = true;
  private antiClippingActive = false;
  private activeDistance = 0;

  // Vecteurs et structures pré-alloués hors boucle (0 allocation GC par frame).
  private readonly euler = new THREE.Euler(0, 0, 0, 'YXZ');
  private readonly pivotPos = new THREE.Vector3();
  private readonly desiredPos = new THREE.Vector3();
  private readonly offset = new THREE.Vector3();
  private readonly rayDir = new THREE.Vector3();
  private readonly targetForward = new THREE.Vector3();
  private readonly freeForward = new THREE.Vector3();
  private readonly freeRight = new THREE.Vector3();
  private readonly freeMove = new THREE.Vector3();
  private readonly rayHit = createBVHRaycastHit();

  public constructor(options: CameraRigOptions = {}) {
    this.mode = options.mode ?? 'fps';
    this.target = options.target ?? null;
    this.colliderRegistry = options.colliderRegistry ?? null;
    this.eyeHeight = options.eyeHeight ?? 1.65;
    this.thirdPersonDistance = options.thirdPersonDistance ?? 5.0;
    this.thirdPersonHeightOffset = options.thirdPersonHeightOffset ?? 0.35;
    this.shoulderOffset = options.shoulderOffset ?? 0.45;
    this.chaseDistance = options.chaseDistance ?? 6.5;
    this.chaseHeight = options.chaseHeight ?? 2.4;
    this.chaseStiffness = options.chaseStiffness ?? 8.0;
    this.freeMoveSpeed = options.freeMoveSpeed ?? 12.0;
    this.clipMargin = options.clipMargin ?? 0.25;
    this.minClipDistance = options.minClipDistance ?? 0.4;
    this.yaw = options.initialYaw ?? 0;
    this.pitch = options.initialPitch ?? 0;
    this.maxPitchRad = THREE.MathUtils.degToRad(options.maxPitchDeg ?? 85);
    this.priority = options.priority ?? 30;
  }

  public getMode(): MultiCameraMode {
    return this.mode;
  }

  public setMode(mode: MultiCameraMode): void {
    this.mode = mode;
    this.syncTargetVisibility();
  }

  public cycleMode(): MultiCameraMode {
    const idx = MODE_ORDER.indexOf(this.mode);
    const next = MODE_ORDER[(idx + 1) % MODE_ORDER.length]!;
    this.setMode(next);
    return next;
  }

  public toggleFpsTps(): MultiCameraMode {
    const next: MultiCameraMode = this.mode === 'fps' ? 'tps' : 'fps';
    this.setMode(next);
    return next;
  }

  public setTarget(target: THREE.Object3D | null): void {
    this.target = target;
    this.syncTargetVisibility();
  }

  public setColliderRegistry(registry: BVHColliderRegistry | null): void {
    this.colliderRegistry = registry;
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

  public getActiveDistance(): number {
    return this.activeDistance;
  }

  public isAntiClippingActive(): boolean {
    return this.antiClippingActive;
  }

  public setOrientation(yaw: number, pitch: number): void {
    this.yaw = yaw;
    this.pitch = Math.max(-this.maxPitchRad, Math.min(this.maxPitchRad, pitch));
  }

  public onInit(ctx: StageEngineContext): void {
    ctx.registerService(CAMERA_RIG_V3_TOKEN, this);
    if (!this.colliderRegistry) {
      this.colliderRegistry =
        ctx.getService(BVH_COLLIDER_REGISTRY_TOKEN) ?? null;
    }
    this.syncTargetVisibility();
    this.applyTransform(ctx.camera, 1 / 60);
  }

  public onUpdate(dt: number, _alpha: number, ctx: StageEngineContext): void {
    if (!this.enabled) return;

    if (!this.colliderRegistry) {
      this.colliderRegistry =
        ctx.getService(BVH_COLLIDER_REGISTRY_TOKEN) ?? null;
    }

    if (ctx.input.isActionJustPressed('toggleCamera')) {
      // V = bascule FPS <-> TPS uniquement. 'chase' (véhicule) et 'free' (noclip)
      // s'activent explicitement via setMode() pour ne pas piéger le joueur.
      if (this.mode === 'fps' || this.mode === 'tps') {
        this.setMode(this.mode === 'fps' ? 'tps' : 'fps');
      }
    }

    if (ctx.input.lookX !== 0 || ctx.input.lookY !== 0) {
      this.yaw -= ctx.input.lookX;
      this.pitch = Math.max(
        -this.maxPitchRad,
        Math.min(this.maxPitchRad, this.pitch - ctx.input.lookY),
      );
    }

    if (this.mode === 'free') {
      this.updateFreeCamera(dt, ctx);
      return;
    }

    this.applyTransform(ctx.camera, dt);
  }

  public onDispose(): void {
    if (this.target) {
      this.target.visible = true;
    }
    this.colliderRegistry = null;
  }

  /**
   * Calcule et applique la position/orientation caméra pour le mode courant (`fps`, `tps`, `chase`).
   * Exécute le raycast anti-clipping BVH en modes `tps` et `chase`.
   */
  public applyTransform(camera: THREE.PerspectiveCamera, dt = 1 / 60): void {
    this.antiClippingActive = false;
    this.activeDistance = 0;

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

    if (this.mode === 'tps') {
      this.euler.set(this.pitch, this.yaw, 0, 'YXZ');
      this.offset.set(
        this.shoulderOffset,
        this.thirdPersonHeightOffset,
        this.thirdPersonDistance,
      );
      this.offset.applyEuler(this.euler);
      this.desiredPos.copy(this.pivotPos).add(this.offset);

      this.resolveAntiClipping(camera, this.pivotPos, this.desiredPos);
      camera.lookAt(this.pivotPos);
      return;
    }

    if (this.mode === 'chase') {
      // Mode poursuite (prêt pour véhicules v0.3) : suit l'axe arrière de la cible avec amortissement
      if (this.target) {
        this.targetForward.set(0, 0, -1).applyQuaternion(this.target.quaternion);
      } else {
        this.targetForward.set(-Math.sin(this.yaw), 0, -Math.cos(this.yaw));
      }
      this.targetForward.y = 0;
      if (this.targetForward.lengthSq() < 1e-6) {
        this.targetForward.set(0, 0, -1);
      } else {
        this.targetForward.normalize();
      }

      this.desiredPos
        .copy(this.pivotPos)
        .addScaledVector(this.targetForward, -this.chaseDistance);
      this.desiredPos.y += this.chaseHeight - this.eyeHeight * 0.5;

      const blend = 1 - Math.exp(-this.chaseStiffness * Math.max(0, dt));
      if (camera.position.lengthSq() > 1e-6) {
        this.desiredPos.lerpVectors(camera.position, this.desiredPos, blend);
      }

      this.resolveAntiClipping(camera, this.pivotPos, this.desiredPos);
      camera.lookAt(this.pivotPos);
    }
  }

  private resolveAntiClipping(
    camera: THREE.PerspectiveCamera,
    pivot: THREE.Vector3,
    desired: THREE.Vector3,
  ): void {
    this.rayDir.subVectors(desired, pivot);
    const desiredDist = this.rayDir.length();
    if (desiredDist < 1e-5) {
      camera.position.copy(pivot);
      this.activeDistance = 0;
      return;
    }

    this.rayDir.multiplyScalar(1 / desiredDist);
    let finalDist = desiredDist;

    if (
      this.colliderRegistry &&
      this.colliderRegistry.colliderCount > 0 &&
      this.colliderRegistry.raycast(pivot, this.rayDir, desiredDist, this.rayHit)
    ) {
      const clippedDist = Math.max(
        this.minClipDistance,
        this.rayHit.distance - this.clipMargin,
      );
      if (clippedDist < finalDist) {
        finalDist = clippedDist;
        this.antiClippingActive = true;
      }
    }

    this.activeDistance = finalDist;
    camera.position.copy(pivot).addScaledVector(this.rayDir, finalDist);
  }

  private updateFreeCamera(dt: number, ctx: StageEngineContext): void {
    const { input, camera } = ctx;
    this.antiClippingActive = false;
    this.activeDistance = 0;

    this.euler.set(this.pitch, this.yaw, 0, 'YXZ');
    camera.quaternion.setFromEuler(this.euler);

    camera.getWorldDirection(this.freeForward);
    this.freeRight.crossVectors(this.freeForward, camera.up).normalize();

    this.freeMove.set(0, 0, 0);
    if (input.moveY !== 0) {
      this.freeMove.addScaledVector(this.freeForward, input.moveY);
    }
    if (input.moveX !== 0) {
      this.freeMove.addScaledVector(this.freeRight, input.moveX);
    }
    if (input.isActionPressed('jump')) this.freeMove.y += 1;
    if (input.isActionPressed('crouch')) this.freeMove.y -= 1;

    if (this.freeMove.lengthSq() > 1e-6) {
      this.freeMove.normalize();
      const boost = input.isActionPressed('sprint') ? 2.2 : 1;
      camera.position.addScaledVector(
        this.freeMove,
        this.freeMoveSpeed * boost * dt,
      );
    }
  }

  private syncTargetVisibility(): void {
    if (!this.target) return;
    this.target.visible = this.mode !== 'fps';
  }
}
