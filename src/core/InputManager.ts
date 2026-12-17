import type { IInputState } from './types';

export interface InputManagerOptions {
  readonly targetElement?: HTMLElement | null;
  readonly touchZone?: HTMLElement | null;
  readonly pointerLockOnClick?: boolean;
  /** Active le regard souris/tactile (PointerLock + drag-to-look) sur targetElement (défaut : `true`). Passer à `false` avec PointerGestureController. */
  readonly enablePointerLook?: boolean;
  readonly gamepadDeadzone?: number;
  readonly mouseSensitivity?: number;
  readonly touchLookSensitivity?: number;
  readonly gamepadLookSpeed?: number;
}

interface JoystickCollectionLike {
  on(event: 'move', cb: (evt: { data?: { vector?: { x: number; y: number } } }) => void): void;
  on(event: 'start' | 'end', cb: () => void): void;
  destroy(): void;
}

const DEFAULT_KEY_ACTIONS: Readonly<Record<string, string>> = {
  Space: 'jump',
  ShiftLeft: 'sprint',
  ShiftRight: 'sprint',
  ControlLeft: 'crouch',
  KeyC: 'crouch',
  KeyE: 'interact',
  KeyV: 'toggleCamera',
  KeyL: 'stressTest',
};

const DEFAULT_GAMEPAD_BUTTON_ACTIONS: Readonly<Record<number, string>> = {
  0: 'jump',
  1: 'crouch',
  2: 'interact',
  3: 'toggleCamera',
  4: 'sprint',
  5: 'sprint',
  10: 'sprint',
};

function applyDeadzone(value: number, deadzone: number): number {
  const abs = Math.abs(value);
  if (abs <= deadzone) return 0;
  const normalized = (abs - deadzone) / (1 - deadzone);
  return Math.sign(value) * Math.min(1, normalized);
}

function isEditableElement(target: EventTarget | null): boolean {
  if (!target || typeof HTMLElement === 'undefined') return false;
  if (!(target instanceof HTMLElement)) return false;
  const tag = target.tagName;
  return (
    tag === 'INPUT' ||
    tag === 'TEXTAREA' ||
    tag === 'SELECT' ||
    target.isContentEditable
  );
}

/**
 * Couche d'entrée unifiée fusionnant :
 * - Clavier (codes physiques compatibles AZERTY/QWERTY + flèches)
 * - Souris avec encapsulation défensive de `requestPointerLock` et fallback drag-to-look
 * - Joystick tactile (`Nipple.js`, chargé dynamiquement sur zone tactile)
 * - Manettes (`Gamepad API` avec deadzone normalisée)
 */
export class InputManager implements IInputState {
  private _moveX = 0;
  private _moveY = 0;
  private _lookX = 0;
  private _lookY = 0;

  private readonly targetElement: HTMLElement | null;
  private readonly pointerLockOnClick: boolean;
  private readonly enablePointerLook: boolean;
  private readonly gamepadDeadzone: number;
  private readonly mouseSensitivity: number;
  private readonly touchLookSensitivity: number;
  private readonly gamepadLookSpeed: number;

  private readonly pressedKeys = new Set<string>();
  private readonly keyToAction = new Map<string, string>(
    Object.entries(DEFAULT_KEY_ACTIONS),
  );

  private readonly currentActions = new Set<string>();
  private readonly previousActions = new Set<string>();
  private readonly bufferedJustPressed = new Set<string>();
  private readonly justPressedActions = new Set<string>();

  private pendingLookX = 0;
  private pendingLookY = 0;
  private isDraggingLook = false;
  private activeLookPointerId: number | null = null;
  private lastPointerX = 0;
  private lastPointerY = 0;

  private touchMoveX = 0;
  private touchMoveY = 0;
  private touchZoneElement: HTMLElement | null = null;
  private joystickCollection: JoystickCollectionLike | null = null;
  private disposed = false;

  public constructor(options: InputManagerOptions = {}) {
    this.targetElement = options.targetElement ?? null;
    this.pointerLockOnClick = options.pointerLockOnClick ?? true;
    this.enablePointerLook = options.enablePointerLook ?? true;
    this.gamepadDeadzone = options.gamepadDeadzone ?? 0.15;
    this.mouseSensitivity = options.mouseSensitivity ?? 0.0022;
    this.touchLookSensitivity = options.touchLookSensitivity ?? 0.0045;
    this.gamepadLookSpeed = options.gamepadLookSpeed ?? 2.4;

    this.bindDOMListeners();

    if (options.touchZone) {
      this.attachTouchZone(options.touchZone);
    }
  }

