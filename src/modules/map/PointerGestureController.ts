import * as THREE from 'three';
import {
  createServiceToken,
  type IStageModule,
  type ITypedEventBus,
  type StageEngineContext,
} from '../../core/types';
import {
  ORBITAL_CAMERA_RIG_TOKEN,
  type OrbitalCameraRig,
} from './OrbitalCameraRig';

declare module '../../core/types' {
  interface StageEventMap {
    'gesture:toolStart': { ndcX: number; ndcY: number; pointerType: string };
    'gesture:toolMove': { ndcX: number; ndcY: number; pointerType: string };
    'gesture:toolEnd': { ndcX: number; ndcY: number; pointerType: string };
    'gesture:pan': { dx: number; dy: number };
    'gesture:orbit': { dx: number; dy: number };
    'gesture:zoom': { scaleFactor: number };
  }
}

export type GestureState =
  | 'Idle'
  | 'Pending'
  | 'ToolAction'
  | 'CameraPan'
  | 'CameraOrbit'
  | 'CameraPinchZoom';

export type PrimaryPointerMode = 'tool' | 'pan';

export interface PointerGestureControllerOptions {
  readonly targetElement?: HTMLElement | null;
  readonly primaryMode?: PrimaryPointerMode;
  readonly dragThresholdPx?: number;
  readonly multiTouchGraceMs?: number;
  readonly wheelZoomSensitivity?: number;
  readonly orbitSensitivity?: number;
  readonly autoBindOrbitalCamera?: boolean;
  readonly preventContextMenu?: boolean;
  readonly priority?: number;
}

export const POINTER_GESTURE_TOKEN =
  createServiceToken<PointerGestureController>('stagecore:pointer-gesture');

interface TrackedPointer {
  active: boolean;
  pointerId: number;
  pointerType: string;
  button: number;
  startX: number;
  startY: number;
  prevX: number;
  prevY: number;
  x: number;
  y: number;
  downTimeMs: number;
}

const MAX_TRACKED_POINTERS = 10;
const PINCH_ORBIT_DEADZONE_RAD = 0.02;

function createPointerPool(): TrackedPointer[] {
  const pool: TrackedPointer[] = [];
  for (let i = 0; i < MAX_TRACKED_POINTERS; i++) {
    pool.push({
      active: false,
      pointerId: -1,
      pointerType: 'mouse',
      button: 0,
      startX: 0,
      startY: 0,
      prevX: 0,
      prevY: 0,
      x: 0,
      y: 0,
      downTimeMs: 0,
    });
  }
  return pool;
}

/**
 * Contrôleur unifié d'arbitrage Pointer Events (souris, tactile multi-touch,
 * molette et curseur virtuel manette) avec helpers de raycasting 0 allocation.
 *
 * Isolé sous `@stagecore/engine/modules/map` (**0 octet** si non importé).
 */
export class PointerGestureController implements IStageModule {
  public readonly id = 'stagecore:pointer-gesture';
  public readonly priority: number;

  private readonly configuredTargetElement: HTMLElement | null;
  private readonly dragThresholdPx: number;
  private readonly multiTouchGraceMs: number;
  private readonly wheelZoomSensitivity: number;
  private readonly orbitSensitivity: number;
  private readonly autoBindOrbitalCamera: boolean;
  private readonly preventContextMenu: boolean;

  private primaryMode: PrimaryPointerMode;
  private enabled = true;
  private state: GestureState = 'Idle';
  private activePointerCount = 0;
  private primaryPointerId: number | null = null;
  private activeToolPointerType = 'mouse';

  private prevPinchCenterX = 0;
  private prevPinchCenterY = 0;
  private prevPinchDist = 1;
  private prevPinchAngle = 0;
  private lastViewportHeight = 600;

  private ctx: StageEngineContext | null = null;
  private events: ITypedEventBus | null = null;
  private targetElement: HTMLElement | null = null;
  private listenersBound = false;

