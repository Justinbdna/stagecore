import * as THREE from 'three';
import { GLTFLoader, type GLTF } from 'three/examples/jsm/loaders/GLTFLoader.js';
import { DRACOLoader } from 'three/examples/jsm/loaders/DRACOLoader.js';
import {
  createServiceToken,
  type DisposableResource,
  type IMemoryManager,
} from './types';

export interface KTX2LoaderLike extends DisposableResource {
  setTranscoderPath?(path: string): this;
  setWorkerLimit?(limit: number): this;
  detectSupport(renderer: THREE.WebGLRenderer): this;
}

export interface PMREMGeneratorLike extends DisposableResource {
  compileEquirectangularShader(): void;
  fromEquirectangular(equirectangular: THREE.Texture): THREE.WebGLRenderTarget;
  fromScene(scene: THREE.Scene, sigma?: number): THREE.WebGLRenderTarget;
}

export interface AssetLoaderOptions {
  readonly memory: IMemoryManager;
  readonly renderer?: THREE.WebGLRenderer;
  readonly dracoDecoderPath?: string;
  readonly dracoWorkerLimit?: number;
  /** Active automatiquement `KTX2Loader` (`KHR_texture_basisu`) au premier chargement (défaut : `false`). */
  readonly enableKTX2?: boolean;
  /** Chemin auto-hébergé du transcodeur Basis Universal (défaut : `'/basis/'`). */
  readonly ktx2TranscoderPath?: string;
  readonly ktx2WorkerLimit?: number;
  /** Active automatiquement `MeshoptDecoder` (`EXT_meshopt_compression`) au premier chargement (défaut : `false`). */
  readonly enableMeshopt?: boolean;
  readonly meshoptDecoder?: unknown;
  readonly ktx2Loader?: KTX2LoaderLike;
  /** Fabrique optionnelle de `PMREMGenerator` (utile pour les tests headless). */
  readonly pmremGeneratorFactory?: (renderer: THREE.WebGLRenderer) => PMREMGeneratorLike;
}

export interface LoadGLTFOptions {
  /** Scope transmis au MemoryManager (par défaut : l'URL de l'asset). */
  readonly scope?: string;
  /** Enregistrer automatiquement l'arbre chargé dans le MemoryManager (défaut : `true`). */
  readonly track?: boolean;
  /** Normalise les matériaux bakés Three.js r152+ (`uv1` pour lightMap/aoMap, `SRGBColorSpace`) (défaut : `true`). */
  readonly normalizeBakedMaterials?: boolean;
  /** Précompile les shaders via `renderer.compileAsync()` avant retour (nécessite `precompileWithCamera` + `renderer`). */
  readonly precompile?: boolean;
  /** Caméra utilisée pour la précompilation asynchrone des shaders. */
  readonly precompileWithCamera?: THREE.Camera;
  /** Scène optionnelle transmise à `renderer.compileAsync(object, camera, scene)`. */
  readonly precompileScene?: THREE.Scene;
  readonly onProgress?: (event: ProgressEvent<EventTarget>) => void;
}

export const ASSET_LOADER_TOKEN = createServiceToken<AssetLoader>(
  'stagecore:asset-loader',
);

interface MaterialWithMaps extends THREE.Material {
  map?: THREE.Texture | null;
  emissiveMap?: THREE.Texture | null;
  lightMap?: THREE.Texture | null;
  aoMap?: THREE.Texture | null;
}

/**
 * Normalise les matériaux bakés selon la convention Three.js r152+ :
 * - `lightMap` / `aoMap` utilisent le canal `uv1` (`channel = 1`)
 * - `map` / `emissiveMap` utilisent `THREE.SRGBColorSpace`
 */
export function normalizeBakedMaterials(root: THREE.Object3D): void {
  root.traverse((node) => {
    const mesh = node as {
      isMesh?: boolean;
      geometry?: THREE.BufferGeometry;
      material?: THREE.Material | THREE.Material[];
    };
    if (!mesh.isMesh) return;

    const geom = mesh.geometry;
    if (geom) {
      // Compatibilité ascendante : si un asset ancien expose `uv2` sans `uv1`, on l'expose sur `uv1`.
      if (!geom.getAttribute('uv1') && geom.getAttribute('uv2')) {
        geom.setAttribute('uv1', geom.getAttribute('uv2'));
      }
    }

    const hasUv1 = Boolean(geom?.getAttribute('uv1'));
    const mats = Array.isArray(mesh.material)
      ? mesh.material
      : mesh.material
        ? [mesh.material]
        : [];

    for (let i = 0; i < mats.length; i++) {
      const mat = mats[i] as MaterialWithMaps | undefined;
      if (!mat) continue;

      if (mat.map && mat.map.colorSpace === THREE.NoColorSpace) {
        mat.map.colorSpace = THREE.SRGBColorSpace;
      }
      if (mat.emissiveMap && mat.emissiveMap.colorSpace === THREE.NoColorSpace) {
        mat.emissiveMap.colorSpace = THREE.SRGBColorSpace;
      }
      if (hasUv1 && mat.lightMap) {
        mat.lightMap.channel = 1;
      }
      if (hasUv1 && mat.aoMap) {
        mat.aoMap.channel = 1;
      }
    }
  });
}

