import * as THREE from 'three';
import {
  createServiceToken,
  type IStageModule,
  type StageEngineContext,
} from '../core/types';
import type {
  DistanceCullerOptions,
  DistanceCullerStats,
  ParsedWorldGraph,
} from './types';

export const DISTANCE_CULLER_TOKEN = createServiceToken<DistanceCuller>(
  'stagecore:distance-culler',
);

interface TrackedPropEntry {
  readonly object: THREE.Object3D;
  /** Racine du secteur parent (`SEC_`), ou `null` pour un prop hors secteur. */
  readonly sectorRoot: THREE.Object3D | null;
  /** Position monde pré-calculée (évite tout calcul de matrice par frame). */
  readonly worldPosition: THREE.Vector3;
  /** Distance seuil de base (mètres). */
  readonly baseCullDistance: number;
  /** Dernier état de visibilité appliqué (mise à jour différentielle). */
  lastVisible: boolean;
}

function readCullDistance(
  obj: THREE.Object3D,
  defaultDistance: number,
): number | null {
  const ud = obj.userData as Record<string, unknown> | undefined;
  const raw = ud?.['cullDistance'];
  if (typeof raw === 'number' && Number.isFinite(raw) && raw > 0) {
    return raw;
  }
  const nested = ud?.['extras'];
  if (typeof nested === 'object' && nested !== null) {
    const extraDist = (nested as Record<string, unknown>)['cullDistance'];
    if (typeof extraDist === 'number' && Number.isFinite(extraDist) && extraDist > 0) {
      return extraDist;
    }
  }
  if (obj.name.startsWith('PROP_')) {
    return defaultDistance;
  }
  return null;
}

/**
 * Module CPU de culling par distance pour les petits props décoratifs (`PROP_` ou `userData.cullDistance`).
 *
 * - Coopère avec `PortalCuller` : ignore les props des secteurs déjà masqués (`sectorRoot.visible === false`).
 * - Zéro allocation par frame (`distanceToSquared()` + vecteurs pré-alloués).
 * - Cadence configurable (`updateIntervalFrames` + `positionThreshold`).
 */
export class DistanceCuller implements IStageModule {
  public readonly id = 'stagecore:distance-culler';
  public readonly priority: number;

  private readonly defaultCullDistance: number;
  private readonly updateIntervalFrames: number;
  private readonly positionThresholdSq: number;

  private distanceScale: number;
  private enabled = true;
  private dirty = true;
  private frameCounter = 0;

  private readonly entries: TrackedPropEntry[] = [];
  private readonly registeredObjects = new Set<THREE.Object3D>();

  // Statistiques de la dernière passe.
  private _evaluatedProps = 0;
  private _propsVisible = 0;
  private _propsCulled = 0;
  private _propsSkippedBySector = 0;

  // Vecteurs pré-alloués hors boucle (0 allocation GC par frame).
  private readonly cameraWorldPos = new THREE.Vector3();
  private readonly lastCameraPos = new THREE.Vector3(NaN, NaN, NaN);

  public constructor(options: DistanceCullerOptions = {}) {
    this.defaultCullDistance = Math.max(0.5, options.defaultCullDistance ?? 25);
    this.updateIntervalFrames = Math.max(1, Math.floor(options.updateIntervalFrames ?? 2));
    const posThreshold = Math.max(0, options.positionThreshold ?? 0.05);
    this.positionThresholdSq = posThreshold * posThreshold;
    this.distanceScale = Math.max(0.1, options.distanceScale ?? 1.0);
    this.priority = options.priority ?? 45;
  }

  public getStats(): DistanceCullerStats {
    return {
      totalProps: this.entries.length,
      evaluatedProps: this._evaluatedProps,
      propsVisible: this._propsVisible,
      propsCulled: this._propsCulled,
      propsSkippedBySector: this._propsSkippedBySector,
      distanceScale: this.distanceScale,
    };
  }

  /**
   * Enregistre automatiquement tous les props (`PROP_` ou `userData.cullDistance`)
   * présents dans les secteurs d'un `ParsedWorldGraph`.
   */
  public loadFromGraph(graph: ParsedWorldGraph): number {
    this.clear();
    let added = 0;

    for (const sector of graph.sectors.values()) {
      sector.root.updateMatrixWorld(true);
      sector.root.traverse((node) => {
        if (node === sector.root) return;
        const dist = readCullDistance(node, this.defaultCullDistance);
        if (dist !== null) {
          if (this.registerProp(node, dist, sector.root)) {
            added++;
          }
        }
      });
    }

    this.dirty = true;
    return added;
  }

