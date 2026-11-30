import * as THREE from 'three';
import {
  createServiceToken,
  type IStageModule,
  type StageEngineContext,
} from '../core/types';
import { CAMERA_RIG_TOKEN } from './BasicCameraRig';
import {
  BVH_COLLIDER_REGISTRY_TOKEN,
  createCapsuleCollisionResult,
  type BVHColliderRegistry,
} from './BVHColliderRegistry';
import { CAMERA_RIG_V3_TOKEN } from './CameraRig';

export interface CharacterControllerOptions {
  readonly root?: THREE.Object3D;
  readonly initialPosition?: THREE.Vector3;
  /** Registre BVH optionnel (résolu automatiquement via `ctx.getService` sinon). */
  readonly colliderRegistry?: BVHColliderRegistry;
  readonly capsuleRadius?: number;
  readonly capsuleHeight?: number;
  readonly moveSpeed?: number;
  readonly sprintMultiplier?: number;
  readonly jumpSpeed?: number;
  readonly gravity?: number;
  /** Pente maximale franchissable en degrés (défaut : `48°`). */
  readonly maxSlopeDeg?: number;
  /** Hauteur maximale d'une marche franchissable automatiquement (défaut : `0.35` m). */
  readonly stepHeight?: number;
  /** Plancher de sécurité minimal si aucun collider ne se trouve sous le personnage (défaut : `-50`). */
  readonly minFallbackY?: number;
  /** Priorité du module `IStageModule` (défaut : `20`). */
  readonly priority?: number;
}

export const ADVANCED_CHARACTER_CONTROLLER_TOKEN =
  createServiceToken<CharacterController>('stagecore:character-controller');

/**
 * Contrôleur de personnage 3D sur `three-mesh-bvh` (`IStageModule`).
 *
 * - Déplacement planaire X/Z dérivé strictement du `yaw` caméra.
 * - Gravité, saut, détection de sol (`isGrounded`), pentes et marches résolus
 *   en pas fixe dans `onFixedUpdate(fixedDt)` contre `BVHColliderRegistry`.
 * - Interpolation `alpha` dans `onUpdate(dt, alpha)` garantissant un rendu
 *   fluide et un déterminisme physique identique en 60 Hz et 120 Hz ProMotion.
 */
export class CharacterController implements IStageModule {
  public readonly id = 'stagecore:character-controller';
  public readonly priority: number;

  public readonly root: THREE.Object3D;

  private readonly capsuleRadius: number;
  private readonly capsuleHeight: number;
  private readonly moveSpeed: number;
  private readonly sprintMultiplier: number;
  private readonly jumpSpeed: number;
  private readonly gravity: number;
  private readonly minGroundNormalY: number;
  private readonly stepHeight: number;
  private readonly minFallbackY: number;

  private colliderRegistry: BVHColliderRegistry | null;

  // États physiques et vecteurs pré-alloués (0 allocation GC par frame).
  private readonly previousPosition = new THREE.Vector3();
  private readonly currentPosition = new THREE.Vector3();
  private readonly segmentStart = new THREE.Vector3();
  private readonly segmentEnd = new THREE.Vector3();
  private readonly fallbackEuler = new THREE.Euler(0, 0, 0, 'YXZ');
  private readonly collisionResult = createCapsuleCollisionResult();

  private velocityY = 0;
  private grounded = false;
  private enabled = true;
  private lastSurfaceTag: string | undefined;

  public constructor(options: CharacterControllerOptions = {}) {
    this.root = options.root ?? new THREE.Group();
    this.colliderRegistry = options.colliderRegistry ?? null;
    this.capsuleRadius = options.capsuleRadius ?? 0.38;
    this.capsuleHeight = Math.max(
      this.capsuleRadius * 2 + 0.1,
      options.capsuleHeight ?? 1.75,
    );
    this.moveSpeed = options.moveSpeed ?? 6.5;
    this.sprintMultiplier = options.sprintMultiplier ?? 1.65;
    this.jumpSpeed = options.jumpSpeed ?? 7.8;
    this.gravity = options.gravity ?? 20;
    this.minGroundNormalY = Math.cos(
      THREE.MathUtils.degToRad(options.maxSlopeDeg ?? 48),
    );
    this.stepHeight = Math.max(0, options.stepHeight ?? 0.35);
    this.minFallbackY = options.minFallbackY ?? -50;
    this.priority = options.priority ?? 20;

    if (options.initialPosition) {
      this.currentPosition.copy(options.initialPosition);
    }
    this.previousPosition.copy(this.currentPosition);
    this.root.position.copy(this.currentPosition);
  }

