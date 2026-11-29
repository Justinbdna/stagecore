import * as THREE from 'three';
import { describe, expect, it, vi } from 'vitest';
import { EventBus } from '../src/core/EventBus';
import {
  SpatialAudio,
  type AudioContextLike,
  type ExtendedAudioContextState,
  type GainNodeLike,
  type OscillatorNodeLike,
  type PannerNodeLike,
} from '../src/modules/audio';
import { DialogueBridge } from '../src/modules/ui';

function createMockAudioContext(initialState: ExtendedAudioContextState = 'running') {
  let state: ExtendedAudioContextState = initialState;
  const linearRampCalls: Array<{ value: number; endTime: number }> = [];

  const createParam = (initial = 0) => ({
    value: initial,
    setValueAtTime: vi.fn(function (this: { value: number }, v: number) {
      this.value = v;
      return this;
    }),
    linearRampToValueAtTime: vi.fn(function (
      this: { value: number },
      v: number,
      endTime: number,
    ) {
      this.value = v;
      linearRampCalls.push({ value: v, endTime });
      return this;
    }),
  });

  const suspend = vi.fn(async () => {
    state = 'suspended';
  });
  const resume = vi.fn(async () => {
    state = 'running';
  });
  const close = vi.fn(async () => {
    state = 'closed';
  });

  const ctx: AudioContextLike & { setState: (s: ExtendedAudioContextState) => void } = {
    get state() {
      return state;
    },
    setState(s: ExtendedAudioContextState) {
      state = s;
    },
    currentTime: 1.5,
    destination: {},
    listener: {
      positionX: createParam(0),
      positionY: createParam(0),
      positionZ: createParam(0),
      forwardX: createParam(0),
      forwardY: createParam(0),
      forwardZ: createParam(-1),
      upX: createParam(0),
      upY: createParam(1),
      upZ: createParam(0),
    },
    suspend,
    resume,
    close,
    createGain: (): GainNodeLike => ({
      gain: createParam(1),
      connect: vi.fn(),
      disconnect: vi.fn(),
    }),
    createPanner: (): PannerNodeLike => ({
      panningModel: 'HRTF',
      distanceModel: 'inverse',
      refDistance: 1,
      maxDistance: 50,
      rolloffFactor: 1,
      positionX: createParam(0),
      positionY: createParam(0),
      positionZ: createParam(0),
      connect: vi.fn(),
      disconnect: vi.fn(),
    }),
    createOscillator: (): OscillatorNodeLike => ({
      type: 'sine',
      frequency: createParam(440),
      connect: vi.fn(),
      disconnect: vi.fn(),
      start: vi.fn(),
      stop: vi.fn(),
    }),
  };

  return { ctx, suspend, resume, close, linearRampCalls };
}

function createFakeEventTarget() {
  const listeners = new Map<string, Set<EventListener>>();
  return {
    hidden: false,
    addEventListener(type: string, fn: EventListener) {
      let bucket = listeners.get(type);
      if (!bucket) {
        bucket = new Set();
        listeners.set(type, bucket);
      }
      bucket.add(fn);
    },
    removeEventListener(type: string, fn: EventListener) {
      listeners.get(type)?.delete(fn);
    },
    dispatch(type: string) {
      const bucket = listeners.get(type);
      if (!bucket) return;
      for (const fn of bucket) {
        fn({ type } as Event);
      }
    },
    listenerCount(type: string): number {
      return listeners.get(type)?.size ?? 0;
    },
  };
}

