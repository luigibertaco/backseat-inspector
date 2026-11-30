import test from "node:test";
import assert from "node:assert/strict";

import { detectComfortEvents } from "../src/comfort-events.js";

// Fixtures are sampled at 20 Hz (STEP_MS) and hold each phase long enough
// for the low-pass filtered signal to settle, because comfort-v2 detection
// ignores single-reading threshold crossings (COMFORT_EVENT_ALGORITHM).
test("detects hard braking Comfort Events from longitudinal motion samples", () => {
  const events = detectComfortEvents({
    tripId: "trip-braking",
    status: "finished",
    streams: {
      motion: [
        ...heldMotion(0, 1_000, { y: -0.2 }),
        ...heldMotion(1_000, 3_000, { y: -3.4 }),
        ...heldMotion(3_000, 4_000, { y: -0.4 }),
      ],
      gps: [],
    },
  });

  assert.equal(events.length, 1);
  assert.equal(events[0].type, "hard-braking");
  // The filtered signal crosses -2.7 m/s² 450 ms into the braking and
  // recovers within one reading of its release.
  assert.equal(events[0].startedAtMs, 1_450);
  assert.equal(events[0].endedAtMs, 3_000);
  assert.match(events[0].explanation, /braking/i);
  assert.deepEqual(events[0].metrics, {
    axis: "longitudinal",
    peakMetersPerSecondSquared: -3.4,
    peakAbsMetersPerSecondSquared: 3.4,
    peakJerkMetersPerSecondCubed: 3.1,
    peakAbsJerkMetersPerSecondCubed: 3.1,
    sampleCount: 32,
    filtered: true,
    filterTimeConstantMs: 300,
  });
});

test("detects strong acceleration Comfort Events from recorded-style motion data", () => {
  const events = detectComfortEvents({
    tripId: "trip-acceleration",
    status: "finished",
    streams: {
      motion: [
        ...heldMotion(0, 1_000, { y: 0.1 }),
        ...heldMotion(1_000, 1_500, { y: 1.1 }),
        ...heldMotion(1_500, 3_000, { y: 3.1 }),
        ...heldMotion(3_000, 3_500, { y: 0.7 }),
        ...heldMotion(3_500, 4_500, { y: -0.2 }),
      ],
      gps: [],
    },
  });

  assert.equal(events.length, 1);
  assert.equal(events[0].type, "strong-acceleration");
  assert.equal(events[0].startedAtMs, 2_000);
  assert.equal(events[0].endedAtMs, 3_000);
  assert.match(events[0].explanation, /acceleration/i);
  assert.equal(events[0].metrics.axis, "longitudinal");
  assert.equal(events[0].metrics.peakMetersPerSecondSquared, 3.1);
  assert.equal(events[0].metrics.peakAbsMetersPerSecondSquared, 3.1);
  assert.equal(events[0].metrics.peakJerkMetersPerSecondCubed, -2.4);
  assert.equal(events[0].metrics.peakAbsJerkMetersPerSecondCubed, 2.4);
  assert.equal(events[0].metrics.sampleCount, 21);
  assert.equal(events[0].metrics.filtered, true);
});

test("detects uncomfortable turn Comfort Events from lateral acceleration patterns", () => {
  const events = detectComfortEvents({
    tripId: "trip-turn",
    status: "finished",
    streams: {
      motion: [
        ...heldMotion(0, 1_000, { x: 0.2 }),
        ...heldMotion(1_000, 1_500, { x: 1.4 }),
        ...heldMotion(1_500, 3_500, { x: 2.9 }),
        ...heldMotion(3_500, 4_000, { x: 1.4 }),
        ...heldMotion(4_000, 5_000, { x: 0.3 }),
      ],
      gps: [],
    },
  });

  assert.equal(events.length, 1);
  assert.equal(events[0].type, "uncomfortable-turn");
  assert.equal(events[0].startedAtMs, 1_750);
  assert.equal(events[0].endedAtMs, 3_600);
  assert.match(events[0].explanation, /turn/i);
  assert.deepEqual(events[0].metrics, {
    axis: "lateral",
    peakMetersPerSecondSquared: 2.9,
    peakAbsMetersPerSecondSquared: 2.9,
    peakJerkMetersPerSecondCubed: -3.9,
    peakAbsJerkMetersPerSecondCubed: 3.9,
    sampleCount: 38,
    filtered: true,
    filterTimeConstantMs: 300,
  });
});

test("detects abrupt lateral variation Comfort Events from synthetic motion streams", () => {
  const events = detectComfortEvents({
    tripId: "trip-abrupt-lateral",
    status: "finished",
    streams: {
      motion: [
        ...heldMotion(0, 1_000, { x: 0.1 }),
        ...heldMotion(1_000, 1_500, { x: 1.4 }),
        ...heldMotion(1_500, 2_000, { x: -1.5 }),
        ...heldMotion(2_000, 3_000, { x: -0.2 }),
      ],
      gps: [],
    },
  });

  assert.equal(events.length, 1);
  assert.equal(events[0].type, "abrupt-lateral-variation");
  assert.equal(events[0].startedAtMs, 1_650);
  assert.equal(events[0].endedAtMs, 1_750);
  assert.match(events[0].explanation, /lateral/i);
  assert.deepEqual(events[0].metrics, {
    axis: "lateral",
    lateralDeltaMetersPerSecondSquared: -2.7,
    peakJerkMetersPerSecondCubed: -15,
    peakAbsJerkMetersPerSecondCubed: 15,
    filtered: true,
    filterTimeConstantMs: 100,
  });
});