  public get isGrounded(): boolean {
    return this.grounded;
  }

  public get verticalVelocity(): number {
    return this.velocityY;
  }

  public get surfaceTag(): string | undefined {
    return this.lastSurfaceTag;
  }

  public setColliderRegistry(registry: BVHColliderRegistry | null): void {
    this.colliderRegistry = registry;
  }

  public setEnabled(enabled: boolean): void {
    this.enabled = enabled;
  }

  public isEnabled(): boolean {
    return this.enabled;
  }

  public getPosition(target = new THREE.Vector3()): THREE.Vector3 {
    return target.copy(this.currentPosition);
  }

  public teleport(x: number, y: number, z: number): void {
    this.currentPosition.set(x, y, z);
    this.previousPosition.copy(this.currentPosition);
    this.root.position.copy(this.currentPosition);
    this.velocityY = 0;
    this.grounded = false;
  }

  public onInit(ctx: StageEngineContext): void {
    ctx.registerService(ADVANCED_CHARACTER_CONTROLLER_TOKEN, this);
    if (!this.colliderRegistry) {
      this.colliderRegistry =
        ctx.getService(BVH_COLLIDER_REGISTRY_TOKEN) ?? null;
    }
    if (!this.root.parent) {
      ctx.scene.add(this.root);
    }
  }

  public onFixedUpdate(fixedDt: number, ctx: StageEngineContext): void {
    if (!this.enabled) {
      this.previousPosition.copy(this.currentPosition);
      return;
    }

    if (!this.colliderRegistry) {
      this.colliderRegistry =
        ctx.getService(BVH_COLLIDER_REGISTRY_TOKEN) ?? null;
    }

    const v3Rig = ctx.getService(CAMERA_RIG_V3_TOKEN);
    const basicRig = ctx.getService(CAMERA_RIG_TOKEN);
    const yaw = v3Rig
      ? v3Rig.getYaw()
      : basicRig
        ? basicRig.getYaw()
        : this.fallbackEuler.setFromQuaternion(ctx.camera.quaternion, 'YXZ').y;

    this.stepFixed(
      fixedDt,
      ctx.input.moveX,
      ctx.input.moveY,
      yaw,
      ctx.input.isActionPressed('sprint'),
      ctx.input.isActionJustPressed('jump'),
    );
  }

