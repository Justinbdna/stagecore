import type * as THREE from 'three';
import type { HeightmapChunkGrid } from './HeightmapChunkGrid';

export interface GridFlowFieldOptions {
  readonly width: number;
  readonly height: number;
  readonly cellSize?: number;
  readonly originX?: number;
  readonly originZ?: number;
  readonly allowDiagonals?: boolean;
}

export interface HeightmapFlowCostOptions {
  readonly maxClimbDelta?: number;
  readonly minWalkableHeight?: number;
  readonly slopeCostMultiplier?: number;
}

export interface GridCellCoord {
  readonly gx: number;
  readonly gz: number;
}

const EDGE_POS_X = 1; // +1,  0
const EDGE_NEG_X = 2; // -1,  0
const EDGE_POS_Z = 4; //  0, +1
const EDGE_NEG_Z = 8; //  0, -1
const EDGE_ALL = 15;

const CARDINAL_OFFSETS: readonly [number, number][] = [
  [1, 0],
  [-1, 0],
  [0, 1],
  [0, -1],
];

const CARDINAL_BITS: readonly number[] = [
  EDGE_POS_X,
  EDGE_NEG_X,
  EDGE_POS_Z,
  EDGE_NEG_Z,
];

function cardinalBit(dx: number, dz: number): number {
  if (dx === 1 && dz === 0) return EDGE_POS_X;
  if (dx === -1 && dz === 0) return EDGE_NEG_X;
  if (dx === 0 && dz === 1) return EDGE_POS_Z;
  if (dx === 0 && dz === -1) return EDGE_NEG_Z;
  return 0;
}

const ALL_OFFSETS: readonly [number, number][] = [
  [1, 0],
  [-1, 0],
  [0, 1],
  [0, -1],
  [1, 1],
  [1, -1],
  [-1, 1],
  [-1, -1],
];

function clamp(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, value));
}

/**
 * Champ de vecteurs 2D générique basé sur un Dijkstra multi-cibles sans
 * allocation mémoire dans `computeToTargets()` ni `sampleDirection()`.
 *
 * Isolé sous `@stagecore/engine/modules/map` (**0 octet** si non importé).
 */
export class GridFlowField {
  public readonly width: number;
  public readonly height: number;
  public readonly cellSize: number;
  public readonly originX: number;
  public readonly originZ: number;
  public readonly allowDiagonals: boolean;

  private readonly costs: Uint8Array;
  private readonly edgeMask: Uint8Array;
  private readonly integration: Float32Array;
  private readonly dirX: Float32Array;
  private readonly dirZ: Float32Array;

  // Tas binaire min-heap indexé pré-alloué (0 allocation pendant computeToTargets).
  private readonly heapIndices: Int32Array;
  private readonly heapPos: Int32Array;
  private heapSize = 0;

  public constructor(options: GridFlowFieldOptions) {
    this.width = Math.max(2, Math.floor(options.width));
    this.height = Math.max(2, Math.floor(options.height));
    this.cellSize = Math.max(1e-4, options.cellSize ?? 1);
    this.originX = options.originX ?? -(this.width * this.cellSize) / 2;
    this.originZ = options.originZ ?? -(this.height * this.cellSize) / 2;
    this.allowDiagonals = options.allowDiagonals ?? true;

    const cellCount = this.width * this.height;
    this.costs = new Uint8Array(cellCount);
    this.costs.fill(1);
    this.edgeMask = new Uint8Array(cellCount);
    this.edgeMask.fill(EDGE_ALL);
    this.integration = new Float32Array(cellCount);
    this.integration.fill(Infinity);
    this.dirX = new Float32Array(cellCount);
    this.dirZ = new Float32Array(cellCount);

    this.heapIndices = new Int32Array(cellCount);
    this.heapPos = new Int32Array(cellCount);
    this.heapPos.fill(-1);
  }

  public setCellCost(gx: number, gz: number, cost: number): void {
    if (!this.inBounds(gx, gz) || !Number.isFinite(cost)) return;
    this.costs[gz * this.width + gx] = clamp(Math.round(cost), 1, 255);
  }

