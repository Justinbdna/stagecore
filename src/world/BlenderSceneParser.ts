import * as THREE from 'three';
import type {
  BlenderSceneParserOptions,
  ColliderNode,
  ParsedWorldGraph,
  PortalEdge,
  SectorNode,
  SectorVolume,
} from './types';

const VERTEX_DEDUP_EPS_SQ = 1e-6;

function readExtra(
  obj: THREE.Object3D,
  key: string,
): unknown {
  const ud = obj.userData as Record<string, unknown> | undefined;
  if (!ud) return undefined;
  if (key in ud) return ud[key];
  const nested = ud['extras'];
  if (typeof nested === 'object' && nested !== null && key in nested) {
    return (nested as Record<string, unknown>)[key];
  }
  return undefined;
}

function readStringExtra(obj: THREE.Object3D, key: string): string | undefined {
  const val = readExtra(obj, key);
  return typeof val === 'string' && val.length > 0 ? val : undefined;
}

function readNumberExtra(obj: THREE.Object3D, key: string): number | undefined {
  const val = readExtra(obj, key);
  return typeof val === 'number' && Number.isFinite(val) ? val : undefined;
}

function readBooleanExtra(obj: THREE.Object3D, key: string): boolean | undefined {
  const val = readExtra(obj, key);
  return typeof val === 'boolean' ? val : undefined;
}

function stripBlenderNumericSuffix(name: string): string {
  return name.replace(/\.\d+$/, '');
}

function resolveZoneId(
  rawSuffix: string,
  knownSectorIds: ReadonlySet<string>,
): string {
  if (knownSectorIds.has(rawSuffix)) return rawSuffix;

  const withoutDot = stripBlenderNumericSuffix(rawSuffix);
  if (knownSectorIds.has(withoutDot)) return withoutDot;

  const doubleUnderscoreIdx = withoutDot.indexOf('__');
  if (doubleUnderscoreIdx > 0) {
    const base = withoutDot.slice(0, doubleUnderscoreIdx);
    if (knownSectorIds.has(base)) return base;
  }

  return withoutDot;
}

function parsePortalName(
  name: string,
  knownSectorIds: ReadonlySet<string>,
): { fromSectorId: string; toSectorId: string } | null {
  if (!name.startsWith('PRT_')) return null;
  const body = name.slice(4);
  const parts = body.split('__');
  if (parts.length < 2) return null;

  const rawA = parts[0];
  const rawB = parts[1];
  if (!rawA || !rawB) return null;

  return {
    fromSectorId: resolveZoneId(rawA, knownSectorIds),
    toSectorId: resolveZoneId(rawB, knownSectorIds),
  };
}

function isMeshObject(obj: THREE.Object3D): obj is THREE.Mesh {
  return (obj as { isMesh?: boolean }).isMesh === true;
}

