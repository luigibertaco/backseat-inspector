import test from "node:test";
import assert from "node:assert/strict";

import { COMFORT_EVENT_ALGORITHM, createComfortEventDetector, detectComfortEvents } from "../src/comfort-events.js";
import { createTripDatasetExport } from "../src/trip-export.js";

const T0 = 1_700_000_000_000;

test("thresholds and filter constants are exported together with the bumped algorithm version", () => {
  assert.equal(COMFORT_EVENT_ALGORITHM.version, "comfort-v2");
  assert.ok(Object.isFrozen(COMFORT_EVENT_ALGORITHM));
  assert.ok(Object.isFrozen(COMFORT_EVENT_ALGORITHM.filter));
  assert.ok(Object.isFrozen(COMFORT_EVENT_ALGORITHM.hardBraking));
  assert.deepEqual(COMFORT_EVENT_ALGORITHM, {
    version: "comfort-v2",
    filter: {
      sustainedTimeConstantMs: 300,
      abruptLateralTimeConstantMs: 100,
      verticalTimeConstantMs: 20,
      resetGapMs: 1000,
    },
    jerkWindowMs: 150,
    hardBraking: { thresholdMetersPerSecondSquared: -2.7, minDurationMs: 400 },
    strongAcceleration: { thresholdMetersPerSecondSquared: 2.7, minDurationMs: 400 },
    uncomfortableTurn: { thresholdMetersPerSecondSquared: 2.2, minDurationMs: 500 },
    abruptLateralVariation: {
      deltaWindowMs: 300,
      deltaThresholdMetersPerSecondSquared: 2.4,
      jerkThresholdMetersPerSecondCubed: 9,
    },
    verticalImpact: { thresholdMetersPerSecondSquared: 3.5 },
    roughRoad: {
      thresholdMetersPerSecondSquared: 1.5,
      minSampleCount: 4,
      minDurationMs: 750,
      bridgeGapMs: 250,
      speedReductionThresholdMetersPerSecond: 1,
    },
  });
});

test("Trip exports and detected Comfort Events carry the algorithm version", () => {
  const [event] = detectComfortEvents(sampleScenario(60, (t) => ({ y: trapezoid(t, 1_000, 3_000, 300, -4) }), 5_000));
  const exported = createTripDatasetExport({ status: "finished", comfortEvents: [event] });

  assert.equal(event.type, "hard-braking");
  assert.equal(event.algorithmVersion, COMFORT_EVENT_ALGORITHM.version);
  assert.equal(exported.algorithmVersion, COMFORT_EVENT_ALGORITHM.version);
  assert.equal(event.metrics.filtered, true);
  assert.equal(event.metrics.filterTimeConstantMs, COMFORT_EVENT_ALGORITHM.filter.sustainedTimeConstantMs);
});

test("the same physical scenario sampled at 30, 60, and 100 Hz yields the same Comfort Events", () => {
  const results = [30, 60, 100].map((hz) => detectComfortEvents(sampleScenario(hz, physicalScenario, 24_000)));
  const expectedTypes = [
    "hard-braking",
    "uncomfortable-turn",
    "abrupt-lateral-variation",
    "vertical-impact",
    "rough-road-segment",
    "strong-acceleration",
  ];

  for (const events of results) {
    assert.deepEqual(
      events.map((event) => event.type),
      expectedTypes,
    );
  }

  const [reference, ...others] = results;

  for (const events of others) {
    events.forEach((event, index) => {
      const expected = reference[index];
      const peak = (candidate) =>
        candidate.metrics.peakMetersPerSecondSquared ?? candidate.metrics.lateralDeltaMetersPerSecondSquared;

      assert.ok(Math.abs(peak(event) - peak(expected)) <= 0.2, `${event.type} peak ${peak(event)} vs ${peak(expected)}`);
      assert.ok(
        Math.abs(event.metrics.peakAbsJerkMetersPerSecondCubed - expected.metrics.peakAbsJerkMetersPerSecondCubed) <= 1,
        `${event.type} jerk ${event.metrics.peakAbsJerkMetersPerSecondCubed} vs ${expected.metrics.peakAbsJerkMetersPerSecondCubed}`,
      );
      assert.ok(Math.abs(event.startedAtMs - expected.startedAtMs) <= 50, `${event.type} start`);
      assert.ok(Math.abs(event.endedAtMs - expected.endedAtMs) <= 50, `${event.type} end`);
    });
  }

  // The physical peaks survive filtering (sustained) or are only softened (impact).
  assert.equal(reference[0].metrics.peakMetersPerSecondSquared, -4);
  assert.equal(reference[1].metrics.peakMetersPerSecondSquared, 3);
  assert.ok(reference[3].metrics.peakMetersPerSecondSquared >= 3.5);
});

