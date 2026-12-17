# StageCore (v0.4.1)

**StageCore** est un micro-moteur 3D modulaire en **TypeScript strict pur** (sans React, sans éditeur visuel propriétaire), bâti sur **Vite** et **Three.js (WebGL2)** avec une discipline stricte d'optimisation **Safari iOS / mobile**.

Conçu en TypeScript strict dans la continuité et l'inspiration des enseignements techniques de *Popcorn Disney* (optimisation mobile, gestion VRAM, entrées hybrides), StageCore est un socle original 100 % générique, exempt de tout asset ou logique métier spécifique.

> Référence d'architecture complète : [`docs/ARCHITECTURE_AUDIT.md`](docs/ARCHITECTURE_AUDIT.md)

---

## Architecture v0.4.1

StageCore repose sur une architecture **`IStageModule` orientée services** avec `"sideEffects": false` pour un tree-shaking à **0 Ko** des modules non importés.

```text
stagecore/
├── docs/
│   └── ARCHITECTURE_AUDIT.md      # Bible d'architecture (audit Deep Research & garde-fous iOS)
├── public/
│   ├── basis/                     # Transcodeur Basis Universal KTX2 auto-hébergé (aligné sur Three.js)
│   └── draco/                     # Décodeurs Draco auto-hébergés (alignés sur Three.js)
├── src/
│   ├── core/                      # Noyau strict (0 import statique vers src/modules/ ou src/world/)
│   │   ├── types.ts               # IStageModule, StageEngineContext, ServiceToken, StageEventMap
│   │   ├── StageEngine.ts         # Orchestrateur orienté services (engine.use(module))
│   │   ├── EngineLoop.ts          # Pas fixe (fixedDt) découplé + fraction d'interpolation alpha
│   │   ├── RendererManager.ts     # WebGLRenderer SRGBColorSpace + DPR verrouillé (anti WebKit #219780)
│   │   ├── InputManager.ts        # Clavier/Souris (PointerLock défensif + fallback) + Nipple.js + Gamepad
│   │   ├── AssetLoader.ts         # GLTF/GLB + Draco + KTX2 (/basis/) + Meshopt + compileAsync() + PMREM
│   │   ├── HardwareProbe.ts       # Sonde matérielle adaptative CPU/GPU (0 timer GPU, garde-fou iOS)
│   │   ├── MemoryManager.ts       # Registre scopé (.dispose() + reset canvas 2D hors écran iOS Jetsam)
│   │   ├── EventBus.ts            # Bus typé extensible par TypeScript declaration merging
│   │   └── DebugOverlay.ts        # Panneau ² / @ / P lazy-loaded (Stats.js, lil-gui, VRAM, Noclip)
│   ├── modules/                   # Modules optionnels découplés (ServiceToken, 0 Ko si non importé)
│   │   ├── BasicCameraRig.ts      # Caméra légère FPS / TPS (sans BVH)
│   │   ├── BasicCharacterController.ts # Contrôleur planaire léger X/Z (sans BVH)
│   │   ├── BVHColliderRegistry.ts # Collisions statiques three-mesh-bvh (COL_, capsule & raycast)
│   │   ├── CharacterController.ts # Contrôleur capsule BVH (gravité, saut, pentes/marches, 60/120 Hz)
│   │   ├── CameraRig.ts           # Rig multi-modes (fps, tps, chase, free) + anti-clipping mural BVH
│   │   ├── rapier/                # Sous-chemin isolé (@stagecore/engine/modules/rapier, 0 Ko si non importé)
│   │   │   ├── RapierVehicleModule.ts # Véhicule raycast Rapier3D WASM, déterminisme 60/120 Hz, world.free()
│   │   │   └── index.ts           # Point d'entrée dédié Rapier (jamais ré-exporté dans core)
│   │   ├── audio/                 # Sous-chemin isolé (@stagecore/engine/modules/audio, 0 Ko si non importé)
│   │   │   ├── SpatialAudio.ts    # Audio spatial Web Audio API, reprise Safari iOS "interrupted", modulation secteur
│   │   │   └── index.ts
│   │   ├── ui/                    # Sous-chemin isolé (@stagecore/engine/modules/ui, 0 Ko si non importé)
│   │   │   ├── DialogueBridge.ts  # Pont headless interactifs & dialogues via EventBus (0 framework UI)
│   │   │   └── index.ts
│   │   ├── map/                   # Sous-chemin isolé (@stagecore/engine/modules/map, 0 Ko si non importé)
│   │   │   ├── OrbitalCameraRig.ts         # Caméra orbitale vue carte / diorama (damping 60/120 Hz, bounds)
│   │   │   ├── PointerGestureController.ts # Arbitrage Pointer Events multi-touch / souris / manette & raycast 0 alloc
│   │   │   ├── DynamicInstancePool.ts      # Pool GPU dynamique sur THREE.InstancedMesh (free-list O(1), commit sale)
│   │   │   ├── HeightmapChunkGrid.ts       # Grille d'élévation 2D en chunks sales, pinceaux, flat-area & Base64
│   │   │   ├── GridFlowField.ts            # Champ de vecteurs Dijkstra 2D générique (0 alloc/frame en sampleDirection)
│   │   │   └── index.ts
│   │   └── storage/               # Sous-chemin isolé (@stagecore/engine/modules/storage, 0 Ko si non importé)
│   │       ├── types.ts           # Contrat agnostique IStorageDriver, SaveEnvelope, SnapshotMeta, migrations
│   │       ├── MemoryStorageDriver.ts # Driver mémoire pour Vitest et fallback hors navigateur
│   │       ├── IndexedDBDriver.ts # Driver IndexedDB natif 0 dépendance (ouverture paresseuse)
│   │       ├── SaveManager.ts     # Sauvegarde atomique, checksum FNV-1a, rotation snapshots & rollback anti-corruption
│   │       └── index.ts
│   ├── world/                     # Couche spatiale & culling CPU (tree-shakeable, 0 Ko si non importé)
│   │   ├── types.ts               # SectorNode, PortalEdge, SectorVolume, ColliderNode, Stats
│   │   ├── BlenderSceneParser.ts  # Parseur glTF/Blender SEC_/PRT_/COL_/VOL_ + garde-fous pipeline
│   │   ├── PortalCuller.ts        # Traversée BFS CPU en fenêtre NDC (0 alloc/frame, helpers Debug)
│   │   ├── InstancedBatcher.ts    # Batching local par secteur (THREE.InstancedMesh, EXT_mesh_gpu_instancing)
│   │   ├── DistanceCuller.ts      # Culling par distance des props PROP_ coopérant avec PortalCuller
│   │   └── index.ts               # Point d'entrée public (@stagecore/engine/world)
│   └── sandbox/
│       ├── main.ts                # Scène multi-secteurs procédurale + piste véhicule + stress-test VRAM (² / @ / P / L / E)
│       └── map-main.ts            # Démonstrateur vue carte (/map-sandbox.html) : chunks, flow field, foule 200 & IndexedDB
└── tests/
    ├── core.test.ts               # Tests unitaires noyau (EventBus, EngineLoop, MemoryManager, InputManager, Planaire)
    ├── portal-culling.test.ts     # Tests parseur Blender, BFS NDC, cycles & benchmark (< 0,5 ms)
    ├── world-batching.test.ts     # Tests InstancedBatcher local par secteur & DistanceCuller
    ├── hardware-probe.test.ts     # Tests HardwareProbe (CPU/GPU/iOS) & AssetLoader (KTX2/Meshopt/PMREM)
    ├── bvh-character-camera.test.ts # Tests collisions BVH, déterminisme 60/120 Hz & anti-clipping caméra
    ├── rapier-vehicle.test.ts     # Tests RapierVehicleModule WASM, freinage, déterminisme 60/120 Hz & world.free()
    ├── spatial-audio-ui.test.ts   # Tests reprise AudioContext iOS "interrupted", gain secteur & DialogueBridge
    ├── map-camera-gestures.test.ts # Tests OrbitalCameraRig (60/120 Hz), PointerGestureController & DynamicInstancePool
    ├── map-terrain-flowfield.test.ts # Tests HeightmapChunkGrid (chunks, pinceaux, Base64) & GridFlowField (Dijkstra)
    └── storage-snapshots.test.ts  # Tests SaveManager atomique, corruption/rollback, rotation & migrations v1->v3
```

