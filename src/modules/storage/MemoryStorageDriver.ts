import type { IStorageDriver } from './types';

/**
 * Driver clé/valeur en mémoire (`Map<string, string>`) pour tests unitaires
 * Vitest et environnements hors navigateur.
 *
 * Isolé sous `@stagecore/engine/modules/storage` (**0 octet** si non importé).
 */
export class MemoryStorageDriver implements IStorageDriver {
  private readonly store = new Map<string, string>();

  public get size(): number {
    return this.store.size;
  }

  public async getItem(key: string): Promise<string | null> {
    return this.store.get(key) ?? null;
  }

  public async setItem(key: string, value: string): Promise<void> {
    this.store.set(key, value);
  }

  public async removeItem(key: string): Promise<void> {
    this.store.delete(key);
  }

  public async listKeys(prefix?: string): Promise<string[]> {
    const keys: string[] = [];
    for (const key of this.store.keys()) {
      if (!prefix || key.startsWith(prefix)) {
        keys.push(key);
      }
    }
    return keys;
  }

  public clear(): void {
    this.store.clear();
  }
}
