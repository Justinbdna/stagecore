import * as THREE from 'three';
import { MeshBVH } from 'three-mesh-bvh';
import {
  createServiceToken,
  type IStageModule,
  type StageEngineContext,
} from '../core/types';
import type { ColliderNode } from '../world/types';

export interface CapsuleCollisionResult {
  /** Déplacement monde accumulé pour résoudre les pénétrations. */
  readonly delta: THREE.Vector3;
  /** Normale monde de la surface portante la plus verticale rencontrée. */
  readonly groundNormal: THREE.Vector3;
  /** `true` si la capsule repose sur une surface marchable (`normal.y >= minGroundNormalY`). */
  grounded: boolean;
  /** Nombre de triangles ayant généré une correction. */
  hitCount: number;
  /** Tag de surface optionnel (`userData.surfaceTag`) du dernier sol touché. */
  surfaceTag: string | undefined;
}

export interface BVHRaycastHit {
  distance: number;
  readonly point: THREE.Vector3;
  readonly normal: THREE.Vector3;
  surfaceTag: string | undefined;
}

export function createCapsuleCollisionResult(): CapsuleCollisionResult {
  return {
    delta: new THREE.Vector3(),
    groundNormal: new THREE.Vector3(0, 1, 0),
    grounded: false,
    hitCount: 0,
    surfaceTag: undefined,
  };
}

export function createBVHRaycastHit(): BVHRaycastHit {
  return {
    distance: Infinity,
    point: new THREE.Vector3(),
    normal: new THREE.Vector3(0, 1, 0),
    surfaceTag: undefined,
  };
}

interface BVHColliderEntry {
  readonly id: string;
  readonly mesh: THREE.Mesh;
  readonly geometry: THREE.BufferGeometry;
  readonly bvh: MeshBVH;
  readonly matrixWorld: THREE.Matrix4;
  readonly invMatrixWorld: THREE.Matrix4;
  readonly worldBounds: THREE.Box3;
  readonly maxScale: number;
  readonly surfaceTag?: string;
}

export interface BVHColliderRegistryOptions {
  /** Priorité du module `IStageModule` (défaut : `10`, avant Character = 20 et Camera = 30). */
  readonly priority?: number;
}

export const BVH_COLLIDER_REGISTRY_TOKEN =
  createServiceToken<BVHColliderRegistry>('stagecore:bvh-collider-registry');

function isMesh(obj: THREE.Object3D): obj is THREE.Mesh {
  return (obj as { isMesh?: boolean }).isMesh === true;
}

/**
 * Registre de collisions statiques basé sur `three-mesh-bvh`.
 *
 * - Consomme directement les `ColliderNode` (`COL_<ZoneId>`) extraits par `BlenderSceneParser`
 *   ou n'importe quel maillage statique Three.js.
 * - Expose `resolveCapsuleCollision()` et `raycast()` sans allocation par frame.
 * - 100 % optionnel et tree-shakeable (0 octet dans le noyau pur si non importé).
 */
export class BVHColliderRegistry implements IStageModule {
  public readonly id = 'stagecore:bvh-collider-registry';
  public readonly priority: number;

  private readonly entries: BVHColliderEntry[] = [];
  private readonly registeredMeshes = new Set<THREE.Mesh>();

  // Objets scratch pré-alloués hors boucle (0 allocation GC par frame).
  private readonly capsuleBox = new THREE.Box3();
  private readonly localBox = new THREE.Box3();
  private readonly localSegment = new THREE.Line3();
  private readonly origLocalStart = new THREE.Vector3();
  private readonly resolvedWorldStart = new THREE.Vector3();
  private readonly currentWorldStart = new THREE.Vector3();
  private readonly currentWorldEnd = new THREE.Vector3();
  private readonly triPoint = new THREE.Vector3();
  private readonly capsulePoint = new THREE.Vector3();
  private readonly pushDelta = new THREE.Vector3();
  private readonly triNormal = new THREE.Vector3();
  private readonly worldPush = new THREE.Vector3();
  private readonly worldNormal = new THREE.Vector3();
  private readonly localRay = new THREE.Ray();
  private readonly hitWorldPoint = new THREE.Vector3();
  private readonly scaleVec = new THREE.Vector3();

  public constructor(options: BVHColliderRegistryOptions = {}) {
    this.priority = options.priority ?? 10;
  }

