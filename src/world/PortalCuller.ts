import * as THREE from 'three';
import {
  createServiceToken,
  type IStageModule,
  type ITypedEventBus,
  type StageEngineContext,
} from '../core/types';
import { parseBlenderScene } from './BlenderSceneParser';
import type {
  BlenderSceneParserOptions,
  ColliderNode,
  ParsedWorldGraph,
  PortalCullerOptions,
  PortalCullerStats,
  PortalEdge,
  SectorNode,
} from './types';

export const PORTAL_CULLER_TOKEN = createServiceToken<PortalCuller>(
  'stagecore:portal-culler',
);

interface BfsQueueEntry {
  sectorIndex: number;
  depth: number;
  parentEntryIndex: number;
  minX: number;
  maxX: number;
  minY: number;
  maxY: number;
}

interface PortalHelperRecord {
  readonly portal: PortalEdge;
  readonly material: THREE.LineBasicMaterial;
}

const PORTAL_COLOR_OPEN = 0x2ea043;
const PORTAL_COLOR_CLOSED = 0xf85149;
const VOLUME_COLOR = 0x58a6ff;
const NDC_EPSILON = 1e-6;
const INITIAL_BFS_POOL_SIZE = 64;

function nowMs(): number {
  return typeof performance !== 'undefined' ? performance.now() : Date.now();
}

/**
 * Module CPU de Sector & Portal Culling (traversée BFS en fenêtre NDC).
 *
 * - Zéro requête d'occlusion GPU (compatible Safari iOS / architectures mobiles TBDR).
 * - Zéro allocation par frame (vecteurs, buffers de clipping et pool BFS pré-alloués).
 * - Application différentielle de `.visible` et émission typée `'sector:changed'`.
 */
export class PortalCuller implements IStageModule {
  public readonly id = 'stagecore:portal-culler';
  public readonly priority: number;

  private readonly maxDepth: number;
  private readonly positionThresholdSq: number;
  private readonly rotationDotThreshold: number;
  private readonly retentionDepth: number;

  private ctx: StageEngineContext | null = null;
  private events: ITypedEventBus | null = null;

  private graph: ParsedWorldGraph | null = null;
  private sectorList: SectorNode[] = [];
  private readonly sectorIdToIndex = new Map<string, number>();
  private readonly portalById = new Map<string, PortalEdge>();
  private neighborIndices: number[][] = [];

  private visibleFlags = new Uint8Array(0);
  private previousVisibleFlags = new Uint8Array(0);
  private hasAppliedInitialVisibility = false;

  private activeSectorIndex = -1;
  private dirty = true;
  private enabled = true;

  // Statistiques de la dernière traversée.
  private _visibleSectors = 0;
  private _hiddenSectors = 0;
  private _evaluatedPortals = 0;
  private _lastTraversalMs = 0;

  // Helpers visuels F3 (construits à la demande).
  private debugHelpersVisible: boolean;
  private debugGroup: THREE.Group | null = null;
  private portalHelpers: PortalHelperRecord[] = [];

  // Objets pré-alloués hors boucle (0 allocation GC par frame).
  private readonly cameraWorldPos = new THREE.Vector3();
  private readonly cameraWorldQuat = new THREE.Quaternion();
  private readonly lastCameraPos = new THREE.Vector3(NaN, NaN, NaN);
  private readonly lastCameraQuat = new THREE.Quaternion(0, 0, 0, 1);
  private readonly tempVec = new THREE.Vector3();
  private readonly viewVertices: readonly [
    THREE.Vector3,
    THREE.Vector3,
    THREE.Vector3,
    THREE.Vector3,
  ] = [
    new THREE.Vector3(),
    new THREE.Vector3(),
    new THREE.Vector3(),
    new THREE.Vector3(),
  ];
  private readonly clippedVertices: readonly THREE.Vector3[] = Array.from(
    { length: 8 },
    () => new THREE.Vector3(),
  );
  private readonly ndcPoint = new THREE.Vector3();
  private readonly bfsPool: BfsQueueEntry[] = Array.from(
    { length: INITIAL_BFS_POOL_SIZE },
    () => ({
      sectorIndex: -1,
      depth: 0,
      parentEntryIndex: -1,
      minX: -1,
      maxX: 1,
      minY: -1,
      maxY: 1,
    }),
  );

