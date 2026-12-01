# StageCore : Audit architectural et feuille de route technique d'un micro-moteur 3D modulaire

> Document de référence issu de l'audit Deep Research. Il sert de bible d'architecture pour les interfaces TypeScript, les garde-fous Safari iOS et la feuille de route v0.1 / v0.2 / v0.3.

StageCore comble un interstice précis parmi les moteurs et frameworks 3D web évalués : aucun projet open-source analysé ne réunit aujourd'hui un socle TypeScript pur (sans React ni éditeur propriétaire), un *Sector / Portal Culling* déterministe, une discipline stricte de libération VRAM calibrée pour éviter les crashs Jetsam sur Safari iOS, une couche d'entrée unifiée clavier/tactile/manette et un mécanisme d'adaptation matérielle. Conçu dans la continuité et l'inspiration des enseignements techniques d'un jeu de production (*Popcorn Disney*), ce socle original constitue un levier majeur face aux moteurs généralistes conçus de manière spéculative, à condition d'éviter le syndrome du second système et de corriger dès le cahier des charges trois hypothèses matérielles intenables sur navigateur.

Une analyse sans complaisance impose en effet **trois rectifications architecturales** avant d'écrire la v0.1 :

1. **Profilage GPU temps réel (`EXT_disjoint_timer_query_webgl2`) :** inutilisable en production multi-navigateurs — sa disponibilité terrain tombe à 0,21 % sur Safari et 0,06 % sur Firefox — et se heurte aux architectures mobiles TBDR (*Tile-Based Deferred Rendering*). L'adaptation matérielle doit donc reposer sur des heuristiques CPU couplées à une sonde de résolution, tout en **proscrivant le redimensionnement dynamique du `<canvas>` WebGL sur iOS** (source d'une fuite mémoire documentée dans WebKit #219780).
2. **Web Workers dynamiques :** le déport dynamique de calculs spatiaux vers des Web Workers rencontre le coût de copie `postMessage` et la contrainte des en-têtes HTTP d'isolation inter-origines (COOP/COEP) exigés par `SharedArrayBuffer`. Les Workers doivent être cantonnés au décodage asynchrone d'actifs (Draco, Meshopt, KTX2) ou à un module physique asynchrone dédié.
3. **Pipeline Blender/glTF :** la chaîne d'export doit impérativement neutraliser l'aplatissement hiérarchique et la suppression des métadonnées `extras` pratiqués par défaut par `gltf-transform` (`--flatten false --join false`) et `gltfpack` (`-ke`), tout en mettant à jour les matériaux bakés vers la convention `uv1` et `THREE.SRGBColorSpace` introduite depuis Three.js r152.

---

## 1. Analyse comparative et vérification de positionnement

| Solution | Licence et modèle | Couplage framework / éditeur | Culling spatial et gestion VRAM Safari | Input hybride (Clavier / Tactile / Gamepad) | Adaptation CPU/GPU et physique |
| :--- | :--- | :--- | :--- | :--- | :--- |
| **StageCore (cible)** | Open-source (TypeScript pur) | Aucun (Vite + Three.js pur) | Sector/Portal déterministe + `.dispose()` scopé + KTX2 | Natif unifié (`Nipple.js` + Gamepad API + Clavier/Souris) | Heuristiques de frame + physique hybride (`three-mesh-bvh` + Rapier.js optionnel) |
| **Needle Engine** | Gratuit non-commercial (logo) ; Pro/Entreprise payant | Fork de Three.js, centré sur Unity/Blender et Needle Cloud | Optimisation cloud et FastHDR ; pas de Portal Culling documenté | Composants d'interaction prêts à l'emploi | Rapier intégré, WebXR et iOS AR natifs |
| **Rogue Engine** | Propriétaire (« Fair License ») | Éditeur desktop Unity-like | Scènes pilotées par l'éditeur ; pas de portal culling ni garde-fou Safari | Framework multi-entrées avec pads tactiles | Packages optionnels (Rapier WASM) |
| **MavonEngine** | MIT (Early WIP) | TypeScript + Vite + Three.js, éditeur in-game | Culling réseau par distance + LOD eau/herbe ; VRAM non spécifiée | Gamepad (deadzones, vibrations) ; pas de Nipple.js | Client-serveur autoritaire (WebRTC + Rapier3D intégré) |
| **R3F + ecctrl + @react-three/rapier** | MIT (R3F) | Couplé à React | À implémenter manuellement ; cycle de vie lié à React | `ecctrl` focalisé contrôleur capsule/véhicule sur Rapier | Rapier WASM systématique via JSX |
| **Threlte** | Open-source | Couplé à Svelte | Cache `useLoader` anti-doublons, sans portal culling natif | À assembler manuellement | Intégrations modulaires dépendantes de Svelte |
| **KAPLAY** | Open-source | Bibliothèque JS/TS autonome | Hors périmètre Three.js / culling 3D | API orientée jeux web rapides | Boucle intégrée non Three.js |
| **Babylon.js** | Open-source | Moteur complet autonome | Tree-shaking ES6 (~1,5–2,5 Mo brut / ~358–500 Ko gzip minimal rapportés) | Gestionnaires d'entrées et caméras intégrés | Décodeurs Draco/Meshopt/KTX2 via CDN, WebGPU |
| **PlayCanvas** | Open-source (runtime) | `AppBase` tree-shakeable par enregistrement explicite (`AppOptions`) | Tree-shaking strict ; Meshopt non supporté (guide 2026) | Systèmes d'entrée enregistrables dans `AppOptions` | Problèmes signalés de reprise audio après interruption iOS |

