# Crédits & Attributions — StageCore

## Auteur principal
- **Justin Bandiola** ([`@Justinbdna`](https://github.com/Justinbdna)) — Conception, architecture modulaire, implémentation TypeScript et maintien du projet **StageCore**.

## Inspiration technique
- **Popcorn Disney** — Les retours d'expérience terrain issus du développement et de l'optimisation de *Popcorn Disney* (gestion mémoire VRAM sur Safari iOS, chargement Draco, entrées hybrides clavier/tactile/manette et discipline de rendu WebGL2) ont inspiré la conception de StageCore, réécrit de zéro en TypeScript strict sans réutilisation de code métier ni d'assets.

## Dépendances open-source
StageCore s'appuie sur les bibliothèques open-source suivantes :
- [**Three.js**](https://threejs.org/) (`three`) — Moteur de rendu WebGL2 / graphe de scène 3D (licence MIT).
- [**three-mesh-bvh**](https://github.com/gkjohnson/three-mesh-bvh) — Accélération BVH pour les collisions capsule et le raycasting anti-clipping caméra (licence MIT).
- [**Rapier3D**](https://rapier.rs/) (`@dimforge/rapier3d-compat`) — Moteur physique WASM rigide & véhicule raycast optionnel (licence Apache-2.0).
- [**Nipple.js**](https://yoannmoinet.github.io/nipplejs/) (`nipplejs`) — Joystick virtuel tactile pour appareils mobiles (licence MIT).
- [**lil-gui**](https://lil-gui.georgealways.com/) (`lil-gui`) — Panneau de contrôle debug léger chargé à la demande (licence MIT).
- [**Stats.js**](https://github.com/mrdoob/stats.js/) (via `three/examples/jsm/libs/stats.module.js`) — Moniteur FPS / temps de frame (licence MIT).
- [**Vite**](https://vite.dev/) — Bundler ES modules et tree-shaking Rollup (licence MIT).
- [**Vitest**](https://vitest.dev/) — Framework de tests unitaires (licence MIT).