  public constructor(options: PortalCullerOptions = {}) {
    this.maxDepth = Math.max(0, options.maxDepth ?? 5);
    const posThreshold = Math.max(0, options.positionThreshold ?? 0.01);
    this.positionThresholdSq = posThreshold * posThreshold;
    const rotThreshold = Math.max(0, options.rotationThreshold ?? 0.002);
    this.rotationDotThreshold = Math.cos(rotThreshold * 0.5);
    this.retentionDepth = Math.max(0, options.retentionDepth ?? 2);
    this.debugHelpersVisible = options.enableDebugHelpers ?? false;
    this.priority = options.priority ?? 40;
  }

  public get activeSectorId(): string | null {
    if (this.activeSectorIndex < 0) return null;
    return this.sectorList[this.activeSectorIndex]?.id ?? null;
  }

  public get worldGraph(): ParsedWorldGraph | null {
    return this.graph;
  }

  public get colliders(): readonly ColliderNode[] {
    return this.graph?.colliders ?? [];
  }

  public get configuredRetentionDepth(): number {
    return this.retentionDepth;
  }

  public get isDebugHelpersVisible(): boolean {
    return this.debugHelpersVisible;
  }

  public getStats(): PortalCullerStats {
    return {
      activeSectorId: this.activeSectorId,
      visibleSectors: this._visibleSectors,
      hiddenSectors: this._hiddenSectors,
      totalSectors: this.sectorList.length,
      evaluatedPortals: this._evaluatedPortals,
      lastTraversalMs: this._lastTraversalMs,
    };
  }

  /**
   * Parse une scène Blender/glTF et charge le graphe spatial résultant.
   */
  public loadFromScene(
    root: THREE.Object3D,
    options?: BlenderSceneParserOptions,
  ): ParsedWorldGraph {
    const parsed = parseBlenderScene(root, options);
    this.setGraph(parsed);
    return parsed;
  }

  /**
   * Injecte un graphe spatial déjà parsé et pré-construit les index plats pour le BFS.
   */
  public setGraph(graph: ParsedWorldGraph): void {
    this.disposeDebugHelpers();
    this.graph = graph;

    this.sectorList = Array.from(graph.sectors.values());
    this.sectorIdToIndex.clear();
    this.portalById.clear();

    for (let i = 0; i < this.sectorList.length; i++) {
      const sector = this.sectorList[i];
      if (sector) {
        this.sectorIdToIndex.set(sector.id, i);
      }
    }

    for (let i = 0; i < graph.portals.length; i++) {
      const portal = graph.portals[i];
      if (portal) {
        this.portalById.set(portal.id, portal);
      }
    }

    // Pré-calcul de la liste d'adjacence pour accélérer la localisation caméra.
    this.neighborIndices = this.sectorList.map((sector, sectorIdx) => {
      const neighbors: number[] = [];
      for (let p = 0; p < sector.portals.length; p++) {
        const edge = sector.portals[p];
        if (!edge) continue;
        const otherId =
          edge.fromSectorId === sector.id ? edge.toSectorId : edge.fromSectorId;
        const otherIdx = this.sectorIdToIndex.get(otherId);
        if (
          otherIdx !== undefined &&
          otherIdx !== sectorIdx &&
          !neighbors.includes(otherIdx)
        ) {
          neighbors.push(otherIdx);
        }
      }
      return neighbors;
    });

    const count = this.sectorList.length;
    this.visibleFlags = new Uint8Array(count);
    this.previousVisibleFlags = new Uint8Array(count);
    this.hasAppliedInitialVisibility = false;
    this.activeSectorIndex = -1;
    this.dirty = true;
    this.lastCameraPos.set(NaN, NaN, NaN);

    if (this.debugHelpersVisible && this.ctx) {
      this.ensureDebugHelpers();
    }
  }

  /**
   * Ouvre ou ferme dynamiquement un portail (`PRT_...`) et invalide le cache BFS.
   */
  public setPortalOpen(portalId: string, isOpen: boolean): boolean {
    const portal = this.portalById.get(portalId);
    if (!portal) return false;
    if (portal.isOpen === isOpen) return true;

    portal.isOpen = isOpen;
    this.dirty = true;

    for (let i = 0; i < this.portalHelpers.length; i++) {
      const helper = this.portalHelpers[i];
      if (helper && helper.portal === portal) {
        helper.material.color.setHex(isOpen ? PORTAL_COLOR_OPEN : PORTAL_COLOR_CLOSED);
      }
    }

    return true;
  }