  // Pool et objets de raycasting pré-alloués hors boucle (0 allocation GC par frame).
  private readonly pointers: TrackedPointer[] = createPointerPool();
  private readonly pointerNDC = new THREE.Vector2(0, 0);
  private readonly rayNDC = new THREE.Vector2(0, 0);
  private readonly raycaster = new THREE.Raycaster();
  private readonly horizontalPlane = new THREE.Plane(new THREE.Vector3(0, 1, 0), 0);
  private readonly rayIntersections: THREE.Intersection[] = [];

  public constructor(options: PointerGestureControllerOptions = {}) {
    this.configuredTargetElement = options.targetElement ?? null;
    this.primaryMode = options.primaryMode ?? 'tool';
    this.dragThresholdPx = Math.max(0, options.dragThresholdPx ?? 6);
    this.multiTouchGraceMs = Math.max(0, options.multiTouchGraceMs ?? 50);
    this.wheelZoomSensitivity = options.wheelZoomSensitivity ?? 0.0012;
    this.orbitSensitivity = options.orbitSensitivity ?? 0.006;
    this.autoBindOrbitalCamera = options.autoBindOrbitalCamera ?? true;
    this.preventContextMenu = options.preventContextMenu ?? true;
    this.priority = options.priority ?? 15;
  }

  public isEnabled(): boolean {
    return this.enabled;
  }

  public setEnabled(enabled: boolean): void {
    if (this.enabled === enabled) return;
    this.enabled = enabled;
    if (!enabled) {
      if (this.state === 'ToolAction') {
        this.emitTool(
          'gesture:toolEnd',
          this.pointerNDC.x,
          this.pointerNDC.y,
          this.activeToolPointerType,
        );
      }
      this.resetPointers();
      this.state = 'Idle';
      this.primaryPointerId = null;
    }
  }

  public setPrimaryMode(mode: PrimaryPointerMode): void {
    this.primaryMode = mode;
  }

  public getPrimaryMode(): PrimaryPointerMode {
    return this.primaryMode;
  }

  public getState(): GestureState {
    return this.state;
  }

  public getActivePointerCount(): number {
    return this.activePointerCount;
  }

  public getPointerNDC(out = new THREE.Vector2()): THREE.Vector2 {
    return out.copy(this.pointerNDC);
  }

  /**
   * Déclenche un outil virtuel au centre écran `(0, 0)` pour le pilotage manette/clavier.
   */
  public triggerVirtualToolAtCenter(action: 'start' | 'move' | 'end'): void {
    if (!this.enabled) return;
    this.pointerNDC.set(0, 0);
    if (action === 'start') {
      this.state = 'ToolAction';
      this.activeToolPointerType = 'gamepad';
      this.emitTool('gesture:toolStart', 0, 0, 'gamepad');
      return;
    }
    if (action === 'move') {
      this.emitTool('gesture:toolMove', 0, 0, 'gamepad');
      return;
    }
    this.emitTool('gesture:toolEnd', 0, 0, 'gamepad');
    if (this.state === 'ToolAction') {
      this.state = 'Idle';
    }
  }

  /**
   * Projette un rayon sur un plan horizontal `y = planeY` sans allocation mémoire.
   */
  public raycastHorizontalPlane(
    camera: THREE.Camera,
    planeY: number,
    outPoint: THREE.Vector3,
    ndcOverride?: THREE.Vector2,
  ): boolean {
    camera.updateMatrixWorld();
    this.rayNDC.copy(ndcOverride ?? this.pointerNDC);
    this.raycaster.setFromCamera(this.rayNDC, camera);
    this.horizontalPlane.normal.set(0, 1, 0);
    this.horizontalPlane.constant = -planeY;
    return this.raycaster.ray.intersectPlane(this.horizontalPlane, outPoint) !== null;
  }