**USP de StageCore :** un micro-moteur 3D *client-first* en TypeScript pur sur Three.js standard, traitant dès son noyau les écueils réels du navigateur mobile (plafond Jetsam Safari iOS, fuite WebKit #219780, état audio `"interrupted"`, entrée hybride clavier/tactile/manette, Sector Culling CPU sans requête GPU) sans imposer ni framework UI, ni serveur multijoueur, ni éditeur propriétaire.

---

## 2. Faisabilité réelle de l'équilibrage CPU et GPU dans le navigateur

### L'impasse des compteurs GPU natifs
- `EXT_disjoint_timer_query_webgl2` est absente sur **plus de 99,5 % des terminaux mobiles et sous Safari** (0,21 % Safari, 0,22 % iOS, 0,49 % Android, 0,06 % Firefox).
- Les GPU mobiles **TBDR** (Apple Silicon inclus) rendent le chronométrage fin par passe inimplémentable (`timestamp-query is unimplementable on TBDR architectures`).
- Ne jamais rapatrier les résultats GPU vers le CPU en cours de boucle.

### Limites des Web Workers et `OffscreenCanvas`
- Une fois `transferControlToOffscreen()` appelé sur un `<canvas>`, la surface est cédée au Worker et ne peut plus basculer dynamiquement entre thread principal et Worker.
- `SharedArrayBuffer` impose `window.crossOriginIsolated === true` (COOP/COEP), bloquant le déploiement dans de nombreux `<iframe>` ou portails avec scripts tiers.
- Les Web Workers sont donc cantonnés au décodage asynchrone d'actifs (Draco, Meshopt, KTX2) ou à un module physique asynchrone dédié.

### Garde-fou critique Safari iOS — WebKit Bug #219780
Modifier répétitivement les propriétés `width` et `height` d'un `<canvas>` WebGL affiché sur iOS Safari provoque une fuite mémoire continue jusqu'à la terminaison du processus par Jetsam (~1,25 Go depuis <300 Mo).

**Règle impérative :** ne jamais appeler `renderer.setPixelRatio()` ou `renderer.setSize()` à répétition dans la boucle de rendu sur iOS. Verrouiller le DPR une seule fois au démarrage (`Math.min(window.devicePixelRatio, 1.5)` ou `1.0`), ou rendre dans un FBO pré-alloué fixe dont seul le viewport actif est ajusté (v0.2).

| Diagnostic matériel | Stratégies d'adaptation efficaces (Validées) | Anti-patterns à proscrire |
| :--- | :--- | :--- |
| **GPU Fillrate-bound** (iGPU, Retina/mobile) | Verrouiller le DPR au démarrage ou réduire le viewport sur un FBO pré-alloué fixe ; couper les passes coûteuses ; privilégier KTX2 ETC1S et éviter la transparence superposée. | Redimensionner continuellement `canvas.width`/`height` sur iOS Safari (fuite WebKit Bug #219780). |
| **GPU Vertex-bound** (saturation géométrique) | Resserrer les distances du DistanceCuller ; basculer les maillages lourds vers des variantes simplifiées en pré-build (`meshoptimizer`). | Tenter un rendu logiciel CPU ou des requêtes d'occlusion WebGL avec lecture bloquante GPU vers CPU. |
| **CPU-bound** (pilote WebGL, GC, logique) | Laisser Sector Culling et InstancedBatcher actifs en permanence ; réduire la cadence des modules secondaires (audio spatial, dialogues, IA) à 20–30 Hz tout en gardant caméra et entrées à 60 Hz. | Fusionner dynamiquement des géométries à chaud sur le thread principal (pics GC) ou envoyer un arbre BVH à un Worker via `postMessage` sans mémoire partagée. |

---

## 3. Architecture TypeScript optimale (`IStageModule` orienté services)

Un patron **`IStageModule` orienté services** est retenu face à un ECS SoA pur (`bitECS`) :
- **Tree-shaking à 0 Ko** avec `"sideEffects": false` dans `package.json`.
- **Zéro import statique** de modules optionnels par `StageEngine`, zéro registre par chaînes de caractères, et jamais de `import * as StageCore` passé à une fonction d'initialisation.
- **Interopérabilité directe** avec les graphes `Object3D` Three.js, `three-mesh-bvh` et `Rapier` sans couche de synchronisation permanente.
- **Pré-allocation** des vecteurs/matrices temporaires hors boucle pour minimiser la pression GC sur iOS.

### Contrats TypeScript de référence

```ts
import type * as THREE from 'three';

/**
 * Extensible côté jeu via TypeScript module augmentation :
 * declare module '@stagecore/core' {
 *   interface StageEventMap { 'pickup:collected': { score: number }; }
 * }
 */
export interface StageEventMap {
  'engine:ready': void;
  'engine:resize': { width: number; height: number; dpr: number };
  'sector:changed': { previous: string | null; current: string };
  'hardware:tierChanged': { reason: 'cpu' | 'gpu-fill' | 'gpu-vertex'; level: number };
  'memory:purged': { geometries: number; textures: number; scope: string };
}

export interface ITypedEventBus<TEvents extends Record<string, unknown> = StageEventMap> {
  on<K extends keyof TEvents>(event: K, handler: (payload: TEvents[K]) => void): () => void;
  once<K extends keyof TEvents>(event: K, handler: (payload: TEvents[K]) => void): () => void;
  emit<K extends keyof TEvents>(
    event: K,
    ...args: TEvents[K] extends void ? [] : [payload: TEvents[K]]
  ): void;
  clear(): void;
}

export interface DisposableResource {
  dispose(): void;
}

export interface IMemoryManager {
  track<T extends THREE.BufferGeometry | THREE.Material | THREE.Texture | DisposableResource>(
    resource: T,
    scope?: string
  ): T;
  trackObject3D(root: THREE.Object3D, scope?: string): void;
  releaseScope(scope: string): void;
  disposeAll(): void;
}

export interface IInputState {
  readonly moveX: number; // [-1..1] fusion clavier + Nipple.js + stick gauche gamepad
  readonly moveY: number; // [-1..1]
  readonly lookX: number;
  readonly lookY: number;
  isActionPressed(action: string): boolean;
  isActionJustPressed(action: string): boolean;
}

export type ServiceToken<T> = symbol & { readonly __type?: T };

export interface StageEngineContext {
  readonly scene: THREE.Scene;
  readonly renderer: THREE.WebGLRenderer;
  readonly camera: THREE.PerspectiveCamera;
  readonly events: ITypedEventBus;
  readonly memory: IMemoryManager;
  readonly input: IInputState;
  registerService<T>(token: ServiceToken<T>, instance: T): void;
  getService<T>(token: ServiceToken<T>): T | undefined;
}

export interface IStageModule {
  readonly id: string;
  readonly priority?: number; // Ex: Input = 0, Physics = 10, Character = 20, Camera = 30
  onInit?(ctx: StageEngineContext): void | Promise<void>;
  onFixedUpdate?(fixedDt: number, ctx: StageEngineContext): void;
  onUpdate?(dt: number, alpha: number, ctx: StageEngineContext): void;
  onResize?(width: number, height: number, ctx: StageEngineContext): void;
  onDispose?(ctx: StageEngineContext): void;
}
```

---

## 4. Conventions Blender / glTF, Sector / Portal Culling & Streaming (v0.2+)

| Préfixe Blender | Type glTF / Géométrie | Rôle dans StageCore | Métadonnées `extras` recommandées |
| :--- | :--- | :--- | :--- |
| `SEC_<ZoneId>` | Empty ou Groupe racine | Conteneur exclusif des maillages visuels et instances d'une zone | `chunkUrl`, `ambientGain` |
| `PRT_<ZoneA>__<ZoneB>` | Quad planaire simple (2 triangles) | Portail reliant deux secteurs ; ses 4 sommets monde définissent la fenêtre NDC | `twoSided`, `isOpen` |
| `COL_<ZoneId>` | Maillage simplifié invisible | Support de collision pour `three-mesh-bvh` ou Rapier (`visible = false` dès le parsing) | `surfaceTag` |
| `VOL_<ZoneId>` | Boîte ou volume convexe simple | Délimite la zone d'appartenance caméra | `priority` |

- **Pièges pipeline glTF :** imposer `--flatten false --join false` sur `gltf-transform optimize` et `-ke` sur `gltfpack` ; placer les instances Blender (`Alt+D` / `EXT_mesh_gpu_instancing`) à l'intérieur de chaque `SEC_<ZoneId>`.
- **Three.js r152+ :** convention `uv1` pour `lightMap` / `aoMap` (`channel = 1`), `THREE.SRGBColorSpace` par défaut.
- **Compression :** combiner Meshopt (`EXT_meshopt_compression`) + KTX2 (`KHR_texture_basisu`, ETC1S à 4 bits/pixel en VRAM, division par 8 de l'empreinte GPU).
- **Audio Safari iOS (v0.3) :** gérer explicitement `AudioContext.state === "interrupted"` via `visibilitychange` (`suspend()` puis `resume()`) + geste utilisateur (`touchend` / `pointerup`).

---

## 5. Feuille de route pragmatique et critères Go / No-Go

| Jalon | Périmètre livrable | Critères Go / No-Go |
| :--- | :--- | :--- |
| **v0.1 : Noyau strict et extraction** | `StageEngine`, `EngineLoop` (pas fixe + `alpha`), `RendererManager` (DPR verrouillé, garde-fou iOS #219780), `InputManager` (Clavier/Souris avec fallback `requestPointerLock` + `Nipple.js` + Gamepad API), `AssetLoader` (GLB + Draco prêt Meshopt/KTX2), `MemoryManager` scopé (avec purge canvas 2D Safari iOS), `EventBus` typé, `DebugOverlay` F3 (`Stats.js`, `lil-gui`, draw calls, VRAM, `noclip`), `BasicCameraRig` + `BasicCharacterController` planaire X/Z, Sandbox procédural. | 1. Zéro fuite GPU après 10 cycles chargement/déchargement scopé (`geometries` & `textures` revenus à 0 / valeur initiale). 2. `tsc --noEmit` & `npm run build` propres. 3. Audit Rollup (`rollup-plugin-visualizer`) confirmant le tree-shaking du noyau. 4. Tests unitaires Vitest verts. |
| **v0.2 : Optimisation Monde et adaptation** | Parser Blender `SEC_`/`PRT_`/`COL_`/`VOL_`, BFS Portal Culling CPU, InstancedBatcher local par secteur, DistanceCuller, pipeline baké `uv1` + `PMREMGenerator` + `compileAsync()`, DPR Probe et paliers CPU/GPU sans resize canvas iOS. | 1. Baisse mesurée de `renderer.info.render.calls`. 2. Temps moyen BFS < 0,5 ms/frame sur mobile modeste. 3. Stabilité 60 FPS sans croissance mémoire liée au redimensionnement. |
| **v0.3 : Modules optionnels et physique hybride** | `CameraRig` avancé (anti-clipping BVH, Chase Cam), `CharacterController` `three-mesh-bvh`, `RapierVehicleModule` (`@dimforge/rapier3d-compat`), `SpatialAudio` (reprise `"interrupted"`), pont UI/Dialogues. | 1. Tree-shaking vérifié à 0 Ko pour les modules non importés (Rapier WASM / SpatialAudio absents du bundle si non utilisés). 2. Déterminisme physique identique 60 Hz vs 120 Hz ProMotion. |

---

## Références clés de l'audit

- WebKit Bug #219780 — *Resizing on-screen WebGL canvas in iOS Safari causes memory leak* : https://bugs.webkit.org/show_bug.cgi?id=219780
- Web3D Survey — *`EXT_disjoint_timer_query_webgl2` support* : https://web3dsurvey.com/webgl2/extensions/EXT_disjoint_timer_query_webgl2
- Chrome Platform Status — *WebGPU timestamp queries* : https://chromestatus.com/feature/5136606877188096
- PlayCanvas — *Bundle Size and Tree Shaking (`AppBase`)* : https://developer.playcanvas.com/user-manual/engine/bundle-size/
- Three.js Migration Guide (r152 `SRGBColorSpace` / `uv1`) : https://github.com/mrdoob/three.js/wiki/Migration-Guide
- gltfpack & gltf-transform (`-ke`, `--flatten false --join false`) : https://meshoptimizer.org/gltf/ | https://compress-glb.com/blog/gltf-transform-optimize/
- WebKit Bug #231105 — *`AudioContext` interrupted state on iOS* : https://bugs.webkit.org/show_bug.cgi?id=231105
