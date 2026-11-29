import type * as THREE from 'three';
import type {
  DisposableResource,
  IMemoryManager,
  ITypedEventBus,
  MemoryCounts,
  TrackableResource,
} from './types';

type ResourceKind = 'geometry' | 'material' | 'texture' | 'disposable';

interface OffscreenCanvasLike {
  width: number;
  height: number;
  getContext?: (...args: unknown[]) => unknown;
}

interface CloseableImageLike {
  close: () => void;
}

const DEFAULT_SCOPE = 'default';

const KNOWN_TEXTURE_SLOTS: readonly string[] = [
  'map',
  'alphaMap',
  'aoMap',
  'bumpMap',
  'clearcoatMap',
  'clearcoatNormalMap',
  'clearcoatRoughnessMap',
  'displacementMap',
  'emissiveMap',
  'envMap',
  'gradientMap',
  'iridescenceMap',
  'iridescenceThicknessMap',
  'lightMap',
  'matcap',
  'metalnessMap',
  'normalMap',
  'roughnessMap',
  'sheenColorMap',
  'sheenRoughnessMap',
  'specularColorMap',
  'specularIntensityMap',
  'specularMap',
  'thicknessMap',
  'transmissionMap',
  'anisotropyMap',
];

function isBufferGeometry(value: unknown): value is THREE.BufferGeometry {
  return (
    typeof value === 'object' &&
    value !== null &&
    (value as { isBufferGeometry?: boolean }).isBufferGeometry === true
  );
}

function isMaterial(value: unknown): value is THREE.Material {
  return (
    typeof value === 'object' &&
    value !== null &&
    (value as { isMaterial?: boolean }).isMaterial === true
  );
}

function isTexture(value: unknown): value is THREE.Texture {
  return (
    typeof value === 'object' &&
    value !== null &&
    (value as { isTexture?: boolean }).isTexture === true
  );
}

function isMeshLike(
  obj: THREE.Object3D,
): obj is THREE.Object3D & {
  geometry?: THREE.BufferGeometry;
  material?: THREE.Material | THREE.Material[];
} {
  return 'geometry' in obj || 'material' in obj;
}

function isCanvasLike(image: unknown): image is OffscreenCanvasLike {
  if (typeof image !== 'object' || image === null) return false;
  if (typeof HTMLCanvasElement !== 'undefined' && image instanceof HTMLCanvasElement) {
    return true;
  }
  const candidate = image as Partial<OffscreenCanvasLike>;
  return (
    typeof candidate.width === 'number' &&
    typeof candidate.height === 'number' &&
    typeof candidate.getContext === 'function'
  );
}

function isCloseableImage(image: unknown): image is CloseableImageLike {
  return (
    typeof image === 'object' &&
    image !== null &&
    typeof (image as Partial<CloseableImageLike>).close === 'function'
  );
}

function classifyResource(resource: TrackableResource): ResourceKind {
  if (isBufferGeometry(resource)) return 'geometry';
  if (isMaterial(resource)) return 'material';
  if (isTexture(resource)) return 'texture';
  return 'disposable';
}

/**
 * Registre centralisé scopé pour les ressources GPU / CPU.
 * Garantit l'appel systématique à `.dispose()` ainsi que la remise à zéro
 * explicite (`width = 0; height = 0`) des canvas 2D hors écran pour éviter
 * la rétention mémoire Jetsam sur Safari iOS.
 */
export class MemoryManager implements IMemoryManager {
  private readonly scopes = new Map<string, Set<TrackableResource>>();
  private readonly refCounts = new Map<TrackableResource, number>();
  private readonly kinds = new Map<TrackableResource, ResourceKind>();
  private readonly events?: ITypedEventBus;

  public constructor(events?: ITypedEventBus) {
    this.events = events;
  }

  public track<T extends TrackableResource>(
    resource: T,
    scope: string = DEFAULT_SCOPE,
  ): T {
    let bucket = this.scopes.get(scope);
    if (!bucket) {
      bucket = new Set<TrackableResource>();
      this.scopes.set(scope, bucket);
    }

    if (!bucket.has(resource)) {
      bucket.add(resource);
      this.refCounts.set(resource, (this.refCounts.get(resource) ?? 0) + 1);
      if (!this.kinds.has(resource)) {
        this.kinds.set(resource, classifyResource(resource));
      }
    }

    return resource;
  }

