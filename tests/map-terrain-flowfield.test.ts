import * as THREE from 'three';
import { describe, expect, it } from 'vitest';
import {
  GridFlowField,
  HeightmapChunkGrid,
  type HeightmapChunkCoord,
  type HeightmapSerializedData,
} from '../src/modules/map';
import { MemoryStorageDriver, SaveManager } from '../src/modules/storage';

describe('HeightmapChunkGrid', () => {
  it('gère bornes, conversion monde/cellule et sampleHeightBilinear 0 allocation', () => {
    const grid = new HeightmapChunkGrid({
      width: 4,
      height: 4,
      chunkSize: 2,
      cellSize: 2,
      originX: 0,
      originZ: 0,
      minHeight: 0,
      maxHeight: 10,
    });

    expect(grid.chunksX).toBe(2);
    expect(grid.chunksZ).toBe(2);
    expect(grid.inBounds(0, 0)).toBe(true);
    expect(grid.inBounds(3, 3)).toBe(true);
    expect(grid.inBounds(-1, 0)).toBe(false);
    expect(grid.inBounds(4, 2)).toBe(false);

    grid.setHeight(1, 1, 2);
    grid.setHeight(2, 1, 6);
    grid.setHeight(1, 2, 4);
    grid.setHeight(2, 2, 8);

    const reusedCell = { gx: 0, gz: 0 };
    expect(grid.worldToCell(3.2, 5.1, reusedCell)).toBe(reusedCell);
    expect(reusedCell).toEqual({ gx: 1, gz: 2 });

    const worldPt = grid.cellToWorld(2, 1);
    expect(worldPt.x).toBe(5);
    expect(worldPt.y).toBe(6);
    expect(worldPt.z).toBe(3);

    // Centre exact de la cellule (1, 1) -> (x=3, z=3)
    expect(grid.sampleHeightBilinear(3, 3)).toBeCloseTo(2, 5);
    // Milieu exact entre (1,1)=2, (2,1)=6, (1,2)=4, (2,2)=8 -> moyenne = 5
    expect(grid.sampleHeightBilinear(4, 4)).toBeCloseTo(5, 5);
    // Hors bornes -> clamp propre sur la cellule (0, 0)
    expect(grid.getHeight(-5, -5)).toBe(0);
    expect(grid.getHeight(99, 99)).toBe(0);
  });

  it('applique les pinceaux raise, lower, flatten, smooth avec stepHeight et clamp', () => {
    const grid = new HeightmapChunkGrid({
      width: 16,
      height: 16,
      chunkSize: 8,
      cellSize: 1,
      minHeight: 0,
      maxHeight: 5,
      stepHeight: 0.5,
      initialHeight: 1,
    });

    // Raise avec quantification à 0.5 et clamp maxHeight = 5
    const raised = grid.applyBrush(0, 0, {
      mode: 'raise',
      radius: 2.5,
      strength: 10,
      falloff: 'hard',
    });
    expect(raised).toBeGreaterThan(0);
    expect(grid.getHeight(8, 8)).toBe(5);

    // Lower avec clamp minHeight = 0
    grid.applyBrush(0, 0, {
      mode: 'lower',
      radius: 1.5,
      strength: 20,
      falloff: 'hard',
    });
    expect(grid.getHeight(8, 8)).toBe(0);

    // Flatten vers targetHeight explicite
    grid.applyBrush(0, 0, {
      mode: 'flatten',
      radius: 2.5,
      strength: 1,
      falloff: 'hard',
      targetHeight: 2.4, // quantifié à 2.5
    });
    expect(grid.getHeight(8, 8)).toBe(2.5);
    expect(grid.getHeight(7, 8)).toBe(2.5);

    // Flatten sans targetHeight utilise la hauteur au centre
    grid.setHeight(8, 8, 3.5);
    grid.applyBrush(0.5, 0.5, {
      mode: 'flatten',
      radius: 1.2,
      strength: 1,
      falloff: 'hard',
    });
    expect(grid.getHeight(7, 8)).toBe(3.5);

    // Smooth symétrique sans biais de parcours sur grille continue
    const smoothGrid = new HeightmapChunkGrid({
      width: 9,
      height: 9,
      chunkSize: 9,
      cellSize: 1,
      originX: 0,
      originZ: 0,
      minHeight: 0,
      maxHeight: 10,
      stepHeight: 0,
      initialHeight: 0,
    });
    smoothGrid.setHeight(4, 4, 9);
    smoothGrid.applyBrush(4.5, 4.5, {
      mode: 'smooth',
      radius: 2,
      strength: 1,
      falloff: 'hard',
    });
    // Les 4 voisins cardinaux de (4,4) doivent recevoir exactement la même valeur (1)
    expect(smoothGrid.getHeight(3, 4)).toBeCloseTo(1, 5);
    expect(smoothGrid.getHeight(5, 4)).toBeCloseTo(1, 5);
    expect(smoothGrid.getHeight(4, 3)).toBeCloseTo(1, 5);
    expect(smoothGrid.getHeight(4, 5)).toBeCloseTo(1, 5);
    expect(smoothGrid.getHeight(4, 4)).toBeCloseTo(1, 5);
  });

  it('suit uniquement les chunks sales et leurs bordures adjacentes via consumeDirtyChunks', () => {
    const grid = new HeightmapChunkGrid({
      width: 32,
      height: 32,
      chunkSize: 16,
      cellSize: 1,
    });

    const dirtyBuffer: HeightmapChunkCoord[] = [];
    expect(grid.consumeDirtyChunks(dirtyBuffer)).toEqual([]);

    // Modification au milieu du chunk (0, 0) -> seul (0, 0) est sale
    grid.setHeight(5, 5, 2);
    grid.consumeDirtyChunks(dirtyBuffer);
    expect(dirtyBuffer.map((c) => `${c.cx},${c.cz}`)).toEqual(['0,0']);
    expect(grid.isChunkDirty(0, 0)).toBe(false);
    expect(grid.consumeDirtyChunks(dirtyBuffer)).toEqual([]);

    // Modification sur la bordure droite du chunk (0, 0) -> salit (0, 0) et (1, 0)
    grid.setHeight(15, 5, 3);
    grid.consumeDirtyChunks(dirtyBuffer);
    expect(dirtyBuffer.map((c) => `${c.cx},${c.cz}`)).toEqual(['0,0', '1,0']);

    // Modification au coin (15, 15) -> salit les 4 chunks
    grid.setHeight(15, 15, 4);
    grid.consumeDirtyChunks(dirtyBuffer);
    expect(dirtyBuffer).toHaveLength(4);

    // markAllDirty
    grid.markAllDirty();
    expect(grid.consumeDirtyChunks(dirtyBuffer)).toHaveLength(4);
    expect(grid.consumeDirtyChunks(dirtyBuffer)).toHaveLength(0);
  });

  it('findFlatArea localise une zone plate et retourne null sur relief accidenté', () => {
    const grid = new HeightmapChunkGrid({
      width: 12,
      height: 12,
      chunkSize: 6,
      cellSize: 1,
      minHeight: 0,
      maxHeight: 20,
      initialHeight: 0,
    });

    // Relief en damier partout sauf sur le carré 3x3 autour de (8, 8)
    for (let z = 0; z < 12; z++) {
      for (let x = 0; x < 12; x++) {
        grid.setHeight(x, z, (x + z) % 2 === 0 ? 0 : 4);
      }
    }
    for (let z = 7; z <= 9; z++) {
      for (let x = 7; x <= 9; x++) {
        grid.setHeight(x, z, 2);
      }
    }

    const found = grid.findFlatArea(6, 6, 3, 4, 0.01);
    expect(found).toEqual({ gx: 8, gz: 8, height: 2 });

    // Casse la zone plate -> doit retourner null
    grid.setHeight(8, 8, 5);
    expect(grid.findFlatArea(6, 6, 3, 4, 0.01)).toBeNull();
  });

  it('sérialise et désérialise sans perte à travers SaveManager', async () => {
    const grid = new HeightmapChunkGrid({
      width: 18,
      height: 14,
      chunkSize: 8,
      cellSize: 1.5,
      minHeight: -2,
      maxHeight: 12,
      stepHeight: 0,
      originX: -12,
      originZ: -9,
      initialHeight: 0.5,
    });

    grid.setHeight(3, 4, 3.75);
    grid.setHeight(17, 13, 9.125);
    grid.consumeDirtyChunks();

    const driver = new MemoryStorageDriver();
    const saveManager = new SaveManager({
      driver,
      namespace: 'test-terrain',
      schemaVersion: 1,
    });

    await saveManager.save('slot-1', { terrain: grid.serialize() });
    const loaded = await saveManager.load<{ terrain: HeightmapSerializedData }>('slot-1');
    expect(loaded).not.toBeNull();

    const restored = HeightmapChunkGrid.deserialize(loaded!.data.terrain);
    expect(restored.width).toBe(18);
    expect(restored.height).toBe(14);
    expect(restored.chunkSize).toBe(8);
    expect(restored.cellSize).toBe(1.5);
    expect(restored.originX).toBe(-12);
    expect(restored.originZ).toBe(-9);
    expect(restored.getHeight(3, 4)).toBeCloseTo(3.75, 5);
    expect(restored.getHeight(17, 13)).toBeCloseTo(9.125, 5);
    expect(restored.getHeight(0, 0)).toBeCloseTo(0.5, 5);
    expect(restored.consumeDirtyChunks()).toEqual([]);

    expect(() =>
      HeightmapChunkGrid.deserialize({
        ...loaded!.data.terrain,
        dataBase64: 'AAAA',
      }),
    ).toThrow();
  });
});

