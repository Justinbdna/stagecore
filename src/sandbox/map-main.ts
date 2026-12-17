import * as THREE from 'three';
import { DebugOverlay, StageEngine } from '../core';
import {
  DynamicInstancePool,
  GridFlowField,
  HeightmapChunkGrid,
  OrbitalCameraRig,
  PointerGestureController,
  type GridCellCoord,
  type HeightmapChunkCoord,
  type HeightmapSerializedData,
} from '../modules/map';
import { IndexedDBDriver, SaveManager } from '../modules/storage';

const GRID_WIDTH = 64;
const GRID_HEIGHT = 64;
const CHUNK_SIZE = 16;
const WATER_LEVEL = 0.25;
const CROWD_CAPACITY = 200;
const SAVE_SLOT = 'map-sandbox-slot';

interface MapSandboxSavePayload {
  readonly terrain: HeightmapSerializedData;
  readonly flowTarget: GridCellCoord;
}

type ToolSelection = 'pan' | 'raise' | 'lower';

function getHeightColor(height: number, out: THREE.Color): void {
  if (height < WATER_LEVEL) {
    out.setRGB(0.16, 0.28, 0.42);
  } else if (height < 0.75) {
    out.setRGB(0.68, 0.62, 0.44);
  } else if (height < 3.0) {
    out.setRGB(0.28, 0.56, 0.34);
  } else if (height < 5.5) {
    out.setRGB(0.45, 0.47, 0.42);
  } else {
    out.setRGB(0.76, 0.78, 0.82);
  }
}

function populateProceduralIsland(grid: HeightmapChunkGrid): void {
  const halfW = grid.width * 0.5;
  const halfH = grid.height * 0.5;

  for (let gz = 0; gz < grid.height; gz++) {
    for (let gx = 0; gx < grid.width; gx++) {
      const nx = (gx + 0.5 - halfW) / halfW;
      const nz = (gz + 0.5 - halfH) / halfH;
      const dist = Math.hypot(nx, nz);

      if (dist >= 0.92) {
        grid.setHeight(gx, gz, 0);
        continue;
      }

      const falloff = Math.max(0, 1 - dist / 0.92);
      const ridge =
        Math.sin(nx * 4.2) * Math.cos(nz * 3.8) * 0.9 +
        Math.cos((nx + nz) * 5.0) * 0.45;
      const rawHeight = falloff * falloff * 5.5 + falloff * (1.2 + ridge);
      grid.setHeight(gx, gz, Math.max(0, rawHeight));
    }
  }
}

function createChunkMesh(
  grid: HeightmapChunkGrid,
  coord: HeightmapChunkCoord,
  material: THREE.Material,
): THREE.Mesh {
  const vxEnd = Math.min(grid.width - 1, coord.endX);
  const vzEnd = Math.min(grid.height - 1, coord.endZ);
  const cols = vxEnd - coord.startX + 1;
  const rows = vzEnd - coord.startZ + 1;
  const vertexCount = cols * rows;

  const positions = new Float32Array(vertexCount * 3);
  const colors = new Float32Array(vertexCount * 3);
  const uvs = new Float32Array(vertexCount * 2);

  let uvPtr = 0;
  for (let z = 0; z < rows; z++) {
    for (let x = 0; x < cols; x++) {
      uvs[uvPtr++] = (coord.startX + x) / (grid.width - 1);
      uvs[uvPtr++] = (coord.startZ + z) / (grid.height - 1);
    }
  }

  const quadCols = Math.max(0, cols - 1);
  const quadRows = Math.max(0, rows - 1);
  const indices = new Uint16Array(quadCols * quadRows * 6);
  let idxPtr = 0;
  for (let z = 0; z < quadRows; z++) {
    for (let x = 0; x < quadCols; x++) {
      const a = z * cols + x;
      const b = a + 1;
      const c = (z + 1) * cols + x;
      const d = c + 1;
      indices[idxPtr++] = a;
      indices[idxPtr++] = c;
      indices[idxPtr++] = b;
      indices[idxPtr++] = b;
      indices[idxPtr++] = c;
      indices[idxPtr++] = d;
    }
  }

  const geometry = new THREE.BufferGeometry();
  geometry.setAttribute('position', new THREE.BufferAttribute(positions, 3));
  geometry.setAttribute('color', new THREE.BufferAttribute(colors, 3));
  geometry.setAttribute('uv', new THREE.BufferAttribute(uvs, 2));
  geometry.setIndex(new THREE.BufferAttribute(indices, 1));

  const mesh = new THREE.Mesh(geometry, material);
  mesh.name = `TerrainChunk_${coord.cx}_${coord.cz}`;
  return mesh;
}