  /**
   * Lance un rayon sur une liste d'objets Three.js en réutilisant le tableau interne.
   */
  public raycastObjects(
    camera: THREE.Camera,
    objects: readonly THREE.Object3D[],
    recursive = true,
    ndcOverride?: THREE.Vector2,
  ): THREE.Intersection | null {
    camera.updateMatrixWorld();
    this.rayNDC.copy(ndcOverride ?? this.pointerNDC);
    this.raycaster.setFromCamera(this.rayNDC, camera);
    this.rayIntersections.length = 0;
    this.raycaster.intersectObjects(
      objects as THREE.Object3D[],
      recursive,
      this.rayIntersections,
    );
    return this.rayIntersections[0] ?? null;
  }

  public onInit(ctx: StageEngineContext): void {
    this.ctx = ctx;
    this.events = ctx.events;
    ctx.registerService(POINTER_GESTURE_TOKEN, this);

    const domElement =
      this.configuredTargetElement ??
      (ctx.renderer as { domElement?: HTMLElement } | undefined)?.domElement ??
      null;
    this.bindElement(domElement);
  }

  public onDispose(): void {
    this.unbindElement();
    this.resetPointers();
    this.state = 'Idle';
    this.primaryPointerId = null;
    this.ctx = null;
    this.events = null;
  }

  private bindElement(element: HTMLElement | null): void {
    if (this.listenersBound && this.targetElement === element) return;
    this.unbindElement();
    if (!element) return;

    this.targetElement = element;
    if (element.style) {
      element.style.touchAction = 'none';
    }

    element.addEventListener('pointerdown', this.handlePointerDown);
    element.addEventListener('pointermove', this.handlePointerMove);
    element.addEventListener('pointerup', this.handlePointerUpOrCancel);
    element.addEventListener('pointercancel', this.handlePointerUpOrCancel);
    element.addEventListener('wheel', this.handleWheel, { passive: false });
    if (this.preventContextMenu) {
      element.addEventListener('contextmenu', this.handleContextMenu);
    }
    this.listenersBound = true;
  }

  private unbindElement(): void {
    if (!this.listenersBound || !this.targetElement) return;

    const el = this.targetElement;
    el.removeEventListener('pointerdown', this.handlePointerDown);
    el.removeEventListener('pointermove', this.handlePointerMove);
    el.removeEventListener('pointerup', this.handlePointerUpOrCancel);
    el.removeEventListener('pointercancel', this.handlePointerUpOrCancel);
    el.removeEventListener('wheel', this.handleWheel);
    if (this.preventContextMenu) {
      el.removeEventListener('contextmenu', this.handleContextMenu);
    }

    this.targetElement = null;
    this.listenersBound = false;
  }

  private resetPointers(): void {
    for (let i = 0; i < MAX_TRACKED_POINTERS; i++) {
      const slot = this.pointers[i];
      if (slot) {
        slot.active = false;
        slot.pointerId = -1;
      }
    }
    this.activePointerCount = 0;
  }

  private findPointer(pointerId: number): TrackedPointer | null {
    for (let i = 0; i < MAX_TRACKED_POINTERS; i++) {
      const slot = this.pointers[i];
      if (slot && slot.active && slot.pointerId === pointerId) {
        return slot;
      }
    }
    return null;
  }

  private acquirePointerSlot(pointerId: number): TrackedPointer | null {
    const existing = this.findPointer(pointerId);
    if (existing) return existing;

    for (let i = 0; i < MAX_TRACKED_POINTERS; i++) {
      const slot = this.pointers[i];
      if (slot && !slot.active) {
        slot.active = true;
        slot.pointerId = pointerId;
        this.activePointerCount++;
        return slot;
      }
    }
    return null;
  }

  private releasePointerSlot(slot: TrackedPointer): void {
    if (!slot.active) return;
    slot.active = false;
    slot.pointerId = -1;
    this.activePointerCount = Math.max(0, this.activePointerCount - 1);
  }