---

## Conventions Blender / glTF (`src/world/`)

La couche `src/world/` repose sur une nomenclature stricte exportée depuis Blender :

| Préfixe | Type glTF | Rôle dans StageCore | Métadonnées `userData` / `extras` |
| :--- | :--- | :--- | :--- |
| `SEC_<ZoneId>` | Empty / Groupe racine | Conteneur visuel exclusif d'un secteur | `chunkUrl`, `ambientGain` |
| `PRT_<ZoneA>__<ZoneB>` | Quad planaire (2 triangles) | Portail reliant deux secteurs (masqué au parsing, fenêtre NDC) | `twoSided`, `isOpen` |
| `COL_<ZoneId>` | Maillage simplifié | Collider statique masqué dès le parsing (`visible = false`), prêt v0.3 | `surfaceTag` |
| `VOL_<ZoneId>` | Boîte / volume convexe | Délimite l'appartenance caméra (résolution par priorité) | `priority` |
| `PROP_<Name>` | Maillage décoratif léger | Soumis au `DistanceCuller` (exclu du batching statique) | `cullDistance` |

- **Batching local par secteur (`InstancedBatcher`) :** regroupe automatiquement les maillages statiques partageant le même couple `(geometry, material)` **au sein de chaque `SEC_<ZoneId>`** en `THREE.InstancedMesh` (sans jamais fusionner deux secteurs distincts), préserve les `InstancedMesh` natifs (`Alt+D` / `EXT_mesh_gpu_instancing`) et suit les ressources créées dans `MemoryManager` sous le scope `sector:<zoneId>`. Pour exclure un objet dynamique ou spécifique du batching, définir `userData.noBatch = true`.
- **Culling par distance (`DistanceCuller`) :** masque les objets `PROP_` (ou portant `userData.cullDistance`) au-delà de leur rayon seuil via `distanceToSquared()` sans allocation par frame, en ignorant automatiquement les secteurs déjà masqués par `PortalCuller`.

