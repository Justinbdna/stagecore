import * as THREE from 'three';
import { describe, expect, it } from 'vitest';
import { EngineLoop } from '../src/core/EngineLoop';
import {
  BVHColliderRegistry,
  CameraRig,
  CharacterController,
} from '../src/modules';
import { parseBlenderScene } from '../src/world';

function createBoxCollider(
  name: string,
  size: [number, number, number],
  pos: [number, number, number],
  surfaceTag = 'stone',
): THREE.Mesh {
  const mesh = new THREE.Mesh(
    new THREE.BoxGeometry(size[0], size[1], size[2]),
    new THREE.MeshBasicMaterial(),
  );
  mesh.name = name;
  mesh.position.set(pos[0], pos[1], pos[2]);
  mesh.userData = { surfaceTag };
  return mesh;
}

describe('BVHColliderRegistry + CharacterController + CameraRig (v0.3)', () => {
  it('bloque un personnage avançant contre un mur COL_ (aucune traversée)', () => {
    const world = new THREE.Group();
    const secRoom = new THREE.Group();
    secRoom.name = 'SEC_Arena';
    secRoom.add(new THREE.Mesh(new THREE.BoxGeometry(1, 1, 1)));
    world.add(secRoom);

    // Sol à y = 0 (épaisseur 0.4, sommet à y = 0)
    world.add(createBoxCollider('COL_Arena', [20, 0.4, 20], [0, -0.2, 0], 'floor'));
    // Mur solide à z = -3 (épaisseur 0.5 -> face avant à z = -2.75)
    world.add(createBoxCollider('COL_Arena__NorthWall', [20, 4, 0.5], [0, 2, -3], 'wall'));

    const graph = parseBlenderScene(world, { devWarnings: false });
    const registry = new BVHColliderRegistry();
    expect(registry.addColliderNodes(graph.colliders)).toBe(2);

    const controller = new CharacterController({
      colliderRegistry: registry,
      initialPosition: new THREE.Vector3(0, 0.05, 0),
      capsuleRadius: 0.4,
      moveSpeed: 6.5,
    });

    // Avance plein nord (-Z) pendant 1.5 seconde (90 steps à 60 Hz)
    for (let i = 0; i < 90; i++) {
      controller.stepFixed(1 / 60, 0, 1, 0, false, false);
    }

    const pos = controller.getPosition();
    // Face du mur à z = -2.75, rayon capsule = 0.4 -> centre ne doit jamais descendre sous ~-2.35
    expect(pos.z).toBeGreaterThan(-2.45);
    expect(controller.isGrounded).toBe(true);
  });

  it('garantit un déterminisme physique strict 60 Hz vs 120 Hz sur un saut via EngineLoop', () => {
    const runJumpSimulation = (fps: 60 | 120): { maxHeight: number; landingTimeSec: number } => {
      const registry = new BVHColliderRegistry();
      registry.addMesh(createBoxCollider('COL_Floor', [20, 0.4, 20], [0, -0.2, 0], 'floor'));

      const controller = new CharacterController({
        colliderRegistry: registry,
        initialPosition: new THREE.Vector3(0, 0.01, 0),
        jumpSpeed: 8.0,
        gravity: 20.0,
      });

      let simTimeSec = 0;
      let fixedStepIndex = 0;
      let maxHeight = 0;
      let hasLeftGround = false;
      let landingTimeSec = -1;

      const loop = new EngineLoop(
        {
          onFixedUpdate: (fixedDt) => {
            fixedStepIndex++;
            // Stabilise au sol pendant 2 ticks, puis déclenche le saut au tick 3
            const triggerJump = fixedStepIndex === 3;
            controller.stepFixed(fixedDt, 0, 0, 0, false, triggerJump);
            simTimeSec += fixedDt;

            const y = controller.getPosition().y;
            if (y > maxHeight) maxHeight = y;
            if (!controller.isGrounded && fixedStepIndex >= 3) {
              hasLeftGround = true;
            }
            if (hasLeftGround && controller.isGrounded && landingTimeSec < 0) {
              landingTimeSec = simTimeSec;
            }
          },
          onUpdate: () => {},
          onRender: () => {},
        },
        { fixedDt: 1 / 60 },
      );

      const frameDtSec = 1 / fps;
      const totalFrames = fps * 1.5; // 1.5 seconde simulée
      for (let i = 0; i < totalFrames; i++) {
        loop.tick(frameDtSec);
      }

      return { maxHeight, landingTimeSec };
    };

    const sim60 = runJumpSimulation(60);
    const sim120 = runJumpSimulation(120);

    expect(sim60.maxHeight).toBeGreaterThan(1.2);
    expect(sim60.landingTimeSec).toBeGreaterThan(0.5);
    expect(sim60.maxHeight).toBeCloseTo(sim120.maxHeight, 5);
    expect(sim60.landingTimeSec).toBeCloseTo(sim120.landingTimeSec, 5);
  });

  it('raccourcit la distance caméra en mode TPS devant un mur COL_ (anti-clipping)', () => {
    const registry = new BVHColliderRegistry();
    // Mur placé à z = +2.0 derrière le personnage (épaisseur 0.4 -> face avant à z = +1.8)
    registry.addMesh(createBoxCollider('COL_BackWall', [12, 4, 0.4], [0, 2, 2.0], 'wall'));

    const avatar = new THREE.Group();
    avatar.position.set(0, 0, 0);

    const camera = new THREE.PerspectiveCamera(70, 16 / 9, 0.1, 100);
    const rig = new CameraRig({
      mode: 'tps',
      target: avatar,
      colliderRegistry: registry,
      thirdPersonDistance: 5.0,
      shoulderOffset: 0,
      thirdPersonHeightOffset: 0,
      clipMargin: 0.25,
      initialYaw: 0,
      initialPitch: 0,
    });

    rig.applyTransform(camera, 1 / 60);

    expect(rig.isAntiClippingActive()).toBe(true);
    // La caméra doit être ramenée devant le mur (distance <= 1.8 - 0.25 = 1.55 m au lieu de 5.0 m)
    expect(rig.getActiveDistance()).toBeLessThan(1.7);
    expect(camera.position.z).toBeLessThan(1.8);
  });

  it('libère proprement les références BVH lors de onDispose()', () => {
    const registry = new BVHColliderRegistry();
    registry.addMesh(createBoxCollider('COL_Wall', [10, 4, 0.5], [0, 2, 2]));
    expect(registry.colliderCount).toBe(1);

    registry.onDispose();
    expect(registry.colliderCount).toBe(0);
  });
});