  private getFirstActivePointer(): TrackedPointer | null {
    for (let i = 0; i < MAX_TRACKED_POINTERS; i++) {
      const slot = this.pointers[i];
      if (slot && slot.active) return slot;
    }
    return null;
  }

  private getTwoActivePointers(): [TrackedPointer, TrackedPointer] | null {
    let first: TrackedPointer | null = null;
    for (let i = 0; i < MAX_TRACKED_POINTERS; i++) {
      const slot = this.pointers[i];
      if (!slot || !slot.active) continue;
      if (!first) {
        first = slot;
      } else {
        return [first, slot];
      }
    }
    return null;
  }

  private initializePinchBaseline(): void {
    const pair = this.getTwoActivePointers();
    if (!pair) return;
    const p0 = pair[0];
    const p1 = pair[1];
    this.prevPinchCenterX = (p0.x + p1.x) * 0.5;
    this.prevPinchCenterY = (p0.y + p1.y) * 0.5;
    this.prevPinchDist = Math.max(1, Math.hypot(p1.x - p0.x, p1.y - p0.y));
    this.prevPinchAngle = Math.atan2(p1.y - p0.y, p1.x - p0.x);
  }

  private getEventTimeMs(event: { timeStamp?: number }): number {
    if (
      typeof event.timeStamp === 'number' &&
      Number.isFinite(event.timeStamp) &&
      event.timeStamp >= 0
    ) {
      return event.timeStamp;
    }
    return performance.now();
  }

  private updateNdcFromClient(clientX: number, clientY: number): void {
    const el = this.targetElement;
    let left = 0;
    let top = 0;
    let width = 0;
    let height = 0;

    if (el) {
      if (typeof el.getBoundingClientRect === 'function') {
        const rect = el.getBoundingClientRect();
        left = rect.left;
        top = rect.top;
        width = rect.width;
        height = rect.height;
      }
      if (width <= 0) width = el.clientWidth || 0;
      if (height <= 0) height = el.clientHeight || 0;
    }

    if (width <= 0) width = 800;
    if (height <= 0) height = 600;

    this.lastViewportHeight = height;
    const ndcX = ((clientX - left) / width) * 2 - 1;
    const ndcY = -((clientY - top) / height) * 2 + 1;
    this.pointerNDC.set(ndcX, ndcY);
  }

  private resolveOrbitalCameraRig(): OrbitalCameraRig | undefined {
    if (!this.autoBindOrbitalCamera || !this.ctx) return undefined;
    return this.ctx.getService(ORBITAL_CAMERA_RIG_TOKEN);
  }

  private emitTool(
    eventName: 'gesture:toolStart' | 'gesture:toolMove' | 'gesture:toolEnd',
    ndcX: number,
    ndcY: number,
    pointerType: string,
  ): void {
    this.events?.emit(eventName, { ndcX, ndcY, pointerType });
  }

  private emitPan(dx: number, dy: number): void {
    this.events?.emit('gesture:pan', { dx, dy });
    const rig = this.resolveOrbitalCameraRig();
    if (rig) {
      rig.panByScreenDelta(dx, dy, this.lastViewportHeight);
    }
  }

  private emitOrbit(dx: number, dy: number): void {
    this.events?.emit('gesture:orbit', { dx, dy });
    const rig = this.resolveOrbitalCameraRig();
    if (rig) {
      rig.orbitBy(-dx * this.orbitSensitivity, dy * this.orbitSensitivity);
    }
  }

  private emitZoom(scaleFactor: number): void {
    this.events?.emit('gesture:zoom', { scaleFactor });
    const rig = this.resolveOrbitalCameraRig();
    if (rig) {
      rig.zoomByFactor(scaleFactor);
    }
  }

  private readonly handleContextMenu = (event: Event): void => {
    event.preventDefault();
  };

