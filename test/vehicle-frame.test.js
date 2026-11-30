import test from "node:test";
import assert from "node:assert/strict";

import {
  createTripComfortEventDetector,
  detectComfortEvents,
  findNearestSpeedMetersPerSecond,
} from "../src/comfort-events.js";
import { createComfortReport } from "../src/comfort-report.js";
import { createMemoryTripStore, createTripRecorder } from "../src/trip-recorder.js";
import {
  VEHICLE_FRAME_ESTIMATED_MARKER,
  createVehicleFrame,
  createVehicleFrameEstimatedMarker,
  flatConsoleToVehicle,
} from "../src/vehicle-frame.js";

const G = 9.81;
const T0 = 1_700_000_000_000;
const STEP_MS = 50;
const DEG = Math.PI / 180;

// Gravity ("up") in the device frame for the placements under test.
const FLAT_CONSOLE_GRAVITY = { x: 0, y: 0, z: G };
const PORTRAIT_MOUNT_GRAVITY = { x: 0, y: G, z: 0 };
// Portrait mount leaned back 20 degrees: the screen tilts up, so "up" gains a
// +z (out of the screen) component.
const TILTED_MOUNT_GRAVITY = { x: 0, y: G * Math.cos(20 * DEG), z: G * Math.sin(20 * DEG) };

function assertVectorClose(actual, expected, message) {
  for (const key of Object.keys(expected)) {
    assert.ok(
      Math.abs(actual[key] - expected[key]) < 1e-9,
      `${message ?? ""} ${key}: expected ${expected[key]}, got ${actual[key]}`,
    );
  }
}

test("a phone flat on a console maps device (x, y, z) to (lateral, longitudinal, vertical)", () => {
  const frame = createVehicleFrame({ gravity: FLAT_CONSOLE_GRAVITY, mountingMode: "horizontal-console" });

  assertVectorClose(frame.vertical, { x: 0, y: 0, z: 1 });
  assertVectorClose(frame.longitudinal, { x: 0, y: 1, z: 0 });
  assertVectorClose(frame.lateral, { x: 1, y: 0, z: 0 });
  assert.equal(frame.usedFallbackForward, false);
  assert.equal(frame.gravitySource, "provided");
  assert.deepEqual(frame.toVehicle({ x: 1.5, y: -3, z: 0.5 }), { longitudinal: -3, lateral: 1.5, vertical: 0.5 });
  assert.deepEqual(frame.toVehicle({ x: 1.5, y: -3, z: 0.5 }), flatConsoleToVehicle({ x: 1.5, y: -3, z: 0.5 }));
});

test("a portrait fixed mount uses device -z as forward and device +y as up", () => {
  const frame = createVehicleFrame({ gravity: PORTRAIT_MOUNT_GRAVITY, mountingMode: "fixed-mount" });

  assertVectorClose(frame.vertical, { x: 0, y: 1, z: 0 });
  assertVectorClose(frame.longitudinal, { x: 0, y: 0, z: -1 });
  // forward x up = (-z) x (+y) = +x: the screen's right is the vehicle's right.
  assertVectorClose(frame.lateral, { x: 1, y: 0, z: 0 });
  // Braking pushes the phone toward the occupants: +z in the device frame.
  assertVectorClose(frame.toVehicle({ x: 0, y: 0, z: 3 }), { longitudinal: -3, lateral: 0, vertical: 0 });
  assertVectorClose(frame.toVehicle({ x: 0, y: 4, z: 0 }), { longitudinal: 0, lateral: 0, vertical: 4 });
  assertVectorClose(frame.toVehicle({ x: -2.5, y: 0, z: 0 }), { longitudinal: 0, lateral: -2.5, vertical: 0 });
});

test("a fixed mount tilted back 20 degrees projects forward onto the level plane", () => {
  const frame = createVehicleFrame({ gravity: TILTED_MOUNT_GRAVITY, mountingMode: "fixed-mount" });
  const sin = Math.sin(20 * DEG);
  const cos = Math.cos(20 * DEG);

  assertVectorClose(frame.vertical, { x: 0, y: cos, z: sin });
  assertVectorClose(frame.longitudinal, { x: 0, y: sin, z: -cos });
  assertVectorClose(frame.lateral, { x: 1, y: 0, z: 0 });
  assert.equal(frame.usedFallbackForward, false);
  // 3 m/s^2 of braking (along -forward) in device coordinates.
  assertVectorClose(frame.toVehicle({ x: 0, y: -3 * sin, z: 3 * cos }), { longitudinal: -3, lateral: 0, vertical: 0 });
  // The tilted mount's gravity reads as pure vertical.
  assertVectorClose(frame.toVehicle(TILTED_MOUNT_GRAVITY), { longitudinal: 0, lateral: 0, vertical: G });
});

