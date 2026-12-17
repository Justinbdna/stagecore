import type {
  IStorageDriver,
  SaveEnvelope,
  SaveLoadResult,
  SaveManagerOptions,
  SchemaMigrationFn,
  SnapshotMeta,
} from './types';

const FNV_OFFSET_BASIS = 0x811c9dc5;
const FNV_PRIME = 0x01000193;
const UTF8_ENCODER = new TextEncoder();

function canonicalizeJson(value: unknown): string | undefined {
  let current = value;
  if (
    current !== null &&
    typeof current === 'object' &&
    typeof (current as { toJSON?: unknown }).toJSON === 'function'
  ) {
    current = (current as { toJSON: () => unknown }).toJSON();
  }

  if (
    current === null ||
    typeof current === 'boolean' ||
    typeof current === 'number' ||
    typeof current === 'string'
  ) {
    return JSON.stringify(current);
  }

  if (typeof current !== 'object') {
    return undefined;
  }

  if (Array.isArray(current)) {
    const parts: string[] = [];
    for (let i = 0; i < current.length; i++) {
      parts.push(canonicalizeJson(current[i]) ?? 'null');
    }
    return `[${parts.join(',')}]`;
  }

  const record = current as Record<string, unknown>;
  const keys = Object.keys(record).sort();
  const entries: string[] = [];
  for (let i = 0; i < keys.length; i++) {
    const key = keys[i]!;
    const encodedValue = canonicalizeJson(record[key]);
    if (encodedValue !== undefined) {
      entries.push(`${JSON.stringify(key)}:${encodedValue}`);
    }
  }
  return `{${entries.join(',')}}`;
}

/**
 * Calcule un checksum FNV-1a 32 bits déterministe et synchrone (0 dépendance,
 * compatible HTTP local sans `crypto.subtle` sur mobile/LAN).
 */
export function computeSaveChecksum(
  schemaVersion: number,
  payload: unknown,
): string {
  const canonicalPayload = canonicalizeJson(payload) ?? 'null';
  const input = `${schemaVersion}:${canonicalPayload}`;
  const bytes = UTF8_ENCODER.encode(input);

  let hash = FNV_OFFSET_BASIS;
  for (let i = 0; i < bytes.length; i++) {
    hash ^= bytes[i]!;
    hash = Math.imul(hash, FNV_PRIME);
  }

  return (hash >>> 0).toString(16).padStart(8, '0');
}

/**
 * Gestionnaire de sauvegardes atomique avec snapshots horodatés, vérification
 * d'intégrité FNV-1a, rotation automatique, rollback anti-corruption et migrations.
 *
 * Isolé sous `@stagecore/engine/modules/storage` (**0 octet** si non importé).
 */
export class SaveManager {
  private readonly driver: IStorageDriver;
  private readonly namespace: string;
  private readonly schemaVersion: number;
  private readonly maxSnapshots: number;
  private readonly migrations: Readonly<Record<number, SchemaMigrationFn>>;

  private lastTimestampMs = 0;
  private sequence = 0;

  public constructor(options: SaveManagerOptions) {
    if (!Number.isInteger(options.schemaVersion) || options.schemaVersion < 1) {
      throw new Error('schemaVersion doit être un entier >= 1.');
    }
    this.driver = options.driver;
    this.namespace = options.namespace ?? 'stagecore';
    this.schemaVersion = options.schemaVersion;
    this.maxSnapshots = Math.max(1, Math.floor(options.maxSnapshots ?? 5));
    this.migrations = options.migrations ?? {};
  }

  public async save<T>(slot: string, payload: T): Promise<SnapshotMeta> {
    this.assertValidSlot(slot);

    const checksum = computeSaveChecksum(this.schemaVersion, payload);
    const savedAt = new Date().toISOString();
    const envelope: SaveEnvelope<T> = {
      schemaVersion: this.schemaVersion,
      savedAt,
      checksum,
      payload,
    };

    const raw = JSON.stringify(envelope);
    const snapshotId = this.nextSnapshotId();
    const snapKey = this.snapshotKey(slot, snapshotId);

    // 1. Écriture dans une clé snapshot immuable.
    await this.driver.setItem(snapKey, raw);

    // 2. Relecture et vérification d'intégrité avant bascule du pointeur actif.
    const written = await this.driver.getItem(snapKey);
    const verified = written ? this.parseAndVerify<T>(written) : null;
    if (!verified) {
      await this.driver.removeItem(snapKey);
      throw new Error(
        `Échec de vérification d'intégrité après écriture du snapshot "${snapshotId}".`,
      );
    }

    // 3. Mise à jour atomique du pointeur actif.
    await this.driver.setItem(this.activePointerKey(slot), snapshotId);

    // 4. Rotation stricte au-delà de maxSnapshots.
    await this.pruneOldSnapshots(slot, snapshotId);

    return {
      id: snapshotId,
      slot,
      schemaVersion: verified.schemaVersion,
      savedAt: verified.savedAt,
      byteLength: UTF8_ENCODER.encode(raw).byteLength,
      checksum: verified.checksum,
    };
  }

