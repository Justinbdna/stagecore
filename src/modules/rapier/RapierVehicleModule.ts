import * as THREE from 'three';
import RAPIER from '@dimforge/rapier3d-compat';
import {
  createServiceToken,
  type IStageModule,
  type ITypedEventBus,
  type StageEngineContext,
} from '../../core/types';
import type { ColliderNode } from '../../world/types';
import {
  CAMERA_RIG_V3_TOKEN,
  type MultiCameraMode,
} from '../CameraRig';
import { ADVANCED_CHARACTER_CONTROLLER_TOKEN } from '../CharacterController';

declare module '../../core/types' {
  interface StageEventMap {
    'vehicle:enter': { vehicleId: string };
    'vehicle:exit': { vehicleId: string };
  }
}

export interface RapierVehicleModuleOptions {
  /** Identifiant unique du véhicule (défaut : `'vehicle-01'`). */
  readonly vehicleId?: string;
  /** Racine visuelle Three.js du châssis (créée automatiquement si omise). */
  readonly chassisRoot?: THREE.Object3D;
  /** Meshes visuels optionnels des 4 roues (FL, FR, RL, RR) synchronisés avec la suspension. */
  readonly wheelMeshes?: readonly [
    THREE.Object3D,
    THREE.Object3D,
    THREE.Object3D,
    THREE.Object3D,
  ];
  readonly initialPosition?: THREE.Vector3;
  readonly gravity?: number;
  readonly chassisHalfExtents?: readonly [number, number, number];
  readonly chassisMass?: number;
  readonly wheelRadius?: number;
  readonly suspensionRestLength?: number;
  readonly suspensionStiffness?: number;
  readonly maxEngineForce?: number;
  readonly maxBrakeForce?: number;
  readonly maxSteeringRad?: number;
  readonly frictionSlip?: number;
  /** Colliders statiques `COL_` à enregistrer automatiquement après `RAPIER.init()`. */
  readonly staticColliders?: readonly ColliderNode[];
  /** Si `true`, ajoute un plan de sol statique de secours à `y = 0` si aucun collider n'est fourni. */
  readonly createFallbackGround?: boolean;
  /** Priorité du module `IStageModule` (défaut : `22`, après Character = 20 et avant Camera = 30). */
  readonly priority?: number;
}

export const RAPIER_VEHICLE_TOKEN = createServiceToken<RapierVehicleModule>(
  'stagecore:rapier-vehicle',
);

function isMesh(obj: THREE.Object3D): obj is THREE.Mesh {
  return (obj as { isMesh?: boolean }).isMesh === true;
}

/**
 * Module véhicule optionnel sur `@dimforge/rapier3d-compat` (WASM).
 *
 * - Isolé sous `@stagecore/engine/modules/rapier` pour garantir un tree-shaking à **0 Ko**
 *   lorsqu'un projet n'importe que le noyau ou `three-mesh-bvh`.
 * - Simulation déterministe 60 Hz = 120 Hz (`world.step()` exclusivement dans `onFixedUpdate`,
 *   interpolation `lerp`/`slerp` dans `onUpdate`).
 * - Libération WASM stricte (`world.free()`) dans `onDispose()`.
 */
export class RapierVehicleModule implements IStageModule {
  public readonly id = 'stagecore:rapier-vehicle';
  public readonly priority: number;
  public readonly vehicleId: string;
  public readonly chassisRoot: THREE.Object3D;

  private readonly wheelMeshes?: readonly [
    THREE.Object3D,
    THREE.Object3D,
    THREE.Object3D,
    THREE.Object3D,
  ];
  private readonly initialPosition: THREE.Vector3;
  private readonly gravity: number;
  private readonly chassisHalfExtents: readonly [number, number, number];
  private readonly chassisMass: number;
  private readonly wheelRadius: number;
  private readonly suspensionRestLength: number;
  private readonly suspensionStiffness: number;
  private readonly maxEngineForce: number;
  private readonly maxBrakeForce: number;
  private readonly maxSteeringRad: number;
  private readonly frictionSlip: number;
  private readonly initialStaticColliders: readonly ColliderNode[];
  private readonly createFallbackGround: boolean;