test("a forward hint parallel to gravity falls back to the other device axis", () => {
  // Fixed mount chosen, but the phone lies flat: -z is straight down.
  const flatFixed = createVehicleFrame({ gravity: FLAT_CONSOLE_GRAVITY, mountingMode: "fixed-mount" });

  assert.equal(flatFixed.usedFallbackForward, true);
  assertVectorClose(flatFixed.longitudinal, { x: 0, y: 1, z: 0 });
  assertVectorClose(flatFixed.lateral, { x: 1, y: 0, z: 0 });

  // Console chosen, but the phone stands upright: +y is straight up.
  const uprightConsole = createVehicleFrame({ gravity: PORTRAIT_MOUNT_GRAVITY, mountingMode: "horizontal-console" });

  assert.equal(uprightConsole.usedFallbackForward, true);
  assertVectorClose(uprightConsole.longitudinal, { x: 0, y: 0, z: -1 });
  assertVectorClose(uprightConsole.lateral, { x: 1, y: 0, z: 0 });
});

test("missing or unusable gravity falls back to the mounting mode's default placement", () => {
  const fixed = createVehicleFrame({ gravity: null, mountingMode: "fixed-mount" });
  const consoleFrame = createVehicleFrame({ gravity: { x: 0, y: 0, z: 0.1 }, mountingMode: "horizontal-console" });

  assert.equal(fixed.gravitySource, "default");
  assertVectorClose(fixed.vertical, { x: 0, y: 1, z: 0 });
  assertVectorClose(fixed.longitudinal, { x: 0, y: 0, z: -1 });
  assert.equal(consoleFrame.gravitySource, "default");
  assertVectorClose(consoleFrame.vertical, { x: 0, y: 0, z: 1 });
});

test("a missing device component only nulls the axes that need it", () => {
  const flat = createVehicleFrame({ gravity: FLAT_CONSOLE_GRAVITY, mountingMode: "horizontal-console" });
  const tilted = createVehicleFrame({ gravity: TILTED_MOUNT_GRAVITY, mountingMode: "fixed-mount" });

  assert.deepEqual(flat.toVehicle({ x: null, y: -3, z: 0 }), { longitudinal: -3, lateral: null, vertical: 0 });
  assert.deepEqual(flat.toVehicle(null), { longitudinal: null, lateral: null, vertical: null });
  assert.equal(tilted.toVehicle({ x: 0, y: null, z: 1 }).longitudinal, null);
});

for (const placement of [
  { name: "portrait fixed mount", mountingMode: "fixed-mount", gravity: PORTRAIT_MOUNT_GRAVITY },
  { name: "flat console", mountingMode: "horizontal-console", gravity: FLAT_CONSOLE_GRAVITY },
  { name: "tilted fixed mount", mountingMode: "fixed-mount", gravity: TILTED_MOUNT_GRAVITY },
]) {
  test(`hard braking in a ${placement.name} is detected as hard-braking`, () => {
    const events = detectComfortEvents(calibratedTrip(placement, brakingMotion(placement.gravity, placement.mountingMode)));

    assert.deepEqual(events.map((event) => event.type), ["hard-braking"]);
    assert.equal(events[0].metrics.axis, "longitudinal");
    assert.equal(events[0].metrics.peakMetersPerSecondSquared, -3.6);
    // Event Motion Detail keeps the device-frame readings as raw evidence.
    const peakReading = events[0].motionDetail.during.find((sample) => sample.timestamp === T0 + 2_000);
    assert.deepEqual(peakReading.acceleration, deviceVector(placement, { longitudinal: -3.6 }));
  });

  test(`a vertical bump in a ${placement.name} is a vertical Comfort Event, not braking`, () => {
    const events = detectComfortEvents(calibratedTrip(placement, bumpMotion(placement.gravity, placement.mountingMode)));

    assert.deepEqual(events.map((event) => event.type), ["vertical-impact"]);
    assert.equal(events[0].metrics.axis, "vertical");
    assert.equal(events[0].metrics.peakMetersPerSecondSquared, 4.2);
  });
}

