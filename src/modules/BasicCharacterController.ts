import * as THREE from 'three';
import {
  createServiceToken,
  type IStageModule,
  type StageEngineContext,
} from '../core/types';
import { CAMERA_RIG_TOKEN } from './BasicCameraRig';

export interface BasicCharacterControllerOptions {
  readonly root?: THREE.Object3D;
  readonly initialPosition?: THREE.Vector3;
  readonly moveSpeed?: number;
  readonly sprintMultiplier?: number;
  readonly jumpSpeed?: number;
  readonly gravity?: number;
  readonly groundY?: number;
  readonly arenaHalfExtent?: number;
}

export const CHARACTER_CONTROLLER_TOKEN =
  createServiceToken<BasicCharacterController>(
    'stagecore:basic-character-controller',
  );

/**
 * Contrôleur de personnage minimaliste avec projection **strictement planaire
 * sur les axes X/Z** dérivée directement du `yaw` caméra.
 *
 * Corrige définitivement le bug historique où avancer en regardant vers le haut
 * faisait décoller la caméra vers le plafond (et évite toute singularité
 * trigonométrique au zénith/nadir).
 */
export class BasicCharacterController implements IStageModule {
  public readonly id = 'stagecore:basic-character-controller';
  public readonly priority = 20;

  public readonly root: THREE.Object3D;

  private readonly moveSpeed: number;
  private readonly sprintMultiplier: number;
  private readonly jumpSpeed: number;
  private readonly gravity: number;
  private readonly groundY: number;
  private readonly arenaHalfExtent: number | null;

  private readonly previousPosition = new THREE.Vector3();
  private readonly currentPosition = new THREE.Vector3();
  private readonly fallbackEuler = new THREE.Euler(0, 0, 0, 'YXZ');

  private velocityY = 0;
  private grounded = true;
  private enabled = true;

  public constructor(options: BasicCharacterControllerOptions = {}) {
    this.root = options.root ?? new THREE.Group();
    this.moveSpeed = options.moveSpeed ?? 6.5;
    this.sprintMultiplier = options.sprintMultiplier ?? 1.75;
    this.jumpSpeed = options.jumpSpeed ?? 7.5;
    this.gravity = options.gravity ?? 20;
    this.groundY = options.groundY ?? 0;
    this.arenaHalfExtent = options.arenaHalfExtent ?? null;

    if (options.initialPosition) {
      this.currentPosition.copy(options.initialPosition);
    } else {
      this.currentPosition.set(0, this.groundY, 0);
    }
    this.previousPosition.copy(this.currentPosition);
    this.root.position.copy(this.currentPosition);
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
    this.grounded = y <= this.groundY + 1e-4;
  }

  public onInit(ctx: StageEngineContext): void {
    ctx.registerService(CHARACTER_CONTROLLER_TOKEN, this);
    if (!this.root.parent) {
      ctx.scene.add(this.root);
    }
  }

  public onFixedUpdate(fixedDt: number, ctx: StageEngineContext): void {
    this.previousPosition.copy(this.currentPosition);
    if (!this.enabled) return;

    const rig = ctx.getService(CAMERA_RIG_TOKEN);
    const yaw = rig
      ? rig.getYaw()
      : this.fallbackEuler.setFromQuaternion(ctx.camera.quaternion, 'YXZ').y;

    // Projection strictement planaire sur X/Z à partir du yaw uniquement :
    // le pitch caméra n'intervient JAMAIS dans le vecteur de déplacement.
    const forwardX = -Math.sin(yaw);
    const forwardZ = -Math.cos(yaw);
    const rightX = Math.cos(yaw);
    const rightZ = -Math.sin(yaw);

    let dirX = rightX * ctx.input.moveX + forwardX * ctx.input.moveY;
    let dirZ = rightZ * ctx.input.moveX + forwardZ * ctx.input.moveY;

    const lengthSq = dirX * dirX + dirZ * dirZ;
    if (lengthSq > 1e-6) {
      const mag = Math.sqrt(lengthSq);
      if (mag > 1) {
        dirX /= mag;
        dirZ /= mag;
      }

      const speed =
        this.moveSpeed *
        (ctx.input.isActionPressed('sprint') ? this.sprintMultiplier : 1);

      this.currentPosition.x += dirX * speed * fixedDt;
      this.currentPosition.z += dirZ * speed * fixedDt;
    }

    if (this.arenaHalfExtent !== null) {
      const limit = this.arenaHalfExtent;
      this.currentPosition.x = Math.max(
        -limit,
        Math.min(limit, this.currentPosition.x),
      );
      this.currentPosition.z = Math.max(
        -limit,
        Math.min(limit, this.currentPosition.z),
      );
    }

    // Saut vertical indépendant de l'angle de regard caméra.
    if (this.grounded && ctx.input.isActionJustPressed('jump')) {
      this.velocityY = this.jumpSpeed;
      this.grounded = false;
    }

    if (!this.grounded) {
      this.velocityY -= this.gravity * fixedDt;
      this.currentPosition.y += this.velocityY * fixedDt;
      if (this.currentPosition.y <= this.groundY) {
        this.currentPosition.y = this.groundY;
        this.velocityY = 0;
        this.grounded = true;
      }
    }

    this.root.rotation.y = yaw;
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
  }
}
