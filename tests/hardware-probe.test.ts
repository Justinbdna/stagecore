import * as THREE from 'three';
import { describe, expect, it, vi } from 'vitest';
import {
  AssetLoader,
  normalizeBakedMaterials,
  type KTX2LoaderLike,
} from '../src/core/AssetLoader';
import { EventBus } from '../src/core/EventBus';
import { HardwareProbe } from '../src/core/HardwareProbe';
import { MemoryManager } from '../src/core/MemoryManager';

describe('HardwareProbe (heuristiques CPU/GPU & garde-fou Safari iOS)', () => {
  it("détecte un goulot CPU-bound (cpuFrameMs = 14 ms), émet 'hardware:tierChanged' et descend de palier", () => {
    const events = new EventBus();
    const received: Array<{ reason: string; level: number }> = [];
    events.on('hardware:tierChanged', (payload) => received.push(payload));

    const probe = new HardwareProbe({
      initialTier: 2,
      windowSize: 20,
      minSamplesBeforeDecision: 10,
      cpuThresholdMs: 11,
      cooldownFrames: 10,
      isIOS: false,
    });

    for (let i = 0; i < 12; i++) {
      probe.recordFrameSample(14, 16.6, undefined, events);
    }

    expect(probe.currentTier).toBe(1);
    expect(probe.currentDiagnostic).toBe('cpu');
    expect(received).toHaveLength(1);
    expect(received[0]).toEqual({ reason: 'cpu', level: 1 });
  });

  it('distingue GPU Fillrate-bound (gpu-fill) vs GPU Vertex-bound (gpu-vertex) via la sonde ponctuelle', () => {
    const eventsFill = new EventBus();
    const fillChanges: Array<{ reason: string; level: number }> = [];
    eventsFill.on('hardware:tierChanged', (p) => fillChanges.push(p));

    const probeFill = new HardwareProbe({
      initialTier: 2,
      windowSize: 16,
      minSamplesBeforeDecision: 8,
      cooldownFrames: 10,
      isIOS: false,
      dprProbeEvaluator: () => ({
        baselineFrameMs: 28,
        reducedFillFrameMs: 16, // -43 % -> fillrate-bound
      }),
    });

    for (let i = 0; i < 10; i++) {
      probeFill.recordFrameSample(2.2, 28, undefined, eventsFill);
    }

    expect(probeFill.currentDiagnostic).toBe('gpu-fill');
    expect(probeFill.currentTier).toBe(1);
    expect(fillChanges[0]).toEqual({ reason: 'gpu-fill', level: 1 });

    // Cas Vertex-bound : réduire la résolution n'améliore quasiment pas le temps de frame.
    const eventsVertex = new EventBus();
    const vertexChanges: Array<{ reason: string; level: number }> = [];
    eventsVertex.on('hardware:tierChanged', (p) => vertexChanges.push(p));

    const probeVertex = new HardwareProbe({
      initialTier: 2,
      windowSize: 16,
      minSamplesBeforeDecision: 8,
      cooldownFrames: 10,
      isIOS: false,
      dprProbeEvaluator: () => ({
        baselineFrameMs: 28,
        reducedFillFrameMs: 27, // -3.5 % -> vertex-bound
      }),
    });

    for (let i = 0; i < 10; i++) {
      probeVertex.recordFrameSample(2.1, 28, undefined, eventsVertex);
    }

    expect(probeVertex.currentDiagnostic).toBe('gpu-vertex');
    expect(probeVertex.currentTier).toBe(1);
    expect(vertexChanges[0]).toEqual({ reason: 'gpu-vertex', level: 1 });
  });

  it('applique strictement le garde-fou Safari iOS (#219780) : 1 seul setPixelRatio max et 0 setSize en boucle', () => {
    let currentDpr = 1.5;
    const setPixelRatio = vi.fn((dpr: number) => {
      currentDpr = dpr;
    });
    const setSize = vi.fn();
    const mockRenderer = {
      getPixelRatio: () => currentDpr,
      setPixelRatio,
      setSize,
      info: { render: { triangles: 50_000 } },
    } as unknown as THREE.WebGLRenderer;

    const events = new EventBus();
    const probe = new HardwareProbe({
      initialTier: 2,
      windowSize: 10,
      minSamplesBeforeDecision: 6,
      cooldownFrames: 5,
      isIOS: true,
      mediumTierPixelRatio: 1.25,
      lowTierPixelRatio: 1.0,
      dprProbeEvaluator: () => ({
        baselineFrameMs: 30,
        reducedFillFrameMs: 17,
      }),
    });

    // Simule 60 frames dégradées déclenchant plusieurs descentes (High -> Medium -> Low)
    for (let i = 0; i < 60; i++) {
      probe.recordFrameSample(2.0, 30, mockRenderer, events);
    }

    // Forçage supplémentaire de paliers sur iOS
    probe.setTier(0, 'gpu-fill', mockRenderer, events);
    probe.setTier(1, 'gpu-fill', mockRenderer, events);
    probe.setTier(0, 'gpu-fill', mockRenderer, events);

    expect(probe.getStats().iosPixelRatioLocked).toBe(true);
    expect(setPixelRatio).toHaveBeenCalledTimes(1);
    expect(probe.getStats().pixelRatioAdjustCount).toBe(1);
    expect(setSize).not.toHaveBeenCalled();
  });
});