test("portrait fixed mount braking is pure device +z deceleration", () => {
  const motion = [
    ...quiet(PORTRAIT_MOUNT_GRAVITY, T0, 20),
    // Held for 1.5 s so the filtered signal passes the threshold for longer
    // than the minimum braking duration (comfort-v2).
    ...Array.from({ length: 30 }, (_, index) =>
      reading(PORTRAIT_MOUNT_GRAVITY, T0 + 1_000 + index * STEP_MS, { x: 0, y: 0, z: 3.4 }),
    ),
    ...quiet(PORTRAIT_MOUNT_GRAVITY, T0 + 2_500, 20),
  ];
  const events = detectComfortEvents(
    calibratedTrip({ mountingMode: "fixed-mount", gravity: PORTRAIT_MOUNT_GRAVITY }, motion),
  );

  assert.deepEqual(events.map((event) => event.type), ["hard-braking"]);
  assert.equal(events[0].metrics.peakMetersPerSecondSquared, -3.4);
});

test("an uncalibrated Trip estimates the vehicle frame, adds a Confidence Marker, and still detects", async () => {
  const placement = { mountingMode: "fixed-mount", gravity: PORTRAIT_MOUNT_GRAVITY };
  const store = createMemoryTripStore();
  const recorder = createTripRecorder({ store, createTripId: () => "trip-uncal", deviceId: "d", nowMs: () => 42 });
  const motion = [...brakingMotion(placement.gravity, placement.mountingMode), ...bumpMotion(placement.gravity, placement.mountingMode, T0 + 4_000)];

  await recorder.startTrip({ mountingMode: "fixed-mount", calibration: insufficientCalibration() });

  for (const sample of motion) {
    await recorder.recordMotionSample(sample);
  }

  const finished = await recorder.finishTrip();

  assert.deepEqual(finished.comfortEvents.map((event) => event.type), ["hard-braking", "vertical-impact"]);
  assert.deepEqual(finished.confidenceMarkers, [
    createVehicleFrameEstimatedMarker({ source: "estimated", startedAtMs: 42 }),
  ]);
  assert.equal(finished.confidenceMarkers[0].type, VEHICLE_FRAME_ESTIMATED_MARKER);
  assert.equal(finished.confidenceMarkers[0].severity, "medium");
  assert.equal("affectsEventInfluence" in finished.confidenceMarkers[0], false);
  assert.deepEqual((await store.loadTrip("trip-uncal")).confidenceMarkers, finished.confidenceMarkers);

  // The marker reduces Comfort Event influence in the Trusted View.
  const report = createComfortReport(finished);
  assert.ok(report.trustedView.confidenceAdjustment.eventImpactMultiplier < 1);

  // Batch detection on the same uncalibrated Trip resolves the same frame.
  const batch = detectComfortEvents({ mountingMode: "fixed-mount", calibration: insufficientCalibration(), streams: { motion } });
  assert.deepEqual(stripIds(finished.comfortEvents), batch);
});

test("without calibration or gravity readings the mounting mode's default frame is used and marked", () => {
  const frames = [];
  const detector = createTripComfortEventDetector({
    mountingMode: "fixed-mount",
    onVehicleFrame: (frame) => frames.push(frame),
  });
  // Portrait fixed-mount braking with no accelerationIncludingGravity.
  const motion = brakingMotion(PORTRAIT_MOUNT_GRAVITY, "fixed-mount").map((sample) => ({
    ...sample,
    accelerationIncludingGravity: null,
  }));
  const events = [];

  for (const sample of motion) {
    events.push(...detector.push(sample));
  }

  events.push(...detector.finish());

  assert.deepEqual(events.map((event) => event.type), ["hard-braking"]);
  assert.equal(frames.length, 1);
  assert.equal(frames[0].source, "default");
  assert.equal(frames[0].usedFallbackForward, false);
  assert.match(createVehicleFrameEstimatedMarker(frames[0]).reason, /assumed from the mounting mode/);
});