  /**
   * Enregistre un objet individuel à masquer au-delà de `cullDistance`.
   */
  public registerProp(
    object: THREE.Object3D,
    cullDistance?: number,
    sectorRoot: THREE.Object3D | null = null,
  ): boolean {
    if (this.registeredObjects.has(object)) return false;

    const resolvedDist = cullDistance ?? readCullDistance(object, this.defaultCullDistance) ?? this.defaultCullDistance;
    object.updateWorldMatrix(true, false);
    const worldPosition = new THREE.Vector3();
    object.getWorldPosition(worldPosition);

    this.registeredObjects.add(object);
    this.entries.push({
      object,
      sectorRoot,
      worldPosition,
      baseCullDistance: Math.max(0.1, resolvedDist),
      lastVisible: object.visible,
    });
    this.dirty = true;
    return true;
  }

  public clear(): void {
    this.entries.length = 0;
    this.registeredObjects.clear();
    this._evaluatedProps = 0;
    this._propsVisible = 0;
    this._propsCulled = 0;
    this._propsSkippedBySector = 0;
    this.lastCameraPos.set(NaN, NaN, NaN);
    this.dirty = true;
  }

  /**
   * Permet de resserrer ou relâcher dynamiquement les distances de culling
   * (utile pour l'adaptation matérielle GPU Vertex-bound).
   */
  public setDistanceScale(scale: number): void {
    const clamped = Math.max(0.1, scale);
    if (clamped === this.distanceScale) return;
    this.distanceScale = clamped;
    this.dirty = true;
  }

  public setEnabled(enabled: boolean): void {
    if (this.enabled === enabled) return;
    this.enabled = enabled;
    if (!enabled) {
      for (let i = 0; i < this.entries.length; i++) {
        const entry = this.entries[i]!;
        entry.object.visible = true;
        entry.lastVisible = true;
      }
      this._propsVisible = this.entries.length;
      this._propsCulled = 0;
      this._evaluatedProps = 0;
      this._propsSkippedBySector = 0;
    } else {
      this.dirty = true;
    }
  }

  public forceUpdate(): void {
    this.dirty = true;
  }

  public onInit(ctx: StageEngineContext): void {
    ctx.registerService(DISTANCE_CULLER_TOKEN, this);
  }

  public onUpdate(_dt: number, _alpha: number, ctx: StageEngineContext): void {
    if (!this.enabled || this.entries.length === 0) return;

    this.frameCounter++;
    if (!this.dirty && this.frameCounter % this.updateIntervalFrames !== 0) {
      return;
    }

    this.evaluate(ctx.camera, false);
  }

  public onDispose(): void {
    this.clear();
  }

  /**
   * Évalue la distance caméra pour tous les props appartenant à un secteur visible.
   * Peut être appelée directement hors boucle (tests unitaires / benchmarks).
   */
  public evaluate(
    camera: THREE.Camera,
    force = true,
  ): DistanceCullerStats {
    if (this.entries.length === 0) {
      return this.getStats();
    }

    camera.updateMatrixWorld();
    camera.getWorldPosition(this.cameraWorldPos);

    if (
      !force &&
      !this.dirty &&
      !Number.isNaN(this.lastCameraPos.x) &&
      this.cameraWorldPos.distanceToSquared(this.lastCameraPos) <
        this.positionThresholdSq
    ) {
      return this.getStats();
    }

    this.lastCameraPos.copy(this.cameraWorldPos);
    this.dirty = false;

    const scaleSq = this.distanceScale * this.distanceScale;
    let evaluated = 0;
    let visible = 0;
    let culled = 0;
    let skipped = 0;

    for (let i = 0; i < this.entries.length; i++) {
      const entry = this.entries[i]!;

      // Coopération avec PortalCuller : ne pas évaluer les props dans un secteur déjà masqué.
      if (entry.sectorRoot !== null && !entry.sectorRoot.visible) {
        skipped++;
        continue;
      }

      evaluated++;
      const maxDistSq = entry.baseCullDistance * entry.baseCullDistance * scaleSq;
      const distSq = this.cameraWorldPos.distanceToSquared(entry.worldPosition);
      const shouldBeVisible = distSq <= maxDistSq;

      if (shouldBeVisible !== entry.lastVisible || entry.object.visible !== shouldBeVisible) {
        entry.object.visible = shouldBeVisible;
        entry.lastVisible = shouldBeVisible;
      }

      if (shouldBeVisible) {
        visible++;
      } else {
        culled++;
      }
    }

    this._evaluatedProps = evaluated;
    this._propsVisible = visible;
    this._propsCulled = culled;
    this._propsSkippedBySector = skipped;

    return this.getStats();
  }
}