  public get moveX(): number {
    return this._moveX;
  }

  public get moveY(): number {
    return this._moveY;
  }

  public get lookX(): number {
    return this._lookX;
  }

  public get lookY(): number {
    return this._lookY;
  }

  public get isPointerLocked(): boolean {
    if (typeof document === 'undefined' || !this.targetElement) return false;
    return document.pointerLockElement === this.targetElement;
  }

  public isActionPressed(action: string): boolean {
    return this.currentActions.has(action);
  }

  public isActionJustPressed(action: string): boolean {
    return this.justPressedActions.has(action);
  }

  public bindKey(code: string, action: string): void {
    this.keyToAction.set(code, action);
  }

  /**
   * Encapsulation défensive de `requestPointerLock` (repli automatique si
   * `unadjustedMovement` est rejeté ou si Pointer Lock est indisponible).
   */
  public requestPointerLock(): void {
    if (!this.enablePointerLook) return;
    const el = this.targetElement;
    if (!el || typeof el.requestPointerLock !== 'function') return;
    if (this.isPointerLocked) return;

    try {
      const request = el.requestPointerLock as (options?: {
        unadjustedMovement?: boolean;
      }) => Promise<void> | void;
      const result = request.call(el, { unadjustedMovement: true });
      if (result && typeof result.catch === 'function') {
        result.catch(() => {
          try {
            el.requestPointerLock();
          } catch {
            // Repli silencieux : le drag-to-look souris reste fonctionnel.
          }
        });
      }
    } catch {
      try {
        el.requestPointerLock();
      } catch {
        // Repli silencieux : le drag-to-look souris reste fonctionnel.
      }
    }
  }

  public exitPointerLock(): void {
    if (typeof document === 'undefined') return;
    if (document.pointerLockElement && typeof document.exitPointerLock === 'function') {
      try {
        document.exitPointerLock();
      } catch {
        // Ignore si déjà relâché.
      }
    }
  }

  public attachTouchZone(zone: HTMLElement): void {
    if (this.disposed) return;
    this.detachTouchZone();
    this.touchZoneElement = zone;

    const isTouchCapable =
      typeof window !== 'undefined' &&
      ('ontouchstart' in window || navigator.maxTouchPoints > 0);
    if (!isTouchCapable) return;

    zone.style.touchAction = 'none';
    zone.addEventListener('touchstart', this.stopTouchPropagation, {
      passive: false,
    });

    void import('nipplejs')
      .then((mod) => {
        if (this.disposed || this.touchZoneElement !== zone) return;
        const collection = mod.create({
          zone,
          mode: 'dynamic',
          color: 'white',
          restOpacity: 0.65,
        }) as unknown as JoystickCollectionLike;

        collection.on('move', (evt) => {
          const vector = evt.data?.vector;
          if (!vector) return;
          this.touchMoveX = vector.x;
          this.touchMoveY = vector.y;
        });

        collection.on('end', () => {
          this.touchMoveX = 0;
          this.touchMoveY = 0;
        });

        this.joystickCollection = collection;
      })
      .catch(() => {
        // Nipple.js indisponible dans l'environnement courant : fallback silencieux.
      });
  }

  public detachTouchZone(): void {
    if (this.joystickCollection) {
      this.joystickCollection.destroy();
      this.joystickCollection = null;
    }
    if (this.touchZoneElement) {
      this.touchZoneElement.removeEventListener(
        'touchstart',
        this.stopTouchPropagation,
      );
      this.touchZoneElement = null;
    }
    this.touchMoveX = 0;
    this.touchMoveY = 0;
  }