describe('GridFlowField', () => {
  it('calcule des vecteurs unitaires vers une cible et rejette hors-grille/inatteignable', () => {
    const field = new GridFlowField({
      width: 10,
      height: 10,
      cellSize: 1,
      originX: 0,
      originZ: 0,
    });

    field.computeToTargets([{ gx: 8, gz: 5 }]);

    const dir = new THREE.Vector3();
    expect(field.sampleDirection(1.5, 5.5, dir)).toBe(true);
    expect(dir.length()).toBeCloseTo(1, 5);
    expect(dir.x).toBeGreaterThan(0.9);
    expect(Math.abs(dir.z)).toBeLessThan(1e-5);
    expect(dir.y).toBe(0);

    expect(field.sampleDirection(-1, 5, dir)).toBe(false);
    expect(dir.length()).toBe(0);

    // Cellule isolée infranchissable
    field.setCellCost(2, 2, 255);
    field.computeToTargets([{ gx: 8, gz: 5 }]);
    expect(field.sampleDirection(2.5, 2.5, dir)).toBe(false);
    expect(field.getIntegrationCost(2, 2)).toBe(Infinity);
  });

  it("contourne un mur d'obstacles (cost = 255) sans corner-cutting diagonal", () => {
    const field = new GridFlowField({
      width: 9,
      height: 9,
      cellSize: 1,
      originX: 0,
      originZ: 0,
      allowDiagonals: true,
    });

    // Mur vertical en x = 4 sur z = 0..6, passage ouvert uniquement en z = 7..8
    for (let z = 0; z <= 6; z++) {
      field.setCellCost(4, z, 255);
    }

    field.computeToTargets([{ gx: 7, gz: 2 }]);

    const dir = new THREE.Vector3();
    // La cellule (3, 7) juste au bord du bout du mur (4, 6) ne doit PAS couper en diagonale vers (4, 6) ni (5, 6)
    // Vérifions (3, 6) : elle a (4, 6) bloqué -> ne peut pas aller en (4, 7) en diagonale !
    expect(field.sampleDirection(3.5, 6.5, dir)).toBe(true);
    // Doit descendre verticalement vers (3, 7) plutôt que couper le coin vers (4, 7)
    expect(dir.x).toBeCloseTo(0, 5);
    expect(dir.z).toBeCloseTo(1, 5);

    // Simulation d'un agent partant de (1, 2) jusqu'à la cible (7, 2)
    let x = 1.5;
    let z = 2.5;
    for (let step = 0; step < 40; step++) {
      const gx = Math.floor(x);
      const gz = Math.floor(z);
      if (gx === 7 && gz === 2) break;
      expect(field.getCellCost(gx, gz)).toBeLessThan(255);
      expect(field.sampleDirection(x, z, dir)).toBe(true);
      x += dir.x * 0.5;
      z += dir.z * 0.5;
    }

    expect(Math.floor(x)).toBe(7);
    expect(Math.floor(z)).toBe(2);
  });

  it("s'intègre avec buildCostsFromHeightmap en bloquant l'eau et les falaises", () => {
    const grid = new HeightmapChunkGrid({
      width: 10,
      height: 10,
      chunkSize: 5,
      cellSize: 1,
      originX: 0,
      originZ: 0,
      minHeight: 0,
      maxHeight: 12,
      initialHeight: 1,
    });

    // Lac d'eau sous minWalkableHeight = 0.5 en z = 0..2
    for (let z = 0; z <= 2; z++) {
      for (let x = 0; x < 10; x++) {
        grid.setHeight(x, z, 0);
      }
    }

    // Falaise infranchissable (h = 8) en x = 5, z = 3..6 (maxClimbDelta = 1.5)
    for (let z = 3; z <= 6; z++) {
      grid.setHeight(5, z, 8);
    }

    const field = new GridFlowField({
      width: 10,
      height: 10,
      cellSize: 1,
      originX: 0,
      originZ: 0,
    });

    field.buildCostsFromHeightmap(grid, {
      minWalkableHeight: 0.5,
      maxClimbDelta: 1.5,
      slopeCostMultiplier: 3,
    });

    // Eau bloquée
    expect(field.getCellCost(2, 1)).toBe(255);
    // Passage sec au sud (z = 8) praticable
    expect(field.getCellCost(5, 8)).toBeLessThan(255);

    field.computeToTargets([{ gx: 8, gz: 4 }]);

    const dir = new THREE.Vector3();
    expect(field.sampleDirection(2.5, 1.5, dir)).toBe(false);
    // La crête (5, 4) est isolée de la plaine par masque d'arêtes
    expect(field.canTraverseCardinal(4, 4, 1, 0)).toBe(false);
    expect(field.getIntegrationCost(5, 4)).toBe(Infinity);
    expect(field.sampleDirection(5.5, 4.5, dir)).toBe(false);

    expect(field.sampleDirection(2.5, 4.5, dir)).toBe(true);
    // Depuis (2, 4), l'eau bloque au nord et la falaise bloque à l'est : doit contourner par le sud (+Z)
    expect(dir.z).toBeGreaterThan(0);
    expect(field.getIntegrationCost(2, 4)).toBeLessThan(Infinity);
  });

  it('préserve une passerelle étroite de 1 case au-dessus du ravin tout en bloquant les bords latéraux', () => {
    const grid = new HeightmapChunkGrid({
      width: 10,
      height: 9,
      chunkSize: 5,
      cellSize: 1,
      originX: 0,
      originZ: 0,
      minHeight: 0,
      maxHeight: 10,
      initialHeight: 0,
    });

    // Passerelle étroite de 1 case de large (z = 4, x = 1..8) à hauteur 5 au-dessus du ravin (h = 0)
    for (let x = 1; x <= 8; x++) {
      grid.setHeight(x, 4, 5);
    }

    const field = new GridFlowField({
      width: 10,
      height: 9,
      cellSize: 1,
      originX: 0,
      originZ: 0,
    });

    field.buildCostsFromHeightmap(grid, {
      minWalkableHeight: 0.5,
      maxClimbDelta: 1.5,
      slopeCostMultiplier: 3,
    });

    expect(field.canTraverseCardinal(4, 4, 1, 0)).toBe(true);
    expect(field.canTraverseCardinal(4, 4, 0, -1)).toBe(false);
    expect(field.canTraverseCardinal(4, 4, 0, 1)).toBe(false);

    field.computeToTargets([{ gx: 8, gz: 4 }]);

    const dir = new THREE.Vector3();
    expect(field.getIntegrationCost(1, 4)).toBeLessThan(Infinity);
    expect(field.sampleDirection(1.5, 4.5, dir)).toBe(true);
    expect(dir.x).toBeCloseTo(1, 5);
    expect(Math.abs(dir.z)).toBeLessThan(1e-5);
  });
});