function computeQuadFromMesh(
  mesh: THREE.Mesh,
): {
  vertices: [THREE.Vector3, THREE.Vector3, THREE.Vector3, THREE.Vector3];
  center: THREE.Vector3;
  normal: THREE.Vector3;
} | null {
  const posAttr = mesh.geometry?.getAttribute('position');
  if (!posAttr || posAttr.count < 3) return null;

  const unique: THREE.Vector3[] = [];
  const temp = new THREE.Vector3();

  for (let i = 0; i < posAttr.count; i++) {
    temp.fromBufferAttribute(posAttr, i).applyMatrix4(mesh.matrixWorld);
    let duplicate = false;
    for (let j = 0; j < unique.length; j++) {
      const existing = unique[j];
      if (existing && existing.distanceToSquared(temp) < VERTEX_DEDUP_EPS_SQ) {
        duplicate = true;
        break;
      }
    }
    if (!duplicate) {
      unique.push(temp.clone());
    }
  }

  if (unique.length < 4) return null;

  // On conserve les 4 premiers sommets uniques (un quad planaire en a exactement 4).
  const quad = unique.slice(0, 4);
  const center = new THREE.Vector3();
  for (let i = 0; i < 4; i++) {
    center.add(quad[i]!);
  }
  center.multiplyScalar(0.25);

  // Calcul de la normale du plan à partir du premier triangle non dégénéré.
  const e1 = new THREE.Vector3();
  const e2 = new THREE.Vector3();
  const normal = new THREE.Vector3();

  const index = mesh.geometry.getIndex();
  if (index && index.count >= 3) {
    const a = new THREE.Vector3()
      .fromBufferAttribute(posAttr, index.getX(0))
      .applyMatrix4(mesh.matrixWorld);
    const b = new THREE.Vector3()
      .fromBufferAttribute(posAttr, index.getX(1))
      .applyMatrix4(mesh.matrixWorld);
    const c = new THREE.Vector3()
      .fromBufferAttribute(posAttr, index.getX(2))
      .applyMatrix4(mesh.matrixWorld);
    e1.subVectors(b, a);
    e2.subVectors(c, a);
    normal.crossVectors(e1, e2);
  } else {
    e1.subVectors(quad[1]!, quad[0]!);
    e2.subVectors(quad[2]!, quad[0]!);
    normal.crossVectors(e1, e2);
  }

  if (normal.lengthSq() < 1e-10) {
    normal.set(0, 0, 1).transformDirection(mesh.matrixWorld);
  } else {
    normal.normalize();
  }

  // Ordonnancement trigonométrique autour du centroïde dans le plan du quad.
  const refAxis = new THREE.Vector3().subVectors(quad[0]!, center);
  if (refAxis.lengthSq() < 1e-10) {
    refAxis.set(1, 0, 0);
  } else {
    refAxis.normalize();
  }
  const bitangent = new THREE.Vector3().crossVectors(normal, refAxis).normalize();

  const offset = new THREE.Vector3();
  const ordered = quad
    .map((v) => {
      offset.subVectors(v, center);
      const angle = Math.atan2(offset.dot(bitangent), offset.dot(refAxis));
      return { v, angle };
    })
    .sort((a, b) => a.angle - b.angle)
    .map((entry) => entry.v);

  return {
    vertices: [ordered[0]!, ordered[1]!, ordered[2]!, ordered[3]!],
    center,
    normal,
  };
}

function computeQuadFallbackFromBox(
  obj: THREE.Object3D,
): {
  vertices: [THREE.Vector3, THREE.Vector3, THREE.Vector3, THREE.Vector3];
  center: THREE.Vector3;
  normal: THREE.Vector3;
} {
  const box = new THREE.Box3().setFromObject(obj);
  const center = new THREE.Vector3();
  const size = new THREE.Vector3();

  if (box.isEmpty()) {
    obj.getWorldPosition(center);
    size.set(2, 2, 0);
  } else {
    box.getCenter(center);
    box.getSize(size);
  }

  const normal = new THREE.Vector3(0, 0, 1).transformDirection(obj.matrixWorld).normalize();
  const halfW = Math.max(size.x * 0.5, 0.5);
  const halfH = Math.max(size.y * 0.5, 0.5);

  const right = new THREE.Vector3(1, 0, 0).transformDirection(obj.matrixWorld).normalize();
  const up = new THREE.Vector3(0, 1, 0).transformDirection(obj.matrixWorld).normalize();

  const v0 = center.clone().addScaledVector(right, -halfW).addScaledVector(up, -halfH);
  const v1 = center.clone().addScaledVector(right, halfW).addScaledVector(up, -halfH);
  const v2 = center.clone().addScaledVector(right, halfW).addScaledVector(up, halfH);
  const v3 = center.clone().addScaledVector(right, -halfW).addScaledVector(up, halfH);

  return { vertices: [v0, v1, v2, v3], center, normal };
}

