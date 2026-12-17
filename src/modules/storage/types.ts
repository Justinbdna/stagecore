/**
 * Contrat agnostique de persistance clé/valeur (Web IndexedDB, Capacitor, Tauri, mémoire).
 */
export interface IStorageDriver {
  getItem(key: string): Promise<string | null>;
  setItem(key: string, value: string): Promise<void>;
  removeItem(key: string): Promise<void>;
  listKeys(prefix?: string): Promise<string[]>;
}

export interface SaveEnvelope<T> {
  readonly schemaVersion: number;
  readonly savedAt: string;
  readonly checksum: string;
  readonly payload: T;
}

export interface SnapshotMeta {
  readonly id: string;
  readonly slot: string;
  readonly schemaVersion: number;
  readonly savedAt: string;
  readonly byteLength: number;
  readonly checksum: string;
}

export interface SaveLoadResult<T> {
  readonly data: T;
  readonly schemaVersion: number;
  readonly recoveredFromSnapshotId: string | null;
  readonly migratedFromVersion: number | null;
}

export type SchemaMigrationFn = (previousPayload: unknown) => unknown;

export interface SaveManagerOptions {
  readonly driver: IStorageDriver;
  readonly namespace?: string;
  readonly schemaVersion: number;
  readonly maxSnapshots?: number;
  readonly migrations?: Readonly<Record<number, SchemaMigrationFn>>;
}
