import test from "node:test";
import assert from "node:assert/strict";

import { calibrateStoppedPhone, createTripCalibration } from "../src/calibration.js";

function stableHorizontalSamples() {
  return Array.from({ length: 16 }, (_, index) => ({
    timestamp: index * 100,
    accelerationIncludingGravity: {
      x: index % 2 === 0 ? 0.02 : -0.01,
      y: index % 3 === 0 ? 0.01 : -0.02,
      z: 9.81 + (index % 2 === 0 ? 0.01 : -0.01),
    },
  }));
}

function tiltedHorizontalSamples() {
  return Array.from({ length: 16 }, (_, index) => ({
    timestamp: index * 100,
    accelerationIncludingGravity: {
      x: 3.36 + (index % 2 === 0 ? 0.01 : -0.01),
      y: index % 3 === 0 ? 0.01 : -0.01,
      z: 9.21 + (index % 2 === 0 ? 0.01 : -0.01),
    },
  }));
}

function unstableHorizontalSamples() {
  return Array.from({ length: 16 }, (_, index) => ({
    timestamp: index * 100,
    accelerationIncludingGravity: {
      x: index % 2 === 0 ? 0.9 : -0.9,
      y: index % 3 === 0 ? 0.55 : -0.55,
      z: 9.81 + (index % 2 === 0 ? 0.35 : -0.35),
    },
  }));
}

function slippedPhoneSamples() {
  return Array.from({ length: 16 }, (_, index) => {
    const slipped = index >= 8;

    return {
      timestamp: index * 100,
      accelerationIncludingGravity: {
        x: slipped ? 2.35 : 0.02,
        y: slipped ? 0.4 : -0.01,
        z: slipped ? 9.52 : 9.81,
      },
    };
  });
}

test("horizontal console calibration allows a high-confidence start when the stopped phone is level and stable", () => {
  const calibration = calibrateStoppedPhone({
    mountingMode: "horizontal-console",
    samples: stableHorizontalSamples(),
  });

  assert.equal(calibration.mountingMode, "horizontal-console");
  assert.equal(calibration.confidence, "high");
  assert.equal(calibration.canStartHighConfidence, true);
  assert.deepEqual(calibration.warnings, []);
  assert.deepEqual(calibration.confidenceMarkers, []);
  assert.ok(calibration.placement.levelDegrees < 5);
  assert.ok(calibration.stability.rmsNoise < 0.05);
});

test("horizontal console calibration warns when the stopped phone is too tilted for high confidence", () => {
  const calibration = calibrateStoppedPhone({
    mountingMode: "horizontal-console",
    samples: tiltedHorizontalSamples(),
  });

  assert.equal(calibration.confidence, "low");
  assert.equal(calibration.canStartHighConfidence, false);
  assert.match(calibration.warnings.join("\n"), /level/i);
  assert.equal(calibration.confidenceMarkers[0].type, "tilted-phone");
  assert.equal(calibration.confidenceMarkers[0].severity, "medium");
  assert.ok(calibration.placement.levelDegrees > 15);
});

test("horizontal console calibration warns when the stopped phone is unstable", () => {
  const calibration = calibrateStoppedPhone({
    mountingMode: "horizontal-console",
    samples: unstableHorizontalSamples(),
  });

  assert.equal(calibration.confidence, "low");
  assert.equal(calibration.canStartHighConfidence, false);
  assert.match(calibration.warnings.join("\n"), /stable/i);
  assert.equal(calibration.confidenceMarkers[0].type, "unstable-phone");
  assert.equal(calibration.confidenceMarkers[0].severity, "medium");
  assert.ok(calibration.stability.rmsNoise > 0.75);
});

test("calibration marks data when the stopped phone moves or slips during setup", () => {
  const calibration = calibrateStoppedPhone({
    mountingMode: "fixed-mount",
    samples: slippedPhoneSamples(),
  });

  assert.equal(calibration.confidence, "low");
  assert.equal(calibration.canStartHighConfidence, false);
  assert.match(calibration.warnings.join("\n"), /moved|slipped/i);
  assert.equal(calibration.confidenceMarkers[0].type, "moved-phone");
  assert.equal(calibration.confidenceMarkers[0].severity, "high");
  assert.ok(calibration.placement.driftDegrees > 10);
});

test("calibration with no samples is low confidence with a calibration-insufficient marker and no NaN", () => {
  for (const samples of [[], undefined]) {
    const calibration = calibrateStoppedPhone({ mountingMode: "fixed-mount", samples });

    assert.equal(calibration.confidence, "low");
    assert.equal(calibration.canStartHighConfidence, false);
    assert.equal(calibration.sampleCount, 0);
    assert.match(calibration.warnings[0], /No motion readings/);
    assert.deepEqual(
      calibration.confidenceMarkers.map(({ type, severity }) => ({ type, severity })),
      [{ type: "calibration-insufficient", severity: "medium" }],
    );
    assert.deepEqual(calibration.placement, { levelDegrees: null, driftDegrees: null, gravity: null });
    assert.deepEqual(calibration.stability, { rmsNoise: null });
    assert.doesNotMatch(JSON.stringify(calibration), /NaN/);
  }
});

test("calibration with too few usable samples is insufficient, ignoring readings without gravity", () => {
  const samples = [
    ...stableHorizontalSamples().slice(0, 9),
    { timestamp: 2_000, accelerationIncludingGravity: null },
    { timestamp: 2_100, accelerationIncludingGravity: { x: null, y: null, z: null } },
    { timestamp: 2_200 },
  ];
  const calibration = calibrateStoppedPhone({ mountingMode: "horizontal-console", samples });

  assert.equal(calibration.confidence, "low");
  assert.equal(calibration.sampleCount, 9);
  assert.match(calibration.warnings[0], /Too few motion readings/);
  assert.equal(calibration.confidenceMarkers[0].type, "calibration-insufficient");
  assert.equal(calibration.placement.levelDegrees, null);
});

test("calibration with readings but no usable gravity is insufficient instead of NaN", () => {
  const samples = Array.from({ length: 12 }, (_, index) => ({
    timestamp: index * 100,
    accelerationIncludingGravity: { x: 0, y: 0, z: 0 },
  }));
  const calibration = calibrateStoppedPhone({ mountingMode: "fixed-mount", samples });

  assert.equal(calibration.confidence, "low");
  assert.equal(calibration.confidenceMarkers[0].type, "calibration-insufficient");
  assert.doesNotMatch(JSON.stringify(calibration), /NaN/);
});

test("ten usable samples are enough for a full calibration that reports its sample count", () => {
  const calibration = calibrateStoppedPhone({
    mountingMode: "horizontal-console",
    samples: stableHorizontalSamples().slice(0, 10),
  });

  assert.equal(calibration.confidence, "high");
  assert.equal(calibration.sampleCount, 10);
});

test("the Trip calibration keeps placement, stability, sample count and warnings, not markers", () => {
  const calibration = calibrateStoppedPhone({
    mountingMode: "horizontal-console",
    samples: unstableHorizontalSamples(),
  });
  const tripCalibration = createTripCalibration(calibration);

  assert.deepEqual(Object.keys(tripCalibration).sort(), [
    "confidence",
    "mountingMode",
    "placement",
    "sampleCount",
    "stability",
    "warnings",
  ]);
  assert.equal(tripCalibration.confidence, "low");
  assert.deepEqual(tripCalibration.warnings, calibration.warnings);
  assert.notEqual(tripCalibration.placement, calibration.placement, "copied");
  assert.equal(createTripCalibration(null), null);
});