function countDescendantMeshes(root: THREE.Object3D): number {
  let count = 0;
  root.traverse((child) => {
    if (child !== root && isMeshObject(child)) {
      count++;
    }
  });
  return count;
}

/**
 * Parse une hiérarchie `THREE.Object3D` / scène glTF exportée depuis Blender
 * selon les conventions StageCore :
 * - `SEC_<ZoneId>` : conteneur visuel exclusif d'un secteur
 * - `PRT_<ZoneA>__<ZoneB>` : portail planaire (masqué dès le parsing)
 * - `COL_<ZoneId>` : maillage de collision statique (masqué dès le parsing)
 * - `VOL_<ZoneId>` : volume d'appartenance caméra (masqué dès le parsing)
 */
export function parseBlenderScene(
  root: THREE.Object3D,
  options: BlenderSceneParserOptions = {},
): ParsedWorldGraph {
  const devWarnings = options.devWarnings ?? true;
  const warnings: string[] = [];

  root.updateMatrixWorld(true);

  const sectors = new Map<string, SectorNode>();
  const portals: PortalEdge[] = [];
  const volumes: SectorVolume[] = [];
  const colliders: ColliderNode[] = [];

  const portalObjects: THREE.Object3D[] = [];
  const volumeObjects: THREE.Object3D[] = [];
  const colliderObjects: THREE.Object3D[] = [];
  let looseRootMeshes = 0;

  // Passe 1 : recenser tous les secteurs `SEC_` ainsi que les nœuds spéciaux.
  root.traverse((node) => {
    if (node === root) return;
    const name = node.name;

    if (name.startsWith('SEC_')) {
      const zoneId = name.slice(4).trim();
      if (!zoneId) return;

      if (sectors.has(zoneId)) {
        warnings.push(
          `[StageCore/World] Secteur dupliqué détecté : "SEC_${zoneId}". Seule la première occurrence est conservée.`,
        );
        return;
      }

      const bounds = new THREE.Box3().setFromObject(node);
      sectors.set(zoneId, {
        id: zoneId,
        root: node,
        bounds,
        chunkUrl: readStringExtra(node, 'chunkUrl'),
        ambientGain: readNumberExtra(node, 'ambientGain'),
        portals: [],
        volumes: [],
        colliders: [],
      });
      return;
    }

    if (name.startsWith('PRT_')) {
      portalObjects.push(node);
      return;
    }

    if (name.startsWith('VOL_')) {
      volumeObjects.push(node);
      return;
    }

    if (name.startsWith('COL_')) {
      colliderObjects.push(node);
      return;
    }

    if (node.parent === root && isMeshObject(node)) {
      looseRootMeshes++;
    }
  });

  const knownSectorIds = new Set<string>(sectors.keys());

  // Passe 2 : traiter les portails `PRT_<ZoneA>__<ZoneB>`.
  const usedPortalIds = new Set<string>();
  for (let i = 0; i < portalObjects.length; i++) {
    const obj = portalObjects[i];
    if (!obj) continue;

    // Les quads portails ne doivent jamais être rendus dans la passe normale.
    obj.visible = false;

    const parsed = parsePortalName(obj.name, knownSectorIds);
    if (!parsed) {
      warnings.push(
        `[StageCore/World] Nom de portail invalide "${obj.name}" (attendu : PRT_<ZoneA>__<ZoneB>).`,
      );
      continue;
    }

    const fromSector = sectors.get(parsed.fromSectorId);
    const toSector = sectors.get(parsed.toSectorId);
    if (!fromSector || !toSector) {
      warnings.push(
        `[StageCore/World] Portail "${obj.name}" référence un secteur inconnu (${parsed.fromSectorId} -> ${parsed.toSectorId}).`,
      );
      continue;
    }

    const quad = isMeshObject(obj)
      ? (computeQuadFromMesh(obj) ?? computeQuadFallbackFromBox(obj))
      : computeQuadFallbackFromBox(obj);

    let uniqueId = obj.name;
    let suffix = 1;
    while (usedPortalIds.has(uniqueId)) {
      uniqueId = `${obj.name}#${suffix++}`;
    }
    usedPortalIds.add(uniqueId);

    const twoSided = readBooleanExtra(obj, 'twoSided') ?? true;
    const isOpen = readBooleanExtra(obj, 'isOpen') ?? true;

    const edge: PortalEdge = {
      id: uniqueId,
      name: obj.name,
      fromSectorId: parsed.fromSectorId,
      toSectorId: parsed.toSectorId,
      object: obj,
      vertices: quad.vertices,
      center: quad.center,
      normal: quad.normal,
      twoSided,
      isOpen,
    };

    portals.push(edge);
    fromSector.portals.push(edge);
    if (twoSided && toSector !== fromSector) {
      toSector.portals.push(edge);
    }
  }

  // Passe 3 : traiter les volumes `VOL_<ZoneId>`.
  for (let i = 0; i < volumeObjects.length; i++) {
    const obj = volumeObjects[i];
    if (!obj) continue;

    obj.visible = false;

    const rawSuffix = obj.name.slice(4).trim();
    const sectorId = resolveZoneId(rawSuffix, knownSectorIds);
    const sector = sectors.get(sectorId);

    const bounds = new THREE.Box3().setFromObject(obj);
    const priority = readNumberExtra(obj, 'priority') ?? 0;

    const volume: SectorVolume = {
      id: obj.name,
      sectorId,
      object: obj,
      bounds,
      priority,
    };

    volumes.push(volume);
    if (sector) {
      sector.volumes.push(volume);
    } else {
      warnings.push(
        `[StageCore/World] Volume "${obj.name}" ne correspond à aucun secteur "SEC_${sectorId}".`,
      );
    }
  }

  // Passe 4 : traiter les maillages de collision `COL_<ZoneId>`.
  for (let i = 0; i < colliderObjects.length; i++) {
    const obj = colliderObjects[i];
    if (!obj) continue;

    // Maillage de collision strictement invisible dès le parsing.
    obj.visible = false;

    const rawSuffix = obj.name.slice(4).trim();
    const sectorId = resolveZoneId(rawSuffix, knownSectorIds);
    const sector = sectors.get(sectorId);

    const collider: ColliderNode = {
      id: obj.name,
      sectorId,
      object: obj,
      surfaceTag: readStringExtra(obj, 'surfaceTag'),
    };

    colliders.push(collider);
    if (sector) {
      sector.colliders.push(collider);
    }
  }

  // Garde-fous pipeline glTF (détection d'aplatissement / absence de SEC_).
  if (sectors.size === 0) {
    warnings.push(
      '[StageCore/World] Aucun secteur "SEC_<ZoneId>" détecté dans la scène. ' +
        'Vérifiez votre pipeline glTF : utilisez `gltf-transform optimize --flatten false --join false` et `gltfpack -ke`.',
    );
  } else {
    let emptySectors = 0;
    for (const sector of sectors.values()) {
      const childMeshCount = countDescendantMeshes(sector.root);
      if (childMeshCount === 0 && !isMeshObject(sector.root)) {
        emptySectors++;
      }
    }

    if (emptySectors === sectors.size && looseRootMeshes > 0) {
      warnings.push(
        '[StageCore/World] Tous les conteneurs "SEC_" sont vides tandis que des maillages sont à la racine. ' +
          'La hiérarchie glTF a probablement été aplatie : imposez `gltf-transform optimize --flatten false --join false` et `gltfpack -ke`.',
      );
    }
  }

  if (devWarnings && warnings.length > 0) {
    for (let i = 0; i < warnings.length; i++) {
      console.warn(warnings[i]);
    }
  }

  return {
    sectors,
    portals,
    volumes,
    colliders,
    warnings,
  };
}
