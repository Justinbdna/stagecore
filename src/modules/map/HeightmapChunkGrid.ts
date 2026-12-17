import * as THREE from 'three';

export type HeightmapBrushMode = 'raise' | 'lower' | 'flatten' | 'smooth';

export interface HeightmapBrushOptions {
  readonly mode: HeightmapBrushMode;
  readonly radius: number;
  readonly strength: number;
  readonly falloff?: 'smooth' | 'linear' | 'hard';
  readonly targetHeight?: number;
}

export interface HeightmapChunkCoord {
  readonly cx: number;
  readonly cz: number;
  readonly index: number;
  readonly startX: number;
  readonly startZ: number;
  readonly endX: number;
  readonly endZ: number;
}

export interface HeightmapSerializedData {
  readonly format: 'stagecore-heightmap-v1';
  readonly width: number;
  readonly height: number;
  readonly chunkSize: number;
  readonly cellSize: number;
  readonly minHeight: number;
  readonly maxHeight: number;
  readonly stepHeight: number;
  readonly originX: number;
  readonly originZ: number;
  readonly dataBase64: string;
}

export interface HeightmapChunkGridOptions {
  readonly width: number;
  readonly height: number;
  readonly chunkSize?: number;
  readonly cellSize?: number;
  readonly minHeight?: number;
  readonly maxHeight?: number;
  readonly stepHeight?: number;
  readonly originX?: number;
  readonly originZ?: number;
  readonly initialHeight?: number;
}

function clamp(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, value));
}

function encodeUint8ToBase64(bytes: Uint8Array): string {
  const CHUNK = 4096;
  let binary = '';
  for (let i = 0; i < bytes.length; i += CHUNK) {
    const slice = bytes.subarray(i, Math.min(i + CHUNK, bytes.length));
    let chunkStr = '';
    for (let j = 0; j < slice.length; j++) {
      chunkStr += String.fromCharCode(slice[j]!);
    }
    binary += chunkStr;
  }
  return btoa(binary);
}