  public getCellCost(gx: number, gz: number): number {
    if (!this.inBounds(gx, gz)) return 255;
    return this.costs[gz * this.width + gx]!;
  }

  public resetCosts(defaultCost = 1): void {
    const clamped = clamp(Math.round(defaultCost), 1, 255);
    this.costs.fill(clamped);
    this.edgeMask.fill(EDGE_ALL);
  }

  public canTraverseCardinal(
    gx: number,
    gz: number,
    dx: number,
    dz: number,
  ): boolean {
    const fwdBit = cardinalBit(dx, dz);
    if (fwdBit === 0) return false;

    const nx = gx + dx;
    const nz = gz + dz;
    if (!this.inBounds(gx, gz) || !this.inBounds(nx, nz)) return false;

    const fromIdx = gz * this.width + gx;
    const toIdx = nz * this.width + nx;
    if (this.costs[fromIdx] === 255 || this.costs[toIdx] === 255) {
      return false;
    }

    const revBit = cardinalBit(-dx, -dz);
    return (
      (this.edgeMask[fromIdx]! & fwdBit) !== 0 &&
      (this.edgeMask[toIdx]! & revBit) !== 0
    );
  }

  /**
   * Construit les coûts de traversée et le masque d'arêtes directionnelles depuis
   * un `HeightmapChunkGrid` en bloquant (`255`) l'eau sous `minWalkableHeight` et
   * les cellules isolées, tout en préservant les bords de plateaux et passerelles.
   */
  public buildCostsFromHeightmap(
    grid: HeightmapChunkGrid,
    options: HeightmapFlowCostOptions = {},
  ): void {
    const maxClimbDelta = Math.max(0, options.maxClimbDelta ?? 1.5);
    const minWalkableHeight = options.minWalkableHeight ?? -Infinity;
    const slopeCostMultiplier = Math.max(0, options.slopeCostMultiplier ?? 4);

    this.edgeMask.fill(EDGE_ALL);

    for (let gz = 0; gz < this.height; gz++) {
      const rowOffset = gz * this.width;
      for (let gx = 0; gx < this.width; gx++) {
        const idx = rowOffset + gx;
        if (!grid.inBounds(gx, gz)) {
          this.costs[idx] = 255;
          this.edgeMask[idx] = 0;
          continue;
        }

        const h = grid.getHeight(gx, gz);
        if (h < minWalkableHeight) {
          this.costs[idx] = 255;
          this.edgeMask[idx] = 0;
          continue;
        }

        let neighborCount = 0;
        let mask = 0;
        let maxWalkableSlope = 0;

        for (let d = 0; d < CARDINAL_OFFSETS.length; d++) {
          const offset = CARDINAL_OFFSETS[d]!;
          const nx = gx + offset[0];
          const nz = gz + offset[1];
          if (!grid.inBounds(nx, nz)) continue;

          neighborCount++;
          const nh = grid.getHeight(nx, nz);
          if (nh < minWalkableHeight) continue;

          const absDelta = Math.abs(h - nh);
          if (absDelta <= maxClimbDelta) {
            mask |= CARDINAL_BITS[d]!;
            if (absDelta > maxWalkableSlope) {
              maxWalkableSlope = absDelta;
            }
          }
        }

        this.edgeMask[idx] = mask;
        if (neighborCount > 0 && mask === 0) {
          this.costs[idx] = 255;
        } else {
          const weighted = Math.round(1 + maxWalkableSlope * slopeCostMultiplier);
          this.costs[idx] = clamp(weighted, 1, 254);
        }
      }
    }
  }

