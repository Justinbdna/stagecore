import * as THREE from 'three';
import type { IMemoryManager } from '../core/types';
import type {
  InstancedBatcherOptions,
  InstancedBatcherStats,
  ParsedWorldGraph,
  SectorNode,
} from './types';

function isMesh(obj: THREE.Object3D): obj is THREE.Mesh {
  return (obj as { isMesh?: boolean }).isMesh === true;
}

function isSkinnedMesh(obj: THREE.Object3D): boolean {
  return (obj as { isSkinnedMesh?: boolean }).isSkinnedMesh === true;
}

function isInstancedMesh(obj: THREE.Object3D): obj is THREE.InstancedMesh {
  return (obj as { isInstancedMesh?: boolean }).isInstancedMesh === true;
}

function isDistanceCulledProp(obj: THREE.Object3D): boolean {
  if (obj.name.startsWith('PROP_')) return true;
  const ud = obj.userData as Record<string, unknown> | undefined;
  return typeof ud?.['cullDistance'] === 'number';
}

function isSpecialPipelineObject(obj: THREE.Object3D): boolean {
  const n = obj.name;
  return n.startsWith('PRT_') || n.startsWith('COL_') || n.startsWith('VOL_');
}

function isBatchableStaticMesh(obj: THREE.Object3D): obj is THREE.Mesh {
  if (!isMesh(obj)) return false;
  if (isSkinnedMesh(obj) || isInstancedMesh(obj)) return false;
  if (!obj.visible) return false;
  if (isSpecialPipelineObject(obj)) return false;
  if (isDistanceCulledProp(obj)) return false;
  if (obj.children.length > 0) return false;

  const ud = obj.userData as Record<string, unknown> | undefined;
  if (ud?.['noBatch'] === true) return false;

  // On ne batche pas les matériaux multiples (tableau de matériaux).
  if (!obj.geometry || !obj.material || Array.isArray(obj.material)) {
    return false;
  }

  return true;
}

/**
 * Regroupe les `THREE.Mesh` statiques répétitifs en `THREE.InstancedMesh`
 * **strictement à l'intérieur de chaque secteur `SEC_<ZoneId>`**.
 *
 * - Ne fusionne jamais deux maillages appartenant à des secteurs distincts
 *   (préserve l'étanchéité du `PortalCuller`).
 * - Respecte les `THREE.InstancedMesh` déjà exportés depuis Blender (`Alt+D` / `EXT_mesh_gpu_instancing`).
 * - Enregistre les `InstancedMesh` créés dans `MemoryManager` sous le scope `sector:<zoneId>`.
 */
export class InstancedBatcher {
  private readonly minInstances: number;
  private readonly scopePrefix: string;

  private _sectorsProcessed = 0;
  private _meshesBatched = 0;
  private _instancedMeshesCreated = 0;
  private _existingInstancedMeshes = 0;
  private _drawCallsSaved = 0;

  // Matrices pré-allouées pour le calcul des transforms locaux au secteur.
  private readonly invSectorMatrix = new THREE.Matrix4();
  private readonly localMatrix = new THREE.Matrix4();

  public constructor(options: InstancedBatcherOptions = {}) {
    this.minInstances = Math.max(2, options.minInstances ?? 2);
    this.scopePrefix = options.scopePrefix ?? 'sector:';
  }

  public getStats(): InstancedBatcherStats {
    return {
      sectorsProcessed: this._sectorsProcessed,
      meshesBatched: this._meshesBatched,
      instancedMeshesCreated: this._instancedMeshesCreated,
      existingInstancedMeshes: this._existingInstancedMeshes,
      drawCallsSaved: this._drawCallsSaved,
    };
  }

  public resetStats(): void {
    this._sectorsProcessed = 0;
    this._meshesBatched = 0;
    this._instancedMeshesCreated = 0;
    this._existingInstancedMeshes = 0;
    this._drawCallsSaved = 0;
  }

  /**
   * Applique le batching local sur tous les secteurs d'un `ParsedWorldGraph`.
   */
  public batchGraph(
    graph: ParsedWorldGraph,
    memory?: IMemoryManager,
  ): InstancedBatcherStats {
    this.resetStats();
    for (const sector of graph.sectors.values()) {
      this.batchSector(sector, memory);
    }
    return this.getStats();
  }

  /**
   * Regroupe les maillages statiques répétitifs d'un unique secteur `SEC_<ZoneId>`
   * en `THREE.InstancedMesh` locaux attachés à `sector.root`.
   */
  public batchSector(
    sector: SectorNode,
    memory?: IMemoryManager,
  ): THREE.InstancedMesh[] {
    sector.root.updateMatrixWorld(true);
    this.invSectorMatrix.copy(sector.root.matrixWorld).invert();

    const buckets = new Map<
      THREE.BufferGeometry,
      Map<THREE.Material, THREE.Mesh[]>
    >();

    const created: THREE.InstancedMesh[] = [];
    const scope = `${this.scopePrefix}${sector.id}`;

    // Collecte strictement bornée à `sector.root`.
    sector.root.traverse((node) => {
      if (node === sector.root) return;

      if (isInstancedMesh(node)) {
        // Préserve les `InstancedMesh` natifs (`EXT_mesh_gpu_instancing` / Blender Alt+D).
        this._existingInstancedMeshes++;
        memory?.trackObject3D(node, scope);
        memory?.track(node, scope);
        return;
      }

      if (!isBatchableStaticMesh(node)) return;

      const geom = node.geometry;
      const mat = node.material as THREE.Material;

      let matMap = buckets.get(geom);
      if (!matMap) {
        matMap = new Map<THREE.Material, THREE.Mesh[]>();
        buckets.set(geom, matMap);
      }

      let list = matMap.get(mat);
      if (!list) {
        list = [];
        matMap.set(mat, list);
      }
      list.push(node);
    });

    let batchIndex = 0;
    for (const [geometry, matMap] of buckets) {
      for (const [material, meshes] of matMap) {
        if (meshes.length < this.minInstances) continue;

        const instanced = new THREE.InstancedMesh(
          geometry,
          material,
          meshes.length,
        );
        instanced.name = `BATCH_${sector.id}_${batchIndex++}`;

        let castShadow = false;
        let receiveShadow = false;

        for (let i = 0; i < meshes.length; i++) {
          const mesh = meshes[i]!;
          this.localMatrix.multiplyMatrices(this.invSectorMatrix, mesh.matrixWorld);
          instanced.setMatrixAt(i, this.localMatrix);

          if (mesh.castShadow) castShadow = true;
          if (mesh.receiveShadow) receiveShadow = true;

          // Retire le mesh individuel remplacé de la scène.
          mesh.parent?.remove(mesh);
        }

        instanced.castShadow = castShadow;
        instanced.receiveShadow = receiveShadow;
        instanced.instanceMatrix.needsUpdate = true;
        instanced.computeBoundingBox();
        instanced.computeBoundingSphere();

        sector.root.add(instanced);
        created.push(instanced);

        if (memory) {
          memory.trackObject3D(instanced, scope);
          memory.track(instanced, scope);
        }

        this._meshesBatched += meshes.length;
        this._instancedMeshesCreated++;
        this._drawCallsSaved += meshes.length - 1;
      }
    }

    this._sectorsProcessed++;
    return created;
  }
}