test("a short 80 ms 5 m/s² pothole jolt survives the vertical filter as a vertical impact", () => {
  for (const shape of ["half-sine", "rectangular"]) {
    for (const hz of [60, 100]) {
      const motion = sampleScenario(
        hz,
        (t) => {
          if (t < 1_000 || t >= 1_080) {
            return {};
          }

          return { z: shape === "half-sine" ? 5 * Math.sin((Math.PI * (t - 1_000)) / 80) : 5 };
        },
        3_000,
      );
      const events = detectComfortEvents(motion);

      assert.deepEqual(events.map((event) => event.type), ["vertical-impact"], `${shape} ${hz} Hz`);
      assert.ok(events[0].metrics.peakMetersPerSecondSquared >= 4, `${shape} ${hz} Hz peak ${events[0].metrics.peakMetersPerSecondSquared}`);
    }
  }
});

test("60 s of 60 Hz Gaussian sensor noise produces no Comfort Events", () => {
  const random = gaussian(mulberry32(41));
  const motion = Array.from({ length: 60 * 60 }, (_, index) => ({
    timestamp: T0 + (index * 1000) / 60,
    acceleration: { x: 0.5 * random(), y: 0.5 * random(), z: 0.5 * random() },
  }));

  assert.deepEqual(detectComfortEvents(motion), []);
});

test("a 50 ms longitudinal spike is not hard braking or strong acceleration", () => {
  for (const hz of [30, 60, 100]) {
    for (const value of [-4, 4]) {
      const motion = sampleScenario(hz, (t) => ({ y: t >= 1_000 && t < 1_050 ? value : 0 }), 3_000);

      assert.deepEqual(detectComfortEvents(motion), [], `${hz} Hz ${value}`);
    }
  }
});

test("sustained events shorter than the minimum duration are dropped with their detail", () => {
  // 0.6 s at -5 m/s²: the filtered signal stays past -2.7 for less than 400 ms.
  const shortBrake = sampleScenario(60, (t) => ({ y: t >= 1_000 && t < 1_400 ? -5 : 0 }), 3_000);
  const detector = createComfortEventDetector();
  const events = [];

  for (const sample of shortBrake) {
    events.push(...detector.push(sample));
  }

  events.push(...detector.finish());
  assert.deepEqual(events, []);
  assert.equal(detector.pendingEventCount, 0);

  // The same intensity held long enough is detected.
  const longBrake = sampleScenario(60, (t) => ({ y: t >= 1_000 && t < 2_000 ? -5 : 0 }), 3_000);
  const [braking] = detectComfortEvents(longBrake);

  assert.equal(braking.type, "hard-braking");
  assert.ok(braking.endedAtMs - braking.startedAtMs >= COMFORT_EVENT_ALGORITHM.hardBraking.minDurationMs);
});

