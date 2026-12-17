import * as THREE from 'three';
import {
  createServiceToken,
  type IStageModule,
  type StageEngineContext,
} from '../../core/types';

export interface OrbitalCameraBounds {
  readonly minX: number;
  readonly maxX: number;
  readonly minZ: number;
  readonly maxZ: number;
}

export interface OrbitalCameraRigOptions {
  readonly initialTarget?: THREE.Vector3;
  readonly initialDistance?: number;
  readonly minDistance?: number;
  readonly maxDistance?: number;
  readonly initialYaw?: number;
  readonly initialPitchDeg?: number;
  readonly minPitchDeg?: number;
  readonly maxPitchDeg?: number;
  readonly bounds?: OrbitalCameraBounds;
  readonly panSpeed?: number;
  readonly orbitSpeed?: number;
  readonly damping?: number;
  readonly enableKeyboardAndGamepad?: boolean;
  readonly priority?: number;
}

export const ORBITAL_CAMERA_RIG_TOKEN = createServiceToken<OrbitalCameraRig>(
  'stagecore:orbital-camera-rig',
);

const MIN_PITCH_LIMIT_DEG = 1;
const MAX_PITCH_LIMIT_DEG = 89;

function clamp(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, value));
}

/**
 * Rig caméra orbitale en vue carte / diorama inclinée (sans avatar requis).
 * Piloté en coordonnées sphériques autour d'un point cible `(x, y, z)` avec
 * amortissement exponentiel indépendant du framerate (60 Hz / 120 Hz).
 *
 * Isolé sous `@stagecore/engine/modules/map` (**0 octet** si non importé).
 */
export class OrbitalCameraRig implements IStageModule {
  public readonly id = 'stagecore:orbital-camera-rig';
  public readonly priority: number;

  private readonly minDistance: number;
  private readonly maxDistance: number;
  private readonly minPitchRad: number;
  private readonly maxPitchRad: number;
  private readonly bounds: OrbitalCameraBounds | null;
  private readonly panSpeed: number;
  private readonly orbitSpeed: number;
  private readonly damping: number;
  private readonly enableKeyboardAndGamepad: boolean;

  private readonly desiredTarget = new THREE.Vector3();
  private readonly currentTarget = new THREE.Vector3();

  private desiredDistance: number;
  private currentDistance: number;
  private desiredYaw: number;
  private currentYaw: number;
  private desiredPitch: number;
  private currentPitch: number;

  private enabled = true;
  private lastFovRad = THREE.MathUtils.degToRad(50);

  public constructor(options: OrbitalCameraRigOptions = {}) {
    this.priority = options.priority ?? 30;
    this.minDistance = Math.max(0.1, options.minDistance ?? 8);
    this.maxDistance = Math.max(this.minDistance, options.maxDistance ?? 90);

    const minPitchDeg = clamp(
      options.minPitchDeg ?? 22,
      MIN_PITCH_LIMIT_DEG,
      MAX_PITCH_LIMIT_DEG,
    );
    const maxPitchDeg = clamp(
      options.maxPitchDeg ?? 80,
      minPitchDeg,
      MAX_PITCH_LIMIT_DEG,
    );
    this.minPitchRad = THREE.MathUtils.degToRad(minPitchDeg);
    this.maxPitchRad = THREE.MathUtils.degToRad(maxPitchDeg);

    this.bounds = options.bounds
      ? {
          minX: Math.min(options.bounds.minX, options.bounds.maxX),
          maxX: Math.max(options.bounds.minX, options.bounds.maxX),
          minZ: Math.min(options.bounds.minZ, options.bounds.maxZ),
          maxZ: Math.max(options.bounds.minZ, options.bounds.maxZ),
        }
      : null;

    this.panSpeed = Math.max(0, options.panSpeed ?? 24);
    this.orbitSpeed = Math.max(0, options.orbitSpeed ?? 1.8);
    this.damping = Math.max(0, options.damping ?? 12);
    this.enableKeyboardAndGamepad = options.enableKeyboardAndGamepad ?? true;

    if (options.initialTarget) {
      this.desiredTarget.copy(options.initialTarget);
    }
    this.clampTarget(this.desiredTarget);
    this.currentTarget.copy(this.desiredTarget);

    this.desiredDistance = clamp(
      options.initialDistance ?? 28,
      this.minDistance,
      this.maxDistance,
    );
    this.currentDistance = this.desiredDistance;

    this.desiredYaw = options.initialYaw ?? Math.PI / 4;
    this.currentYaw = this.desiredYaw;

    this.desiredPitch = clamp(
      THREE.MathUtils.degToRad(options.initialPitchDeg ?? 48),
      this.minPitchRad,
      this.maxPitchRad,
    );
    this.currentPitch = this.desiredPitch;
  }

  /**
   * Projette un delta écran en pixels en déplacement planaire X/Z proportionnel
   * à la distance caméra et aligné sur le `yaw` courant.
   */
  public panByScreenDelta(
    dxPixels: number,
    dyPixels: number,
    viewportHeight: number,
  ): void {
    if (
      !Number.isFinite(dxPixels) ||
      !Number.isFinite(dyPixels) ||
      !Number.isFinite(viewportHeight)
    ) {
      return;
    }

    const safeHeight = Math.max(1, viewportHeight);
    const worldPerPixel =
      (2 * this.desiredDistance * Math.tan(this.lastFovRad * 0.5)) / safeHeight;

    const cosYaw = Math.cos(this.desiredYaw);
    const sinYaw = Math.sin(this.desiredYaw);

    // Glisser vers la droite tire la carte à droite -> cible vers -rightXZ.
    // Glisser vers le bas tire la carte vers le bas -> cible vers +forwardXZ.
    const dx = (-dxPixels * cosYaw - dyPixels * sinYaw) * worldPerPixel;
    const dz = (dxPixels * sinYaw - dyPixels * cosYaw) * worldPerPixel;

    this.panWorld(dx, dz);
  }