describe('SpatialAudio (Safari iOS "interrupted" & modulation secteur)', () => {
  it('reprend un AudioContext Safari iOS bloqué en "interrupted" via visibilitychange puis geste touchend/pointerup', async () => {
    const { ctx, suspend, resume, close } = createMockAudioContext('interrupted');
    const fakeDoc = createFakeEventTarget();
    const fakeWin = createFakeEventTarget();

    const audio = new SpatialAudio({
      audioContextFactory: () => ctx,
    });
    audio.ensureContext();
    audio.bindRecoveryListeners(
      fakeDoc as unknown as Document,
      fakeWin as unknown as Window,
    );

    expect(audio.state).toBe('interrupted');

    // 1. Retour au premier plan (visibilitychange -> visible) : suspend() puis resume()
    fakeDoc.hidden = false;
    fakeDoc.dispatch('visibilitychange');
    await Promise.resolve();
    await Promise.resolve();

    expect(suspend).toHaveBeenCalledTimes(1);
    expect(resume).toHaveBeenCalledTimes(1);
    expect(audio.state).toBe('running');

    // 2. Passage ultérieur à "suspended" -> geste utilisateur touchend relance resume()
    ctx.setState('suspended');
    fakeWin.dispatch('touchend');
    await Promise.resolve();
    await Promise.resolve();

    expect(resume).toHaveBeenCalledTimes(2);
    expect(audio.state).toBe('running');

    // 3. Nettoyage complet dans onDispose()
    audio.onDispose();
    expect(close).toHaveBeenCalledTimes(1);
    expect(fakeDoc.listenerCount('visibilitychange')).toBe(0);
    expect(fakeWin.listenerCount('touchend')).toBe(0);
    expect(fakeWin.listenerCount('pointerup')).toBe(0);
  });

  it("module en douceur le gain ambiant sur 'sector:changed' (linearRampToValueAtTime)", () => {
    const { ctx, linearRampCalls } = createMockAudioContext('running');
    const events = new EventBus();

    const audio = new SpatialAudio({
      audioContextFactory: () => ctx,
      sectorRampSeconds: 0.4,
    });
    audio.ensureContext();
    audio.setSectorGain('Hall', 1.0);
    audio.setSectorGain('SalleSecrete', 0.35);

    const mockStageCtx = {
      events,
      registerService: vi.fn(),
    } as unknown as Parameters<SpatialAudio['onInit']>[0];
    audio.onInit(mockStageCtx);

    events.emit('sector:changed', { previous: 'Hall', current: 'SalleSecrete' });

    expect(audio.ambientGainValue).toBeCloseTo(0.35, 4);
    expect(linearRampCalls.length).toBeGreaterThanOrEqual(1);
    expect(linearRampCalls[linearRampCalls.length - 1]?.value).toBeCloseTo(0.35, 4);

    audio.onDispose();
  });
});

describe('DialogueBridge (pont UI / Dialogues découplé)', () => {
  it("détecte la proximité ('interact:focus'/'blur'), déroule open -> advance -> close et nettoie dans onDispose()", () => {
    const events = new EventBus();
    const log: string[] = [];

    events.on('interact:focus', ({ id }) => log.push(`focus:${id}`));
    events.on('interact:blur', ({ id }) => log.push(`blur:${id}`));
    events.on('interact:trigger', ({ id }) => log.push(`trigger:${id}`));
    events.on('dialogue:open', ({ dialogueId, lineIndex }) =>
      log.push(`open:${dialogueId}:${lineIndex}`),
    );
    events.on('dialogue:advance', ({ dialogueId, lineIndex }) =>
      log.push(`advance:${dialogueId}:${lineIndex}`),
    );
    events.on('dialogue:close', ({ dialogueId }) => log.push(`close:${dialogueId}`));

    const bridge = new DialogueBridge({ defaultRadius: 3.0 });
    bridge.registerInteractable({
      id: 'npc-01',
      label: 'Guide',
      position: new THREE.Vector3(0, 0, 0),
      radius: 3.0,
      dialogueId: 'welcome',
      lines: [
        { speaker: 'Guide', text: 'Bonjour !' },
        { speaker: 'Guide', text: 'Bonne exploration.' },
      ],
    });

    // Hors portée (10 m) -> aucun focus
    expect(bridge.updateProximity(new THREE.Vector3(0, 0, 10), events)).toBeNull();

    // Dans la portée (1.5 m) -> interact:focus
    expect(bridge.updateProximity(new THREE.Vector3(0, 0, 1.5), events)).toBe('npc-01');

    // Déclenchement -> trigger + dialogue:open (ligne 0)
    expect(bridge.triggerFocused(events)).toBe(true);
    expect(bridge.isDialogueOpen).toBe(true);

    // Avancée -> dialogue:advance (ligne 1)
    expect(bridge.triggerFocused(events)).toBe(true);
    expect(bridge.isDialogueOpen).toBe(true);

    // Dernière avancée -> dialogue:close
    expect(bridge.triggerFocused(events)).toBe(true);
    expect(bridge.isDialogueOpen).toBe(false);

    // Sortie de portée -> interact:blur
    expect(bridge.updateProximity(new THREE.Vector3(0, 0, 10), events)).toBeNull();

    expect(log).toEqual([
      'focus:npc-01',
      'trigger:npc-01',
      'open:welcome:0',
      'advance:welcome:1',
      'close:welcome',
      'blur:npc-01',
    ]);

    bridge.onDispose();
    expect(bridge.interactableCount).toBe(0);
    expect(bridge.focusedInteractableId).toBeNull();
  });
});
