import * as THREE from 'three';
import { describe, expect, it } from 'vitest';
import { EngineLoop } from '../src/core/EngineLoop';
import { EventBus } from '../src/core/EventBus';
import { RapierVehicleModule } from '../src/modules/rapier';

describe('RapierVehicleModule (@dimforge/rapier3d-compat)', () => {
  it('initialise RAPIER.init(), crée le véhicule et libère proprement world.free() dans onDispose()', async () => {
    const vehicle = new RapierVehicleModule({
      vehicleId: 'test-car',
      initialPosition: new THREE.Vector3(0, 0.85, 0),
      createFallbackGround: true,
    });

    expect(vehicle.isInitialized).toBe(false);
    await vehicle.initPhysics();
    expect(vehicle.isInitialized).toBe(true);
    expect(vehicle.isDisposed).toBe(false);

    vehicle.onDispose();
    expect(vehicle.isDisposed).toBe(true);
    expect(vehicle.isInitialized).toBe(false);
  });

  it("accélère sur l'axe attendu (-Z) puis ralentit franchement au freinage", async () => {
    const vehicle = new RapierVehicleModule({
      initialPosition: new THREE.Vector3(0, 0.8, 0),
      createFallbackGround: true,
    });
    await vehicle.initPhysics();

    try {
      // Laisse la suspension se stabiliser au sol (20 steps)
      for (let i = 0; i < 20; i++) {
        vehicle.stepFixed(1 / 60, 0, 0, true);
      }

      const startZ = vehicle.getChassisPosition().z;

      // Accélération plein gaz pendant 1 seconde (60 steps)
      for (let i = 0; i < 60; i++) {
        vehicle.stepFixed(1 / 60, 1, 0, false);
      }

      const posAfterAccel = vehicle.getChassisPosition();
      const speedAfterAccel = vehicle.speedKmh;

      // Avance le long de -Z et atteint une vitesse significative
      expect(posAfterAccel.z).toBeLessThan(startZ - 0.5);
      expect(speedAfterAccel).toBeGreaterThan(5);

      // Freinage pendant 1 seconde (60 steps)
      for (let i = 0; i < 60; i++) {
        vehicle.stepFixed(1 / 60, 0, 0, true);
      }

      const speedAfterBrake = vehicle.speedKmh;
      expect(speedAfterBrake).toBeLessThan(speedAfterAccel * 0.4);
    } finally {
      vehicle.onDispose();
    }
  });

  it('garantit un déterminisme strict 60 Hz vs 120 Hz sur 1 seconde via EngineLoop', async () => {
    const runAccelSim = async (
      fps: 60 | 120,
    ): Promise<{ z: number; speedKmh: number }> => {
      const vehicle = new RapierVehicleModule({
        initialPosition: new THREE.Vector3(0, 0.8, 0),
        createFallbackGround: true,
      });
      await vehicle.initPhysics();

      try {
        let fixedStep = 0;
        const loop = new EngineLoop(
          {
            onFixedUpdate: (fixedDt) => {
              fixedStep++;
              // 15 ticks de stabilisation puis 60 ticks d'accélération
              if (fixedStep <= 15) {
                vehicle.stepFixed(fixedDt, 0, 0, true);
              } else {
                vehicle.stepFixed(fixedDt, 1, 0, false);
              }
            },
            onUpdate: () => {},
            onRender: () => {},
          },
          { fixedDt: 1 / 60 },
        );

        const totalFrames = Math.round(fps * 1.25); // 1.25 s = 75 pas fixes exacts
        const frameDtSec = 1 / fps;
        for (let i = 0; i < totalFrames; i++) {
          loop.tick(frameDtSec);
        }

        return {
          z: vehicle.getChassisPosition().z,
          speedKmh: vehicle.speedKmh,
        };
      } finally {
        vehicle.onDispose();
      }
    };

    const sim60 = await runAccelSim(60);
    const sim120 = await runAccelSim(120);

    expect(sim60.speedKmh).toBeGreaterThan(5);
    expect(sim60.z).toBeCloseTo(sim120.z, 4);
    expect(sim60.speedKmh).toBeCloseTo(sim120.speedKmh, 4);
  });

  it("émet les événements typés 'vehicle:enter' et 'vehicle:exit' sur l'EventBus", () => {
    const events = new EventBus();
    const log: string[] = [];
    events.on('vehicle:enter', ({ vehicleId }) => log.push(`enter:${vehicleId}`));
    events.on('vehicle:exit', ({ vehicleId }) => log.push(`exit:${vehicleId}`));

    const vehicle = new RapierVehicleModule({ vehicleId: 'rally-01' });

    vehicle.enter(events);
    expect(vehicle.isOccupied).toBe(true);

    vehicle.exit(events);
    expect(vehicle.isOccupied).toBe(false);

    expect(log).toEqual(['enter:rally-01', 'exit:rally-01']);
    vehicle.onDispose();
  });
});
