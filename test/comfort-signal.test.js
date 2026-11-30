import test from "node:test";
import assert from "node:assert/strict";

import { createComfortSignal } from "../src/comfort-signal.js";

test("Comfort Signal smooths peaks and decays after a brief hold", () => {
  const signal = createComfortSignal({
    holdMs: 500,
    decayPerSecond: 0.5,
    smoothing: 1,
  });

  assert.equal(signal.snapshot().tone, "calm");

  const peak = signal.observeMotionSample({
    timestamp: 1000,
    acceleration: { x: 3.4, y: 0, z: 0 },
  });

  assert.equal(peak.tone, "strong");

  const held = signal.tick(1300);

  assert.equal(held.tone, "strong");

  const decayed = signal.tick(2500);

  assert.equal(decayed.tone, "noticeable");
  assert.ok(decayed.level < peak.level);
});

test("Comfort Signal maps motion intensity to threshold color tones", () => {
  const signal = createComfortSignal({ smoothing: 1 });

  assert.equal(
    signal.observeMotionSample({
      timestamp: 1000,
      acceleration: { x: 0.18, y: 0, z: 0 },
    }).tone,
    "calm",
  );
  assert.equal(
    signal.observeMotionSample({
      timestamp: 1100,
      acceleration: { x: 1.2, y: 0, z: 0 },
    }).tone,
    "noticeable",
  );
  assert.equal(
    signal.observeMotionSample({
      timestamp: 1200,
      acceleration: { x: 2.2, y: 0, z: 0 },
    }).tone,
    "uncomfortable",
  );
  assert.equal(
    signal.observeMotionSample({
      timestamp: 1300,
      acceleration: { x: 3.2, y: 0, z: 0 },
    }).tone,
    "strong",
  );
});

function gravityOnlySample(timestamp, { x = 0, y = 0, z = 9.81 } = {}) {
  return {
    timestamp,
    acceleration: null,
    accelerationIncludingGravity: { x, y, z },
  };
}

test("Comfort Signal stays calm for a stationary phone reporting only acceleration including gravity", () => {
  const signal = createComfortSignal({ smoothing: 1 });

  for (let timestamp = 1000; timestamp <= 6000; timestamp += 20) {
    assert.equal(
      signal.observeMotionSample(gravityOnlySample(timestamp, { x: 0.3, y: 9.6, z: 1.9 })).tone,
      "calm",
    );
  }
});

test("Comfort Signal still raises the level for a sudden jolt when only acceleration including gravity is available", () => {
  const signal = createComfortSignal({ smoothing: 1 });

  for (let timestamp = 1000; timestamp <= 3000; timestamp += 20) {
    signal.observeMotionSample(gravityOnlySample(timestamp));
  }

  const jolt = signal.observeMotionSample(gravityOnlySample(3020, { x: 3.4, y: 0, z: 9.81 }));

  assert.equal(jolt.tone, "strong");
});

test("Comfort Signal gravity estimate follows a slow orientation change at any sample rate", () => {
  for (const intervalMs of [10, 100]) {
    const signal = createComfortSignal({ smoothing: 1 });
    let tone = "calm";

    // Tilt the phone 90 degrees over 30 seconds.
    for (let elapsed = 0; elapsed <= 30000; elapsed += intervalMs) {
      const angle = (Math.PI / 2) * (elapsed / 30000);
      const sample = gravityOnlySample(1000 + elapsed, {
        x: 0,
        y: 9.81 * Math.sin(angle),
        z: 9.81 * Math.cos(angle),
      });

      tone = signal.observeMotionSample(sample).tone;
      assert.equal(tone, "calm", `interval ${intervalMs}ms at ${elapsed}ms`);
    }
  }
});

test("Comfort Signal ignores acceleration including gravity when acceleration is present", () => {
  const signal = createComfortSignal({ smoothing: 1 });

  const snapshot = signal.observeMotionSample({
    timestamp: 1000,
    acceleration: { x: 0.1, y: 0, z: 0 },
    accelerationIncludingGravity: { x: 0.1, y: 0, z: 9.81 },
  });

  assert.equal(snapshot.tone, "calm");
});
