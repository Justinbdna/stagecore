# StageCore (v0.1)

**StageCore** est un micro-moteur 3D modulaire en **TypeScript strict pur** (sans React, sans éditeur visuel propriétaire), bâti sur **Vite** et **Three.js (WebGL2)** avec une discipline stricte d'optimisation **Safari iOS / mobile**.

Issu d'une extraction chirurgicale des briques techniques éprouvées de *Popcorn Disney*, StageCore est 100 % générique et exempt de tout asset ou logique métier spécifique.

> Référence d'architecture complète : [`docs/ARCHITECTURE_AUDIT.md`](docs/ARCHITECTURE_AUDIT.md)

---

## Architecture v0.1

StageCore repose sur une architecture **`IStageModule` orientée services** avec `"sideEffects": false` pour un tree-shaking à **0 Ko** des modules non importés.

```text
stagecore/
├── docs/
│   └── ARCHITECTURE_AUDIT.md      # Bible d'architecture (audit Deep Research & garde-fous iOS)
├── public/
│   └── draco/                     # Décodeurs Draco auto-hébergés (alignés sur Three.js)
├── src/
│   ├── core/                      # Noyau strict (0 import statique vers src/modules/)
│   │   ├── types.ts               # IStageModule, StageEngineContext, ServiceToken, StageEventMap
│   │   ├── StageEngine.ts         # Orchestrateur orienté services (engine.use(module))
│   │   ├── EngineLoop.ts          # Pas fixe (fixedDt) découplé + fraction d'interpolation alpha
│   │   ├── RendererManager.ts     # WebGLRenderer SRGBColorSpace + DPR verrouillé (anti WebKit #219780)
│   │   ├── InputManager.ts        # Clavier/Souris (PointerLock défensif + fallback) + Nipple.js + Gamepad
│   │   ├── AssetLoader.ts         # GLTF/GLB + Draco (prêt Meshopt/KTX2) + tracking MemoryManager
│   │   ├── MemoryManager.ts       # Registre scopé (.dispose() + reset canvas 2D hors écran iOS Jetsam)
│   │   ├── EventBus.ts            # Bus typé extensible par TypeScript declaration merging
│   │   └── DebugOverlay.ts        # Panneau F3 lazy-loaded (Stats.js, lil-gui, VRAM, Noclip)
│   ├── modules/                   # Modules optionnels découplés (ServiceToken)
│   │   ├── BasicCameraRig.ts      # Caméra FPS / TPS
│   │   └── BasicCharacterController.ts # Déplacement strictement planaire X/Z (dérivé du yaw)
│   └── sandbox/
│       └── main.ts                # Scène procédurale + stress-test VRAM scopé (F3 / touche L)
└── tests/
    └── core.test.ts               # Tests unitaires Vitest (EventBus, EngineLoop, MemoryManager, Planaire)
```

---

## Garde-fous Safari iOS intégrés dès la v0.1

1. **WebKit Bug #219780 (fuite mémoire au redimensionnement `<canvas>`) :** `RendererManager` verrouille le `pixelRatio` **une seule fois au boot** (`Math.min(window.devicePixelRatio, 1.5)`) et interdit tout redimensionnement dynamique dans la boucle de rendu.
2. **Protection Jetsam (surfaces canvas 2D) :** `MemoryManager` remet explicitement à zéro (`width = 0; height = 0`) les `<canvas>` 2D hors écran et appelle `.close()` sur les `ImageBitmap` avant `.dispose()` de chaque texture.
3. **Déterminisme 60 Hz / 120 Hz ProMotion :** `EngineLoop` découple `onFixedUpdate(fixedDt)` de `onUpdate(dt, alpha, ctx)` avec clamp anti-spiral of death.
4. **Pointer Lock défensif :** `InputManager` tente `requestPointerLock({ unadjustedMovement: true })` avec repli automatique sans option puis fallback drag-to-look souris/tactile.

---

## Commandes

```bash
# Installer les dépendances
npm install

# Lancer le serveur de développement (Sandbox procédural)
npm run dev

# Vérification TypeScript strict
npx tsc --noEmit

# Exécuter les tests unitaires Vitest
npm test

# Build production du Sandbox + rapport Rollup (dist/stats.html)
npm run build

# Build noyau pur pour vérifier le tree-shaking (dist-core/stats.html)
npm run build:core
```

### Raccourcis dans le Sandbox

| Touche | Action |
| :--- | :--- |
| `ZQSD` / `WASD` / Flèches / Stick gauche | Déplacement strictement planaire (X/Z) |
| Clic + souris / Glisser / Stick droit | Regard caméra (`yaw` / `pitch`) |
| `Espace` / `A` | Saut vertical |
| `Shift` | Sprint |
| `V` | Basculer FPS / TPS |
| `L` | Charger / décharger le groupe scopé (`sandbox:stress`) |
| `F3` | Ouvrir/fermer `DebugOverlay` (`Stats.js`, `lil-gui`, VRAM, `Noclip`, cycle 10× VRAM) |

---

## Feuille de route

- **v0.1 — Noyau strict & extraction (Actuel)** :
  - `StageEngine`, `EngineLoop`, `RendererManager`, `InputManager`, `AssetLoader`, `MemoryManager`, `EventBus`, `DebugOverlay` (`F3`), `BasicCameraRig` + `BasicCharacterController` planaire X/Z, Sandbox procédural, tests Vitest, audit `rollup-plugin-visualizer`.
- **v0.2 — Optimisation Monde & adaptation** :
  - Parser Blender (`SEC_`, `PRT_`, `COL_`, `VOL_`), BFS Portal Culling CPU, `InstancedBatcher` local par secteur (`EXT_mesh_gpu_instancing`), `DistanceCuller`, pipeline baké `uv1` + `PMREMGenerator` + `compileAsync()`, sonde DPR & paliers matériels sans resize canvas iOS.
- **v0.3 — Modules optionnels & physique hybride** :
  - `CharacterController` sur `three-mesh-bvh`, `CameraRig` anti-clipping BVH, `RapierVehicleModule` (`@dimforge/rapier3d-compat`), `SpatialAudio` (reprise état `"interrupted"` Safari iOS), pont UI/Dialogues.

---

## Workflow Git & Contribution

Le dépôt applique une discipline stricte :

**`1 Issue = 1 branche dédiée (feat/..., fix/..., ci/...) = 1 Pull Request validée par la CI avant fusion sur main`**

1. Créer ou sélectionner une Issue GitHub décrivant le périmètre et les critères d'acceptation.
2. Créer une branche dédiée depuis `main` (`feat/...`, `fix/...`, `ci/...`, `docs/...`).
3. Respecter les **Conventional Commits** et vérifier localement `npm run typecheck`, `npm test`, `npm run build` et `npm run build:core`.
4. Ouvrir une Pull Request référençant l'Issue (`Closes #<numéro>`) et attendre que tous les checks GitHub Actions soient verts avant de fusionner (`squash & merge`).