  /**
   * Échantillonne toutes les sources (clavier, souris/tactile, Nipple.js, Gamepad)
   * une fois au début de la frame.
   */
  public poll(dtSeconds: number): void {
    let moveX = 0;
    let moveY = 0;

    // 1. Clavier (codes physiques : compatible AZERTY ZQSD et QWERTY WASD + flèches)
    if (this.pressedKeys.has('KeyW') || this.pressedKeys.has('ArrowUp')) moveY += 1;
    if (this.pressedKeys.has('KeyS') || this.pressedKeys.has('ArrowDown')) moveY -= 1;
    if (this.pressedKeys.has('KeyD') || this.pressedKeys.has('ArrowRight')) moveX += 1;
    if (this.pressedKeys.has('KeyA') || this.pressedKeys.has('ArrowLeft')) moveX -= 1;

    // 2. Joystick tactile Nipple.js
    if (Math.abs(this.touchMoveX) > 0.05) moveX += this.touchMoveX;
    if (Math.abs(this.touchMoveY) > 0.05) moveY += this.touchMoveY;

    // 3. Actions clavier
    this.currentActions.clear();
    for (const code of this.pressedKeys) {
      const action = this.keyToAction.get(code);
      if (action) this.currentActions.add(action);
    }

    // 4. Manette (Gamepad API)
    let lookX = this.pendingLookX;
    let lookY = this.pendingLookY;
    const gamepad = this.readPrimaryGamepad();

    if (gamepad) {
      const lx = applyDeadzone(gamepad.axes[0] ?? 0, this.gamepadDeadzone);
      const ly = applyDeadzone(gamepad.axes[1] ?? 0, this.gamepadDeadzone);
      const rx = applyDeadzone(gamepad.axes[2] ?? 0, this.gamepadDeadzone);
      const ry = applyDeadzone(gamepad.axes[3] ?? 0, this.gamepadDeadzone);

      moveX += lx;
      // Sur manette standard, pousser le stick vers le haut donne -1 : on inverse pour +1 avant.
      moveY -= ly;

      lookX += rx * this.gamepadLookSpeed * dtSeconds;
      lookY += ry * this.gamepadLookSpeed * dtSeconds;

      for (const [indexStr, action] of Object.entries(
        DEFAULT_GAMEPAD_BUTTON_ACTIONS,
      )) {
        const btn = gamepad.buttons[Number(indexStr)];
        if (btn?.pressed) {
          this.currentActions.add(action);
        }
      }
    }

    // Normalisation circulaire du vecteur de déplacement [-1..1]
    const mag = Math.hypot(moveX, moveY);
    if (mag > 1) {
      moveX /= mag;
      moveY /= mag;
    }

    this._moveX = moveX;
    this._moveY = moveY;
    this._lookX = lookX;
    this._lookY = lookY;

    // Calcul des fronts montants (actions tout juste pressées cette frame)
    this.justPressedActions.clear();
    for (const action of this.currentActions) {
      if (!this.previousActions.has(action)) {
        this.justPressedActions.add(action);
      }
    }
    for (const action of this.bufferedJustPressed) {
      this.justPressedActions.add(action);
    }
  }

  /**
   * Nettoie les deltas de regard et met à jour l'historique d'actions en fin de frame.
   */
  public endFrame(): void {
    this.pendingLookX = 0;
    this.pendingLookY = 0;
    this._lookX = 0;
    this._lookY = 0;
    this.bufferedJustPressed.clear();
    this.justPressedActions.clear();

    this.previousActions.clear();
    for (const action of this.currentActions) {
      this.previousActions.add(action);
    }
  }

  public resetAll(): void {
    this.pressedKeys.clear();
    this.currentActions.clear();
    this.previousActions.clear();
    this.bufferedJustPressed.clear();
    this.justPressedActions.clear();
    this.pendingLookX = 0;
    this.pendingLookY = 0;
    this.touchMoveX = 0;
    this.touchMoveY = 0;
    this._moveX = 0;
    this._moveY = 0;
    this._lookX = 0;
    this._lookY = 0;
    this.isDraggingLook = false;
    this.activeLookPointerId = null;
  }