  /**
   * Bascule l'état d'ouverture d'un portail et retourne son nouvel état.
   */
  public togglePortal(portalId: string): boolean | undefined {
    const portal = this.portalById.get(portalId);
    if (!portal) return undefined;
    const next = !portal.isOpen;
    this.setPortalOpen(portalId, next);
    return next;
  }

  public isPortalOpen(portalId: string): boolean {
    return this.portalById.get(portalId)?.isOpen ?? false;
  }

  public setEnabled(enabled: boolean): void {
    if (this.enabled === enabled) return;
    this.enabled = enabled;
    if (!enabled) {
      for (let i = 0; i < this.sectorList.length; i++) {
        const sector = this.sectorList[i];
        if (sector) sector.root.visible = true;
        this.previousVisibleFlags[i] = 1;
      }
      this._visibleSectors = this.sectorList.length;
      this._hiddenSectors = 0;
    } else {
      this.dirty = true;
    }
  }

  public setDebugHelpersVisible(visible: boolean): void {
    this.debugHelpersVisible = visible;
    if (visible) {
      this.ensureDebugHelpers();
    }
    if (this.debugGroup) {
      this.debugGroup.visible = visible;
    }
  }

  public forceUpdate(): void {
    this.dirty = true;
  }

  public onInit(ctx: StageEngineContext): void {
    this.ctx = ctx;
    this.events = ctx.events;
    ctx.registerService(PORTAL_CULLER_TOKEN, this);
    if (this.debugHelpersVisible && this.graph) {
      this.ensureDebugHelpers();
    }
  }

  public onUpdate(_dt: number, _alpha: number, ctx: StageEngineContext): void {
    if (!this.enabled || this.sectorList.length === 0) return;
    this.evaluate(ctx.camera, false);
  }

  public onDispose(): void {
    this.disposeDebugHelpers();
    this.ctx = null;
    this.events = null;
  }

  /**
   * Exécute la localisation caméra et la traversée BFS pour une caméra donnée.
   * Peut être appelée directement hors boucle (tests unitaires / benchmarks).
   */
  public evaluate(
    camera: THREE.PerspectiveCamera,
    force = true,
    eventsOverride?: ITypedEventBus,
  ): PortalCullerStats {
    if (this.sectorList.length === 0) {
      return this.getStats();
    }

    camera.updateMatrixWorld();
    camera.matrixWorldInverse.copy(camera.matrixWorld).invert();
    camera.getWorldPosition(this.cameraWorldPos);
    camera.getWorldQuaternion(this.cameraWorldQuat);

    if (!force && !this.dirty && !this.hasCameraMovedBeyondThreshold()) {
      return this.getStats();
    }

    const t0 = nowMs();

    this.lastCameraPos.copy(this.cameraWorldPos);
    this.lastCameraQuat.copy(this.cameraWorldQuat);
    this.dirty = false;

    const prevSectorIndex = this.activeSectorIndex;
    const currentSectorIndex = this.locateCameraSector(this.cameraWorldPos);
    this.activeSectorIndex = currentSectorIndex;

    if (currentSectorIndex !== prevSectorIndex && currentSectorIndex >= 0) {
      const previousId =
        prevSectorIndex >= 0 ? (this.sectorList[prevSectorIndex]?.id ?? null) : null;
      const currentId = this.sectorList[currentSectorIndex]!.id;
      const bus = eventsOverride ?? this.events;
      bus?.emit('sector:changed', {
        previous: previousId,
        current: currentId,
      });
    }

    this.visibleFlags.fill(0);
    this._evaluatedPortals = 0;

    if (currentSectorIndex < 0) {
      // Caméra hors de tous les secteurs (ex. Noclip extérieur) : tout reste visible.
      this.visibleFlags.fill(1);
    } else {
      this.runBfsTraversal(camera, currentSectorIndex);
    }

    let visibleCount = 0;
    const count = this.sectorList.length;
    for (let i = 0; i < count; i++) {
      const nextVis = this.visibleFlags[i] === 1;
      if (nextVis) visibleCount++;

      if (
        !this.hasAppliedInitialVisibility ||
        this.visibleFlags[i] !== this.previousVisibleFlags[i]
      ) {
        const sector = this.sectorList[i];
        if (sector) {
          sector.root.visible = nextVis;
        }
        this.previousVisibleFlags[i] = nextVis ? 1 : 0;
      }
    }
    this.hasAppliedInitialVisibility = true;

    this._visibleSectors = visibleCount;
    this._hiddenSectors = count - visibleCount;
    this._lastTraversalMs = nowMs() - t0;

    return this.getStats();
  }