  public async load<T>(slot: string): Promise<SaveLoadResult<T> | null> {
    this.assertValidSlot(slot);

    const activeId = await this.driver.getItem(this.activePointerKey(slot));
    if (activeId) {
      const rawActive = await this.driver.getItem(
        this.snapshotKey(slot, activeId),
      );
      if (rawActive !== null) {
        const parsed = this.parseAndVerify<unknown>(rawActive);
        if (parsed) {
          const migrated = this.applyMigrations<T>(
            parsed.payload,
            parsed.schemaVersion,
          );
          return {
            data: migrated.data,
            schemaVersion: this.schemaVersion,
            recoveredFromSnapshotId: null,
            migratedFromVersion: migrated.migratedFromVersion,
          };
        }
      }
    }

    // Récupération anti-corruption : balayage des snapshots du plus récent au plus ancien.
    const snapKeys = await this.listSortedSnapshotKeys(slot);
    const prefix = this.snapshotPrefix(slot);

    for (let i = 0; i < snapKeys.length; i++) {
      const key = snapKeys[i]!;
      const candidateId = key.slice(prefix.length);
      if (candidateId === activeId) continue;

      const rawCandidate = await this.driver.getItem(key);
      if (rawCandidate === null) continue;

      const parsed = this.parseAndVerify<unknown>(rawCandidate);
      if (!parsed) continue;

      const migrated = this.applyMigrations<T>(
        parsed.payload,
        parsed.schemaVersion,
      );

      // Répare le pointeur actif vers le dernier snapshot sain trouvé.
      await this.driver.setItem(this.activePointerKey(slot), candidateId);

      return {
        data: migrated.data,
        schemaVersion: this.schemaVersion,
        recoveredFromSnapshotId: candidateId,
        migratedFromVersion: migrated.migratedFromVersion,
      };
    }

    return null;
  }

  public async listSnapshots(slot: string): Promise<SnapshotMeta[]> {
    this.assertValidSlot(slot);

    const snapKeys = await this.listSortedSnapshotKeys(slot);
    const prefix = this.snapshotPrefix(slot);
    const metas: SnapshotMeta[] = [];

    for (let i = 0; i < snapKeys.length; i++) {
      const key = snapKeys[i]!;
      const raw = await this.driver.getItem(key);
      if (raw === null) continue;

      const parsed = this.parseAndVerify<unknown>(raw);
      if (!parsed) continue;

      metas.push({
        id: key.slice(prefix.length),
        slot,
        schemaVersion: parsed.schemaVersion,
        savedAt: parsed.savedAt,
        byteLength: UTF8_ENCODER.encode(raw).byteLength,
        checksum: parsed.checksum,
      });
    }

    return metas;
  }

  public async rollbackToSnapshot<T>(
    slot: string,
    snapshotId: string,
  ): Promise<SaveLoadResult<T>> {
    this.assertValidSlot(slot);

    const prefix = this.snapshotPrefix(slot);
    const normalizedId = snapshotId.startsWith(prefix)
      ? snapshotId.slice(prefix.length)
      : snapshotId;

    const raw = await this.driver.getItem(this.snapshotKey(slot, normalizedId));
    if (raw === null) {
      throw new Error(
        `Snapshot "${normalizedId}" introuvable pour le slot "${slot}".`,
      );
    }

    const parsed = this.parseAndVerify<unknown>(raw);
    if (!parsed) {
      throw new Error(
        `Snapshot "${normalizedId}" corrompu pour le slot "${slot}".`,
      );
    }

    const migrated = this.applyMigrations<T>(
      parsed.payload,
      parsed.schemaVersion,
    );

    await this.driver.setItem(this.activePointerKey(slot), normalizedId);

    return {
      data: migrated.data,
      schemaVersion: this.schemaVersion,
      recoveredFromSnapshotId: null,
      migratedFromVersion: migrated.migratedFromVersion,
    };
  }

  public async deleteSlot(slot: string): Promise<void> {
    this.assertValidSlot(slot);

    const snapKeys = await this.listSortedSnapshotKeys(slot);
    await this.driver.removeItem(this.activePointerKey(slot));
    for (let i = 0; i < snapKeys.length; i++) {
      await this.driver.removeItem(snapKeys[i]!);
    }
  }

  public async exportSlot(slot: string): Promise<string | null> {
    this.assertValidSlot(slot);

    const activeId = await this.driver.getItem(this.activePointerKey(slot));
    if (activeId) {
      const rawActive = await this.driver.getItem(
        this.snapshotKey(slot, activeId),
      );
      if (rawActive !== null && this.parseAndVerify<unknown>(rawActive)) {
        return rawActive;
      }
    }

    const snapKeys = await this.listSortedSnapshotKeys(slot);
    for (let i = 0; i < snapKeys.length; i++) {
      const rawCandidate = await this.driver.getItem(snapKeys[i]!);
      if (rawCandidate !== null && this.parseAndVerify<unknown>(rawCandidate)) {
        return rawCandidate;
      }
    }

    return null;
  }