  public get colliderCount(): number {
    return this.entries.length;
  }

  /**
   * Ajoute un maillage statique et construit son arbre `MeshBVH`.
   */
  public addMesh(mesh: THREE.Mesh, surfaceTag?: string): boolean {
    if (this.registeredMeshes.has(mesh)) return false;
    if (!mesh.geometry || !mesh.geometry.getAttribute('position')) return false;

    mesh.updateWorldMatrix(true, false);

    const bvh = new MeshBVH(mesh.geometry);
    const matrixWorld = mesh.matrixWorld.clone();
    const invMatrixWorld = matrixWorld.clone().invert();
    const worldBounds = new THREE.Box3().setFromObject(mesh);

    this.scaleVec.setFromMatrixScale(matrixWorld);
    const maxScale = Math.max(
      1e-4,
      Math.abs(this.scaleVec.x),
      Math.abs(this.scaleVec.y),
      Math.abs(this.scaleVec.z),
    );

    this.registeredMeshes.add(mesh);
    this.entries.push({
      id: mesh.name || `bvh_collider_${this.entries.length}`,
      mesh,
      geometry: mesh.geometry,
      bvh,
      matrixWorld,
      invMatrixWorld,
      worldBounds,
      maxScale,
      surfaceTag:
        surfaceTag ??
        (typeof (mesh.userData as Record<string, unknown> | undefined)?.['surfaceTag'] ===
        'string'
          ? ((mesh.userData as Record<string, unknown>)['surfaceTag'] as string)
          : undefined),
    });

    return true;
  }

  /**
   * Parcourt un `Object3D` et enregistre tous ses maillages statiques descendants.
   */
  public addObject3D(root: THREE.Object3D, surfaceTag?: string): number {
    root.updateMatrixWorld(true);
    let added = 0;
    root.traverse((node) => {
      if (isMesh(node)) {
        if (this.addMesh(node, surfaceTag)) {
          added++;
        }
      }
    });
    return added;
  }

  /**
   * Enregistre directement les `ColliderNode` (`COL_<ZoneId>`) produits par `BlenderSceneParser`.
   */
  public addColliderNodes(colliders: readonly ColliderNode[]): number {
    let added = 0;
    for (let i = 0; i < colliders.length; i++) {
      const col = colliders[i];
      if (!col) continue;
      added += this.addObject3D(col.object, col.surfaceTag);
    }
    return added;
  }