> [!WARNING]
> **Garde-fou pipeline glTF :** les optimiseurs glTF aplatissent souvent la hiérarchie et suppriment les `extras` par défaut, ce qui casse le Sector/Portal Culling. Imposez toujours :
> - `gltf-transform optimize --flatten false --join false`
> - `gltfpack -ke` (conservation des `extras` et des nœuds nommés)

---

## Garde-fous Safari iOS & Adaptation matérielle (v0.1 → v0.2)

1. **WebKit Bug #219780 (fuite mémoire au redimensionnement `<canvas>`) :** `RendererManager` verrouille le `pixelRatio` au boot (`Math.min(window.devicePixelRatio, 1.5)`), et `HardwareProbe` garantit sur iOS/WebKit qu'au plus **un seul** ajustement de DPR après la sonde initiale est autorisé (zéro `setPixelRatio`/`setSize` en boucle).
2. **Sonde matérielle sans timer GPU (`HardwareProbe`) :** mesure `cpuFrameMs` et `frameIntervalMs` sur fenêtre glissante pré-allouée (`Float32Array`, 0 allocation/frame), distingue `cpu`, `gpu-fill` et `gpu-vertex` sans jamais utiliser `EXT_disjoint_timer_query_webgl2`, et émet `'hardware:tierChanged'` sur l'`EventBus` (ex. pilotage automatique de `DistanceCuller`).
3. **Pipeline KTX2 / Meshopt / `compileAsync()` (`AssetLoader`) :** transcodeur Basis Universal auto-hébergé dans `public/basis/`, décodage `KHR_texture_basisu` + `EXT_meshopt_compression` en lazy-loading, normalisation des matériaux bakés Three.js r152+ (`uv1`, `SRGBColorSpace`), précompilation shaders `renderer.compileAsync()` et helpers `PMREMGenerator` suivis par `MemoryManager`.
4. **Protection Jetsam (surfaces canvas 2D) :** `MemoryManager` remet explicitement à zéro (`width = 0; height = 0`) les `<canvas>` 2D hors écran et appelle `.close()` sur les `ImageBitmap` avant `.dispose()` de chaque texture.
5. **Déterminisme 60 Hz / 120 Hz ProMotion :** `EngineLoop` découple `onFixedUpdate(fixedDt)` de `onUpdate(dt, alpha, ctx)` avec clamp anti-spiral of death.
6. **Pointer Lock défensif :** `InputManager` tente `requestPointerLock({ unadjustedMovement: true })` avec repli automatique sans option puis fallback drag-to-look souris/tactile.