  public dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.detachTouchZone();
    this.unbindDOMListeners();
    this.resetAll();
  }

  private readPrimaryGamepad(): Gamepad | null {
    if (typeof navigator === 'undefined' || typeof navigator.getGamepads !== 'function') {
      return null;
    }
    try {
      const pads = navigator.getGamepads();
      for (let i = 0; i < pads.length; i++) {
        const pad = pads[i];
        if (pad && pad.connected) return pad;
      }
    } catch {
      return null;
    }
    return null;
  }

  private bindDOMListeners(): void {
    if (typeof window === 'undefined' || typeof document === 'undefined') return;

    window.addEventListener('keydown', this.handleKeyDown);
    window.addEventListener('keyup', this.handleKeyUp);
    window.addEventListener('blur', this.handleBlur);
    document.addEventListener('visibilitychange', this.handleVisibilityChange);

    if (this.enablePointerLook) {
      document.addEventListener('mousemove', this.handleMouseMove);

      if (this.targetElement) {
        this.targetElement.addEventListener('pointerdown', this.handlePointerDown);
        window.addEventListener('pointermove', this.handlePointerMove);
        window.addEventListener('pointerup', this.handlePointerUp);
        window.addEventListener('pointercancel', this.handlePointerUp);
      }
    }
  }

  private unbindDOMListeners(): void {
    if (typeof window === 'undefined' || typeof document === 'undefined') return;

    window.removeEventListener('keydown', this.handleKeyDown);
    window.removeEventListener('keyup', this.handleKeyUp);
    window.removeEventListener('blur', this.handleBlur);
    document.removeEventListener('visibilitychange', this.handleVisibilityChange);

    if (this.enablePointerLook) {
      document.removeEventListener('mousemove', this.handleMouseMove);

      if (this.targetElement) {
        this.targetElement.removeEventListener('pointerdown', this.handlePointerDown);
        window.removeEventListener('pointermove', this.handlePointerMove);
        window.removeEventListener('pointerup', this.handlePointerUp);
        window.removeEventListener('pointercancel', this.handlePointerUp);
      }
    }
  }

  private readonly stopTouchPropagation = (event: TouchEvent): void => {
    event.stopPropagation();
  };

  private readonly handleKeyDown = (event: KeyboardEvent): void => {
    if (event.ctrlKey || event.metaKey || event.altKey) return;
    if (isEditableElement(event.target)) return;

    const wasDown = this.pressedKeys.has(event.code);
    this.pressedKeys.add(event.code);

    if (!wasDown) {
      const action = this.keyToAction.get(event.code);
      if (action) this.bufferedJustPressed.add(action);
    }
  };

  private readonly handleKeyUp = (event: KeyboardEvent): void => {
    this.pressedKeys.delete(event.code);
  };

  private readonly handleBlur = (): void => {
    this.resetAll();
  };

  private readonly handleVisibilityChange = (): void => {
    if (typeof document !== 'undefined' && document.hidden) {
      this.resetAll();
    }
  };

  private readonly handleMouseMove = (event: MouseEvent): void => {
    if (!this.isPointerLocked) return;
    this.pendingLookX += event.movementX * this.mouseSensitivity;
    this.pendingLookY += event.movementY * this.mouseSensitivity;
  };

  private readonly handlePointerDown = (event: PointerEvent): void => {
    if (event.button !== 0 && event.pointerType === 'mouse') return;

    if (
      this.pointerLockOnClick &&
      event.pointerType === 'mouse' &&
      !this.isPointerLocked
    ) {
      this.requestPointerLock();
    }

    // Fallback drag-to-look (souris sans PointerLock ou tactile hors zone joystick)
    this.isDraggingLook = true;
    this.activeLookPointerId = event.pointerId;
    this.lastPointerX = event.clientX;
    this.lastPointerY = event.clientY;
  };

  private readonly handlePointerMove = (event: PointerEvent): void => {
    if (this.isPointerLocked) return;
    if (!this.isDraggingLook || event.pointerId !== this.activeLookPointerId) {
      return;
    }

    const dx = event.clientX - this.lastPointerX;
    const dy = event.clientY - this.lastPointerY;
    this.lastPointerX = event.clientX;
    this.lastPointerY = event.clientY;

    const sensitivity =
      event.pointerType === 'touch'
        ? this.touchLookSensitivity
        : this.mouseSensitivity;

    this.pendingLookX += dx * sensitivity;
    this.pendingLookY += dy * sensitivity;
  };

  private readonly handlePointerUp = (event: PointerEvent): void => {
    if (event.pointerId !== this.activeLookPointerId) return;
    this.isDraggingLook = false;
    this.activeLookPointerId = null;
  };
}