  /**
   * Calcule le champ d'intégration Dijkstra depuis 1 ou plusieurs cibles, puis
   * génère les vecteurs unitaires `(dirX, dirZ)` sans corner-cutting diagonal.
   */
  public computeToTargets(targets: ReadonlyArray<GridCellCoord>): void {
    this.integration.fill(Infinity);
    this.dirX.fill(0);
    this.dirZ.fill(0);
    this.heapSize = 0;
    this.heapPos.fill(-1);

    for (let i = 0; i < targets.length; i++) {
      const target = targets[i];
      if (!target || !this.inBounds(target.gx, target.gz)) continue;
      const idx = target.gz * this.width + target.gx;
      if (this.costs[idx] === 255) continue;
      if (this.integration[idx] !== 0) {
        this.integration[idx] = 0;
        this.heapPushOrDecrease(idx);
      }
    }

    const offsets = this.allowDiagonals ? ALL_OFFSETS : CARDINAL_OFFSETS;

    while (this.heapSize > 0) {
      const currentIdx = this.heapPopMin();
      const currentDist = this.integration[currentIdx]!;
      const gx = currentIdx % this.width;
      const gz = Math.floor(currentIdx / this.width);

      for (let d = 0; d < offsets.length; d++) {
        const offset = offsets[d]!;
        const dx = offset[0];
        const dz = offset[1];
        if (!this.canMove(currentIdx, gx, gz, dx, dz)) continue;

        const nx = gx + dx;
        const nz = gz + dz;
        const neighborIdx = nz * this.width + nx;
        const neighborCost = this.costs[neighborIdx]!;
        const isDiag = dx !== 0 && dz !== 0;

        const stepCost = neighborCost * (isDiag ? Math.SQRT2 : 1);
        const nextDist = currentDist + stepCost;
        if (nextDist < this.integration[neighborIdx]!) {
          this.integration[neighborIdx] = nextDist;
          this.heapPushOrDecrease(neighborIdx);
        }
      }
    }

    for (let gz = 0; gz < this.height; gz++) {
      const rowOffset = gz * this.width;
      for (let gx = 0; gx < this.width; gx++) {
        const idx = rowOffset + gx;
        const selfDist = this.integration[idx]!;
        if (this.costs[idx] === 255 || selfDist === 0 || !Number.isFinite(selfDist)) {
          continue;
        }

        let bestDist = selfDist;
        let bestDx = 0;
        let bestDz = 0;

        for (let d = 0; d < offsets.length; d++) {
          const offset = offsets[d]!;
          const dx = offset[0];
          const dz = offset[1];
          if (!this.canMove(idx, gx, gz, dx, dz)) continue;

          const neighborIdx = (gz + dz) * this.width + (gx + dx);
          const neighborDist = this.integration[neighborIdx]!;
          if (neighborDist < bestDist) {
            bestDist = neighborDist;
            bestDx = dx;
            bestDz = dz;
          }
        }

        if (bestDx !== 0 || bestDz !== 0) {
          const invLen = 1 / Math.hypot(bestDx, bestDz);
          this.dirX[idx] = bestDx * invLen;
          this.dirZ[idx] = bestDz * invLen;
        }
      }
    }
  }

  /**
   * Écrit le vecteur directionnel unitaire `(dirX, 0, dirZ)` dans `out` sans allocation.
   * Retourne `false` si hors grille, infranchissable ou inatteignable.
   */
  public sampleDirection(
    worldX: number,
    worldZ: number,
    out: THREE.Vector3,
  ): boolean {
    const gx = Math.floor((worldX - this.originX) / this.cellSize);
    const gz = Math.floor((worldZ - this.originZ) / this.cellSize);
    if (!this.inBounds(gx, gz)) {
      out.set(0, 0, 0);
      return false;
    }

    const idx = gz * this.width + gx;
    if (this.costs[idx] === 255 || !Number.isFinite(this.integration[idx]!)) {
      out.set(0, 0, 0);
      return false;
    }

    out.set(this.dirX[idx]!, 0, this.dirZ[idx]!);
    return true;
  }

  public getIntegrationCost(gx: number, gz: number): number {
    if (!this.inBounds(gx, gz)) return Infinity;
    return this.integration[gz * this.width + gx]!;
  }

  private inBounds(gx: number, gz: number): boolean {
    return (
      Number.isInteger(gx) &&
      Number.isInteger(gz) &&
      gx >= 0 &&
      gx < this.width &&
      gz >= 0 &&
      gz < this.height
    );
  }