const tmpColor = new THREE.Color();

function updateChunkMesh(
  grid: HeightmapChunkGrid,
  coord: HeightmapChunkCoord,
  mesh: THREE.Mesh,
): void {
  const vxEnd = Math.min(grid.width - 1, coord.endX);
  const vzEnd = Math.min(grid.height - 1, coord.endZ);

  const geometry = mesh.geometry;
  const posAttr = geometry.getAttribute('position') as THREE.BufferAttribute;
  const colAttr = geometry.getAttribute('color') as THREE.BufferAttribute;
  const positions = posAttr.array as Float32Array;
  const colors = colAttr.array as Float32Array;

  let ptr = 0;
  for (let gz = coord.startZ; gz <= vzEnd; gz++) {
    const worldZ = grid.originZ + (gz + 0.5) * grid.cellSize;
    for (let gx = coord.startX; gx <= vxEnd; gx++) {
      const worldX = grid.originX + (gx + 0.5) * grid.cellSize;
      const h = grid.getHeight(gx, gz);

      positions[ptr] = worldX;
      positions[ptr + 1] = h;
      positions[ptr + 2] = worldZ;

      getHeightColor(h, tmpColor);
      colors[ptr] = tmpColor.r;
      colors[ptr + 1] = tmpColor.g;
      colors[ptr + 2] = tmpColor.b;
      ptr += 3;
    }
  }

  posAttr.needsUpdate = true;
  colAttr.needsUpdate = true;
  geometry.computeVertexNormals();
  geometry.computeBoundingBox();
  geometry.computeBoundingSphere();
}