describe('AssetLoader (KTX2, Meshopt, compileAsync, uv1 & PMREM)', () => {
  it('configure KTX2 (/basis/) + detectSupport(renderer) et MeshoptDecoder', () => {
    const memory = new MemoryManager();
    const mockRenderer = {} as THREE.WebGLRenderer;

    const setTranscoderPath = vi.fn().mockReturnThis();
    const setWorkerLimit = vi.fn().mockReturnThis();
    const detectSupport = vi.fn().mockReturnThis();
    const disposeKtx2 = vi.fn();
    const mockKtx2: KTX2LoaderLike = {
      setTranscoderPath,
      setWorkerLimit,
      detectSupport,
      dispose: disposeKtx2,
    };

    const mockMeshopt = { decodeGltfBuffer: vi.fn() };

    const loader = new AssetLoader({
      memory,
      renderer: mockRenderer,
      ktx2Loader: mockKtx2,
      meshoptDecoder: mockMeshopt,
    });

    expect(loader.isKTX2Enabled).toBe(true);
    expect(loader.isMeshoptEnabled).toBe(true);
    expect(setTranscoderPath).toHaveBeenCalledWith('/basis/');
    expect(detectSupport).toHaveBeenCalledWith(mockRenderer);

    loader.dispose();
    expect(disposeKtx2).toHaveBeenCalledTimes(1);
  });

  it('précompile via renderer.compileAsync() avec repli propre sur renderer.compile()', async () => {
    const memory = new MemoryManager();
    const compileAsync = vi.fn().mockResolvedValue(undefined);
    const compile = vi.fn();
    const mockRenderer = {
      compileAsync,
      compile,
    } as unknown as THREE.WebGLRenderer;

    const loader = new AssetLoader({ memory, renderer: mockRenderer });
    const obj = new THREE.Group();
    const cam = new THREE.PerspectiveCamera();
    const scene = new THREE.Scene();

    const ok = await loader.precompile(obj, cam, scene);
    expect(ok).toBe(true);
    expect(compileAsync).toHaveBeenCalledWith(obj, cam, scene);
    expect(compile).not.toHaveBeenCalled();

    // Test du fallback si compileAsync rejette
    compileAsync.mockRejectedValueOnce(new Error('unsupported'));
    await loader.precompile(obj, cam, scene);
    expect(compile).toHaveBeenCalledWith(obj, cam, scene);

    loader.dispose();
  });

  it('normalise les matériaux bakés (uv1 pour lightMap/aoMap et SRGBColorSpace sur map)', () => {
    const geom = new THREE.BoxGeometry(1, 1, 1);
    const uvAttr = geom.getAttribute('uv');
    geom.setAttribute('uv1', uvAttr);

    const diffuseMap = new THREE.Texture();
    diffuseMap.colorSpace = THREE.NoColorSpace;
    const lightMap = new THREE.Texture();
    const aoMap = new THREE.Texture();

    const mat = new THREE.MeshStandardMaterial({
      map: diffuseMap,
      lightMap,
      aoMap,
    });
    const mesh = new THREE.Mesh(geom, mat);

    normalizeBakedMaterials(mesh);

    expect(diffuseMap.colorSpace).toBe(THREE.SRGBColorSpace);
    expect(lightMap.channel).toBe(1);
    expect(aoMap.channel).toBe(1);
  });

  it('suit et libère proprement un WebGLRenderTarget PMREM via MemoryManager.releaseScope', () => {
    const memory = new MemoryManager();
    const disposeRT = vi.fn();
    const disposeTex = vi.fn();
    const fakeTexture = { isTexture: true, dispose: disposeTex } as unknown as THREE.Texture;
    const fakeRenderTarget = {
      texture: fakeTexture,
      dispose: disposeRT,
    } as unknown as THREE.WebGLRenderTarget;

    const fromEquirectangular = vi.fn().mockReturnValue(fakeRenderTarget);
    const fromScene = vi.fn().mockReturnValue(fakeRenderTarget);
    const compileEquirectangularShader = vi.fn();
    const disposeGen = vi.fn();

    const loader = new AssetLoader({
      memory,
      renderer: {} as THREE.WebGLRenderer,
      pmremGeneratorFactory: () => ({
        compileEquirectangularShader,
        fromEquirectangular,
        fromScene,
        dispose: disposeGen,
      }),
    });

    const envTex = new THREE.Texture();
    const rt = loader.createPMREMFromEquirectangular(envTex, 'env:hall');

    expect(rt).toBe(fakeRenderTarget);
    expect(compileEquirectangularShader).toHaveBeenCalledTimes(1);
    expect(disposeGen).toHaveBeenCalledTimes(1);
    expect(memory.hasScope('env:hall')).toBe(true);

    memory.releaseScope('env:hall');
    expect(disposeRT).toHaveBeenCalledTimes(1);
    expect(disposeTex).toHaveBeenCalledTimes(1);
    expect(memory.hasScope('env:hall')).toBe(false);

    loader.dispose();
  });
});
