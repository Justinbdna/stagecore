import * as THREE from 'three';
import {
  createServiceToken,
  type IStageModule,
  type ITypedEventBus,
  type StageEngineContext,
} from '../../core/types';

export interface DialogueChoice {
  readonly id: string;
  readonly label: string;
  /** Index de ligne cible (ou `null` pour fermer le dialogue). */
  readonly nextLineIndex?: number | null;
}

export interface DialogueLine {
  readonly speaker: string;
  readonly text: string;
  readonly choices?: readonly DialogueChoice[];
}

export interface DialoguePayload {
  readonly dialogueId: string;
  readonly speaker: string;
  readonly text: string;
  readonly lineIndex: number;
  readonly totalLines: number;
  readonly choices?: readonly DialogueChoice[];
}

declare module '../../core/types' {
  interface StageEventMap {
    'interact:focus': { id: string; label: string; distance: number };
    'interact:blur': { id: string };
    'interact:trigger': { id: string };
    'dialogue:open': DialoguePayload;
    'dialogue:advance': DialoguePayload;
    'dialogue:close': { dialogueId: string };
  }
}

export interface InteractableDefinition {
  readonly id: string;
  readonly label: string;
  readonly object?: THREE.Object3D;
  readonly position?: THREE.Vector3;
  /** Rayon de détection en mètres (défaut : `3.5` m). */
  readonly radius?: number;
  /** Dialogue optionnel ouvert automatiquement lors du déclenchement. */
  readonly dialogueId?: string;
  readonly lines?: readonly DialogueLine[];
  readonly onTrigger?: () => void;
}

export interface DialogueBridgeOptions {
  /** Rayon d'interaction par défaut en mètres (défaut : `3.5` m). */
  readonly defaultRadius?: number;
  /** Action `InputManager` déclenchant l'interaction / avancée dialogue (optionnelle). */
  readonly triggerAction?: string;
  /** Priorité du module `IStageModule` (défaut : `55`). */
  readonly priority?: number;
}

interface RegisteredInteractable {
  readonly id: string;
  readonly label: string;
  readonly object: THREE.Object3D | null;
  readonly fixedPosition: THREE.Vector3;
  readonly radiusSq: number;
  readonly dialogueId?: string;
  readonly lines?: readonly DialogueLine[];
  readonly onTrigger?: () => void;
}

interface ActiveDialogueState {
  readonly dialogueId: string;
  readonly lines: readonly DialogueLine[];
  lineIndex: number;
}

export const DIALOGUE_BRIDGE_TOKEN = createServiceToken<DialogueBridge>(
  'stagecore:dialogue-bridge',
);

/**
 * Pont UI / Dialogues 100 % headless et découplé (zéro React, zéro framework UI imposé).
 *
 * - Isolé sous `@stagecore/engine/modules/ui` (**0 octet** dans le noyau pur si non importé).
 * - Détecte l'objet interactif le plus proche sans allocation par frame (`distanceToSquared`).
 * - Émet les événements typés `'interact:focus'`, `'interact:blur'`, `'interact:trigger'`,
 *   `'dialogue:open'`, `'dialogue:advance'` et `'dialogue:close'` sur `EventBus`.
 */
export class DialogueBridge implements IStageModule {
  public readonly id = 'stagecore:dialogue-bridge';
  public readonly priority: number;

  private readonly defaultRadius: number;
  private readonly triggerAction?: string;

  private readonly interactables = new Map<string, RegisteredInteractable>();
  private focusedId: string | null = null;
  private activeDialogue: ActiveDialogueState | null = null;

  private events: ITypedEventBus | null = null;
  private referenceTarget: THREE.Object3D | null = null;

  // Vecteurs pré-alloués hors boucle (0 allocation GC par frame).
  private readonly probePos = new THREE.Vector3();
  private readonly itemPos = new THREE.Vector3();

  public constructor(options: DialogueBridgeOptions = {}) {
    this.defaultRadius = Math.max(0.5, options.defaultRadius ?? 3.5);
    this.triggerAction = options.triggerAction;
    this.priority = options.priority ?? 55;
  }

  public get interactableCount(): number {
    return this.interactables.size;
  }

  public get focusedInteractableId(): string | null {
    return this.focusedId;
  }

  public get isDialogueOpen(): boolean {
    return this.activeDialogue !== null;
  }

  public get activeDialogueId(): string | null {
    return this.activeDialogue?.dialogueId ?? null;
  }

  /**
   * Définit l'objet de référence (ex. avatar joueur) pour le calcul de proximité.
   * Si non défini, la position de la caméra active est utilisée.
   */
  public setReferenceTarget(target: THREE.Object3D | null): void {
    this.referenceTarget = target;
  }

  public registerInteractable(def: InteractableDefinition): void {
    const radius = Math.max(0.2, def.radius ?? this.defaultRadius);
    const fixedPosition = def.position
      ? def.position.clone()
      : new THREE.Vector3();

    this.interactables.set(def.id, {
      id: def.id,
      label: def.label,
      object: def.object ?? null,
      fixedPosition,
      radiusSq: radius * radius,
      dialogueId: def.dialogueId,
      lines: def.lines,
      onTrigger: def.onTrigger,
    });
  }

  public unregisterInteractable(
    id: string,
    eventsOverride?: ITypedEventBus,
  ): boolean {
    const existed = this.interactables.delete(id);
    if (existed && this.focusedId === id) {
      this.focusedId = null;
      (eventsOverride ?? this.events)?.emit('interact:blur', { id });
    }
    return existed;
  }