  private world: RAPIER.World | null = null;
  private chassisBody: RAPIER.RigidBody | null = null;
  private vehicleController: RAPIER.DynamicRayCastVehicleController | null = null;
  private initialized = false;
  private disposed = false;

  private occupied = false;
  private previousCameraMode: MultiCameraMode = 'fps';
  private previousCameraTarget: THREE.Object3D | null = null;
  private ctx: StageEngineContext | null = null;
  private events: ITypedEventBus | null = null;

  // États pré-alloués pour l'interpolation 60 Hz / 120 Hz (0 allocation par frame).
  private readonly previousPos = new THREE.Vector3();
  private readonly currentPos = new THREE.Vector3();
  private readonly previousQuat = new THREE.Quaternion();
  private readonly currentQuat = new THREE.Quaternion();
  private readonly tempVertex = new THREE.Vector3();
  private readonly wheelBasePositions: readonly [
    THREE.Vector3,
    THREE.Vector3,
    THREE.Vector3,
    THREE.Vector3,
  ];

  private _speedMs = 0;

  public constructor(options: RapierVehicleModuleOptions = {}) {
    this.vehicleId = options.vehicleId ?? 'vehicle-01';
    this.chassisRoot = options.chassisRoot ?? new THREE.Group();
    this.wheelMeshes = options.wheelMeshes;
    this.initialPosition = options.initialPosition
      ? options.initialPosition.clone()
      : new THREE.Vector3(0, 0.9, 0);
    this.gravity = options.gravity ?? 20;
    this.chassisHalfExtents = options.chassisHalfExtents ?? [0.95, 0.35, 2.0];
    this.chassisMass = options.chassisMass ?? 900;
    this.wheelRadius = options.wheelRadius ?? 0.38;
    this.suspensionRestLength = options.suspensionRestLength ?? 0.38;
    this.suspensionStiffness = options.suspensionStiffness ?? 36;
    this.maxEngineForce = options.maxEngineForce ?? 3200;
    this.maxBrakeForce = options.maxBrakeForce ?? 95;
    this.maxSteeringRad = options.maxSteeringRad ?? 0.55;
    this.frictionSlip = options.frictionSlip ?? 2.4;
    this.initialStaticColliders = options.staticColliders ?? [];
    this.createFallbackGround = options.createFallbackGround ?? false;
    this.priority = options.priority ?? 22;

    const [hx, hy, hz] = this.chassisHalfExtents;
    const wx = hx * 0.95;
    const wy = -hy * 0.4;
    const wz = hz * 0.68;
    this.wheelBasePositions = [
      new THREE.Vector3(-wx, wy, -wz), // Front-Left (-Z forward)
      new THREE.Vector3(wx, wy, -wz),  // Front-Right
      new THREE.Vector3(-wx, wy, wz),  // Rear-Left
      new THREE.Vector3(wx, wy, wz),   // Rear-Right
    ];

    this.currentPos.copy(this.initialPosition);
    this.previousPos.copy(this.initialPosition);
    this.chassisRoot.position.copy(this.initialPosition);
  }

  public get isInitialized(): boolean {
    return this.initialized;
  }

  public get isDisposed(): boolean {
    return this.disposed;
  }

  public get isOccupied(): boolean {
    return this.occupied;
  }

  public get speedMs(): number {
    return this._speedMs;
  }

  public get speedKmh(): number {
    return Math.abs(this._speedMs) * 3.6;
  }

  public getChassisPosition(target = new THREE.Vector3()): THREE.Vector3 {
    return target.copy(this.currentPos);
  }

  public getChassisQuaternion(target = new THREE.Quaternion()): THREE.Quaternion {
    return target.copy(this.currentQuat);
  }
  public resetPosition(pos: THREE.Vector3 = this.initialPosition): void {
    if (!this.chassisBody) return;
    this.chassisBody.setTranslation({ x: pos.x, y: pos.y, z: pos.z }, true);
    this.chassisBody.setRotation({ x: 0, y: 0, z: 0, w: 1 }, true);
    this.chassisBody.setLinvel({ x: 0, y: 0, z: 0 }, true); this.chassisBody.setAngvel({ x: 0, y: 0, z: 0 }, true);
    this.syncStateFromBody(true);
  }