  private readonly handleWheel = (event: WheelEvent): void => {
    if (!this.enabled) return;
    event.preventDefault();
    const scaleFactor = Math.exp(event.deltaY * this.wheelZoomSensitivity);
    if (Number.isFinite(scaleFactor) && scaleFactor > 0) {
      this.emitZoom(scaleFactor);
    }
  };

  private readonly handlePointerDown = (event: PointerEvent): void => {
    if (!this.enabled) return;
    const pointerType = event.pointerType || 'mouse';
    const button = event.button ?? 0;

    if (pointerType !== 'touch' && button !== 0 && button !== 1 && button !== 2) {
      return;
    }

    const slot = this.acquirePointerSlot(event.pointerId);
    if (!slot) return;

    slot.pointerType = pointerType;
    slot.button = button;
    slot.startX = event.clientX;
    slot.startY = event.clientY;
    slot.prevX = event.clientX;
    slot.prevY = event.clientY;
    slot.x = event.clientX;
    slot.y = event.clientY;
    slot.downTimeMs = this.getEventTimeMs(event);

    try {
      this.targetElement?.setPointerCapture?.(event.pointerId);
    } catch {
      // Ignore si capture non supportée (environnements simulés).
    }

    this.updateNdcFromClient(event.clientX, event.clientY);

    if (this.activePointerCount >= 2) {
      if (this.state === 'ToolAction') {
        this.emitTool(
          'gesture:toolEnd',
          this.pointerNDC.x,
          this.pointerNDC.y,
          this.activeToolPointerType,
        );
      }
      // Un 2e doigt pendant Pending annule sans jamais émettre gesture:toolStart.
      this.state = 'CameraPinchZoom';
      this.initializePinchBaseline();
      return;
    }

    this.primaryPointerId = event.pointerId;

    if (pointerType !== 'touch') {
      if (button === 2) {
        this.state = 'CameraOrbit';
        return;
      }
      if (button === 1 || (button === 0 && event.shiftKey)) {
        this.state = 'CameraPan';
        return;
      }
    }

    this.state = 'Pending';
  };

  private readonly handlePointerMove = (event: PointerEvent): void => {
    if (!this.enabled) return;
    const tracked = this.findPointer(event.pointerId);

    if (!tracked || this.activePointerCount <= 1) {
      this.updateNdcFromClient(event.clientX, event.clientY);
    }
    if (!tracked) return;

    tracked.prevX = tracked.x;
    tracked.prevY = tracked.y;
    tracked.x = event.clientX;
    tracked.y = event.clientY;

    if (this.state === 'CameraPinchZoom') {
      const pair = this.getTwoActivePointers();
      if (!pair) return;

      const p0 = pair[0];
      const p1 = pair[1];
      const cx = (p0.x + p1.x) * 0.5;
      const cy = (p0.y + p1.y) * 0.5;
      const dx = cx - this.prevPinchCenterX;
      const dy = cy - this.prevPinchCenterY;

      const nextDist = Math.max(1, Math.hypot(p1.x - p0.x, p1.y - p0.y));
      const scaleFactor = this.prevPinchDist / nextDist;
      const nextAngle = Math.atan2(p1.y - p0.y, p1.x - p0.x);

      let dAngle = nextAngle - this.prevPinchAngle;
      while (dAngle > Math.PI) dAngle -= Math.PI * 2;
      while (dAngle < -Math.PI) dAngle += Math.PI * 2;

      this.prevPinchCenterX = cx;
      this.prevPinchCenterY = cy;
      this.prevPinchDist = nextDist;

      if (dx !== 0 || dy !== 0) {
        this.emitPan(dx, dy);
      }
      if (Math.abs(scaleFactor - 1) > 1e-4) {
        this.emitZoom(scaleFactor);
      }
      if (Math.abs(dAngle) > PINCH_ORBIT_DEADZONE_RAD) {
        this.prevPinchAngle = nextAngle;
        const orbitDx = -dAngle / Math.max(1e-4, this.orbitSensitivity);
        this.emitOrbit(orbitDx, 0);
      }
      return;
    }

    if (tracked.pointerId !== this.primaryPointerId) return;

    const dx = tracked.x - tracked.prevX;
    const dy = tracked.y - tracked.prevY;

    if (this.state === 'Pending') {
      const dist = Math.hypot(tracked.x - tracked.startX, tracked.y - tracked.startY);
      if (dist < this.dragThresholdPx) return;

      if (tracked.pointerType === 'touch') {
        const elapsed = this.getEventTimeMs(event) - tracked.downTimeMs;
        if (elapsed < this.multiTouchGraceMs) return;
      }

      if (this.primaryMode === 'tool') {
        this.state = 'ToolAction';
        this.activeToolPointerType = tracked.pointerType;
        this.updateNdcFromClient(tracked.startX, tracked.startY);
        this.emitTool(
          'gesture:toolStart',
          this.pointerNDC.x,
          this.pointerNDC.y,
          tracked.pointerType,
        );
        this.updateNdcFromClient(tracked.x, tracked.y);
        this.emitTool(
          'gesture:toolMove',
          this.pointerNDC.x,
          this.pointerNDC.y,
          tracked.pointerType,
        );
      } else {
        this.state = 'CameraPan';
        const totalDx = tracked.x - tracked.startX;
        const totalDy = tracked.y - tracked.startY;
        if (totalDx !== 0 || totalDy !== 0) {
          this.emitPan(totalDx, totalDy);
        }
      }
      return;
    }

    if (this.state === 'ToolAction') {
      this.emitTool(
        'gesture:toolMove',
        this.pointerNDC.x,
        this.pointerNDC.y,
        tracked.pointerType,
      );
      return;
    }

    if (this.state === 'CameraPan') {
      if (dx !== 0 || dy !== 0) {
        this.emitPan(dx, dy);
      }
      return;
    }

    if (this.state === 'CameraOrbit') {
      if (dx !== 0 || dy !== 0) {
        this.emitOrbit(dx, dy);
      }
    }
  };