  /**
   * Met à jour la détection de proximité pour une position monde donnée
   * (zéro allocation par frame).
   */
  public updateProximity(
    worldPosition: THREE.Vector3,
    eventsOverride?: ITypedEventBus,
  ): string | null {
    const bus = eventsOverride ?? this.events;
    let best: RegisteredInteractable | null = null;
    let bestDistSq = Infinity;

    for (const item of this.interactables.values()) {
      if (item.object) {
        item.object.getWorldPosition(this.itemPos);
      } else {
        this.itemPos.copy(item.fixedPosition);
      }

      const distSq = worldPosition.distanceToSquared(this.itemPos);
      if (distSq <= item.radiusSq && distSq < bestDistSq) {
        bestDistSq = distSq;
        best = item;
      }
    }

    const nextId = best ? best.id : null;
    if (nextId !== this.focusedId) {
      const prevId = this.focusedId;
      this.focusedId = nextId;

      if (prevId !== null) {
        bus?.emit('interact:blur', { id: prevId });
      }
      if (best !== null) {
        bus?.emit('interact:focus', {
          id: best.id,
          label: best.label,
          distance: Math.sqrt(bestDistSq),
        });
      }
    }

    return this.focusedId;
  }

  /**
   * Déclenche l'interactif focalisé (ou avance le dialogue actif s'il est ouvert).
   */
  public triggerFocused(eventsOverride?: ITypedEventBus): boolean {
    const bus = eventsOverride ?? this.events;

    if (this.activeDialogue) {
      this.advanceDialogue(bus ?? undefined);
      return true;
    }

    if (!this.focusedId) return false;
    const item = this.interactables.get(this.focusedId);
    if (!item) return false;

    bus?.emit('interact:trigger', { id: item.id });
    item.onTrigger?.();

    if (item.lines && item.lines.length > 0) {
      this.openDialogue(item.dialogueId ?? item.id, item.lines, bus ?? undefined);
    }

    return true;
  }

  public openDialogue(
    dialogueId: string,
    lines: readonly DialogueLine[],
    eventsOverride?: ITypedEventBus,
  ): boolean {
    if (lines.length === 0) return false;
    const bus = eventsOverride ?? this.events;

    if (this.activeDialogue) {
      this.closeDialogue(bus ?? undefined);
    }

    this.activeDialogue = {
      dialogueId,
      lines,
      lineIndex: 0,
    };

    const first = lines[0]!;
    bus?.emit('dialogue:open', {
      dialogueId,
      speaker: first.speaker,
      text: first.text,
      lineIndex: 0,
      totalLines: lines.length,
      choices: first.choices,
    });

    return true;
  }

  public advanceDialogue(eventsOverride?: ITypedEventBus): boolean {
    if (!this.activeDialogue) return false;
    const bus = eventsOverride ?? this.events;
    const nextIndex = this.activeDialogue.lineIndex + 1;

    if (nextIndex >= this.activeDialogue.lines.length) {
      this.closeDialogue(bus ?? undefined);
      return false;
    }

    this.activeDialogue.lineIndex = nextIndex;
    const line = this.activeDialogue.lines[nextIndex]!;
    bus?.emit('dialogue:advance', {
      dialogueId: this.activeDialogue.dialogueId,
      speaker: line.speaker,
      text: line.text,
      lineIndex: nextIndex,
      totalLines: this.activeDialogue.lines.length,
      choices: line.choices,
    });

    return true;
  }

  public selectChoice(choiceId: string, eventsOverride?: ITypedEventBus): boolean {
    if (!this.activeDialogue) return false;
    const bus = eventsOverride ?? this.events;
    const currentLine = this.activeDialogue.lines[this.activeDialogue.lineIndex];
    const choice = currentLine?.choices?.find((c) => c.id === choiceId);
    if (!choice) return false;

    if (choice.nextLineIndex === null) {
      this.closeDialogue(bus ?? undefined);
      return true;
    }

    if (
      typeof choice.nextLineIndex === 'number' &&
      choice.nextLineIndex >= 0 &&
      choice.nextLineIndex < this.activeDialogue.lines.length
    ) {
      this.activeDialogue.lineIndex = choice.nextLineIndex;
      const nextLine = this.activeDialogue.lines[choice.nextLineIndex]!;
      bus?.emit('dialogue:advance', {
        dialogueId: this.activeDialogue.dialogueId,
        speaker: nextLine.speaker,
        text: nextLine.text,
        lineIndex: choice.nextLineIndex,
        totalLines: this.activeDialogue.lines.length,
        choices: nextLine.choices,
      });
      return true;
    }

    return this.advanceDialogue(bus ?? undefined);
  }

  public closeDialogue(eventsOverride?: ITypedEventBus): void {
    if (!this.activeDialogue) return;
    const closedId = this.activeDialogue.dialogueId;
    this.activeDialogue = null;
    (eventsOverride ?? this.events)?.emit('dialogue:close', {
      dialogueId: closedId,
    });
  }

  public onInit(ctx: StageEngineContext): void {
    this.events = ctx.events;
    ctx.registerService(DIALOGUE_BRIDGE_TOKEN, this);
  }

  public onUpdate(_dt: number, _alpha: number, ctx: StageEngineContext): void {
    if (this.interactables.size > 0) {
      if (this.referenceTarget) {
        this.referenceTarget.getWorldPosition(this.probePos);
      } else {
        ctx.camera.getWorldPosition(this.probePos);
      }
      this.updateProximity(this.probePos, ctx.events);
    }

    if (
      this.triggerAction &&
      ctx.input.isActionJustPressed(this.triggerAction)
    ) {
      this.triggerFocused(ctx.events);
    }
  }

  public onDispose(): void {
    if (this.activeDialogue) {
      this.closeDialogue();
    }
    if (this.focusedId !== null) {
      const id = this.focusedId;
      this.focusedId = null;
      this.events?.emit('interact:blur', { id });
    }
    this.interactables.clear();
    this.referenceTarget = null;
    this.events = null;
  }
}