---

## Commandes

```bash
# Installer les dépendances
npm install

# Lancer le serveur de développement (2 sandboxes : / et /map-sandbox.html)
npm run dev
#   • /                 -> Sandbox v0.3 (FPS / TPS / Véhicule Rapier / Portails)
#   • /map-sandbox.html -> Sandbox Vue Carte (Multi-touch / Terrain chunks / Foule / IndexedDB)

# Vérification TypeScript strict
npx tsc --noEmit

# Exécuter les tests unitaires Vitest
npm test

# Build production du Sandbox + rapport Rollup (dist/stats.html)
npm run build

# Build noyau pur pour vérifier le tree-shaking (dist-core/stats.html)
npm run build:core

# Build noyau + BVH uniquement pour prouver 0 octet de Rapier WASM (dist-bvh/stats.html)
npm run build:bvh-only
```

### Raccourcis dans le Sandbox

| Touche | Action |
| :--- | :--- |
| `ZQSD` / `WASD` / Flèches / Stick gauche | Déplacement strictement planaire (X/Z) |
| Clic + souris / Glisser / Stick droit | Regard caméra (`yaw` / `pitch`) |
| `Espace` / `A` | Saut vertical |
| `Shift` | Sprint |
| `V` | Basculer la vue caméra (`FPS` <-> `TPS` uniquement ; mode `CHASE` automatique en véhicule) |
| `F` | Monter / descendre du véhicule Rapier3D (bascule automatique `CharacterController` ↔ `RapierVehicleModule` & caméra `CHASE`) |
| `G` | Interagir avec la borne StageCore / faire avancer le dialogue (`DialogueBridge`) |
| `E` | Ouvrir / fermer la porte du portail `PRT_Couloir__SalleSecrete` (occlusion dynamique) |
| `L` | Charger / décharger le groupe scopé (`sandbox:stress`) |
| `²` / `@` / `P` (ou bouton HUD) | Ouvrir/fermer `DebugOverlay` (`Stats.js`, `lil-gui`, VRAM, `Noclip`, wireframes portails & temps BFS) |

---

## Feuille de route

- **v0.1 — Noyau strict & extraction (Terminé)** :
  - `StageEngine`, `EngineLoop`, `RendererManager`, `InputManager`, `AssetLoader`, `MemoryManager`, `EventBus`, `DebugOverlay` (`²` / `@` / `P`), `BasicCameraRig` + `BasicCharacterController` planaire X/Z, Sandbox procédural, tests Vitest, audit `rollup-plugin-visualizer`.