  private canMove(
    fromIdx: number,
    gx: number,
    gz: number,
    dx: number,
    dz: number,
  ): boolean {
    const nx = gx + dx;
    const nz = gz + dz;
    if (!this.inBounds(nx, nz)) return false;

    const neighborIdx = nz * this.width + nx;
    if (this.costs[neighborIdx] === 255) return false;

    if (dx === 0 || dz === 0) {
      const fwdBit = cardinalBit(dx, dz);
      const revBit = cardinalBit(-dx, -dz);
      return (
        (this.edgeMask[fromIdx]! & fwdBit) !== 0 &&
        (this.edgeMask[neighborIdx]! & revBit) !== 0
      );
    }

    const sideAIdx = gz * this.width + nx;
    const sideBIdx = nz * this.width + gx;
    if (this.costs[sideAIdx] === 255 || this.costs[sideBIdx] === 255) {
      return false;
    }

    const xFwd = dx > 0 ? EDGE_POS_X : EDGE_NEG_X;
    const xRev = dx > 0 ? EDGE_NEG_X : EDGE_POS_X;
    const zFwd = dz > 0 ? EDGE_POS_Z : EDGE_NEG_Z;
    const zRev = dz > 0 ? EDGE_NEG_Z : EDGE_POS_Z;

    const fromMask = this.edgeMask[fromIdx]!;
    const neighborMask = this.edgeMask[neighborIdx]!;
    const sideAMask = this.edgeMask[sideAIdx]!;
    const sideBMask = this.edgeMask[sideBIdx]!;

    return (
      (fromMask & xFwd) !== 0 &&
      (sideAMask & xRev) !== 0 &&
      (sideAMask & zFwd) !== 0 &&
      (neighborMask & zRev) !== 0 &&
      (fromMask & zFwd) !== 0 &&
      (sideBMask & zRev) !== 0 &&
      (sideBMask & xFwd) !== 0 &&
      (neighborMask & xRev) !== 0
    );
  }

  private heapPushOrDecrease(cellIdx: number): void {
    let pos = this.heapPos[cellIdx]!;
    if (pos === -1) {
      pos = this.heapSize++;
      this.heapIndices[pos] = cellIdx;
      this.heapPos[cellIdx] = pos;
    }
    this.heapSiftUp(pos);
  }

  private heapPopMin(): number {
    const minCell = this.heapIndices[0]!;
    const lastIdx = --this.heapSize;
    this.heapPos[minCell] = -1;

    if (lastIdx > 0) {
      const movedCell = this.heapIndices[lastIdx]!;
      this.heapIndices[0] = movedCell;
      this.heapPos[movedCell] = 0;
      this.heapSiftDown(0);
    }

    return minCell;
  }

  private heapSiftUp(startPos: number): void {
    let pos = startPos;
    const cellIdx = this.heapIndices[pos]!;
    const cellDist = this.integration[cellIdx]!;

    while (pos > 0) {
      const parentPos = (pos - 1) >> 1;
      const parentCell = this.heapIndices[parentPos]!;
      if (cellDist >= this.integration[parentCell]!) break;

      this.heapIndices[pos] = parentCell;
      this.heapPos[parentCell] = pos;
      pos = parentPos;
    }

    this.heapIndices[pos] = cellIdx;
    this.heapPos[cellIdx] = pos;
  }

  private heapSiftDown(startPos: number): void {
    let pos = startPos;
    const cellIdx = this.heapIndices[pos]!;
    const cellDist = this.integration[cellIdx]!;
    const half = this.heapSize >> 1;

    while (pos < half) {
      let bestChildPos = (pos << 1) + 1;
      let bestChildCell = this.heapIndices[bestChildPos]!;
      let bestChildDist = this.integration[bestChildCell]!;

      const rightPos = bestChildPos + 1;
      if (rightPos < this.heapSize) {
        const rightCell = this.heapIndices[rightPos]!;
        const rightDist = this.integration[rightCell]!;
        if (rightDist < bestChildDist) {
          bestChildPos = rightPos;
          bestChildCell = rightCell;
          bestChildDist = rightDist;
        }
      }

      if (cellDist <= bestChildDist) break;

      this.heapIndices[pos] = bestChildCell;
      this.heapPos[bestChildCell] = pos;
      pos = bestChildPos;
    }

    this.heapIndices[pos] = cellIdx;
    this.heapPos[cellIdx] = pos;
  }
}
