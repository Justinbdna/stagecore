/**
 * Entrée minimale dédiée à l'audit tree-shaking (`npm run build:bvh-only`) :
 * importe uniquement le noyau `StageEngine` + les modules BVH (`BVHColliderRegistry`,
 * `CharacterController`, `CameraRig`) afin de prouver que `@dimforge/rapier3d-compat`
 * pèse strictement **0 octet** lorsqu'il n'est pas importé.
 */
export { StageEngine } from '../core/StageEngine';
export { BVHColliderRegistry } from './BVHColliderRegistry';
export { CameraRig } from './CameraRig';
export { CharacterController } from './CharacterController';
