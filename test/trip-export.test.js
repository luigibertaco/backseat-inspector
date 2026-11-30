import test from "node:test";
import assert from "node:assert/strict";

import { createTripDatasetExportJson } from "../src/trip-export.js";
import { compactTripFromMotionFixture } from "./support/compact-trip.js";
import { heldMotion } from "./support/motion-fixtures.js";

test("Trip dataset export JSON preserves stored schema 2 Trip data and derived Comfort Report data deterministically", () => {
  const trip = compactTripFromMotionFixture({
    schemaVersion: "2",
    tripId: "trip-export",
    deviceId: "device-local",
    mountingMode: "fixed-mount",
    calibration: {
      mountingMode: "fixed-mount",
      confidence: "high",
      placement: { levelDegrees: 2.5, driftDegrees: 0.4, gravity: { x: 0.1, y: 0.2, z: 9.8 } },
      stability: { rmsNoise: 0.02 },
      sampleCount: 25,
      warnings: [],
    },
    status: "finished",
    timestamps: {
      startedAt: "2026-05-19T10:00:00.000Z",
      finishedAt: "2026-05-19T10:00:02.000Z",
    },
    confidenceMarkers: [
      {
        type: "low-gps-accuracy",
        severity: "medium",
        reason: "GPS accuracy was reduced near tall buildings.",
      },
    ],
    streams: {
      motion: [
        { timestamp: 0, acceleration: { x: 0, y: 0, z: 0 } },
        ...heldMotion(500, 2_000, { y: -3.2 }),
        { timestamp: 2000, acceleration: { x: 0, y: -0.2, z: 0 } },
      ],
      gps: [
        {
          timestamp: 0,
          latitude: -34.9285,
          longitude: 138.6007,
          speedMetersPerSecond: 10,
          accuracyMeters: 8,
        },
        {
          timestamp: 1000,
          latitude: -34.929,
          longitude: 138.6012,
          speedMetersPerSecond: 9.4,
          accuracyMeters: 44,
        },
      ],
    },
    tripReview: {
      eventLabels: [
        {
          eventType: "hard-braking",
          startedAtMs: 500,
          label: "correct",
          note: "Felt abrupt from the back seat.",
        },
      ],
      wholeTripComfort: "mixed",
      perceivedAppAccuracy: "mostly-right",
      missedComfortEvents: ["sharp lane change near the end"],
      notes: "Keep as a tuning fixture.",
    },
  });

  const firstJson = createTripDatasetExportJson(trip, { algorithmVersion: "comfort-v1" });
  const secondJson = createTripDatasetExportJson(trip, { algorithmVersion: "comfort-v1" });
  const exported = JSON.parse(firstJson);

  assert.equal(firstJson, secondJson);
  assert.equal(exported.schemaVersion, "2");
  assert.equal(exported.algorithmVersion, "comfort-v1");
  assert.equal(exported.tripId, "trip-export");
  assert.equal("deviceId" in exported, false);
  assert.equal(firstJson.includes("deviceId"), false);
  assert.equal(firstJson.includes("device-local"), false);
  assert.equal(trip.deviceId, "device-local");
  assert.equal(exported.mountingMode, "fixed-mount");
  assert.deepEqual(exported.timestamps, trip.timestamps);
  assert.deepEqual(exported.calibration, trip.calibration);
  assert.deepEqual(exported.streams, { gps: trip.streams.gps });
  assert.deepEqual(exported.motionSummary, trip.motionSummary);
  assert.deepEqual(exported.comfortEvents, trip.comfortEvents);
  assert.equal(exported.comfortEvents[0].type, "hard-braking");
  assert.deepEqual(exported.confidenceMarkers, trip.confidenceMarkers);
  assert.equal(exported.comfortReport.tripId, "trip-export");
  assert.equal(exported.comfortReport.rawView.capturedData.motionSamplesObserved, 32);
  assert.equal(exported.comfortReport.rawView.capturedData.eventSamplesKept, 0);
  assert.equal(exported.comfortReport.rawView.capturedData.gpsSampleCount, 2);
  assert.deepEqual(exported.tripReview, trip.tripReview);
});

test("Trip dataset export has null calibration for a Trip stored without one", () => {
  const trip = compactTripFromMotionFixture({
    schemaVersion: "2",
    tripId: "trip-no-calibration",
    status: "finished",
    timestamps: { startedAt: "2026-05-19T10:00:00.000Z", finishedAt: "2026-05-19T10:00:01.000Z" },
    streams: { motion: [], gps: [] },
  });

  assert.equal(JSON.parse(createTripDatasetExportJson(trip)).calibration, null);
});

test("Trip dataset export never leaks deviceId through nested copies", () => {
  const trip = compactTripFromMotionFixture({
    schemaVersion: "2",
    tripId: "trip-nested-device",
    deviceId: "device-secret",
    status: "finished",
    timestamps: { startedAt: "2026-05-19T10:00:00.000Z", finishedAt: "2026-05-19T10:00:01.000Z" },
    streams: { motion: [], gps: [] },
    tripReview: { notes: "copied", sourceTrip: { tripId: "trip-nested-device", deviceId: "device-secret" } },
  });

  const json = createTripDatasetExportJson(trip);

  assert.equal(json.includes("deviceId"), false);
  assert.equal(json.includes("device-secret"), false);
  assert.equal(JSON.parse(json).tripReview.sourceTrip.tripId, "trip-nested-device");
  assert.equal(trip.deviceId, "device-secret");
  assert.equal(trip.tripReview.sourceTrip.deviceId, "device-secret");
});