  private hasCameraMovedBeyondThreshold(): boolean {
    if (Number.isNaN(this.lastCameraPos.x)) return true;
    if (
      this.cameraWorldPos.distanceToSquared(this.lastCameraPos) >=
      this.positionThresholdSq
    ) {
      return true;
    }
    const dot = Math.abs(this.cameraWorldQuat.dot(this.lastCameraQuat));
    return dot < this.rotationDotThreshold;
  }

  /**
   * Localisation rapide de la caméra :
   * 1. Volumes `VOL_` du secteur actif précédent
   * 2. Volumes `VOL_` des voisins directs via portails
   * 3. Balayage global de tous les `VOL_` (résolution des chevauchements par `priority`)
   * 4. Fallback sur les bounding boxes `SEC_` (précédent -> voisins -> global)
   */
  private locateCameraSector(pos: THREE.Vector3): number {
    // 1. Test rapide dans le secteur précédent + voisins directs (si un seul candidat ou priorité max).
    if (this.activeSectorIndex >= 0) {
      let bestIdx = -1;
      let bestPriority = -Infinity;

      const prevSector = this.sectorList[this.activeSectorIndex];
      if (prevSector) {
        const prio = this.matchSectorVolumes(prevSector, pos);
        if (prio !== null) {
          bestIdx = this.activeSectorIndex;
          bestPriority = prio;
        }
      }

      const neighbors = this.neighborIndices[this.activeSectorIndex];
      if (neighbors) {
        for (let i = 0; i < neighbors.length; i++) {
          const nIdx = neighbors[i]!;
          const nSector = this.sectorList[nIdx];
          if (!nSector) continue;
          const prio = this.matchSectorVolumes(nSector, pos);
          if (prio !== null && prio > bestPriority) {
            bestIdx = nIdx;
            bestPriority = prio;
          }
        }
      }

      if (bestIdx >= 0) return bestIdx;
    }

    // 2. Balayage global de tous les volumes `VOL_`.
    if (this.graph && this.graph.volumes.length > 0) {
      let bestIdx = -1;
      let bestPriority = -Infinity;
      const vols = this.graph.volumes;
      for (let i = 0; i < vols.length; i++) {
        const vol = vols[i];
        if (!vol) continue;
        if (vol.bounds.containsPoint(pos) && vol.priority > bestPriority) {
          const idx = this.sectorIdToIndex.get(vol.sectorId);
          if (idx !== undefined) {
            bestIdx = idx;
            bestPriority = vol.priority;
          }
        }
      }
      if (bestIdx >= 0) return bestIdx;
    }

    // 3. Fallback sur les bounding boxes `SEC_` (précédent -> voisins -> global).
    if (this.activeSectorIndex >= 0) {
      const prevSector = this.sectorList[this.activeSectorIndex];
      if (prevSector && prevSector.bounds.containsPoint(pos)) {
        return this.activeSectorIndex;
      }
      const neighbors = this.neighborIndices[this.activeSectorIndex];
      if (neighbors) {
        for (let i = 0; i < neighbors.length; i++) {
          const nIdx = neighbors[i]!;
          const nSector = this.sectorList[nIdx];
          if (nSector && nSector.bounds.containsPoint(pos)) {
            return nIdx;
          }
        }
      }
    }

    for (let i = 0; i < this.sectorList.length; i++) {
      const sector = this.sectorList[i];
      if (sector && sector.bounds.containsPoint(pos)) {
        return i;
      }
    }

    return -1;
  }

  private matchSectorVolumes(sector: SectorNode, pos: THREE.Vector3): number | null {
    let bestPriority: number | null = null;
    for (let i = 0; i < sector.volumes.length; i++) {
      const vol = sector.volumes[i];
      if (!vol) continue;
      if (vol.bounds.containsPoint(pos)) {
        if (bestPriority === null || vol.priority > bestPriority) {
          bestPriority = vol.priority;
        }
      }
    }
    return bestPriority;
  }