function decodeBase64ToUint8(base64: string): Uint8Array {
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

/**
 * Grille d'élévation 2D générique découpée en chunks sales (`dirtyChunks`),
 * dotée de pinceaux de sculpture, d'échantillonnage bilinéaire 0 allocation
 * et d'une sérialisation compacte Base64 compatible `SaveManager`.
 *
 * Isolée sous `@stagecore/engine/modules/map` (**0 octet** si non importée).
 */
export class HeightmapChunkGrid {
  public readonly width: number;
  public readonly height: number;
  public readonly chunkSize: number;
  public readonly chunksX: number;
  public readonly chunksZ: number;
  public readonly cellSize: number;
  public readonly minHeight: number;
  public readonly maxHeight: number;
  public readonly stepHeight: number;
  public readonly originX: number;
  public readonly originZ: number;

  private readonly heights: Float32Array;
  private readonly dirtyChunks: Uint8Array;
  private readonly chunkCoords: readonly HeightmapChunkCoord[];
  private smoothScratch: Float32Array | null = null;

  public constructor(options: HeightmapChunkGridOptions) {
    this.width = Math.max(2, Math.floor(options.width));
    this.height = Math.max(2, Math.floor(options.height));
    this.chunkSize = Math.max(1, Math.floor(options.chunkSize ?? 16));
    this.cellSize = Math.max(1e-4, options.cellSize ?? 1);
    this.minHeight = options.minHeight ?? 0;
    this.maxHeight = Math.max(this.minHeight, options.maxHeight ?? 16);
    this.stepHeight = Math.max(0, options.stepHeight ?? 0);
    this.originX = options.originX ?? -(this.width * this.cellSize) / 2;
    this.originZ = options.originZ ?? -(this.height * this.cellSize) / 2;

    this.chunksX = Math.ceil(this.width / this.chunkSize);
    this.chunksZ = Math.ceil(this.height / this.chunkSize);

    this.heights = new Float32Array(this.width * this.height);
    const initH = this.clampAndQuantize(options.initialHeight ?? 0);
    this.heights.fill(initH);

    this.dirtyChunks = new Uint8Array(this.chunksX * this.chunksZ);

    const coords: HeightmapChunkCoord[] = [];
    for (let cz = 0; cz < this.chunksZ; cz++) {
      const startZ = cz * this.chunkSize;
      const endZ = Math.min(this.height, startZ + this.chunkSize);
      for (let cx = 0; cx < this.chunksX; cx++) {
        const startX = cx * this.chunkSize;
        const endX = Math.min(this.width, startX + this.chunkSize);
        coords.push({
          cx,
          cz,
          index: cz * this.chunksX + cx,
          startX,
          startZ,
          endX,
          endZ,
        });
      }
    }
    this.chunkCoords = coords;
  }

  public inBounds(gx: number, gz: number): boolean {
    return (
      Number.isInteger(gx) &&
      Number.isInteger(gz) &&
      gx >= 0 &&
      gx < this.width &&
      gz >= 0 &&
      gz < this.height
    );
  }

  public getHeight(gx: number, gz: number): number {
    const cx = clamp(Math.floor(gx), 0, this.width - 1);
    const cz = clamp(Math.floor(gz), 0, this.height - 1);
    return this.heights[cz * this.width + cx]!;
  }

  public setHeight(gx: number, gz: number, value: number): boolean {
    if (!this.inBounds(gx, gz) || !Number.isFinite(value)) return false;

    const next = this.clampAndQuantize(value);
    const idx = gz * this.width + gx;
    const prev = this.heights[idx]!;
    if (Math.abs(next - prev) <= 1e-6) return false;

    this.heights[idx] = next;
    this.markCellChunksDirty(gx, gz);
    return true;
  }

  public worldToCell(
    worldX: number,
    worldZ: number,
    out?: { gx: number; gz: number },
  ): { gx: number; gz: number } {
    const gx = Math.floor((worldX - this.originX) / this.cellSize);
    const gz = Math.floor((worldZ - this.originZ) / this.cellSize);
    if (out) {
      out.gx = gx;
      out.gz = gz;
      return out;
    }
    return { gx, gz };
  }

  public cellToWorld(
    gx: number,
    gz: number,
    out = new THREE.Vector3(),
  ): THREE.Vector3 {
    const worldX = this.originX + (gx + 0.5) * this.cellSize;
    const worldZ = this.originZ + (gz + 0.5) * this.cellSize;
    return out.set(worldX, this.getHeight(gx, gz), worldZ);
  }

  /**
   * Échantillonnage bilinéaire 0 allocation dans la boucle de simulation.
   */
  public sampleHeightBilinear(worldX: number, worldZ: number): number {
    const fx = clamp(
      (worldX - this.originX) / this.cellSize - 0.5,
      0,
      this.width - 1,
    );
    const fz = clamp(
      (worldZ - this.originZ) / this.cellSize - 0.5,
      0,
      this.height - 1,
    );

    const x0 = Math.floor(fx);
    const z0 = Math.floor(fz);
    const x1 = Math.min(this.width - 1, x0 + 1);
    const z1 = Math.min(this.height - 1, z0 + 1);

    const tx = fx - x0;
    const tz = fz - z0;

    const w = this.width;
    const h00 = this.heights[z0 * w + x0]!;
    const h10 = this.heights[z0 * w + x1]!;
    const h01 = this.heights[z1 * w + x0]!;
    const h11 = this.heights[z1 * w + x1]!;

    const hx0 = h00 + (h10 - h00) * tx;
    const hx1 = h01 + (h11 - h01) * tx;
    return hx0 + (hx1 - hx0) * tz;
  }

  /**
   * Applique un pinceau circulaire (`raise`, `lower`, `flatten`, `smooth`)
   * et retourne le nombre de cellules effectivement modifiées.
   */
  public applyBrush(
    worldX: number,
    worldZ: number,
    options: HeightmapBrushOptions,
  ): number {
    const radius = options.radius;
    const strength = options.strength;
    if (
      !Number.isFinite(worldX) ||
      !Number.isFinite(worldZ) ||
      !Number.isFinite(radius) ||
      !Number.isFinite(strength) ||
      radius <= 0 ||
      strength <= 0
    ) {
      return 0;
    }

    const falloff = options.falloff ?? 'smooth';
    const radiusSq = radius * radius;
    const minGx = clamp(
      Math.floor((worldX - radius - this.originX) / this.cellSize - 0.5),
      0,
      this.width - 1,
    );
    const maxGx = clamp(
      Math.ceil((worldX + radius - this.originX) / this.cellSize - 0.5),
      0,
      this.width - 1,
    );
    const minGz = clamp(
      Math.floor((worldZ - radius - this.originZ) / this.cellSize - 0.5),
      0,
      this.height - 1,
    );
    const maxGz = clamp(
      Math.ceil((worldZ + radius - this.originZ) / this.cellSize - 0.5),
      0,
      this.height - 1,
    );

    const flattenTarget =
      options.mode === 'flatten'
        ? (options.targetHeight ?? this.sampleHeightBilinear(worldX, worldZ))
        : 0;

    if (options.mode === 'smooth') {
      const scratch = this.ensureSmoothScratch();
      const copyMinX = Math.max(0, minGx - 1);
      const copyMaxX = Math.min(this.width - 1, maxGx + 1);
      const copyMinZ = Math.max(0, minGz - 1);
      const copyMaxZ = Math.min(this.height - 1, maxGz + 1);
      for (let gz = copyMinZ; gz <= copyMaxZ; gz++) {
        const rowOffset = gz * this.width;
        for (let gx = copyMinX; gx <= copyMaxX; gx++) {
          const idx = rowOffset + gx;
          scratch[idx] = this.heights[idx]!;
        }
      }
    }

    let modifiedCount = 0;

    for (let gz = minGz; gz <= maxGz; gz++) {
      const cz = this.originZ + (gz + 0.5) * this.cellSize;
      const dz = cz - worldZ;
      for (let gx = minGx; gx <= maxGx; gx++) {
        const cx = this.originX + (gx + 0.5) * this.cellSize;
        const dx = cx - worldX;
        const distSq = dx * dx + dz * dz;
        if (distSq > radiusSq) continue;

        const t = Math.sqrt(distSq) / radius;
        let weight = 1;
        if (falloff === 'linear') {
          weight = 1 - t;
        } else if (falloff === 'smooth') {
          weight = 1 - t * t * (3 - 2 * t);
        }
        if (weight <= 0) continue;

        const idx = gz * this.width + gx;
        const current = this.heights[idx]!;
        let next = current;

        if (options.mode === 'raise') {
          next = current + strength * weight;
        } else if (options.mode === 'lower') {
          next = current - strength * weight;
        } else if (options.mode === 'flatten') {
          const blend = clamp(strength * weight, 0, 1);
          next = current + (flattenTarget - current) * blend;
        } else {
          const avg = this.computeScratchAverage3x3(gx, gz);
          const blend = clamp(strength * weight, 0, 1);
          next = current + (avg - current) * blend;
        }

        if (this.setHeight(gx, gz, next)) {
          modifiedCount++;
        }
      }
    }

    return modifiedCount;
  }

  public getChunkBounds(cx: number, cz: number): HeightmapChunkCoord {
    const safeCx = clamp(Math.floor(cx), 0, this.chunksX - 1);
    const safeCz = clamp(Math.floor(cz), 0, this.chunksZ - 1);
    return this.chunkCoords[safeCz * this.chunksX + safeCx]!;
  }

  public isChunkDirty(cx: number, cz: number): boolean {
    if (
      !Number.isInteger(cx) ||
      !Number.isInteger(cz) ||
      cx < 0 ||
      cx >= this.chunksX ||
      cz < 0 ||
      cz >= this.chunksZ
    ) {
      return false;
    }
    return this.dirtyChunks[cz * this.chunksX + cx] === 1;
  }

  public markAllDirty(): void {
    this.dirtyChunks.fill(1);
  }

  public consumeDirtyChunks(
    out: HeightmapChunkCoord[] = [],
  ): HeightmapChunkCoord[] {
    out.length = 0;
    for (let i = 0; i < this.dirtyChunks.length; i++) {
      if (this.dirtyChunks[i] === 1) {
        this.dirtyChunks[i] = 0;
        out.push(this.chunkCoords[i]!);
      }
    }
    return out;
  }

  /**
   * Recherche en spirale/anneaux concentriques un carré `footprintSize x footprintSize`
   * dont l'écart d'altitude max reste inférieur ou égal à `maxDelta`.
   */
  public findFlatArea(
    centerGx: number,
    centerGz: number,
    footprintSize: number,
    maxSearchRadius: number,
    maxDelta = 0.01,
  ): { gx: number; gz: number; height: number } | null {
    const size = Math.max(1, Math.floor(footprintSize));
    const maxRadius = Math.max(0, Math.floor(maxSearchRadius));
    const halfLow = Math.floor((size - 1) / 2);
    const baseCx = Math.round(centerGx);
    const baseCz = Math.round(centerGz);

    for (let r = 0; r <= maxRadius; r++) {
      for (let dz = -r; dz <= r; dz++) {
        for (let dx = -r; dx <= r; dx++) {
          if (Math.max(Math.abs(dx), Math.abs(dz)) !== r) continue;

          const cx = baseCx + dx;
          const cz = baseCz + dz;
          const startX = cx - halfLow;
          const startZ = cz - halfLow;
          const endX = startX + size - 1;
          const endZ = startZ + size - 1;

          if (
            startX < 0 ||
            startZ < 0 ||
            endX >= this.width ||
            endZ >= this.height
          ) {
            continue;
          }

          let minH = Infinity;
          let maxH = -Infinity;
          let sum = 0;

          for (let z = startZ; z <= endZ; z++) {
            const rowOffset = z * this.width;
            for (let x = startX; x <= endX; x++) {
              const h = this.heights[rowOffset + x]!;
              if (h < minH) minH = h;
              if (h > maxH) maxH = h;
              sum += h;
            }
          }

          if (maxH - minH <= maxDelta) {
            return {
              gx: cx,
              gz: cz,
              height: sum / (size * size),
            };
          }
        }
      }
    }

    return null;
  }

  public serialize(): HeightmapSerializedData {
    const cellCount = this.heights.length;
    const bytes = new Uint8Array(cellCount * 4);
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    for (let i = 0; i < cellCount; i++) {
      view.setFloat32(i * 4, this.heights[i]!, true);
    }

    return {
      format: 'stagecore-heightmap-v1',
      width: this.width,
      height: this.height,
      chunkSize: this.chunkSize,
      cellSize: this.cellSize,
      minHeight: this.minHeight,
      maxHeight: this.maxHeight,
      stepHeight: this.stepHeight,
      originX: this.originX,
      originZ: this.originZ,
      dataBase64: encodeUint8ToBase64(bytes),
    };
  }

  public static deserialize(data: HeightmapSerializedData): HeightmapChunkGrid {
    if (!data || data.format !== 'stagecore-heightmap-v1') {
      throw new Error('Format de heightmap invalide.');
    }
    if (
      !Number.isInteger(data.width) ||
      data.width < 2 ||
      !Number.isInteger(data.height) ||
      data.height < 2 ||
      typeof data.dataBase64 !== 'string'
    ) {
      throw new Error('Métadonnées de heightmap invalides.');
    }

    const bytes = decodeBase64ToUint8(data.dataBase64);
    const expectedBytes = data.width * data.height * 4;
    if (bytes.byteLength !== expectedBytes) {
      throw new Error(
        `Taille binaire de heightmap invalide (${bytes.byteLength} octets au lieu de ${expectedBytes}).`,
      );
    }

    const grid = new HeightmapChunkGrid({
      width: data.width,
      height: data.height,
      chunkSize: data.chunkSize,
      cellSize: data.cellSize,
      minHeight: data.minHeight,
      maxHeight: data.maxHeight,
      stepHeight: data.stepHeight,
      originX: data.originX,
      originZ: data.originZ,
    });

    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const cellCount = data.width * data.height;
    for (let i = 0; i < cellCount; i++) {
      const value = view.getFloat32(i * 4, true);
      if (!Number.isFinite(value)) {
        throw new Error(`Valeur d'altitude non finie à l'index ${i}.`);
      }
      grid.heights[i] = grid.clampAndQuantize(value);
    }

    return grid;
  }

  private clampAndQuantize(value: number): number {
    const clamped = clamp(value, this.minHeight, this.maxHeight);
    if (this.stepHeight <= 0) return clamped;
    const steps = Math.round((clamped - this.minHeight) / this.stepHeight);
    return clamp(this.minHeight + steps * this.stepHeight, this.minHeight, this.maxHeight);
  }

  private markCellChunksDirty(gx: number, gz: number): void {
    const cx = Math.floor(gx / this.chunkSize);
    const cz = Math.floor(gz / this.chunkSize);
    const lx = gx - cx * this.chunkSize;
    const lz = gz - cz * this.chunkSize;

    const minCx = lx === 0 && cx > 0 ? cx - 1 : cx;
    const maxCx = lx === this.chunkSize - 1 && cx + 1 < this.chunksX ? cx + 1 : cx;
    const minCz = lz === 0 && cz > 0 ? cz - 1 : cz;
    const maxCz = lz === this.chunkSize - 1 && cz + 1 < this.chunksZ ? cz + 1 : cz;

    for (let tz = minCz; tz <= maxCz; tz++) {
      const rowOffset = tz * this.chunksX;
      for (let tx = minCx; tx <= maxCx; tx++) {
        this.dirtyChunks[rowOffset + tx] = 1;
      }
    }
  }

  private ensureSmoothScratch(): Float32Array {
    if (!this.smoothScratch) {
      this.smoothScratch = new Float32Array(this.heights.length);
    }
    return this.smoothScratch;
  }

  private computeScratchAverage3x3(gx: number, gz: number): number {
    const scratch = this.smoothScratch!;
    const minX = Math.max(0, gx - 1);
    const maxX = Math.min(this.width - 1, gx + 1);
    const minZ = Math.max(0, gz - 1);
    const maxZ = Math.min(this.height - 1, gz + 1);

    let sum = 0;
    let count = 0;
    for (let z = minZ; z <= maxZ; z++) {
      const rowOffset = z * this.width;
      for (let x = minX; x <= maxX; x++) {
        sum += scratch[rowOffset + x]!;
        count++;
      }
    }
    return count > 0 ? sum / count : scratch[gz * this.width + gx]!;
  }
}