  public trackObject3D(
    root: THREE.Object3D,
    scope: string = DEFAULT_SCOPE,
  ): void {
    root.traverse((node) => {
      if (!isMeshLike(node)) return;

      if (node.geometry && isBufferGeometry(node.geometry)) {
        this.track(node.geometry, scope);
      }

      if (!node.material) return;
      const materials = Array.isArray(node.material)
        ? node.material
        : [node.material];

      for (let i = 0; i < materials.length; i++) {
        const mat = materials[i];
        if (!mat || !isMaterial(mat)) continue;
        this.track(mat, scope);
        this.trackMaterialTextures(mat, scope);
      }
    });
  }

  public releaseScope(scope: string): void {
    const bucket = this.scopes.get(scope);
    if (!bucket) return;

    this.scopes.delete(scope);

    let disposedGeometries = 0;
    let disposedTextures = 0;

    for (const resource of bucket) {
      const nextCount = (this.refCounts.get(resource) ?? 1) - 1;
      if (nextCount > 0) {
        this.refCounts.set(resource, nextCount);
        continue;
      }

      this.refCounts.delete(resource);
      const kind = this.kinds.get(resource) ?? classifyResource(resource);
      this.kinds.delete(resource);

      this.disposeResource(resource, kind);

      if (kind === 'geometry') {
        disposedGeometries++;
      } else if (kind === 'texture') {
        disposedTextures++;
      }
    }

    this.events?.emit('memory:purged', {
      geometries: disposedGeometries,
      textures: disposedTextures,
      scope,
    });
  }

  public disposeAll(): void {
    const scopeNames = Array.from(this.scopes.keys());
    for (let i = 0; i < scopeNames.length; i++) {
      const scopeName = scopeNames[i];
      if (scopeName !== undefined) {
        this.releaseScope(scopeName);
      }
    }
  }

  public hasScope(scope: string): boolean {
    return this.scopes.has(scope);
  }

  public getScopeNames(): string[] {
    return Array.from(this.scopes.keys());
  }

  public getCounts(): MemoryCounts {
    let geometries = 0;
    let materials = 0;
    let textures = 0;
    let disposables = 0;

    for (const kind of this.kinds.values()) {
      switch (kind) {
        case 'geometry':
          geometries++;
          break;
        case 'material':
          materials++;
          break;
        case 'texture':
          textures++;
          break;
        case 'disposable':
          disposables++;
          break;
      }
    }

    return {
      geometries,
      materials,
      textures,
      disposables,
      total: this.refCounts.size,
      scopes: this.scopes.size,
    };
  }

  private trackMaterialTextures(material: THREE.Material, scope: string): void {
    const record = material as unknown as Record<string, unknown>;

    for (let i = 0; i < KNOWN_TEXTURE_SLOTS.length; i++) {
      const slot = KNOWN_TEXTURE_SLOTS[i];
      if (slot === undefined) continue;
      const value = record[slot];
      if (isTexture(value)) {
        this.track(value, scope);
      }
    }

    // Attrape aussi les textures attachées dans des uniforms de ShaderMaterial.
    const uniforms = record['uniforms'];
    if (typeof uniforms === 'object' && uniforms !== null) {
      for (const entry of Object.values(uniforms as Record<string, unknown>)) {
        if (
          typeof entry === 'object' &&
          entry !== null &&
          isTexture((entry as { value?: unknown }).value)
        ) {
          this.track((entry as { value: THREE.Texture }).value, scope);
        }
      }
    }
  }

  private disposeResource(
    resource: TrackableResource,
    kind: ResourceKind,
  ): void {
    if (kind === 'texture' && isTexture(resource)) {
      this.releaseTextureImageSurface(resource);
    }

    (resource as DisposableResource).dispose();
  }

  /**
   * Garde-fou Safari iOS (Jetsam) : force la libération des surfaces 2D
   * hors écran (`width = 0; height = 0`) et ferme les `ImageBitmap` avant
   * la destruction de la texture WebGL.
   */
  private releaseTextureImageSurface(texture: THREE.Texture): void {
    const image = texture.image as unknown;
    if (isCanvasLike(image)) {
      image.width = 0;
      image.height = 0;
    } else if (isCloseableImage(image)) {
      image.close();
    }
  }
}