  /**
   * Initialise WASM (`RAPIER.init()`) et crée le monde physique + le véhicule.
   * Peut être appelé hors `StageEngine` (ex. tests unitaires Vitest).
   */
  public async initPhysics(): Promise<void> {
    if (this.initialized || this.disposed) return;

    await RAPIER.init();

    const world = new RAPIER.World({ x: 0, y: -this.gravity, z: 0 });
    this.world = world;

    // Création du châssis dynamique
    const [hx, hy, hz] = this.chassisHalfExtents;
    const bodyDesc = RAPIER.RigidBodyDesc.dynamic()
      .setTranslation(
        this.initialPosition.x,
        this.initialPosition.y,
        this.initialPosition.z,
      )
      .setLinearDamping(0.18)
      .setAngularDamping(0.45)
      .setCanSleep(false);

    const chassisBody = world.createRigidBody(bodyDesc);
    const chassisColliderDesc = RAPIER.ColliderDesc.cuboid(hx, hy, hz)
      .setMass(this.chassisMass)
      .setFriction(0.6);
    world.createCollider(chassisColliderDesc, chassisBody);
    this.chassisBody = chassisBody;

    // Contrôleur véhicule raycast 4 roues
    const controller = world.createVehicleController(chassisBody);
    controller.indexUpAxis = 1;
    controller.setIndexForwardAxis = 2;

    const directionCs = { x: 0, y: -1, z: 0 };
    const axleCs = { x: -1, y: 0, z: 0 };

    for (let i = 0; i < 4; i++) {
      const wp = this.wheelBasePositions[i]!;
      controller.addWheel(
        { x: wp.x, y: wp.y, z: wp.z },
        directionCs,
        axleCs,
        this.suspensionRestLength,
        this.wheelRadius,
      );
      controller.setWheelSuspensionStiffness(i, this.suspensionStiffness);
      controller.setWheelSuspensionCompression(i, 4.2);
      controller.setWheelSuspensionRelaxation(i, 4.6);
      controller.setWheelMaxSuspensionTravel(i, 0.35);
      controller.setWheelFrictionSlip(i, this.frictionSlip);
      controller.setWheelSideFrictionStiffness(i, 1.4);
    }

    this.vehicleController = controller;

    if (this.initialStaticColliders.length > 0) {
      this.registerStaticColliders(this.initialStaticColliders);
    } else if (this.createFallbackGround) {
      this.addStaticGroundPlane(0);
    }

    this.syncStateFromBody(true);
    this.initialized = true;
  }

  /**
   * Ajoute un plan de sol statique horizontal dans le monde Rapier (utile pour tests ou arènes plates).
   */
  public addStaticGroundPlane(y = 0, halfExtent = 100): void {
    if (!this.world) return;
    const desc = RAPIER.ColliderDesc.cuboid(halfExtent, 0.5, halfExtent)
      .setTranslation(0, y - 0.5, 0)
      .setFriction(1.0);
    this.world.createCollider(desc);
  }

  /**
   * Convertit les `ColliderNode` (`COL_<ZoneId>`) extraits par `BlenderSceneParser`
   * en trimeshes statiques dans le monde Rapier.
   */
  public registerStaticColliders(colliders: readonly ColliderNode[]): number {
    if (!this.world) return 0;
    let added = 0;

    for (let i = 0; i < colliders.length; i++) {
      const col = colliders[i];
      if (!col) continue;
      col.object.updateMatrixWorld(true);

      col.object.traverse((node) => {
        if (!isMesh(node) || !this.world) return;
        const posAttr = node.geometry?.getAttribute('position');
        if (!posAttr || posAttr.count < 3) return;

        const vertices = new Float32Array(posAttr.count * 3);
        for (let v = 0; v < posAttr.count; v++) {
          this.tempVertex
            .fromBufferAttribute(posAttr, v)
            .applyMatrix4(node.matrixWorld);
          vertices[v * 3] = this.tempVertex.x;
          vertices[v * 3 + 1] = this.tempVertex.y;
          vertices[v * 3 + 2] = this.tempVertex.z;
        }

        const indexAttr = node.geometry.getIndex();
        let indices: Uint32Array;
        if (indexAttr) {
          indices = new Uint32Array(indexAttr.count);
          for (let k = 0; k < indexAttr.count; k++) {
            indices[k] = indexAttr.getX(k);
          }
        } else {
          indices = new Uint32Array(posAttr.count);
          for (let k = 0; k < posAttr.count; k++) {
            indices[k] = k;
          }
        }

        if (indices.length < 3) return;
        const desc = RAPIER.ColliderDesc.trimesh(vertices, indices).setFriction(0.95);
        this.world.createCollider(desc);
        added++;
      });
    }

    return added;
  }