  private readonly handlePointerUpOrCancel = (event: PointerEvent): void => {
    const tracked = this.findPointer(event.pointerId);
    if (!tracked) return;

    const isCancel = event.type === 'pointercancel';
    tracked.x = event.clientX;
    tracked.y = event.clientY;
    this.updateNdcFromClient(event.clientX, event.clientY);

    try {
      this.targetElement?.releasePointerCapture?.(event.pointerId);
    } catch {
      // Ignore si release non supporté.
    }

    const pointerType = tracked.pointerType;
    this.releasePointerSlot(tracked);

    if (this.state === 'CameraPinchZoom') {
      if (this.activePointerCount === 0) {
        this.state = 'Idle';
        this.primaryPointerId = null;
      } else if (this.activePointerCount === 1) {
        const remaining = this.getFirstActivePointer();
        if (remaining) {
          this.primaryPointerId = remaining.pointerId;
          remaining.prevX = remaining.x;
          remaining.prevY = remaining.y;
          this.state = 'CameraPan';
        } else {
          this.state = 'Idle';
          this.primaryPointerId = null;
        }
      } else {
        this.initializePinchBaseline();
      }
      return;
    }

    if (event.pointerId !== this.primaryPointerId) return;

    if (this.state === 'ToolAction') {
      this.emitTool(
        'gesture:toolEnd',
        this.pointerNDC.x,
        this.pointerNDC.y,
        this.activeToolPointerType,
      );
    } else if (this.state === 'Pending' && !isCancel) {
      if (this.primaryMode === 'tool') {
        this.emitTool(
          'gesture:toolStart',
          this.pointerNDC.x,
          this.pointerNDC.y,
          pointerType,
        );
        this.emitTool(
          'gesture:toolEnd',
          this.pointerNDC.x,
          this.pointerNDC.y,
          pointerType,
        );
      }
    }

    this.state = 'Idle';
    this.primaryPointerId = null;
  };
}