  /**
   * Traversée BFS déterministe sans aucune allocation sur le tas.
   */
  private runBfsTraversal(
    camera: THREE.PerspectiveCamera,
    startSectorIndex: number,
  ): void {
    let head = 0;
    let tail = 0;

    const rootEntry = this.acquireBfsEntry(tail++);
    rootEntry.sectorIndex = startSectorIndex;
    rootEntry.depth = 0;
    rootEntry.parentEntryIndex = -1;
    rootEntry.minX = -1;
    rootEntry.maxX = 1;
    rootEntry.minY = -1;
    rootEntry.maxY = 1;

    this.visibleFlags[startSectorIndex] = 1;

    const nearPlaneZ = -camera.near;
    const viewMatrix = camera.matrixWorldInverse;
    const projMatrix = camera.projectionMatrix;

    while (head < tail) {
      const entryIndex = head++;
      const entry = this.bfsPool[entryIndex]!;
      const sector = this.sectorList[entry.sectorIndex];
      if (!sector) continue;

      if (entry.depth >= this.maxDepth) continue;

      const portals = sector.portals;
      for (let p = 0; p < portals.length; p++) {
        const portal = portals[p];
        if (!portal || !portal.isOpen) continue;

        // Pour un portail unidirectionnel, seule la traversée from -> to face caméra est autorisée.
        if (!portal.twoSided) {
          if (portal.fromSectorId !== sector.id) continue;
          this.tempVec.subVectors(this.cameraWorldPos, portal.center);
          if (this.tempVec.dot(portal.normal) <= 0) continue;
        }

        const targetSectorId =
          portal.fromSectorId === sector.id ? portal.toSectorId : portal.fromSectorId;
        const targetSectorIndex = this.sectorIdToIndex.get(targetSectorId);
        if (targetSectorIndex === undefined) continue;

        // Prévention de cycle sur le chemin courant (O(depth), 0 allocation).
        if (this.isSectorOnCurrentPath(entryIndex, targetSectorIndex)) {
          continue;
        }

        this._evaluatedPortals++;

        // Transformation des 4 sommets du portail en espace caméra (view space).
        let inFrontCount = 0;
        for (let v = 0; v < 4; v++) {
          const viewV = this.viewVertices[v]!;
          viewV.copy(portal.vertices[v]!).applyMatrix4(viewMatrix);
          if (viewV.z < nearPlaneZ) {
            inFrontCount++;
          }
        }

        // Portail entièrement derrière le plan near -> rejet immédiat.
        if (inFrontCount === 0) continue;

        // Clipping Sutherland-Hodgman contre le plan z = -near si le portail chevauche le near.
        let clippedCount = 0;
        if (inFrontCount === 4) {
          for (let v = 0; v < 4; v++) {
            this.clippedVertices[v]!.copy(this.viewVertices[v]!);
          }
          clippedCount = 4;
        } else {
          for (let v = 0; v < 4; v++) {
            const a = this.viewVertices[v]!;
            const b = this.viewVertices[(v + 1) & 3]!;
            const aInside = a.z < nearPlaneZ;
            const bInside = b.z < nearPlaneZ;

            if (aInside) {
              this.clippedVertices[clippedCount++]!.copy(a);
            }
            if (aInside !== bInside) {
              const denom = b.z - a.z;
              const t = Math.abs(denom) > 1e-8 ? (nearPlaneZ - a.z) / denom : 0;
              this.clippedVertices[clippedCount++]!.lerpVectors(a, b, t);
            }
          }
        }

        if (clippedCount < 3) continue;

        // Projection en NDC et calcul de l'AABB 2D du portail.
        let pMinX = Infinity;
        let pMaxX = -Infinity;
        let pMinY = Infinity;
        let pMaxY = -Infinity;

        for (let c = 0; c < clippedCount; c++) {
          this.ndcPoint.copy(this.clippedVertices[c]!).applyMatrix4(projMatrix);
          if (this.ndcPoint.x < pMinX) pMinX = this.ndcPoint.x;
          if (this.ndcPoint.x > pMaxX) pMaxX = this.ndcPoint.x;
          if (this.ndcPoint.y < pMinY) pMinY = this.ndcPoint.y;
          if (this.ndcPoint.y > pMaxY) pMaxY = this.ndcPoint.y;
        }

        // Intersection avec la fenêtre NDC parente.
        const interMinX = Math.max(entry.minX, Math.max(-1, pMinX));
        const interMaxX = Math.min(entry.maxX, Math.min(1, pMaxX));
        const interMinY = Math.max(entry.minY, Math.max(-1, pMinY));
        const interMaxY = Math.min(entry.maxY, Math.min(1, pMaxY));

        if (
          interMinX >= interMaxX - NDC_EPSILON ||
          interMinY >= interMaxY - NDC_EPSILON
        ) {
          continue;
        }

        this.visibleFlags[targetSectorIndex] = 1;

        const nextEntry = this.acquireBfsEntry(tail++);
        nextEntry.sectorIndex = targetSectorIndex;
        nextEntry.depth = entry.depth + 1;
        nextEntry.parentEntryIndex = entryIndex;
        nextEntry.minX = interMinX;
        nextEntry.maxX = interMaxX;
        nextEntry.minY = interMinY;
        nextEntry.maxY = interMaxY;
      }
    }
  }