/**
 * Chargeur asynchrone GLTF/GLB préconfiguré pour Draco (auto-hébergé dans `/draco/`),
 * avec support optionnel/lazy de **KTX2 (`KHR_texture_basisu`, `/basis/`)** et
 * **Meshopt (`EXT_meshopt_compression`)**, précompilation shaders `compileAsync()`,
 * helper `PMREMGenerator` scopé et tracking automatique dans `MemoryManager`.
 */
export class AssetLoader implements DisposableResource {
  private readonly memory: IMemoryManager;
  private readonly renderer?: THREE.WebGLRenderer;
  private readonly gltfLoader: GLTFLoader;
  private readonly dracoLoader: DRACOLoader;

  private readonly ktx2TranscoderPath: string;
  private readonly ktx2WorkerLimit: number;
  private readonly autoEnableKTX2: boolean;
  private readonly autoEnableMeshopt: boolean;
  private readonly pmremGeneratorFactory: (
    renderer: THREE.WebGLRenderer,
  ) => PMREMGeneratorLike;

  private ktx2Loader: KTX2LoaderLike | null = null;
  private meshoptEnabled = false;
  private disposed = false;

  public constructor(options: AssetLoaderOptions) {
    this.memory = options.memory;
    this.renderer = options.renderer;
    this.ktx2TranscoderPath = options.ktx2TranscoderPath ?? '/basis/';
    this.ktx2WorkerLimit = options.ktx2WorkerLimit ?? 1;
    this.autoEnableKTX2 = options.enableKTX2 ?? false;
    this.autoEnableMeshopt = options.enableMeshopt ?? false;
    this.pmremGeneratorFactory =
      options.pmremGeneratorFactory ?? ((r) => new THREE.PMREMGenerator(r));

    this.gltfLoader = new GLTFLoader();
    this.dracoLoader = new DRACOLoader();
    this.dracoLoader.setDecoderPath(options.dracoDecoderPath ?? '/draco/');
    this.dracoLoader.setWorkerLimit(options.dracoWorkerLimit ?? 1);
    this.gltfLoader.setDRACOLoader(this.dracoLoader);

    if (options.meshoptDecoder) {
      this.setMeshoptDecoder(options.meshoptDecoder);
    }
    if (options.ktx2Loader) {
      this.setKTX2Loader(options.ktx2Loader);
    }
  }

  public get isKTX2Enabled(): boolean {
    return this.ktx2Loader !== null;
  }

  public get isMeshoptEnabled(): boolean {
    return this.meshoptEnabled;
  }

  public setMeshoptDecoder(decoder: unknown): this {
    this.gltfLoader.setMeshoptDecoder(
      decoder as Parameters<GLTFLoader['setMeshoptDecoder']>[0],
    );
    this.meshoptEnabled = true;
    return this;
  }

  public setKTX2Loader(loader: KTX2LoaderLike): this {
    loader.setTranscoderPath?.(this.ktx2TranscoderPath);
    loader.setWorkerLimit?.(this.ktx2WorkerLimit);
    if (this.renderer) {
      loader.detectSupport(this.renderer);
    }
    this.ktx2Loader = loader;
    this.gltfLoader.setKTX2Loader(
      loader as unknown as Parameters<GLTFLoader['setKTX2Loader']>[0],
    );
    return this;
  }

  /**
   * Charge dynamiquement et active `KTX2Loader` (`KHR_texture_basisu`)
   * en pointant vers les décodeurs auto-hébergés dans `public/basis/`.
   */
  public async enableKTX2(
    transcoderPath: string = this.ktx2TranscoderPath,
    workerLimit: number = this.ktx2WorkerLimit,
  ): Promise<KTX2LoaderLike> {
    if (this.ktx2Loader) return this.ktx2Loader;
    const { KTX2Loader } = await import(
      'three/examples/jsm/loaders/KTX2Loader.js'
    );
    const loader = new KTX2Loader();
    loader.setTranscoderPath(transcoderPath);
    loader.setWorkerLimit(workerLimit);
    this.setKTX2Loader(loader);
    return loader;
  }

