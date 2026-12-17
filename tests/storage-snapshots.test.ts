import { describe, expect, it } from 'vitest';
import {
  IndexedDBDriver,
  MemoryStorageDriver,
  SaveManager,
} from '../src/modules/storage';

interface SaveV1 {
  readonly gold: number;
}

interface SaveV2 {
  readonly gold: number;
  readonly population: number;
}

interface SaveV3 {
  readonly resources: {
    readonly gold: number;
    readonly faith: number;
  };
  readonly population: number;
}

describe('SaveManager & drivers locaux (@stagecore/engine/modules/storage)', () => {
  it('sauvegarde et recharge nominalement via MemoryStorageDriver', async () => {
    const driver = new MemoryStorageDriver();
    const manager = new SaveManager({
      driver,
      namespace: 'godgame',
      schemaVersion: 1,
    });

    const payload = { day: 12, followers: 42, villageName: 'Solis' };
    const meta = await manager.save('campaign-1', payload);

    expect(meta.slot).toBe('campaign-1');
    expect(meta.schemaVersion).toBe(1);
    expect(meta.byteLength).toBeGreaterThan(0);
    expect(meta.checksum).toMatch(/^[0-9a-f]{8}$/);

    const loaded = await manager.load<typeof payload>('campaign-1');
    expect(loaded).not.toBeNull();
    expect(loaded?.data).toEqual(payload);
    expect(loaded?.schemaVersion).toBe(1);
    expect(loaded?.recoveredFromSnapshotId).toBeNull();
    expect(loaded?.migratedFromVersion).toBeNull();
  });

  it('applique une rotation stricte maxSnapshots (7 saves avec maxSnapshots = 3)', async () => {
    const driver = new MemoryStorageDriver();
    const manager = new SaveManager({
      driver,
      namespace: 'godgame',
      schemaVersion: 1,
      maxSnapshots: 3,
    });

    const savedIds: string[] = [];
    for (let i = 1; i <= 7; i++) {
      const meta = await manager.save('autosave', { tick: i });
      savedIds.push(meta.id);
    }

    const snapshots = await manager.listSnapshots('autosave');
    expect(snapshots).toHaveLength(3);
    // Triés du plus récent au plus ancien (7, 6, 5)
    expect(snapshots.map((s) => s.id)).toEqual([
      savedIds[6],
      savedIds[5],
      savedIds[4],
    ]);

    const loaded = await manager.load<{ tick: number }>('autosave');
    expect(loaded?.data.tick).toBe(7);
  });

  it('bascule automatiquement sur le dernier snapshot sain en cas de JSON tronqué ou checksum altéré', async () => {
    const driver = new MemoryStorageDriver();
    const manager = new SaveManager({
      driver,
      namespace: 'godgame',
      schemaVersion: 1,
      maxSnapshots: 5,
    });

    const snap1 = await manager.save('slot-a', { step: 1, score: 100 });
    const snap2 = await manager.save('slot-a', { step: 2, score: 200 });
    const snap3 = await manager.save('slot-a', { step: 3, score: 300 });

    // Cas 1 : JSON tronqué sur le snapshot actif (snap3) -> récupération vers snap2
    await driver.setItem(`godgame:slot-a:snap:${snap3.id}`, '{"schemaVersion":1,');
    const recovered1 = await manager.load<{ step: number; score: number }>('slot-a');
    expect(recovered1).not.toBeNull();
    expect(recovered1?.data).toEqual({ step: 2, score: 200 });
    expect(recovered1?.recoveredFromSnapshotId).toBe(snap2.id);

    // Cas 2 : payload altéré sans mise à jour du checksum sur le nouveau pointeur actif (snap2) -> récupération vers snap1
    const rawSnap2 = await driver.getItem(`godgame:slot-a:snap:${snap2.id}`);
    expect(rawSnap2).not.toBeNull();
    const tamperedSnap2 = rawSnap2!.replace('"score":200', '"score":999999');
    await driver.setItem(`godgame:slot-a:snap:${snap2.id}`, tamperedSnap2);

    const recovered2 = await manager.load<{ step: number; score: number }>('slot-a');
    expect(recovered2).not.toBeNull();
    expect(recovered2?.data).toEqual({ step: 1, score: 100 });
    expect(recovered2?.recoveredFromSnapshotId).toBe(snap1.id);

    // Vérifie que le pointeur actif a été réparé vers snap1
    expect(await driver.getItem('godgame:slot-a:active')).toBe(snap1.id);
  });

  it('migre un ancien schéma v1 -> v2 -> v3 lors du chargement', async () => {
    const driver = new MemoryStorageDriver();

    const managerV1 = new SaveManager({
      driver,
      namespace: 'realm',
      schemaVersion: 1,
    });
    await managerV1.save<SaveV1>('world', { gold: 250 });

    const managerV3 = new SaveManager({
      driver,
      namespace: 'realm',
      schemaVersion: 3,
      migrations: {
        1: (prev): SaveV2 => {
          const v1 = prev as SaveV1;
          return { gold: v1.gold, population: 10 };
        },
        2: (prev): SaveV3 => {
          const v2 = prev as SaveV2;
          return {
            resources: { gold: v2.gold, faith: 50 },
            population: v2.population,
          };
        },
      },
    });

    const loaded = await managerV3.load<SaveV3>('world');
    expect(loaded).not.toBeNull();
    expect(loaded?.schemaVersion).toBe(3);
    expect(loaded?.migratedFromVersion).toBe(1);
    expect(loaded?.recoveredFromSnapshotId).toBeNull();
    expect(loaded?.data).toEqual({
      resources: { gold: 250, faith: 50 },
      population: 10,
    });
  });

  it("exportSlot() / importSlot() valide l'archive et rejette une archive trafiquée sans écraser la sauvegarde existante", async () => {
    const driver = new MemoryStorageDriver();
    const manager = new SaveManager({
      driver,
      namespace: 'godgame',
      schemaVersion: 1,
    });

    await manager.save('src', { level: 5, city: 'Aurelia' });
    const exported = await manager.exportSlot('src');
    expect(exported).not.toBeNull();

    // Import sain vers un autre slot
    await manager.save('dest', { level: 1, city: 'Initial' });
    const imported = await manager.importSlot<{ level: number; city: string }>(
      'dest',
      exported!,
    );
    expect(imported.data).toEqual({ level: 5, city: 'Aurelia' });

    // Import d'une archive trafiquée (checksum invalide) -> doit échouer sans écraser 'dest'
    const tampered = exported!.replace('"level":5', '"level":99');
    await expect(manager.importSlot('dest', tampered)).rejects.toThrow();

    const stillIntact = await manager.load<{ level: number; city: string }>('dest');
    expect(stillIntact?.data).toEqual({ level: 5, city: 'Aurelia' });
  });

  it('rollbackToSnapshot() restaure un snapshot antérieur et deleteSlot() nettoie le slot', async () => {
    const driver = new MemoryStorageDriver();
    const manager = new SaveManager({
      driver,
      namespace: 'godgame',
      schemaVersion: 1,
      maxSnapshots: 5,
    });

    const first = await manager.save('manual', { era: 'Bronze', huts: 3 });
    await manager.save('manual', { era: 'Iron', huts: 12 });

    const rolled = await manager.rollbackToSnapshot<{ era: string; huts: number }>(
      'manual',
      first.id,
    );
    expect(rolled.data).toEqual({ era: 'Bronze', huts: 3 });

    const reloaded = await manager.load<{ era: string; huts: number }>('manual');
    expect(reloaded?.data).toEqual({ era: 'Bronze', huts: 3 });

    await manager.deleteSlot('manual');
    expect(await manager.load('manual')).toBeNull();
    expect(await manager.listSnapshots('manual')).toEqual([]);
  });

  it('IndexedDBDriver échoue proprement sans effet de bord quand indexedDB est absent', async () => {
    const idb = new IndexedDBDriver();
    await expect(idb.getItem('test')).rejects.toThrow(/IndexedDB/);
  });
});