test("a calibrated Trip uses calibration gravity, adds no marker, and matches batch detection", async () => {
  const placement = { mountingMode: "fixed-mount", gravity: TILTED_MOUNT_GRAVITY };
  const store = createMemoryTripStore();
  const recorder = createTripRecorder({ store, createTripId: () => "trip-cal", deviceId: "d" });
  const motion = [
    ...brakingMotion(placement.gravity, placement.mountingMode),
    ...bumpMotion(placement.gravity, placement.mountingMode, T0 + 4_000),
  ];
  const gps = [{ timestamp: T0 + 4_000, latitude: 0, longitude: 0, speedMetersPerSecond: 10, accuracyMeters: 5 }];

  await recorder.startTrip({ mountingMode: placement.mountingMode, calibration: calibrationFor(placement.gravity) });

  for (const sample of gps) {
    await recorder.recordGpsSample(sample);
  }

  for (const sample of motion) {
    await recorder.recordMotionSample(sample);
  }

  const finished = await recorder.finishTrip();
  const batch = detectComfortEvents({ ...calibratedTrip(placement, motion), streams: { motion, gps } });

  assert.deepEqual(finished.confidenceMarkers, []);
  assert.deepEqual(stripIds(finished.comfortEvents), batch);
  assert.deepEqual(batch.map((event) => event.type), ["hard-braking", "vertical-impact"]);
  assert.equal(batch[1].metrics.speedAtPeakMetersPerSecond, 10);
});

test("a calibrated Trip whose placement contradicts the mounting mode is marked for the forward fallback", () => {
  const frames = [];
  const detector = createTripComfortEventDetector({
    mountingMode: "fixed-mount",
    calibration: calibrationFor(FLAT_CONSOLE_GRAVITY),
    findSpeedMetersPerSecond: (timestamp) => findNearestSpeedMetersPerSecond([], timestamp),
    onVehicleFrame: (frame) => frames.push(frame),
  });

  assert.deepEqual(frames, [
    { source: "calibration", gravity: FLAT_CONSOLE_GRAVITY, mountingMode: "fixed-mount", usedFallbackForward: true },
  ]);
  assert.equal(detector.vehicleFrame.source, "calibration");
  assert.match(createVehicleFrameEstimatedMarker(frames[0]).reason, /forward direction was guessed/);
});

function calibrationFor(gravity) {
  return { confidence: "high", placement: { levelDegrees: 0, driftDegrees: 0, gravity }, sampleCount: 20 };
}

function insufficientCalibration() {
  return { confidence: "low", placement: { levelDegrees: null, driftDegrees: null, gravity: null }, sampleCount: 0 };
}

function calibratedTrip(placement, motion) {
  return {
    mountingMode: placement.mountingMode,
    calibration: calibrationFor(placement.gravity),
    streams: { motion, gps: [] },
  };
}

// Device-frame vector for vehicle-frame components, built from the frame the
// app derives for the placement (so tilted placements stay exact).
function deviceVector(placement, { longitudinal = 0, lateral = 0, vertical = 0 }) {
  const frame = createVehicleFrame(placement);
  const vector = {};

  for (const key of ["x", "y", "z"]) {
    vector[key] =
      longitudinal * frame.longitudinal[key] + lateral * frame.lateral[key] + vertical * frame.vertical[key];
  }

  return vector;
}

function reading(gravity, timestamp, acceleration) {
  return {
    timestamp,
    acceleration,
    accelerationIncludingGravity: {
      x: acceleration.x + gravity.x,
      y: acceleration.y + gravity.y,
      z: acceleration.z + gravity.z,
    },
    rotationRate: { alpha: 0, beta: 0, gamma: 0 },
    intervalMs: STEP_MS,
  };
}

function quiet(gravity, start, count) {
  return Array.from({ length: count }, (_, index) =>
    reading(gravity, start + index * STEP_MS, { x: 0, y: 0, z: 0 }),
  );
}

// 1.5 s of -3.6 m/s² braking: long enough for the low-pass filtered signal to
// settle and pass the minimum braking duration (comfort-v2).
function brakingMotion(gravity, mountingMode, start = T0) {
  const placement = { gravity, mountingMode };

  return [
    ...quiet(gravity, start, 20),
    ...Array.from({ length: 30 }, (_, index) =>
      reading(gravity, start + 1_000 + index * STEP_MS, deviceVector(placement, { longitudinal: -3.6 })),
    ),
    ...quiet(gravity, start + 2_500, 20),
  ];
}

// A 150 ms 4.4 m/s² bump; the light vertical filter reports a 4.2 m/s² peak.
function bumpMotion(gravity, mountingMode, start = T0) {
  const placement = { gravity, mountingMode };

  return [
    ...quiet(gravity, start, 20),
    ...Array.from({ length: 3 }, (_, index) =>
      reading(gravity, start + 1_000 + index * STEP_MS, deviceVector(placement, { vertical: 4.4 })),
    ),
    ...quiet(gravity, start + 1_150, 20),
  ];
}

function stripIds(events) {
  return events.map(({ eventId, ...event }) => event);
}
