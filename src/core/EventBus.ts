import type { ITypedEventBus, StageEventMap } from './types';

type ErasedHandler = (payload: unknown) => void;

export class EventBus<TEvents extends object = StageEventMap>
  implements ITypedEventBus<TEvents>
{
  private readonly listeners = new Map<keyof TEvents, Set<ErasedHandler>>();

  public on<K extends keyof TEvents>(
    event: K,
    handler: (payload: TEvents[K]) => void,
  ): () => void {
    let bucket = this.listeners.get(event);
    if (!bucket) {
      bucket = new Set<ErasedHandler>();
      this.listeners.set(event, bucket);
    }

    const wrapped = handler as ErasedHandler;
    bucket.add(wrapped);

    return () => {
      const current = this.listeners.get(event);
      if (!current) return;
      current.delete(wrapped);
      if (current.size === 0) {
        this.listeners.delete(event);
      }
    };
  }

  public once<K extends keyof TEvents>(
    event: K,
    handler: (payload: TEvents[K]) => void,
  ): () => void {
    let unsubscribe: (() => void) | null = null;
    const wrapper = (payload: TEvents[K]): void => {
      unsubscribe?.();
      unsubscribe = null;
      handler(payload);
    };
    unsubscribe = this.on(event, wrapper);
    return () => {
      unsubscribe?.();
      unsubscribe = null;
    };
  }

  public emit<K extends keyof TEvents>(
    event: K,
    ...args: TEvents[K] extends void ? [] : [payload: TEvents[K]]
  ): void {
    const bucket = this.listeners.get(event);
    if (!bucket || bucket.size === 0) return;

    const payload = args[0] as unknown;
    // Snapshot pour tolérer un unsubscribe ou once() en cours d'émission.
    const snapshot = Array.from(bucket);
    for (let i = 0; i < snapshot.length; i++) {
      snapshot[i]?.(payload);
    }
  }

  public clear(): void {
    this.listeners.clear();
  }

  public listenerCount<K extends keyof TEvents>(event?: K): number {
    if (event !== undefined) {
      return this.listeners.get(event)?.size ?? 0;
    }
    let total = 0;
    for (const set of this.listeners.values()) {
      total += set.size;
    }
    return total;
  }
}
