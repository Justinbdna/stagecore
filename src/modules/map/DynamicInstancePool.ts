import * as THREE from 'three';
import type { IMemoryManager } from '../../core/types';

export interface DynamicInstancePoolOptions {
  readonly geometry: THREE.BufferGeometry;
  readonly material: THREE.Material;
  readonly capacity: number;
  readonly useColors?: boolean;
  readonly frustumCulled?: boolean;
  readonly name?: string;
}

/**
 * Pool d'instances GPU dynamique basé sur `THREE.InstancedMesh` pour entités mobiles
 * (fidèles, unités, effets), distinct d'`InstancedBatcher` (strictement statique).
 *
 * - Free-list interne 0 allocation par frame (`Int32Array` + `Uint8Array`).
 * - Upload GPU incrémental via `commit()` uniquement lorsque sale.
 * - Isolé sous `@stagecore/engine/modules/map` (**0 octet** si non importé).
 */
export class DynamicInstancePool {
  public readonly mesh: THREE.InstancedMesh;
  public readonly capacity: number;

  private readonly useColors: boolean;
  private readonly freeStack: Int32Array;
  private readonly activeFlags: Uint8Array;
  private freeTop: number;
  private _activeCount = 0;
  private matrixDirty = false;
  private colorDirty = false;

  // Objets pré-alloués hors boucle (0 allocation GC par frame).
  private readonly zeroMatrix = new THREE.Matrix4().makeScale(0, 0, 0);
  private readonly dummyPos = new THREE.Vector3();
  private readonly dummyEuler = new THREE.Euler(0, 0, 0, 'YXZ');
  private readonly dummyQuat = new THREE.Quaternion();
  private readonly dummyScale = new THREE.Vector3(1, 1, 1);
  private readonly dummyMatrix = new THREE.Matrix4();
  private readonly defaultColor = new THREE.Color(1, 1, 1);

  public constructor(options: DynamicInstancePoolOptions) {
    this.capacity = Math.max(1, Math.floor(options.capacity));
    this.useColors = options.useColors ?? false;

    this.mesh = new THREE.InstancedMesh(
      options.geometry,
      options.material,
      this.capacity,
    );
    this.mesh.frustumCulled = options.frustumCulled ?? false;
    if (options.name) {
      this.mesh.name = options.name;
    }
    this.mesh.instanceMatrix.setUsage(THREE.DynamicDrawUsage);

    this.freeStack = new Int32Array(this.capacity);
    this.activeFlags = new Uint8Array(this.capacity);
    this.freeTop = this.capacity;

    for (let i = 0; i < this.capacity; i++) {
      // Ordre inversé pour que le premier allocate() retourne le slot 0.
      this.freeStack[i] = this.capacity - 1 - i;
      this.mesh.setMatrixAt(i, this.zeroMatrix);
      if (this.useColors) {
        this.mesh.setColorAt(i, this.defaultColor);
      }
    }

    this.mesh.instanceMatrix.needsUpdate = true;
    if (this.useColors && this.mesh.instanceColor) {
      this.mesh.instanceColor.setUsage(THREE.DynamicDrawUsage);
      this.mesh.instanceColor.needsUpdate = true;
    }
  }

  public get activeCount(): number {
    return this._activeCount;
  }

  public allocate(): number {
    if (this.freeTop <= 0) return -1;
    const slotId = this.freeStack[--this.freeTop]!;
    this.activeFlags[slotId] = 1;
    this._activeCount++;
    return slotId;
  }

  public release(slotId: number): boolean {
    if (!this.isAllocated(slotId)) return false;
    this.activeFlags[slotId] = 0;
    this._activeCount--;
    this.freeStack[this.freeTop++] = slotId;
    this.mesh.setMatrixAt(slotId, this.zeroMatrix);
    this.matrixDirty = true;
    return true;
  }

  public isAllocated(slotId: number): boolean {
    return (
      Number.isInteger(slotId) &&
      slotId >= 0 &&
      slotId < this.capacity &&
      this.activeFlags[slotId] === 1
    );
  }

  public setTransform(
    slotId: number,
    x: number,
    y: number,
    z: number,
    rotY = 0,
    scaleX = 1,
    scaleY = scaleX,
    scaleZ = scaleX,
  ): void {
    if (!this.isAllocated(slotId)) return;

    this.dummyPos.set(x, y, z);
    this.dummyEuler.set(0, rotY, 0, 'YXZ');
    this.dummyQuat.setFromEuler(this.dummyEuler);
    this.dummyScale.set(scaleX, scaleY, scaleZ);
    this.dummyMatrix.compose(this.dummyPos, this.dummyQuat, this.dummyScale);
    this.mesh.setMatrixAt(slotId, this.dummyMatrix);
    this.matrixDirty = true;
  }

  public setColor(slotId: number, color: THREE.Color): void {
    if (!this.useColors || !this.isAllocated(slotId)) return;
    this.mesh.setColorAt(slotId, color);
    this.colorDirty = true;
  }

  /**
   * Déclenche les uploads GPU (`needsUpdate = true`) uniquement si au moins
   * un slot a été modifié depuis le dernier `commit()`.
   */
  public commit(): boolean {
    let uploaded = false;
    if (this.matrixDirty) {
      this.mesh.instanceMatrix.needsUpdate = true;
      this.matrixDirty = false;
      uploaded = true;
    }
    if (this.colorDirty && this.mesh.instanceColor) {
      this.mesh.instanceColor.needsUpdate = true;
      this.colorDirty = false;
      uploaded = true;
    }
    return uploaded;
  }

  public trackInMemory(memory: IMemoryManager, scope: string): void {
    memory.trackObject3D(this.mesh, scope);
    memory.track(this.mesh, scope);
  }

  public dispose(): void {
    this.mesh.geometry.dispose();
    const mat = this.mesh.material;
    if (Array.isArray(mat)) {
      for (let i = 0; i < mat.length; i++) {
        mat[i]?.dispose();
      }
    } else {
      mat.dispose();
    }
    this.mesh.dispose();
    this.activeFlags.fill(0);
    this._activeCount = 0;
    this.freeTop = 0;
    this.matrixDirty = false;
    this.colorDirty = false;
  }
}
