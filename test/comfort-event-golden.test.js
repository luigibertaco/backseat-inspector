import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

import {
  createTripComfortEventDetector,
  detectComfortEvents,
  findNearestSpeedMetersPerSecond,
} from "../src/comfort-events.js";

// Golden output of the Comfort Event detector for one deterministic mixed
// synthetic Trip. It pins every event (type, timing, metrics, Event Motion
// Detail, order) so refactors of the detector can prove they change nothing.
// Regenerate only for an intended detection change (which also bumps
// COMFORT_EVENT_ALGORITHM.version): UPDATE_GOLDEN=1 node --test test/comfort-event-golden.test.js
const FIXTURE_PATH = fileURLToPath(new URL("./fixtures/comfort-events-golden.json", import.meta.url));
const T0 = 1_700_000_000_000;

test("streaming and batch detection reproduce the golden Comfort Event output for a mixed Trip", () => {
  const trip = goldenTrip();
  const batch = detectComfortEvents(trip);

  const detector = createTripComfortEventDetector({
    calibration: trip.calibration,
    mountingMode: trip.mountingMode,
    findSpeedMetersPerSecond: (timestamp) => findNearestSpeedMetersPerSecond(trip.streams.gps, timestamp),
  });
  const streamed = [];

  for (const sample of trip.streams.motion) {
    streamed.push(...detector.push(sample));
  }

  streamed.push(...detector.finish());

  assert.deepEqual(streamed, batch);
  assert.deepEqual(
    [...new Set(batch.map((event) => event.type))].sort(),
    [
      "abrupt-lateral-variation",
      "hard-braking",
      "rough-road-segment",
      "strong-acceleration",
      "uncomfortable-turn",
      "vertical-impact",
    ],
  );

  // JSON round-trip so the comparison matches what the fixture can hold.
  const actual = JSON.parse(JSON.stringify(batch));

  if (process.env.UPDATE_GOLDEN === "1") {
    writeFileSync(FIXTURE_PATH, `${JSON.stringify(actual, null, 2)}\n`);
  }

  assert.deepEqual(actual, JSON.parse(readFileSync(FIXTURE_PATH, "utf8")));
});

// Deterministic small sensor noise (linear congruential generator).
function createNoise(seed) {
  let state = seed;

  return (amplitude) => {
    state = (state * 1_664_525 + 1_013_904_223) % 4_294_967_296;
    return ((state / 4_294_967_296) * 2 - 1) * amplitude;
  };
}

/**
 * A ~40 s Trip calibrated with the phone slightly tilted on a console, with
 * GPS speed context, covering every Comfort Event type and the detector's
 * edge cases: a too-short braking segment (dropped), a long turn (during
 * detail reduced by the sample cap), an abrupt lateral swing, an isolated
 * vertical impact, a rough-road segment bridged across quieter readings, a
 * sample-rate change, a non-advancing and a non-finite timestamp, a recording
 * gap inside a braking segment, and a turn still open when the Trip ends
 * (post window incomplete).
 */
function goldenTrip() {
  const noise = createNoise(49);
  const motion = [];
  let timestamp = T0;

  const hold = (durationMs, acceleration, stepMs = 50) => {
    const end = timestamp + durationMs;

    for (; timestamp < end; timestamp += stepMs) {
      const accelerationValue = typeof acceleration === "function" ? acceleration(timestamp) : acceleration;
      const x = (accelerationValue.x ?? 0) + noise(0.08);
      const y = (accelerationValue.y ?? 0) + noise(0.08);
      const z = (accelerationValue.z ?? 0) + noise(0.08);

      motion.push({
        timestamp,
        acceleration: { x, y, z },
        accelerationIncludingGravity: { x: x + 0.3, y: y + 0.5, z: z + 9.79 },
        rotationRate: { alpha: noise(0.5), beta: noise(0.5), gamma: noise(0.5) },
        intervalMs: stepMs,
      });
    }
  };
  const quiet = (durationMs, stepMs) => hold(durationMs, {}, stepMs);

  quiet(1_000);
  hold(1_500, { y: -3.4 }); // hard braking
  quiet(1_000);
  hold(250, { y: -3.6 }); // too short: dropped
  quiet(1_000);
  hold(1_500, { y: 3.1 }); // strong acceleration
  quiet(1_000);
  hold(400, { x: 1.4 });
  hold(4_500, { x: 2.8 }); // long uncomfortable turn
  hold(400, { x: 1.3 });
  quiet(1_000);
  hold(300, { x: 3.4 }, 20); // abrupt lateral swing at a faster sample rate
  hold(300, { x: -3.4 }, 20);
  quiet(1_000, 20);
  hold(150, { z: 4.2 }); // isolated vertical impact
  quiet(1_500);

  // Rough road: a 2 Hz vertical vibration with a quieter stretch inside the
  // bridge gap, then a duplicate and a non-finite timestamp.
  const roughStart = timestamp;
  hold(800, (now) => ({ z: Math.floor((now - roughStart) / 250) % 2 === 0 ? 2.3 : -2.3 }));
  hold(150, { z: 0.4 });
  hold(800, (now) => ({ z: Math.floor((now - roughStart) / 250) % 2 === 0 ? 2.2 : -2.2 }));
  motion.push({ ...motion.at(-1), acceleration: { x: 0, y: 0, z: 9 } });
  motion.push({ ...motion.at(-1), timestamp: Number.NaN, acceleration: { x: 0, y: 9, z: 0 } });
  quiet(1_000);

  // Braking interrupted by a recording gap longer than the filter reset gap.
  hold(1_000, { y: -3.5 });
  timestamp += 1_500;
  hold(900, { y: -3.5 });
  quiet(1_000);

  // A turn still open when the Trip ends.
  hold(900, { x: -3.0 });

  const gps = [];

  for (let time = T0; time <= timestamp; time += 1_000) {
    gps.push({
      timestamp: time,
      latitude: 45 + (time - T0) / 1e7,
      longitude: -73 + (time - T0) / 1e7,
      speedMetersPerSecond: 8 + 4 * Math.sin((time - T0) / 5_000),
      accuracyMeters: 6,
    });
  }

  return {
    mountingMode: "horizontal-console",
    calibration: { placement: { gravity: { x: 0.3, y: 0.5, z: 9.79 } } },
    streams: { motion, gps },
  };
}