async function bootstrap(): Promise<void> {
  const canvas = document.querySelector<HTMLCanvasElement>('#map-canvas');
  const statusEl = document.querySelector<HTMLElement>('#map-status');
  const btnSave = document.querySelector<HTMLButtonElement>('#btn-save');
  const btnLoad = document.querySelector<HTMLButtonElement>('#btn-load');
  const btnExport = document.querySelector<HTMLButtonElement>('#btn-export');
  const btnReset = document.querySelector<HTMLButtonElement>('#btn-reset');
  const btnDebug = document.querySelector<HTMLButtonElement>('#map-debug-btn');
  const btnToolPan = document.querySelector<HTMLButtonElement>('#tool-pan');
  const btnToolRaise = document.querySelector<HTMLButtonElement>('#tool-raise');
  const btnToolLower = document.querySelector<HTMLButtonElement>('#tool-lower');

  if (!canvas) {
    throw new Error('Canvas #map-canvas introuvable.');
  }

  const setStatus = (text: string): void => {
    if (statusEl) {
      statusEl.textContent = text;
    }
  };

  const engine = new StageEngine({
    canvas,
    fov: 48,
    near: 0.2,
    far: 300,
    maxPixelRatio: 1.5,
    fixedDt: 1 / 60,
    pointerLockOnClick: false,
    enablePointerLook: false,
  });

  engine.scene.background = new THREE.Color(0x0f1722);
  engine.scene.fog = new THREE.FogExp2(0x0f1722, 0.0045);

  const hemiLight = new THREE.HemisphereLight(0xdbeafe, 0x1e293b, 0.85);
  const dirLight = new THREE.DirectionalLight(0xfff7ed, 1.35);
  dirLight.position.set(28, 42, 22);
  engine.scene.add(hemiLight, dirLight);

  const orbitalRig = new OrbitalCameraRig({
    initialTarget: new THREE.Vector3(0, 1, 0),
    initialDistance: 36,
    minDistance: 12,
    maxDistance: 80,
    initialYaw: Math.PI / 4,
    initialPitchDeg: 46,
    bounds: { minX: -32, maxX: 32, minZ: -32, maxZ: 32 },
  });

  const gestureController = new PointerGestureController({
    targetElement: canvas,
    primaryMode: 'pan',
    autoBindOrbitalCamera: true,
  });

  let grid = new HeightmapChunkGrid({
    width: GRID_WIDTH,
    height: GRID_HEIGHT,
    chunkSize: CHUNK_SIZE,
    cellSize: 1,
    minHeight: 0,
    maxHeight: 10,
    stepHeight: 0.5,
  });
  populateProceduralIsland(grid);

  const terrainMaterial = new THREE.MeshStandardMaterial({
    vertexColors: true,
    roughness: 0.88,
    metalness: 0.04,
  });
  engine.memory.track(terrainMaterial, 'map:terrain');

  const chunkMeshes: THREE.Mesh[] = [];
  for (let cz = 0; cz < grid.chunksZ; cz++) {
    for (let cx = 0; cx < grid.chunksX; cx++) {
      const coord = grid.getChunkBounds(cx, cz);
      const mesh = createChunkMesh(grid, coord, terrainMaterial);
      updateChunkMesh(grid, coord, mesh);
      engine.memory.track(mesh.geometry, 'map:terrain');
      engine.scene.add(mesh);
      chunkMeshes.push(mesh);
    }
  }
  grid.consumeDirtyChunks();

  const waterGeom = new THREE.PlaneGeometry(GRID_WIDTH + 8, GRID_HEIGHT + 8);
  waterGeom.rotateX(-Math.PI / 2);
  const waterMat = new THREE.MeshStandardMaterial({
    color: 0x1d4ed8,
    transparent: true,
    opacity: 0.52,
    roughness: 0.25,
    metalness: 0.1,
  });
  const waterMesh = new THREE.Mesh(waterGeom, waterMat);
  waterMesh.position.y = WATER_LEVEL;
  waterMesh.name = 'WaterPlane';
  engine.memory.trackObject3D(waterMesh, 'map:environment');
  engine.scene.add(waterMesh);

  const flowField = new GridFlowField({
    width: GRID_WIDTH,
    height: GRID_HEIGHT,
    cellSize: 1,
  });

  let flowTarget: GridCellCoord = { gx: 32, gz: 32 };
  const targetMarkerGeom = new THREE.CylinderGeometry(0.45, 0.45, 1.4, 12);
  const targetMarkerMat = new THREE.MeshStandardMaterial({
    color: 0xfacc15,
    emissive: 0x713f12,
    roughness: 0.35,
  });
  const targetMarker = new THREE.Mesh(targetMarkerGeom, targetMarkerMat);
  engine.memory.trackObject3D(targetMarker, 'map:environment');
  engine.scene.add(targetMarker);

  const syncTargetMarker = (): void => {
    const wx = grid.originX + (flowTarget.gx + 0.5) * grid.cellSize;
    const wz = grid.originZ + (flowTarget.gz + 0.5) * grid.cellSize;
    const wy = grid.getHeight(flowTarget.gx, flowTarget.gz);
    targetMarker.position.set(wx, wy + 0.7, wz);
  };

  const rebuildFlowField = (): void => {
    flowField.buildCostsFromHeightmap(grid, {
      minWalkableHeight: WATER_LEVEL + 0.05,
      maxClimbDelta: 1.5,
      slopeCostMultiplier: 3,
    });
    if (flowField.getCellCost(flowTarget.gx, flowTarget.gz) === 255) {
      const { gx, gz } = flowTarget;
      search: for (let r = 1; r <= 24; r++) {
        for (let dz = -r; dz <= r; dz++) {
          for (let dx = -r; dx <= r; dx++) {
            if (Math.max(Math.abs(dx), Math.abs(dz)) !== r) continue;
            const nx = gx + dx;
            const nz = gz + dz;
            if (flowField.getCellCost(nx, nz) < 255) {
              flowTarget = { gx: nx, gz: nz };
              break search;
            }
          }
        }
      }
    }
    flowField.computeToTargets([flowTarget]);
    syncTargetMarker();
  };

  const unitGeom = new THREE.BoxGeometry(0.42, 0.72, 0.42);
  const unitMat = new THREE.MeshStandardMaterial({
    roughness: 0.55,
    metalness: 0.08,
  });
  const crowdPool = new DynamicInstancePool({
    geometry: unitGeom,
    material: unitMat,
    capacity: CROWD_CAPACITY,
    useColors: true,
    name: 'MapCrowdPool',
  });
  crowdPool.trackInMemory(engine.memory, 'map:crowd');
  engine.scene.add(crowdPool.mesh);

  const unitSlots = new Int32Array(CROWD_CAPACITY);
  const unitX = new Float32Array(CROWD_CAPACITY);
  const unitZ = new Float32Array(CROWD_CAPACITY);
  const unitRotY = new Float32Array(CROWD_CAPACITY);
  const unitSpeed = new Float32Array(CROWD_CAPACITY);
  const unitColor = new THREE.Color();

  const scatterCrowdOnIsland = (): void => {
    for (let i = 0; i < CROWD_CAPACITY; i++) {
      const angle = (i / CROWD_CAPACITY) * Math.PI * 2 * 7;
      const radius = 3.5 + ((i * 19) % 18);
      const wx = Math.cos(angle) * radius;
      const wz = Math.sin(angle) * radius;
      unitX[i] = wx;
      unitZ[i] = wz;
      unitRotY[i] = angle;
      const slot = unitSlots[i]!;
      const wy = grid.sampleHeightBilinear(wx, wz) + 0.36;
      crowdPool.setTransform(slot, wx, wy, wz, angle);
    }
    crowdPool.commit();
  };

  for (let i = 0; i < CROWD_CAPACITY; i++) {
    const slot = crowdPool.allocate();
    unitSlots[i] = slot;
    unitSpeed[i] = 2.6 + (i % 7) * 0.28;
    unitColor.setHSL((i % 12) / 12, 0.72, 0.58);
    crowdPool.setColor(slot, unitColor);
  }
  scatterCrowdOnIsland();
  rebuildFlowField();

  const idbDriver = new IndexedDBDriver({
    dbName: 'stagecore-map-demo-db',
    storeName: 'kv',
  });
  const saveManager = new SaveManager({
    driver: idbDriver,
    namespace: 'stagecore-map-demo',
    schemaVersion: 1,
    maxSnapshots: 5,
  });

  let savedSnapshotCount = 0;
  let dirtyChunksRebuiltTotal = 0;
  let activeBrushMode: 'raise' | 'lower' = 'raise';
  let lastBrushTimeMs = 0;

  const refreshSnapshotCount = async (): Promise<void> => {
    try {
      const list = await saveManager.listSnapshots(SAVE_SLOT);
      savedSnapshotCount = list.length;
    } catch {
      savedSnapshotCount = 0;
    }
  };
  void refreshSnapshotCount();

  const setActiveTool = (selection: ToolSelection): void => {
    btnToolPan?.classList.toggle('active', selection === 'pan');
    btnToolRaise?.classList.toggle('active', selection === 'raise');
    btnToolLower?.classList.toggle('active', selection === 'lower');

    if (selection === 'pan') {
      gestureController.setPrimaryMode('pan');
      setStatus('Mode Caméra (1 doigt/glisser déplace la carte · 2 doigts libres)');
    } else {
      activeBrushMode = selection;
      gestureController.setPrimaryMode('tool');
      setStatus(
        selection === 'raise'
          ? 'Mode Lever (glissez pour élever le terrain par chunks)'
          : 'Mode Creuser (glissez pour abaisser le terrain par chunks)',
      );
    }
  };

  btnToolPan?.addEventListener('click', () => setActiveTool('pan'));
  btnToolRaise?.addEventListener('click', () => setActiveTool('raise'));
  btnToolLower?.addEventListener('click', () => setActiveTool('lower'));

  const tmpNdc = new THREE.Vector2();
  const tmpHit = new THREE.Vector3();
  const tmpDir = new THREE.Vector3();
  const tmpCell = { gx: 0, gz: 0 };
  const dirtyChunkBuffer: HeightmapChunkCoord[] = [];

  const applyTerrainToolAtNdc = (ndcX: number, ndcY: number): void => {
    tmpNdc.set(ndcX, ndcY);
    const hit = gestureController.raycastObjects(
      engine.camera,
      chunkMeshes,
      false,
      tmpNdc,
    );

    if (hit) {
      tmpHit.copy(hit.point);
    } else if (
      !gestureController.raycastHorizontalPlane(engine.camera, 0, tmpHit, tmpNdc)
    ) {
      return;
    }

    const modified = grid.applyBrush(tmpHit.x, tmpHit.z, {
      mode: activeBrushMode,
      radius: 3.2,
      strength: 0.55,
      falloff: 'smooth',
    });

    grid.worldToCell(tmpHit.x, tmpHit.z, tmpCell);
    if (grid.inBounds(tmpCell.gx, tmpCell.gz)) {
      flowTarget = { gx: tmpCell.gx, gz: tmpCell.gz };
    }

    if (modified > 0) {
      const rebuilt = grid.consumeDirtyChunks(dirtyChunkBuffer);
      for (let i = 0; i < rebuilt.length; i++) {
        const coord = rebuilt[i]!;
        const mesh = chunkMeshes[coord.index];
        if (mesh) {
          updateChunkMesh(grid, coord, mesh);
        }
      }
      dirtyChunksRebuiltTotal += rebuilt.length;
    }

    rebuildFlowField();
  };

  const rebuildAllChunks = (): void => {
    grid.markAllDirty();
    const allChunks = grid.consumeDirtyChunks(dirtyChunkBuffer);
    for (let i = 0; i < allChunks.length; i++) {
      const coord = allChunks[i]!;
      const mesh = chunkMeshes[coord.index];
      if (mesh) {
        updateChunkMesh(grid, coord, mesh);
      }
    }
    dirtyChunksRebuiltTotal += allChunks.length;
  };

  engine.events.on('gesture:toolStart', ({ ndcX, ndcY }) => {
    lastBrushTimeMs = performance.now();
    applyTerrainToolAtNdc(ndcX, ndcY);
  });

  engine.events.on('gesture:toolMove', ({ ndcX, ndcY }) => {
    const now = performance.now();
    if (now - lastBrushTimeMs < 65) return;
    lastBrushTimeMs = now;
    applyTerrainToolAtNdc(ndcX, ndcY);
  });

  btnSave?.addEventListener('click', () => {
    void (async () => {
      try {
        const payload: MapSandboxSavePayload = {
          terrain: grid.serialize(),
          flowTarget,
        };
        const meta = await saveManager.save(SAVE_SLOT, payload);
        await refreshSnapshotCount();
        setStatus(
          `Sauvegarde IndexedDB OK (${meta.byteLength} octets, checksum ${meta.checksum})`,
        );
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        setStatus(`Erreur Save : ${msg}`);
      }
    })();
  });

  btnLoad?.addEventListener('click', () => {
    void (async () => {
      try {
        const loaded = await saveManager.load<MapSandboxSavePayload>(SAVE_SLOT);
        if (!loaded) {
          setStatus('Aucune sauvegarde locale trouvée dans IndexedDB.');
          return;
        }
        grid = HeightmapChunkGrid.deserialize(loaded.data.terrain);
        flowTarget = loaded.data.flowTarget;
        rebuildAllChunks();
        rebuildFlowField();
        await refreshSnapshotCount();
        const recoverySuffix = loaded.recoveredFromSnapshotId
          ? ` (récupération anti-corruption depuis ${loaded.recoveredFromSnapshotId})`
          : '';
        setStatus(`Sauvegarde chargée${recoverySuffix}.`);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        setStatus(`Erreur Load : ${msg}`);
      }
    })();
  });

  btnExport?.addEventListener('click', () => {
    void (async () => {
      try {
        const raw = await saveManager.exportSlot(SAVE_SLOT);
        if (!raw) {
          setStatus('Rien à exporter : enregistrez d’abord un snapshot (Save).');
          return;
        }
        const blob = new Blob([raw], { type: 'application/json' });
        const url = URL.createObjectURL(blob);
        const link = document.createElement('a');
        link.href = url;
        link.download = 'stagecore-map-snapshot.json';
        document.body.appendChild(link);
        link.click();
        link.remove();
        URL.revokeObjectURL(url);
        setStatus(`Export JSON téléchargé (${blob.size} octets).`);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        setStatus(`Erreur Export : ${msg}`);
      }
    })();
  });

  btnReset?.addEventListener('click', () => {
    populateProceduralIsland(grid);
    flowTarget = { gx: 32, gz: 32 };
    rebuildAllChunks();
    scatterCrowdOnIsland();
    rebuildFlowField();
    setStatus('Terrain réinitialisé (16 chunks reconstruits).');
  });

  const debugOverlay = new DebugOverlay({
    toggleKeyCode: 'Backquote',
    altToggleKeyCodes: ['IntlBackslash', 'KeyP'],
    onNoclipChange: (enabled) => {
      orbitalRig.setEnabled(!enabled);
      gestureController.setEnabled(!enabled);
      setStatus(
        enabled
          ? 'Mode Noclip (Free-Cam ZQSD / Espace / Ctrl) actif'
          : 'Mode Vue Carte actif',
      );
    },
  });

  btnDebug?.addEventListener('click', () => {
    void debugOverlay.toggle();
  });

  debugOverlay
    .addMetric('Map Sandbox', 'Gesture State', () => gestureController.getState())
    .addMetric('Map Sandbox', 'Primary Mode', () =>
      gestureController.getPrimaryMode(),
    )
    .addMetric('Map Sandbox', 'Camera Distance', () =>
      orbitalRig.getDistance().toFixed(1),
    )
    .addMetric(
      'Map Sandbox',
      'Dirty Chunks Rebuilt',
      () => dirtyChunksRebuiltTotal,
    )
    .addMetric('Map Sandbox', 'Active Entities', () => crowdPool.activeCount)
    .addMetric('Map Sandbox', 'Saved Snapshots', () => savedSnapshotCount);

  const minBound = grid.originX + 0.5;
  const maxBoundX = grid.originX + grid.width * grid.cellSize - 0.5;
  const minBoundZ = grid.originZ + 0.5;
  const maxBoundZ = grid.originZ + grid.height * grid.cellSize - 0.5;

  engine
    .use(gestureController)
    .use(orbitalRig)
    .use(debugOverlay)
    .use({
      id: 'map-sandbox:crowd',
      priority: 40,
      onFixedUpdate: (fixedDt) => {
        const targetWorldX = grid.originX + (flowTarget.gx + 0.5) * grid.cellSize;
        const targetWorldZ = grid.originZ + (flowTarget.gz + 0.5) * grid.cellSize;

        for (let i = 0; i < CROWD_CAPACITY; i++) {
          let x = unitX[i]!;
          let z = unitZ[i]!;
          let rotY = unitRotY[i]!;
          const speed = unitSpeed[i]!;

          const ringAngle = (i % 24) * ((Math.PI * 2) / 24);
          const ringRadius = 0.7 + ((i * 3) % 5) * 0.45;
          const goalX = targetWorldX + Math.cos(ringAngle) * ringRadius;
          const goalZ = targetWorldZ + Math.sin(ringAngle) * ringRadius;
          const dxGoal = goalX - x;
          const dzGoal = goalZ - z;
          const distGoal = Math.hypot(dxGoal, dzGoal);

          if (distGoal > 0.35) {
            if (distGoal < 2.2) {
              const inv = 1 / distGoal;
              const step = Math.min(distGoal, speed * fixedDt);
              x += dxGoal * inv * step;
              z += dzGoal * inv * step;
              rotY = Math.atan2(dxGoal, dzGoal);
            } else if (flowField.sampleDirection(x, z, tmpDir)) {
              x += tmpDir.x * speed * fixedDt;
              z += tmpDir.z * speed * fixedDt;
              rotY = Math.atan2(tmpDir.x, tmpDir.z);
            }
          }

          if (x < minBound) x = minBound;
          if (x > maxBoundX) x = maxBoundX;
          if (z < minBoundZ) z = minBoundZ;
          if (z > maxBoundZ) z = maxBoundZ;

          unitX[i] = x;
          unitZ[i] = z;
          unitRotY[i] = rotY;

          const y = grid.sampleHeightBilinear(x, z) + 0.36;
          crowdPool.setTransform(unitSlots[i]!, x, y, z, rotY);
        }
      },
      onUpdate: () => {
        crowdPool.commit();
      },
    });

  await engine.start();
  setActiveTool('pan');

  window.addEventListener('beforeunload', () => {
    engine.dispose();
    idbDriver.close();
  });
}

void bootstrap();
