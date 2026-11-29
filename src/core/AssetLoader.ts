import type * as THREE from 'three';
import { GLTFLoader, type GLTF } from 'three/examples/jsm/loaders/GLTFLoader.js';
import { DRACOLoader } from 'three/examples/jsm/loaders/DRACOLoader.js';
import {
  createServiceToken,
  type DisposableResource,
  type IMemoryManager,
} from './types';

export interface KTX2LoaderLike extends DisposableResource {
  detectSupport(renderer: THREE.WebGLRenderer): this;
}

export interface AssetLoaderOptions {
  readonly memory: IMemoryManager;
  readonly renderer?: THREE.WebGLRenderer;
  readonly dracoDecoderPath?: string;
  readonly dracoWorkerLimit?: number;
  readonly meshoptDecoder?: unknown;
  readonly ktx2Loader?: KTX2LoaderLike;
}

export interface LoadGLTFOptions {
  /** Scope transmis au MemoryManager (par défaut : l'URL de l'asset). */
  readonly scope?: string;
  /** Enregistrer automatiquement l'arbre chargé dans le MemoryManager (défaut : true). */
  readonly track?: boolean;
  /** Précompiler les shaders de manière asynchrone avant retour (nécessite renderer + camera). */
  readonly precompileWithCamera?: THREE.Camera;
  readonly onProgress?: (event: ProgressEvent<EventTarget>) => void;
}

export const ASSET_LOADER_TOKEN = createServiceToken<AssetLoader>(
  'stagecore:asset-loader',
);

/**
 * Chargeur asynchrone GLTF/GLB préconfiguré pour Draco (auto-hébergé dans `/draco/`),
 * prêt pour Meshopt et KTX2, avec enregistrement automatique dans le `MemoryManager`.
 */
export class AssetLoader implements DisposableResource {
  private readonly memory: IMemoryManager;
  private readonly renderer?: THREE.WebGLRenderer;
  private readonly gltfLoader: GLTFLoader;
  private readonly dracoLoader: DRACOLoader;
  private ktx2Loader: KTX2LoaderLike | null = null;
  private disposed = false;

  public constructor(options: AssetLoaderOptions) {
    this.memory = options.memory;
    this.renderer = options.renderer;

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

  public setMeshoptDecoder(decoder: unknown): this {
    this.gltfLoader.setMeshoptDecoder(
      decoder as Parameters<GLTFLoader['setMeshoptDecoder']>[0],
    );
    return this;
  }

  public setKTX2Loader(loader: KTX2LoaderLike): this {
    if (this.renderer) {
      loader.detectSupport(this.renderer);
    }
    this.ktx2Loader = loader;
    // Signature compatible avec GLTFLoader.setKTX2Loader sans coupler statiquement KTX2Loader.
    this.gltfLoader.setKTX2Loader(
      loader as unknown as Parameters<GLTFLoader['setKTX2Loader']>[0],
    );
    return this;
  }

  public async loadGLTF(
    url: string,
    options: LoadGLTFOptions = {},
  ): Promise<GLTF> {
    if (this.disposed) {
      throw new Error('AssetLoader has been disposed.');
    }

    const gltf = await this.gltfLoader.loadAsync(url, options.onProgress);

    if (options.track !== false) {
      const scope = options.scope ?? url;
      this.memory.trackObject3D(gltf.scene, scope);
    }

    if (options.precompileWithCamera && this.renderer) {
      try {
        await this.renderer.compileAsync(gltf.scene, options.precompileWithCamera);
      } catch {
        this.renderer.compile(gltf.scene, options.precompileWithCamera);
      }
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