  /**
   * Charge dynamiquement et active `MeshoptDecoder` (`EXT_meshopt_compression`).
   */
  public async enableMeshopt(): Promise<unknown> {
    if (this.meshoptEnabled) return undefined;
    const { MeshoptDecoder } = await import(
      'three/examples/jsm/libs/meshopt_decoder.module.js'
    );
    if (MeshoptDecoder && 'ready' in MeshoptDecoder) {
      await (MeshoptDecoder as { ready: Promise<void> }).ready;
    }
    this.setMeshoptDecoder(MeshoptDecoder);
    return MeshoptDecoder;
  }

  /**
   * Précompile les shaders d'un objet/secteur via `renderer.compileAsync()`
   * (avec repli propre vers `renderer.compile()` si `compileAsync` échoue ou est absent).
   */
  public async precompile(
    object: THREE.Object3D,
    camera: THREE.Camera,
    scene?: THREE.Scene,
    rendererOverride?: THREE.WebGLRenderer,
  ): Promise<boolean> {
    const targetRenderer = rendererOverride ?? this.renderer;
    if (!targetRenderer) return false;

    const rendererLike = targetRenderer as THREE.WebGLRenderer & {
      compileAsync?: (
        obj: THREE.Object3D,
        cam: THREE.Camera,
        sc?: THREE.Scene,
      ) => Promise<THREE.Object3D>;
    };

    if (typeof rendererLike.compileAsync === 'function') {
      try {
        await rendererLike.compileAsync(object, camera, scene);
        return true;
      } catch {
        // Fallback synchrone si l'extension KHR_parallel_shader_compile / compileAsync échoue.
      }
    }

    targetRenderer.compile(object, camera, scene);
    return true;
  }

  /**
   * Génère une carte d'environnement PMREM à partir d'une texture équirectangulaire
   * et enregistre le `WebGLRenderTarget` résultant dans `MemoryManager` pour libération scopée.
   */
  public createPMREMFromEquirectangular(
    texture: THREE.Texture,
    scope = 'pmrem',
    rendererOverride?: THREE.WebGLRenderer,
  ): THREE.WebGLRenderTarget {
    const targetRenderer = rendererOverride ?? this.renderer;
    if (!targetRenderer) {
      throw new Error('AssetLoader.createPMREMFromEquirectangular requires a WebGLRenderer.');
    }

    const generator = this.pmremGeneratorFactory(targetRenderer);
    try {
      generator.compileEquirectangularShader();
      const envRT = generator.fromEquirectangular(texture);
      this.memory.track(envRT, scope);
      this.memory.track(envRT.texture, scope);
      return envRT;
    } finally {
      generator.dispose();
    }
  }

  /**
   * Génère une carte d'environnement PMREM à partir d'une scène procédurale
   * et enregistre le `WebGLRenderTarget` résultant dans `MemoryManager`.
   */
  public createPMREMFromScene(
    envScene: THREE.Scene,
    sigma = 0.04,
    scope = 'pmrem',
    rendererOverride?: THREE.WebGLRenderer,
  ): THREE.WebGLRenderTarget {
    const targetRenderer = rendererOverride ?? this.renderer;
    if (!targetRenderer) {
      throw new Error('AssetLoader.createPMREMFromScene requires a WebGLRenderer.');
    }

    const generator = this.pmremGeneratorFactory(targetRenderer);
    try {
      const envRT = generator.fromScene(envScene, sigma);
      this.memory.track(envRT, scope);
      this.memory.track(envRT.texture, scope);
      return envRT;
    } finally {
      generator.dispose();
    }
  }

  public async loadGLTF(
    url: string,
    options: LoadGLTFOptions = {},
  ): Promise<GLTF> {
    if (this.disposed) {
      throw new Error('AssetLoader has been disposed.');
    }

    if (this.autoEnableKTX2 && !this.ktx2Loader) {
      await this.enableKTX2();
    }
    if (this.autoEnableMeshopt && !this.meshoptEnabled) {
      await this.enableMeshopt();
    }

    const gltf = await this.gltfLoader.loadAsync(url, options.onProgress);

    if (options.normalizeBakedMaterials !== false) {
      normalizeBakedMaterials(gltf.scene);
    }

    if (options.track !== false) {
      const scope = options.scope ?? url;
      this.memory.trackObject3D(gltf.scene, scope);
    }

    const shouldPrecompile =
      options.precompile === true || options.precompileWithCamera !== undefined;
    if (shouldPrecompile && options.precompileWithCamera) {
      await this.precompile(
        gltf.scene,
        options.precompileWithCamera,
        options.precompileScene,
      );
    }

    return gltf;
  }

  public dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.dracoLoader.dispose();
    this.ktx2Loader?.dispose();
    this.ktx2Loader = null;
  }
}