test("detects isolated vertical impact Comfort Events with speed context", () => {
  const events = detectComfortEvents({
    tripId: "trip-vertical-impact",
    status: "finished",
    streams: {
      motion: [
        ...heldMotion(0, 1_000, { z: 0.1 }),
        // A 150 ms impact; the light vertical filter keeps most of its peak.
        ...heldMotion(1_000, 1_150, { z: 3.9 }),
        ...heldMotion(1_150, 2_000, { z: 0.2 }),
      ],
      gps: [
        gpsSample(0, 12.4),
        gpsSample(1_100, 13.1),
        gpsSample(2_000, 13.3),
      ],
    },
  });

  assert.equal(events.length, 1);
  assert.equal(events[0].type, "vertical-impact");
  assert.equal(events[0].startedAtMs, 1_100);
  assert.equal(events[0].endedAtMs, 1_100);
  assert.match(events[0].explanation, /isolated vertical impact/i);
  assert.match(events[0].driverControl.interpretation, /single vertical impact/i);
  assert.deepEqual(events[0].metrics, {
    axis: "vertical",
    peakMetersPerSecondSquared: 3.7,
    peakAbsMetersPerSecondSquared: 3.7,
    peakJerkMetersPerSecondCubed: 24.1,
    peakAbsJerkMetersPerSecondCubed: 24.1,
    speedAtPeakMetersPerSecond: 13.1,
    sampleCount: 3,
    filtered: true,
    filterTimeConstantMs: 50,
  });
});

test("detects sustained rough-road Comfort Events separately from isolated impacts", () => {
  const events = detectComfortEvents({
    tripId: "trip-rough-road",
    status: "finished",
    streams: {
      motion: [
        motionSample(0, { z: 0.1 }),
        motionSample(250, { z: 3.7 }),
        motionSample(500, { z: 0.2 }),
        motionSample(1500, { z: 0.3 }),
        motionSample(1750, { z: 1.8 }),
        motionSample(2000, { z: -1.9 }),
        motionSample(2250, { z: 2.1 }),
        motionSample(2500, { z: -1.7 }),
        motionSample(2750, { z: 1.6 }),
        motionSample(3000, { z: 0.2 }),
      ],
      gps: [
        gpsSample(250, 12.5),
        gpsSample(1750, 11.9),
        gpsSample(2750, 9.7),
      ],
    },
  });

  assert.deepEqual(
    events.map((event) => event.type),
    ["vertical-impact", "rough-road-segment"],
  );

  const roughRoad = events[1];
  assert.equal(roughRoad.startedAtMs, 1750);
  assert.equal(roughRoad.endedAtMs, 2750);
  assert.match(roughRoad.explanation, /sustained rough-road/i);
  assert.equal(roughRoad.driverControl.speedResponse, "reduced");
  assert.match(roughRoad.driverControl.interpretation, /speed was reduced/i);
  assert.equal(roughRoad.metrics.speedAtStartMetersPerSecond, 11.9);
  assert.equal(roughRoad.metrics.speedAtEndMetersPerSecond, 9.7);
});

test("records maintained speed response during rough-road segments", () => {
  const events = detectComfortEvents({
    tripId: "trip-rough-road-maintained",
    status: "finished",
    streams: {
      motion: [
        motionSample(0, { z: 0.1 }),
        motionSample(250, { z: 1.6 }),
        motionSample(500, { z: -1.7 }),
        motionSample(750, { z: 1.9 }),
        motionSample(1000, { z: -1.6 }),
        motionSample(1250, { z: 0.2 }),
      ],
      gps: [
        gpsSample(250, 8.1),
        gpsSample(1000, 7.8),
      ],
    },
  });

  assert.equal(events.length, 1);
  assert.equal(events[0].type, "rough-road-segment");
  assert.equal(events[0].driverControl.speedResponse, "maintained");
  assert.match(events[0].driverControl.interpretation, /speed was maintained/i);
});

const STEP_MS = 50;

function heldMotion(start, end, acceleration) {
  const samples = [];

  for (let timestamp = start; timestamp < end; timestamp += STEP_MS) {
    samples.push(motionSample(timestamp, acceleration));
  }

  return samples;
}

function motionSample(timestamp, acceleration) {
  return {
    timestamp,
    acceleration: {
      x: acceleration.x ?? 0,
      y: acceleration.y ?? 0,
      z: acceleration.z ?? 0,
    },
  };
}

function gpsSample(timestamp, speedMetersPerSecond) {
  return {
    timestamp,
    latitude: 0,
    longitude: 0,
    speedMetersPerSecond,
    accuracyMeters: 8,
  };
}