  /**
   * Résout la collision d'une capsule verticale/arbitraire contre tous les arbres BVH enregistrés.
   * Mutate `outResult` sur place (0 allocation par frame).
   */
  public resolveCapsuleCollision(
    segmentStart: THREE.Vector3,
    segmentEnd: THREE.Vector3,
    radius: number,
    minGroundNormalY: number,
    outResult: CapsuleCollisionResult,
  ): boolean {
    outResult.delta.set(0, 0, 0);
    outResult.groundNormal.set(0, 1, 0);
    outResult.grounded = false;
    outResult.hitCount = 0;
    outResult.surfaceTag = undefined;

    if (this.entries.length === 0) return false;

    this.currentWorldStart.copy(segmentStart);
    this.currentWorldEnd.copy(segmentEnd);

    let bestGroundNormalY = -Infinity;

    for (let i = 0; i < this.entries.length; i++) {
      const entry = this.entries[i]!;

      // Broadphase AABB monde
      this.capsuleBox.makeEmpty();
      this.capsuleBox.expandByPoint(this.currentWorldStart);
      this.capsuleBox.expandByPoint(this.currentWorldEnd);
      this.capsuleBox.expandByScalar(radius + 0.02);

      if (!this.capsuleBox.intersectsBox(entry.worldBounds)) {
        continue;
      }

      // Transformation de la capsule en espace local du collider
      this.localSegment.start
        .copy(this.currentWorldStart)
        .applyMatrix4(entry.invMatrixWorld);
      this.localSegment.end
        .copy(this.currentWorldEnd)
        .applyMatrix4(entry.invMatrixWorld);
      this.origLocalStart.copy(this.localSegment.start);

      const localRadius = radius / entry.maxScale;
      const localRadiusSq = localRadius * localRadius;

      this.localBox.makeEmpty();
      this.localBox.expandByPoint(this.localSegment.start);
      this.localBox.expandByPoint(this.localSegment.end);
      this.localBox.expandByScalar(localRadius + 0.02);

      let entryHits = 0;

      entry.bvh.shapecast({
        intersectsBounds: (box) => box.intersectsBox(this.localBox),
        intersectsTriangle: (tri) => {
          const dist = tri.closestPointToSegment(
            this.localSegment,
            this.triPoint,
            this.capsulePoint,
          );
          if (dist * dist >= localRadiusSq) return false;

          const depth = localRadius - dist;
          if (depth <= 1e-6) return false;

          if (dist > 1e-6) {
            this.pushDelta
              .subVectors(this.capsulePoint, this.triPoint)
              .multiplyScalar(depth / dist);
          } else {
            tri.getNormal(this.triNormal);
            this.pushDelta.copy(this.triNormal).multiplyScalar(depth);
          }

          this.localSegment.start.add(this.pushDelta);
          this.localSegment.end.add(this.pushDelta);
          this.localBox.min.add(this.pushDelta);
          this.localBox.max.add(this.pushDelta);

          // Évaluation de la normale en espace monde pour détection de sol / pentes
          this.worldNormal
            .copy(this.pushDelta)
            .transformDirection(entry.matrixWorld)
            .normalize();
          if (this.worldNormal.y >= minGroundNormalY) {
            outResult.grounded = true;
            if (this.worldNormal.y > bestGroundNormalY) {
              bestGroundNormalY = this.worldNormal.y;
              outResult.groundNormal.copy(this.worldNormal);
              outResult.surfaceTag = entry.surfaceTag;
            }
          }

          entryHits++;
          return false;
        },
      });

      if (entryHits > 0) {
        this.resolvedWorldStart
          .copy(this.localSegment.start)
          .applyMatrix4(entry.matrixWorld);
        this.worldPush.subVectors(this.resolvedWorldStart, this.currentWorldStart);

        this.currentWorldStart.add(this.worldPush);
        this.currentWorldEnd.add(this.worldPush);
        outResult.delta.add(this.worldPush);
        outResult.hitCount += entryHits;
      }
    }

    return outResult.hitCount > 0;
  }

  /**
   * Raycast rapide contre tous les arbres BVH (utilisé par l'anti-clipping caméra).
   * Mutate `outHit` sur place (0 allocation côté appelant).
   */
  public raycast(
    origin: THREE.Vector3,
    direction: THREE.Vector3,
    maxDistance: number,
    outHit: BVHRaycastHit,
  ): boolean {
    outHit.distance = Infinity;
    outHit.surfaceTag = undefined;

    if (this.entries.length === 0 || maxDistance <= 0) return false;

    let hitFound = false;
    let closestDist = maxDistance;

    for (let i = 0; i < this.entries.length; i++) {
      const entry = this.entries[i]!;

      // Broadphase rapide sur la boîte englobante monde
      this.localRay.origin.copy(origin);
      this.localRay.direction.copy(direction);
      if (!this.localRay.intersectsBox(entry.worldBounds)) {
        continue;
      }

      // Transformation du rayon en espace local du collider
      this.localRay.origin.copy(origin).applyMatrix4(entry.invMatrixWorld);
      this.localRay.direction
        .copy(direction)
        .transformDirection(entry.invMatrixWorld)
        .normalize();

      const hit = entry.bvh.raycastFirst(this.localRay, THREE.DoubleSide);
      if (!hit) continue;

      this.hitWorldPoint.copy(hit.point).applyMatrix4(entry.matrixWorld);
      const worldDist = origin.distanceTo(this.hitWorldPoint);

      if (worldDist < closestDist) {
        closestDist = worldDist;
        hitFound = true;
        outHit.distance = worldDist;
        outHit.point.copy(this.hitWorldPoint);
        if (hit.face) {
          outHit.normal
            .copy(hit.face.normal)
            .transformDirection(entry.matrixWorld)
            .normalize();
        } else {
          outHit.normal.set(0, 1, 0);
        }
        outHit.surfaceTag = entry.surfaceTag;
      }
    }

    return hitFound;
  }

  public clear(): void {
    this.entries.length = 0;
    this.registeredMeshes.clear();
  }

  public onInit(ctx: StageEngineContext): void {
    ctx.registerService(BVH_COLLIDER_REGISTRY_TOKEN, this);
  }

  public onDispose(): void {
    this.clear();
  }
}
