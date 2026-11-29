import type * as THREE from 'three';

/**
 * Rectangle 2D en coordonnées normalisées d'écran (NDC : [-1, 1] x [-1, 1]).
 */
export interface NdcRect {
  minX: number;
  maxX: number;
  minY: number;
  maxY: number;
}

/**
 * Volume d'appartenance caméra issu d'un objet Blender `VOL_<ZoneId>`.
 */
export interface SectorVolume {
  readonly id: string;
  readonly sectorId: string;
  readonly object: THREE.Object3D;
  readonly bounds: THREE.Box3;
  /** Priorité en cas de chevauchement de volumes (ex. sas de transition). */
  readonly priority: number;
}

/**
 * Maillage de collision statique issu d'un objet Blender `COL_<ZoneId>`.
 * Toujours masqué (`visible = false`) dès le parsing et exposé pour la physique v0.3.
 */
export interface ColliderNode {
  readonly id: string;
  readonly sectorId: string;
  readonly object: THREE.Object3D;
  readonly surfaceTag?: string;
}

/**
 * Portail planaire reliant deux secteurs (`PRT_<ZoneA>__<ZoneB>`).
 */
export interface PortalEdge {
  readonly id: string;
  readonly name: string;
  readonly fromSectorId: string;
  readonly toSectorId: string;
  readonly object: THREE.Object3D;
  /** Les 4 sommets monde du quad ordonnés le long du périmètre. */
  readonly vertices: readonly [
    THREE.Vector3,
    THREE.Vector3,
    THREE.Vector3,
    THREE.Vector3,
  ];
  /** Centre monde du portail. */
  readonly center: THREE.Vector3;
  /** Normale unitaire monde du quad. */
  readonly normal: THREE.Vector3;
  /** Si `true`, traversable dans les deux sens (`A <-> B`) sans backface culling. */
  readonly twoSided: boolean;
  /** État dynamique d'ouverture (ex. porte fermée / ouverte à chaud). */
  isOpen: boolean;
}

/**
 * Secteur spatial issu d'un conteneur Blender `SEC_<ZoneId>`.
 */
export interface SectorNode {
  readonly id: string;
  readonly root: THREE.Object3D;
  /** Boîte englobante monde calculée au parsing (fallback si aucun `VOL_` défini). */
  readonly bounds: THREE.Box3;
  readonly chunkUrl?: string;
  readonly ambientGain?: number;
  readonly portals: PortalEdge[];
  readonly volumes: SectorVolume[];
  readonly colliders: ColliderNode[];
}

/**
 * Graphe spatial complet produit par `BlenderSceneParser`.
 */
export interface ParsedWorldGraph {
  readonly sectors: ReadonlyMap<string, SectorNode>;
  readonly portals: readonly PortalEdge[];
  readonly volumes: readonly SectorVolume[];
  readonly colliders: readonly ColliderNode[];
  readonly warnings: readonly string[];
}

/**
 * Options du parseur de scène Blender/glTF.
 */
export interface BlenderSceneParserOptions {
  /** Émet des avertissements console en cas d'anomalie de pipeline glTF (défaut : `true`). */
  readonly devWarnings?: boolean;
}

/**
 * Configuration du module `PortalCuller`.
 */
export interface PortalCullerOptions {
  /** Profondeur maximale de traversée BFS en nombre de portails (défaut : `5`). */
  readonly maxDepth?: number;
  /** Déplacement caméra minimal (mètres) avant recalcul du BFS (défaut : `0.01`). */
  readonly positionThreshold?: number;
  /** Rotation caméra minimale (radians) avant recalcul du BFS (défaut : `0.002`). */
  readonly rotationThreshold?: number;
  /** Profondeur BFS de rétention mémoire des secteurs voisins (défaut : `2`). */
  readonly retentionDepth?: number;
  /** Affiche les helpers fil de fer `PRT_` / `VOL_` dès l'initialisation (défaut : `false`). */
  readonly enableDebugHelpers?: boolean;
  /** Priorité du module `IStageModule` (défaut : `40`, après caméra = 30). */
  readonly priority?: number;
}

/**
 * Statistiques temps réel de la dernière traversée BFS.
 */
export interface PortalCullerStats {
  readonly activeSectorId: string | null;
  readonly visibleSectors: number;
  readonly hiddenSectors: number;
  readonly totalSectors: number;
  readonly evaluatedPortals: number;
  readonly lastTraversalMs: number;
}

/**
 * Options de l'`InstancedBatcher` local par secteur.
 */
export interface InstancedBatcherOptions {
  /** Nombre minimal de meshes identiques dans un même secteur pour créer un `InstancedMesh` (défaut : `2`). */
  readonly minInstances?: number;
  /** Préfixe de scope pour le tracking `MemoryManager` (défaut : `'sector:'`). */
  readonly scopePrefix?: string;
}

/**
 * Statistiques produites par l'`InstancedBatcher`.
 */
export interface InstancedBatcherStats {
  readonly sectorsProcessed: number;
  readonly meshesBatched: number;
  readonly instancedMeshesCreated: number;
  readonly existingInstancedMeshes: number;
  readonly drawCallsSaved: number;
}

/**
 * Options du `DistanceCuller`.
 */
export interface DistanceCullerOptions {
  /** Distance maximale par défaut (en mètres) pour les objets `PROP_` sans `userData.cullDistance` (défaut : `25`). */
  readonly defaultCullDistance?: number;
  /** Intervalle en nombre de frames entre deux passes d'évaluation (défaut : `2`). */
  readonly updateIntervalFrames?: number;
  /** Déplacement caméra minimal (mètres) avant réévaluation hors intervalle forcé (défaut : `0.05`). */
  readonly positionThreshold?: number;
  /** Facteur multiplicateur global appliqué aux distances seuils (défaut : `1.0`). */
  readonly distanceScale?: number;
  /** Priorité du module `IStageModule` (défaut : `45`, juste après `PortalCuller` = 40). */
  readonly priority?: number;
}

/**
 * Statistiques temps réel du `DistanceCuller`.
 */
export interface DistanceCullerStats {
  readonly totalProps: number;
  readonly evaluatedProps: number;
  readonly propsVisible: number;
  readonly propsCulled: number;
  readonly propsSkippedBySector: number;
  readonly distanceScale: number;
}