  /**
   * Fait entrer le joueur dans le véhicule : désactive le contrôleur piéton,
   * bascule `CameraRig` en mode `'chase'` et émet `'vehicle:enter'`.
   */
  public enter(eventsOverride?: ITypedEventBus): void {
    if (this.occupied) return;
    this.occupied = true;

    if (this.ctx) {
      const charCtrl = this.ctx.getService(ADVANCED_CHARACTER_CONTROLLER_TOKEN);
      if (charCtrl) {
        charCtrl.setEnabled(false);
        charCtrl.root.visible = false;
        this.previousCameraTarget = charCtrl.root;
      }

      const camRig = this.ctx.getService(CAMERA_RIG_V3_TOKEN);
      if (camRig) {
        this.previousCameraMode = camRig.getMode();
        camRig.setTarget(this.chassisRoot);
        camRig.setMode('chase');
      }
    }

    const bus = eventsOverride ?? this.events;
    bus?.emit('vehicle:enter', { vehicleId: this.vehicleId });
  }

  /**
   * Fait sortir le joueur du véhicule : réactive le contrôleur piéton à côté du châssis,
   * restaure le mode caméra précédent et émet `'vehicle:exit'`.
   */
  public exit(eventsOverride?: ITypedEventBus): void {
    if (!this.occupied) return;
    this.occupied = false;

    if (this.ctx) {
      const charCtrl = this.ctx.getService(ADVANCED_CHARACTER_CONTROLLER_TOKEN);
      if (charCtrl) {
        // Téléporte le personnage sur le côté gauche du véhicule
        const exitOffset = new THREE.Vector3(-2.1, 0.2, 0).applyQuaternion(
          this.currentQuat,
        );
        charCtrl.teleport(
          this.currentPos.x + exitOffset.x,
          Math.max(0.05, this.currentPos.y + exitOffset.y),
          this.currentPos.z + exitOffset.z,
        );
        charCtrl.root.visible = true;
        charCtrl.setEnabled(true);
      }

      const camRig = this.ctx.getService(CAMERA_RIG_V3_TOKEN);
      if (camRig) {
        if (this.previousCameraTarget) {
          camRig.setTarget(this.previousCameraTarget);
        }
        camRig.setMode(this.previousCameraMode === 'chase' ? 'tps' : this.previousCameraMode);
      }
    }

    const bus = eventsOverride ?? this.events;
    bus?.emit('vehicle:exit', { vehicleId: this.vehicleId });
  }

  public toggleOccupancy(eventsOverride?: ITypedEventBus): boolean {
    if (this.occupied) {
      this.exit(eventsOverride);
    } else {
      this.enter(eventsOverride);
    }
    return this.occupied;
  }

  public async onInit(ctx: StageEngineContext): Promise<void> {
    this.ctx = ctx;
    this.events = ctx.events;
    ctx.registerService(RAPIER_VEHICLE_TOKEN, this);
    if (!this.chassisRoot.parent) {
      ctx.scene.add(this.chassisRoot);
    }
    await this.initPhysics();
  }

  public onFixedUpdate(fixedDt: number, ctx: StageEngineContext): void {
    if (!this.initialized || this.disposed) return;

    const throttle = this.occupied ? ctx.input.moveY : 0;
    const steer = this.occupied ? -ctx.input.moveX : 0;
    const brake = this.occupied
      ? ctx.input.isActionPressed('jump')
      : true; // Frein à main automatique quand garé

    this.stepFixed(fixedDt, throttle, steer, brake);
  }