test("a recording gap resets the filter and closes open segments instead of bridging them", () => {
  // Braking until a 2 s gap, then quiet: one event that ends before the gap.
  const before = sampleScenario(60, (t) => ({ y: t >= 500 ? -4 : 0 }), 2_000);
  const after = sampleScenario(60, () => ({}), 2_000).map((sample) => ({
    ...sample,
    timestamp: sample.timestamp + 4_000,
  }));
  const events = detectComfortEvents([...before, ...after]);

  assert.deepEqual(events.map((event) => event.type), ["hard-braking"]);
  assert.ok(events[0].endedAtMs <= before.at(-1).timestamp);

  // Braking on both sides of the gap is two events, not one spanning it.
  const resumed = detectComfortEvents([
    ...before,
    ...sampleScenario(60, () => ({ y: -4 }), 1_500).map((sample) => ({ ...sample, timestamp: sample.timestamp + 4_000 })),
  ]);
  assert.deepEqual(resumed.map((event) => event.type), ["hard-braking", "hard-braking"]);
  assert.ok(resumed[1].startedAtMs >= T0 + 4_000);
});

test("readings whose timestamps go backwards or repeat are ignored by detection", () => {
  const motion = sampleScenario(60, (t) => ({ y: trapezoid(t, 1_000, 3_000, 300, -4) }), 5_000);
  const noisy = [];

  motion.forEach((sample, index) => {
    noisy.push(sample);

    if (index % 10 === 5) {
      // A stale reading with a large spike and a duplicate timestamp.
      noisy.push({ timestamp: sample.timestamp - 200, acceleration: { x: 0, y: 6, z: 9 } });
      noisy.push({ timestamp: sample.timestamp, acceleration: { x: 6, y: 6, z: 9 } });
    }
  });

  const clean = detectComfortEvents(motion);
  const withOutOfOrder = detectComfortEvents(noisy);

  assert.deepEqual(clean.map((event) => event.type), ["hard-braking"]);
  assert.deepEqual(
    withOutOfOrder.map(({ motionDetail, ...event }) => event),
    clean.map(({ motionDetail, ...event }) => event),
  );
});

// Braking, a turn, an abrupt side-to-side swing, a pothole, a rough-road
// stretch, and a strong acceleration, as continuous functions of time (ms).
function physicalScenario(t) {
  let longitudinal = trapezoid(t, 2_000, 4_000, 300, -4) + trapezoid(t, 20_000, 21_500, 300, 3.5);
  let lateral = trapezoid(t, 6_000, 8_500, 600, 3);
  let vertical = 0;

  if (t >= 10_000 && t < 10_600) {
    lateral += 2;
  } else if (t >= 10_600 && t < 10_650) {
    lateral += 2 - (4 * (t - 10_600)) / 50;
  } else if (t >= 10_650 && t < 11_250) {
    lateral -= 2;
  }

  if (t >= 13_000 && t < 13_120) {
    vertical += 6 * Math.sin((Math.PI * (t - 13_000)) / 120);
  }

  if (t >= 15_000 && t < 18_000) {
    // Asymmetric so the strongest peak has a definite sign at every rate.
    vertical += Math.sin((2 * Math.PI * (t - 15_000)) / 500) >= 0 ? 2.4 : -2.0;
  }

  return { x: lateral, y: longitudinal, z: vertical };
}

function trapezoid(t, start, end, rampMs, value) {
  if (t < start || t > end) {
    return 0;
  }

  return value * Math.min(1, (t - start) / rampMs, (end - t) / rampMs);
}

// Samples `accelerationAt(t)` (device axes; flat console, so y is
// longitudinal, x lateral, z vertical) at `hz` from 0 to `durationMs`.
function sampleScenario(hz, accelerationAt, durationMs) {
  const samples = [];

  for (let index = 0; (index * 1000) / hz < durationMs; index += 1) {
    const t = (index * 1000) / hz;
    const { x = 0, y = 0, z = 0 } = accelerationAt(t);
    samples.push({ timestamp: T0 + t, acceleration: { x, y, z } });
  }

  return samples;
}

function mulberry32(seed) {
  let state = seed >>> 0;

  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let value = state;
    value = Math.imul(value ^ (value >>> 15), value | 1);
    value ^= value + Math.imul(value ^ (value >>> 7), value | 61);
    return ((value ^ (value >>> 14)) >>> 0) / 4294967296;
  };
}

// Standard normal values (Box-Muller) from a uniform generator.
function gaussian(uniform) {
  return () => {
    const u = 1 - uniform();
    const v = uniform();
    return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * v);
  };
}