  public panWorld(dx: number, dz: number): void {
    if (!Number.isFinite(dx) || !Number.isFinite(dz)) return;
    this.desiredTarget.x += dx;
    this.desiredTarget.z += dz;
    this.clampTarget(this.desiredTarget);
  }

  public orbitBy(deltaYawRad: number, deltaPitchRad: number): void {
    if (!Number.isFinite(deltaYawRad) || !Number.isFinite(deltaPitchRad)) return;
    this.desiredYaw += deltaYawRad;
    this.desiredPitch = clamp(
      this.desiredPitch + deltaPitchRad,
      this.minPitchRad,
      this.maxPitchRad,
    );
  }

  public zoomByFactor(scaleFactor: number): void {
    if (!Number.isFinite(scaleFactor) || scaleFactor <= 0) return;
    this.desiredDistance = clamp(
      this.desiredDistance * scaleFactor,
      this.minDistance,
      this.maxDistance,
    );
  }

  public zoomByDelta(deltaDistance: number): void {
    if (!Number.isFinite(deltaDistance)) return;
    this.desiredDistance = clamp(
      this.desiredDistance + deltaDistance,
      this.minDistance,
      this.maxDistance,
    );
  }

  public focusOn(x: number, z: number, y?: number, instant = false): void {
    if (!Number.isFinite(x) || !Number.isFinite(z)) return;
    this.desiredTarget.x = x;
    this.desiredTarget.z = z;
    if (y !== undefined && Number.isFinite(y)) {
      this.desiredTarget.y = y;
    }
    this.clampTarget(this.desiredTarget);

    if (instant) {
      this.currentTarget.copy(this.desiredTarget);
    }
  }

  public setEnabled(enabled: boolean): void {
    this.enabled = enabled;
  }

  public isEnabled(): boolean {
    return this.enabled;
  }

  public getTarget(out = new THREE.Vector3()): THREE.Vector3 {
    return out.copy(this.currentTarget);
  }

  public getDesiredTarget(out = new THREE.Vector3()): THREE.Vector3 {
    return out.copy(this.desiredTarget);
  }

  public getDistance(): number {
    return this.currentDistance;
  }

  public getYaw(): number {
    return this.currentYaw;
  }

  public getPitch(): number {
    return this.currentPitch;
  }

  public getDesiredDistance(): number {
    return this.desiredDistance;
  }

  public getDesiredYaw(): number {
    return this.desiredYaw;
  }

  public getDesiredPitch(): number {
    return this.desiredPitch;
  }

  public onInit(ctx: StageEngineContext): void {
    ctx.registerService(ORBITAL_CAMERA_RIG_TOKEN, this);
    this.applyTransform(ctx.camera, 0);
  }

  public onUpdate(dt: number, _alpha: number, ctx: StageEngineContext): void {
    if (!this.enabled) return;

    if (this.enableKeyboardAndGamepad) {
      const { moveX, moveY, lookX, lookY } = ctx.input;
      if (moveX !== 0 || moveY !== 0) {
        const moveStep = this.panSpeed * dt;
        const cosYaw = Math.cos(this.desiredYaw);
        const sinYaw = Math.sin(this.desiredYaw);
        const dx = (moveX * cosYaw - moveY * sinYaw) * moveStep;
        const dz = (-moveX * sinYaw - moveY * cosYaw) * moveStep;
        this.panWorld(dx, dz);
      }

      if (lookX !== 0 || lookY !== 0) {
        this.orbitBy(-lookX * this.orbitSpeed, -lookY * this.orbitSpeed);
      }
    }

    this.applyTransform(ctx.camera, dt);
  }

  /**
   * Interpole les paramètres sphériques selon un amortissement exponentiel
   * indépendant du framerate et applique la transformation sur la caméra.
   */
  public applyTransform(camera: THREE.PerspectiveCamera, dt = 1 / 60): void {
    const safeDt = Math.max(0, dt);
    const alpha =
      this.damping <= 0
        ? 1
        : safeDt === 0
          ? 0
          : 1 - Math.exp(-this.damping * safeDt);

    if (alpha > 0) {
      this.currentTarget.lerp(this.desiredTarget, alpha);
      this.currentDistance +=
        (this.desiredDistance - this.currentDistance) * alpha;
      this.currentYaw += (this.desiredYaw - this.currentYaw) * alpha;
      this.currentPitch += (this.desiredPitch - this.currentPitch) * alpha;
    }

    if (Number.isFinite(camera.fov) && camera.fov > 0) {
      this.lastFovRad = THREE.MathUtils.degToRad(camera.fov);
    }

    const horizDist = this.currentDistance * Math.cos(this.currentPitch);
    const camX = this.currentTarget.x + Math.sin(this.currentYaw) * horizDist;
    const camY = this.currentTarget.y + Math.sin(this.currentPitch) * this.currentDistance;
    const camZ = this.currentTarget.z + Math.cos(this.currentYaw) * horizDist;

    camera.position.set(camX, camY, camZ);
    camera.lookAt(this.currentTarget);
    camera.updateMatrixWorld();
  }

  private clampTarget(target: THREE.Vector3): void {
    if (!this.bounds) return;
    target.x = clamp(target.x, this.bounds.minX, this.bounds.maxX);
    target.z = clamp(target.z, this.bounds.minZ, this.bounds.maxZ);
  }
}