  /**
   * Avance d'un pas physique déterministe `fixedDt`.
   * Peut être invoqué directement depuis les tests unitaires ou via `EngineLoop`.
   */
  public stepFixed(
    fixedDt: number,
    moveX: number,
    moveY: number,
    yaw: number,
    sprint: boolean,
    jumpJustPressed: boolean,
  ): void {
    this.previousPosition.copy(this.currentPosition);

    // 1. Déplacement planaire X/Z dérivé strictement du yaw
    const forwardX = -Math.sin(yaw);
    const forwardZ = -Math.cos(yaw);
    const rightX = Math.cos(yaw);
    const rightZ = -Math.sin(yaw);

    let dirX = rightX * moveX + forwardX * moveY;
    let dirZ = rightZ * moveX + forwardZ * moveY;

    const lengthSq = dirX * dirX + dirZ * dirZ;
    let dx = 0;
    let dz = 0;
    if (lengthSq > 1e-6) {
      const mag = Math.sqrt(lengthSq);
      if (mag > 1) {
        dirX /= mag;
        dirZ /= mag;
      }
      const speed = this.moveSpeed * (sprint ? this.sprintMultiplier : 1);
      dx = dirX * speed * fixedDt;
      dz = dirZ * speed * fixedDt;
    }

    // 2. Saut & gravité
    if (this.grounded && jumpJustPressed) {
      this.velocityY = this.jumpSpeed;
      this.grounded = false;
    }

    this.velocityY -= this.gravity * fixedDt;

    // 3. Intégration & résolution capsule vs BVH
    const prevY = this.currentPosition.y;
    const wasGrounded = this.grounded;

    this.currentPosition.x += dx;
    this.currentPosition.z += dz;
    this.currentPosition.y += this.velocityY * fixedDt;

    const registry = this.colliderRegistry;
    if (registry && registry.colliderCount > 0) {
      this.resolveCapsuleAtCurrentPosition(registry);

      // Franchissement automatique de petite marche (`stepHeight`) si bloqué horizontalement au sol
      if (
        wasGrounded &&
        this.stepHeight > 0 &&
        (Math.abs(dx) > 1e-5 || Math.abs(dz) > 1e-5) &&
        this.collisionResult.hitCount > 0 &&
        this.collisionResult.delta.y < this.stepHeight * 0.5
      ) {
        const horizBlocked =
          Math.abs(this.collisionResult.delta.x) > 1e-4 ||
          Math.abs(this.collisionResult.delta.z) > 1e-4;
        if (horizBlocked) {
          const savedX = this.currentPosition.x;
          const savedY = this.currentPosition.y;
          const savedZ = this.currentPosition.z;
          const savedGrounded = this.collisionResult.grounded;
          const savedDeltaY = this.collisionResult.delta.y;
          const savedSurface = this.collisionResult.surfaceTag;

          this.currentPosition.set(
            this.previousPosition.x + dx,
            prevY + this.stepHeight,
            this.previousPosition.z + dz,
          );
          this.resolveCapsuleAtCurrentPosition(registry);

          // Si la montée de marche a permis d'avancer sans toucher le plafond, on redescend au contact du sol.
          const movedSq =
            (this.currentPosition.x - this.previousPosition.x) ** 2 +
            (this.currentPosition.z - this.previousPosition.z) ** 2;
          const prevMovedSq =
            (savedX - this.previousPosition.x) ** 2 +
            (savedZ - this.previousPosition.z) ** 2;

          if (movedSq > prevMovedSq + 1e-5) {
            this.currentPosition.y -= this.stepHeight * 0.5;
            this.resolveCapsuleAtCurrentPosition(registry);
          } else {
            this.currentPosition.set(savedX, savedY, savedZ);
            this.collisionResult.grounded = savedGrounded;
            this.collisionResult.delta.y = savedDeltaY;
            this.collisionResult.surfaceTag = savedSurface;
          }
        }
      }

      if (this.collisionResult.grounded && this.velocityY <= 0) {
        this.grounded = true;
        this.velocityY = 0;
        this.lastSurfaceTag = this.collisionResult.surfaceTag;
      } else {
        this.grounded = false;
        // Plafond : coupe la vitesse ascendante si poussé vers le bas
        if (this.velocityY > 0 && this.collisionResult.delta.y < -1e-4) {
          this.velocityY = 0;
        }
      }
    } else if (this.currentPosition.y < this.minFallbackY) {
      this.currentPosition.y = this.minFallbackY;
      this.velocityY = 0;
      this.grounded = true;
    }

    if (lengthSq > 1e-6) {
      this.root.rotation.y = Math.atan2(-dirX, -dirZ);
    }
  }

  public onUpdate(_dt: number, alpha: number, _ctx: StageEngineContext): void {
    this.root.position.lerpVectors(
      this.previousPosition,
      this.currentPosition,
      alpha,
    );
  }

  public onDispose(ctx: StageEngineContext): void {
    if (this.root.parent === ctx.scene) {
      ctx.scene.remove(this.root);
    }
    this.colliderRegistry = null;
  }

  private resolveCapsuleAtCurrentPosition(registry: BVHColliderRegistry): void {
    // 2 itérations légères pour converger proprement dans les angles de murs / sol
    let anyGrounded = false;
    let totalHits = 0;
    let totalDx = 0;
    let totalDy = 0;
    let totalDz = 0;
    let surfaceTag: string | undefined;

    for (let iter = 0; iter < 2; iter++) {
      this.segmentStart.set(
        this.currentPosition.x,
        this.currentPosition.y + this.capsuleRadius,
        this.currentPosition.z,
      );
      this.segmentEnd.set(
        this.currentPosition.x,
        this.currentPosition.y + this.capsuleHeight - this.capsuleRadius,
        this.currentPosition.z,
      );

      const hit = registry.resolveCapsuleCollision(
        this.segmentStart,
        this.segmentEnd,
        this.capsuleRadius,
        this.minGroundNormalY,
        this.collisionResult,
      );

      if (!hit) break;

      this.currentPosition.add(this.collisionResult.delta);
      totalDx += this.collisionResult.delta.x;
      totalDy += this.collisionResult.delta.y;
      totalDz += this.collisionResult.delta.z;
      totalHits += this.collisionResult.hitCount;
      if (this.collisionResult.grounded) {
        anyGrounded = true;
        surfaceTag = this.collisionResult.surfaceTag;
      }
    }

    this.collisionResult.delta.set(totalDx, totalDy, totalDz);
    this.collisionResult.grounded = anyGrounded;
    this.collisionResult.hitCount = totalHits;
    this.collisionResult.surfaceTag = surfaceTag;
  }
}