  public async importSlot<T>(
    slot: string,
    rawEnvelopeJson: string,
  ): Promise<SaveLoadResult<T>> {
    this.assertValidSlot(slot);

    const parsed = this.parseAndVerify<unknown>(rawEnvelopeJson);
    if (!parsed) {
      throw new Error(
        `Archive de sauvegarde invalide ou corrompue pour le slot "${slot}".`,
      );
    }

    // Valide la migration AVANT d'écrire quoi que ce soit dans le driver.
    const migrated = this.applyMigrations<T>(
      parsed.payload,
      parsed.schemaVersion,
    );

    await this.save<T>(slot, migrated.data);

    return {
      data: migrated.data,
      schemaVersion: this.schemaVersion,
      recoveredFromSnapshotId: null,
      migratedFromVersion: migrated.migratedFromVersion,
    };
  }

  private assertValidSlot(slot: string): void {
    if (typeof slot !== 'string' || slot.trim().length === 0) {
      throw new Error('Le nom du slot de sauvegarde ne peut pas être vide.');
    }
  }

  private activePointerKey(slot: string): string {
    return `${this.namespace}:${slot}:active`;
  }

  private snapshotPrefix(slot: string): string {
    return `${this.namespace}:${slot}:snap:`;
  }

  private snapshotKey(slot: string, snapshotId: string): string {
    return `${this.snapshotPrefix(slot)}${snapshotId}`;
  }

  private nextSnapshotId(): string {
    const now = Date.now();
    if (now > this.lastTimestampMs) {
      this.lastTimestampMs = now;
      this.sequence = 0;
    } else {
      this.sequence++;
      if (this.sequence > 999999) {
        this.lastTimestampMs++;
        this.sequence = 0;
      }
    }
    const tsPart = String(this.lastTimestampMs).padStart(15, '0');
    const seqPart = String(this.sequence).padStart(6, '0');
    return `${tsPart}_${seqPart}`;
  }

  private async listSortedSnapshotKeys(slot: string): Promise<string[]> {
    const prefix = this.snapshotPrefix(slot);
    const keys = await this.driver.listKeys(prefix);
    // Tri décroissant : du snapshot le plus récent au plus ancien.
    keys.sort((a, b) => (a < b ? 1 : a > b ? -1 : 0));
    return keys;
  }

  private async pruneOldSnapshots(
    slot: string,
    protectedSnapshotId: string,
  ): Promise<void> {
    const snapKeys = await this.listSortedSnapshotKeys(slot);
    const protectedKey = this.snapshotKey(slot, protectedSnapshotId);
    let kept = 0;

    for (let i = 0; i < snapKeys.length; i++) {
      const key = snapKeys[i]!;
      if (key === protectedKey || kept < this.maxSnapshots) {
        kept++;
        continue;
      }
      await this.driver.removeItem(key);
    }
  }

  private parseAndVerify<T>(raw: string): SaveEnvelope<T> | null {
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      return null;
    }

    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
      return null;
    }

    const record = parsed as Record<string, unknown>;
    const schemaVersion = record['schemaVersion'];
    const savedAt = record['savedAt'];
    const checksum = record['checksum'];

    if (
      typeof schemaVersion !== 'number' ||
      !Number.isInteger(schemaVersion) ||
      schemaVersion < 1 ||
      typeof savedAt !== 'string' ||
      typeof checksum !== 'string' ||
      !('payload' in record)
    ) {
      return null;
    }

    const expected = computeSaveChecksum(schemaVersion, record['payload']);
    if (expected !== checksum) {
      return null;
    }

    return {
      schemaVersion,
      savedAt,
      checksum,
      payload: record['payload'] as T,
    };
  }

  private applyMigrations<T>(
    payload: unknown,
    fromVersion: number,
  ): { data: T; migratedFromVersion: number | null } {
    if (fromVersion === this.schemaVersion) {
      return { data: payload as T, migratedFromVersion: null };
    }

    if (fromVersion > this.schemaVersion) {
      throw new Error(
        `Version de sauvegarde (${fromVersion}) supérieure au schéma courant (${this.schemaVersion}).`,
      );
    }

    let current = payload;
    for (let v = fromVersion; v < this.schemaVersion; v++) {
      const migrate = this.migrations[v];
      if (!migrate) {
        throw new Error(
          `Fonction de migration manquante pour v${v} -> v${v + 1}.`,
        );
      }
      current = migrate(current);
    }

    return {
      data: current as T,
      migratedFromVersion: fromVersion,
    };
  }
}