  /**
   * Avance la simulation Rapier d'un pas fixe déterministe `fixedDt`.
   * - `throttle` dans `[-1..1]` (`+1` avant le long de `-Z`, `-1` marche arrière).
   * - `steer` dans `[-1..1]` (`+1` gauche, `-1` droite).
   * - `handbrake` : applique la force de freinage sur les 4 roues.
   */
  public stepFixed(
    fixedDt: number,
    throttle: number,
    steer: number,
    handbrake = false,
  ): void {
    if (!this.world || !this.vehicleController || !this.chassisBody) return;

    this.previousPos.copy(this.currentPos);
    this.previousQuat.copy(this.currentQuat);

    const ctrl = this.vehicleController;
    const currentSpeed = ctrl.currentVehicleSpeed();

    // Direction proportionnelle à la vitesse (moins brusque à haute vitesse)
    const speedFactor = 1 / (1 + Math.abs(currentSpeed) * 0.08);
    const steeringAngle = steer * this.maxSteeringRad * speedFactor;
    ctrl.setWheelSteering(0, steeringAngle);
    ctrl.setWheelSteering(1, steeringAngle);

    // En Three.js le véhicule fait face à -Z ; avec indexForwardAxis = 2 (+Z),
    // une force moteur négative accélère vers -Z (avant).
    const isBrakingOpposite =
      (throttle > 0.05 && currentSpeed > 0.6) ||
      (throttle < -0.05 && currentSpeed < -0.6);

    const engineForce =
      handbrake || isBrakingOpposite ? 0 : -throttle * this.maxEngineForce;
    const brakeForce = handbrake
      ? this.maxBrakeForce
      : isBrakingOpposite
        ? this.maxBrakeForce * 0.85
        : Math.abs(throttle) < 0.05
          ? 8
          : 0;

    // Propulsion 4 roues motrices (AWD) pour une conduite arcade stable
    for (let i = 0; i < 4; i++) {
      ctrl.setWheelEngineForce(i, engineForce * 0.25);
      ctrl.setWheelBrake(i, brakeForce);
    }

    this.world.timestep = fixedDt;
    ctrl.updateVehicle(fixedDt);
    this.world.step();

    this.syncStateFromBody(false);
  }

  public onUpdate(_dt: number, alpha: number, _ctx: StageEngineContext): void {
    if (!this.initialized || this.disposed) return;

    this.chassisRoot.position.lerpVectors(
      this.previousPos,
      this.currentPos,
      alpha,
    );
    this.chassisRoot.quaternion.slerpQuaternions(
      this.previousQuat,
      this.currentQuat,
      alpha,
    );

    if (this.wheelMeshes && this.vehicleController) {
      for (let i = 0; i < 4; i++) {
        const wheel = this.wheelMeshes[i];
        const base = this.wheelBasePositions[i];
        if (!wheel || !base) continue;

        const suspLen =
          this.vehicleController.wheelSuspensionLength(i) ??
          this.suspensionRestLength;
        wheel.position.set(base.x, base.y - suspLen + this.wheelRadius * 0.4, base.z);
        if (i < 2) {
          wheel.rotation.y = this.vehicleController.wheelSteering(i) ?? 0;
        }
      }
    }
  }

  public onDispose(ctx?: StageEngineContext): void {
    if (this.disposed) return;
    this.disposed = true;
    this.initialized = false;
    this.occupied = false;

    if (this.world && this.vehicleController) {
      this.world.removeVehicleController(this.vehicleController);
    }
    this.vehicleController = null;
    this.chassisBody = null;

    if (this.world) {
      this.world.free();
      this.world = null;
    }

    if (ctx && this.chassisRoot.parent === ctx.scene) {
      ctx.scene.remove(this.chassisRoot);
    }

    this.ctx = null;
    this.events = null;
  }

  private syncStateFromBody(snapPrevious: boolean): void {
    if (!this.chassisBody || !this.vehicleController) return;
    const t = this.chassisBody.translation();
    const r = this.chassisBody.rotation();

    this.currentPos.set(t.x, t.y, t.z);
    this.currentQuat.set(r.x, r.y, r.z, r.w);
    this._speedMs = this.vehicleController.currentVehicleSpeed();

    if (snapPrevious) {
      this.previousPos.copy(this.currentPos);
      this.previousQuat.copy(this.currentQuat);
      this.chassisRoot.position.copy(this.currentPos);
      this.chassisRoot.quaternion.copy(this.currentQuat);
    }
  }
}