- **v0.2 — Optimisation Monde & adaptation (Terminé)** :
  - CI GitHub Actions (#1), Parser Blender (`SEC_`, `PRT_`, `COL_`, `VOL_`) + BFS Portal Culling CPU (#2), `InstancedBatcher` local par secteur (`EXT_mesh_gpu_instancing`) + `DistanceCuller` (#3), `KTX2` (`/basis/`) + `Meshopt` + `compileAsync()` + `uv1` + `PMREMGenerator` + `HardwareProbe` iOS-safe (#4).
- **v0.3 — Modules optionnels & physique hybride (Terminé)** :
  - `BVHColliderRegistry` (`three-mesh-bvh`), `CharacterController` (gravité, saut, pentes/marches, déterminisme 60/120 Hz) & `CameraRig` multi-modes (`fps`, `tps`, `chase`, `free`) avec anti-clipping mural (#9 — **Livré**).
  - `RapierVehicleModule` (`@stagecore/engine/modules/rapier`, `@dimforge/rapier3d-compat`, audit tree-shaking 0 Ko `build:bvh-only` & `build:core` — #10 — **Livré**).
  - `SpatialAudio` (`@stagecore/engine/modules/audio`, reprise état `"interrupted"` Safari iOS #231105, modulation secteur) & `DialogueBridge` (`@stagecore/engine/modules/ui`, pont headless EventBus — #11 — **Livré**).
- **v0.4 — Vue carte, multi-touch & persistance locale (Terminé)** :
  - `@stagecore/engine/modules/map` (`OrbitalCameraRig`, `PointerGestureController`, `DynamicInstancePool` — #35 — **Livré**).
  - `@stagecore/engine/modules/storage` (`IStorageDriver`, `SaveManager` atomique avec snapshots/rollback anti-corruption & migrations, `IndexedDBDriver`, `MemoryStorageDriver`, audit tree-shaking CI 0 Ko — #37 — **Livré**).

- **v0.4.1 — Briques terrain/foule, correctif pointeur & mini-sandbox vue carte (Terminé)** :
  - `enablePointerLook` sur `InputManager` / `StageEngine` pour éviter tout conflit de drag avec `PointerGestureController`.
  - `HeightmapChunkGrid` (grille 2D par chunks sales, pinceaux, `findFlatArea`, sérialisation Base64) & `GridFlowField` (Dijkstra 0 alloc/frame) dans `@stagecore/engine/modules/map`.
  - Démonstrateur neutre `/map-sandbox.html` (`src/sandbox/map-main.ts`) validant caméra orbitale, multi-touch, 16 chunks terrain, foule `DynamicInstancePool` (200 entités) et persistance `SaveManager` + `IndexedDBDriver`.

### Statut de validation

- **Validé en CI & desktop :** `tsc --noEmit`, 67/67 tests unitaires Vitest (`EventBus`, `EngineLoop`, `MemoryManager`, `InputManager`, `PortalCuller`, `InstancedBatcher`, `HardwareProbe`, `CharacterController`, `RapierVehicleModule`, `SpatialAudio`, `DialogueBridge`, `OrbitalCameraRig`, `PointerGestureController`, `DynamicInstancePool`, `HeightmapChunkGrid`, `GridFlowField`, `SaveManager`), tree-shaking 0 Ko (`build:core`, `build:bvh-only`) et sandboxes interactifs (`/` et `/map-sandbox.html`).
- **Reste à valider sur matériel réel (Issue #27) :** endurance Safari iOS sur iPhone réel (WebKit #219780, Jetsam, reprise `AudioContext` `"interrupted"` après verrouillage écran) et tests manette physique (`Gamepad API`).

---

## Workflow Git & Contribution

Le dépôt applique une discipline stricte :

**`1 Issue = 1 branche dédiée (feat/..., fix/..., ci/...) = 1 Pull Request validée par la CI avant fusion sur main`**

1. Créer ou sélectionner une Issue GitHub décrivant le périmètre et les critères d'acceptation.
2. Créer une branche dédiée depuis `main` (`feat/...`, `fix/...`, `ci/...`, `docs/...`).
3. Respecter les **Conventional Commits** et vérifier localement `npm run typecheck`, `npm test`, `npm run build` et `npm run build:core`.
4. Ouvrir une Pull Request référençant l'Issue (`Closes #<numéro>`) et attendre que tous les checks GitHub Actions soient verts avant de fusionner (`squash & merge`).