  private isSectorOnCurrentPath(entryIndex: number, targetSectorIndex: number): boolean {
    let cursor = entryIndex;
    while (cursor !== -1) {
      const node = this.bfsPool[cursor];
      if (!node) break;
      if (node.sectorIndex === targetSectorIndex) return true;
      cursor = node.parentEntryIndex;
    }
    return false;
  }

  private acquireBfsEntry(index: number): BfsQueueEntry {
    while (this.bfsPool.length <= index) {
      this.bfsPool.push({
        sectorIndex: -1,
        depth: 0,
        parentEntryIndex: -1,
        minX: -1,
        maxX: 1,
        minY: -1,
        maxY: 1,
      });
    }
    return this.bfsPool[index]!;
  }

  private ensureDebugHelpers(): void {
    if (this.debugGroup || !this.graph || !this.ctx) return;

    const group = new THREE.Group();
    group.name = 'PortalCullerDebugHelpers';
    group.visible = this.debugHelpersVisible;

    for (let i = 0; i < this.graph.portals.length; i++) {
      const portal = this.graph.portals[i];
      if (!portal) continue;

      const positions = new Float32Array([
        portal.vertices[0].x,
        portal.vertices[0].y,
        portal.vertices[0].z,
        portal.vertices[1].x,
        portal.vertices[1].y,
        portal.vertices[1].z,
        portal.vertices[2].x,
        portal.vertices[2].y,
        portal.vertices[2].z,
        portal.vertices[3].x,
        portal.vertices[3].y,
        portal.vertices[3].z,
      ]);

      const geom = new THREE.BufferGeometry();
      geom.setAttribute('position', new THREE.BufferAttribute(positions, 3));

      const mat = new THREE.LineBasicMaterial({
        color: portal.isOpen ? PORTAL_COLOR_OPEN : PORTAL_COLOR_CLOSED,
        depthTest: false,
        transparent: true,
        opacity: 0.9,
      });

      const loop = new THREE.LineLoop(geom, mat);
      loop.name = `Debug_${portal.id}`;
      loop.renderOrder = 999;
      group.add(loop);

      this.portalHelpers.push({ portal, material: mat });
    }

    for (let i = 0; i < this.graph.volumes.length; i++) {
      const vol = this.graph.volumes[i];
      if (!vol || vol.bounds.isEmpty()) continue;
      const boxHelper = new THREE.Box3Helper(vol.bounds, VOLUME_COLOR);
      boxHelper.name = `Debug_${vol.id}`;
      group.add(boxHelper);
    }

    this.debugGroup = group;
    this.ctx.scene.add(group);
  }

  private disposeDebugHelpers(): void {
    if (!this.debugGroup) return;

    this.debugGroup.parent?.remove(this.debugGroup);
    this.debugGroup.traverse((child) => {
      const meshLike = child as {
        geometry?: THREE.BufferGeometry;
        material?: THREE.Material | THREE.Material[];
      };
      meshLike.geometry?.dispose();
      if (Array.isArray(meshLike.material)) {
        for (let i = 0; i < meshLike.material.length; i++) {
          meshLike.material[i]?.dispose();
        }
      } else {
        meshLike.material?.dispose();
      }
    });

    this.debugGroup = null;
    this.portalHelpers = [];
  }
}
