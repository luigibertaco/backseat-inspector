import test from "node:test";
import assert from "node:assert/strict";

import { createComfortSignal } from "../src/comfort-signal.js";
import { detectComfortEvents } from "../src/comfort-events.js";
import {
  createEpochClock,
  normalizeGpsPosition,
  normalizeMotionEvent,
} from "../src/sensor-normalization.js";

const PAGE_LOADED_AT = Date.UTC(2026, 10, 30, 9, 0, 0);

test("normalized motion samples carry epoch-ms timestamps comparable with GPS", () => {
  const clock = createEpochClock({ timeOrigin: PAGE_LOADED_AT, performanceNow: () => 0 });

  const motion = normalizeMotionEvent(motionEvent(1250), clock);
  const gps = normalizeGpsPosition(gpsPosition(PAGE_LOADED_AT + 1000, 12));

  assert.equal(motion.timestamp, PAGE_LOADED_AT + 1250);
  assert.equal(gps.timestamp, PAGE_LOADED_AT + 1000);
  assert.equal(motion.timestamp - gps.timestamp, 250);
  assert.deepEqual(motion.acceleration, { x: 0, y: -3, z: 0 });
  assert.equal(gps.speedMetersPerSecond, 12);
});

test("motion timestamps stay monotonic across an interrupted-Trip reload", () => {
  const beforeReload = createEpochClock({ timeOrigin: PAGE_LOADED_AT });
  const afterReload = createEpochClock({ timeOrigin: PAGE_LOADED_AT + 60_000 });

  const lastSampleBeforeReload = normalizeMotionEvent(motionEvent(55_000), beforeReload);
  const firstSampleAfterReload = normalizeMotionEvent(motionEvent(20), afterReload);

  assert.ok(firstSampleAfterReload.timestamp > lastSampleBeforeReload.timestamp);
});

test("motion timestamps already on the epoch clock are kept as-is", () => {
  const clock = createEpochClock({ timeOrigin: PAGE_LOADED_AT });

  const motion = normalizeMotionEvent(motionEvent(PAGE_LOADED_AT + 1250), clock);

  assert.equal(motion.timestamp, PAGE_LOADED_AT + 1250);
});

test("motion timestamps fall back to the wall clock without a time origin", () => {
  const clock = createEpochClock({ timeOrigin: null, dateNow: () => PAGE_LOADED_AT + 42 });

  assert.equal(normalizeMotionEvent(motionEvent(1250), clock).timestamp, PAGE_LOADED_AT + 42);
  assert.equal(clock.now(), PAGE_LOADED_AT + 42);
});

test("Comfort Signal holds and decays on the same clock as motion samples", () => {
  let elapsedMs = 0;
  const clock = createEpochClock({ timeOrigin: PAGE_LOADED_AT, performanceNow: () => elapsedMs });
  const signal = createComfortSignal({ holdMs: 500, decayPerSecond: 0.5, smoothing: 1 });

  const peak = signal.observeMotionSample(
    normalizeMotionEvent({ ...motionEvent(1000), acceleration: { x: 3.4, y: 0, z: 0 } }, clock),
  );

  elapsedMs = 1300;
  assert.equal(signal.tick(clock.now()).tone, "strong");

  elapsedMs = 2500;
  const decayed = signal.tick(clock.now());

  assert.equal(peak.tone, "strong");
  assert.equal(decayed.tone, "noticeable");
});

test("a Comfort Event takes speed from the temporally nearest GPS sample", () => {
  const clock = createEpochClock({ timeOrigin: PAGE_LOADED_AT });
  const verticalImpact = [
    { timeStamp: 10_000, z: 0.1 },
    { timeStamp: 10_250, z: 3.8 },
    { timeStamp: 10_500, z: 0.2 },
  ].map(({ timeStamp, z }) =>
    normalizeMotionEvent({ ...motionEvent(timeStamp), acceleration: { x: 0, y: 0, z } }, clock),
  );

  const events = detectComfortEvents({
    tripId: "trip-nearest-speed",
    status: "finished",
    streams: {
      motion: verticalImpact,
      gps: [
        normalizeGpsPosition(gpsPosition(PAGE_LOADED_AT + 1000, 3)),
        normalizeGpsPosition(gpsPosition(PAGE_LOADED_AT + 10_000, 14)),
        normalizeGpsPosition(gpsPosition(PAGE_LOADED_AT + 20_000, 25)),
      ],
    },
  });

  assert.equal(events.length, 1);
  assert.equal(events[0].type, "vertical-impact");
  assert.equal(events[0].metrics.speedAtPeakMetersPerSecond, 14);
});

function motionEvent(timeStamp) {
  return {
    timeStamp,
    acceleration: { x: 0, y: -3, z: 0 },
    accelerationIncludingGravity: null,
    rotationRate: null,
    interval: 16,
  };
}

function gpsPosition(timestamp, speed) {
  return {
    timestamp,
    coords: {
      latitude: 0,
      longitude: 0,
      altitude: null,
      speed,
      heading: null,
      accuracy: 8,
    },
  };
}
