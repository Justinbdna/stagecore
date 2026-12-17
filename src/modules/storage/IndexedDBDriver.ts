import type { IStorageDriver } from './types';

export interface IndexedDBDriverOptions {
  readonly dbName?: string;
  readonly storeName?: string;
}

/**
 * Driver de persistance locale basé sur `indexedDB` natif (0 dépendance).
 * Ouverture paresseuse sans aucun effet de bord au chargement du module
 * (`"sideEffects": false`).
 *
 * Isolé sous `@stagecore/engine/modules/storage` (**0 octet** si non importé).
 */
export class IndexedDBDriver implements IStorageDriver {
  private readonly dbName: string;
  private readonly storeName: string;
  private dbPromise: Promise<IDBDatabase> | null = null;
  private dbInstance: IDBDatabase | null = null;

  public constructor(options: IndexedDBDriverOptions = {}) {
    this.dbName = options.dbName ?? 'stagecore-saves';
    this.storeName = options.storeName ?? 'kv';
  }

  public async getItem(key: string): Promise<string | null> {
    const db = await this.openDb();
    return new Promise<string | null>((resolve, reject) => {
      const tx = db.transaction(this.storeName, 'readonly');
      const store = tx.objectStore(this.storeName);
      const req = store.get(key);

      req.onsuccess = () => {
        resolve(typeof req.result === 'string' ? req.result : null);
      };
      req.onerror = () => {
        reject(req.error ?? new Error(`IndexedDB getItem a échoué pour "${key}".`));
      };
      tx.onabort = () => {
        reject(tx.error ?? new Error(`Transaction IndexedDB annulée pour "${key}".`));
      };
    });
  }

  public async setItem(key: string, value: string): Promise<void> {
    const db = await this.openDb();
    return new Promise<void>((resolve, reject) => {
      const tx = db.transaction(this.storeName, 'readwrite');
      const store = tx.objectStore(this.storeName);
      store.put(value, key);

      tx.oncomplete = () => resolve();
      tx.onerror = () => {
        reject(tx.error ?? new Error(`IndexedDB setItem a échoué pour "${key}".`));
      };
      tx.onabort = () => {
        reject(tx.error ?? new Error(`Transaction IndexedDB annulée pour "${key}".`));
      };
    });
  }

  public async removeItem(key: string): Promise<void> {
    const db = await this.openDb();
    return new Promise<void>((resolve, reject) => {
      const tx = db.transaction(this.storeName, 'readwrite');
      const store = tx.objectStore(this.storeName);
      store.delete(key);

      tx.oncomplete = () => resolve();
      tx.onerror = () => {
        reject(tx.error ?? new Error(`IndexedDB removeItem a échoué pour "${key}".`));
      };
      tx.onabort = () => {
        reject(tx.error ?? new Error(`Transaction IndexedDB annulée pour "${key}".`));
      };
    });
  }

  public async listKeys(prefix?: string): Promise<string[]> {
    const db = await this.openDb();
    return new Promise<string[]>((resolve, reject) => {
      const tx = db.transaction(this.storeName, 'readonly');
      const store = tx.objectStore(this.storeName);
      const req = store.getAllKeys();

      req.onsuccess = () => {
        const result: string[] = [];
        const rawKeys = req.result;
        for (let i = 0; i < rawKeys.length; i++) {
          const k = String(rawKeys[i]);
          if (!prefix || k.startsWith(prefix)) {
            result.push(k);
          }
        }
        resolve(result);
      };
      req.onerror = () => {
        reject(req.error ?? new Error('IndexedDB listKeys a échoué.'));
      };
    });
  }

  public close(): void {
    if (this.dbInstance) {
      this.dbInstance.close();
      this.dbInstance = null;
    }
    this.dbPromise = null;
  }

  private openDb(): Promise<IDBDatabase> {
    if (this.dbPromise) return this.dbPromise;

    if (typeof indexedDB === 'undefined') {
      return Promise.reject(
        new Error(
          'IndexedDB est indisponible dans cet environnement (utilisez MemoryStorageDriver ou un driver natif).',
        ),
      );
    }

    this.dbPromise = new Promise<IDBDatabase>((resolve, reject) => {
      const request = indexedDB.open(this.dbName, 1);

      request.onupgradeneeded = () => {
        const db = request.result;
        if (!db.objectStoreNames.contains(this.storeName)) {
          db.createObjectStore(this.storeName);
        }
      };

      request.onsuccess = () => {
        const db = request.result;
        this.dbInstance = db;
        db.onversionchange = () => {
          this.close();
        };
        resolve(db);
      };

      request.onerror = () => {
        this.dbPromise = null;
        reject(
          request.error ??
            new Error(`Impossible d'ouvrir la base IndexedDB "${this.dbName}".`),
        );
      };

      request.onblocked = () => {
        this.dbPromise = null;
        reject(
          new Error(`Ouverture de la base IndexedDB "${this.dbName}" bloquée.`),
        );
      };
    });

    return this.dbPromise;
  }
}
