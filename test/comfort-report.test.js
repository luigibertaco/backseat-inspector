import test from "node:test";
import assert from "node:assert/strict";

import { COMFORT_INDEX_MODEL, createComfortReport } from "../src/comfort-report.js";
import { createTripDatasetExport } from "../src/trip-export.js";
import { createRecordingGapMarker } from "../src/recording-gap.js";
import {
  createEventDetailReducedMarker,
  createStoragePersistenceFailedMarker,
} from "../src/trip-storage-budget.js";
import { compactTripFromMotionFixture } from "./support/compact-trip.js";
import { heldMotion } from "./support/motion-fixtures.js";

test("Comfort Report calculates GPS aggregates from a finished Trip", () => {
  const report = createComfortReport(compactTripFromMotionFixture({
    tripId: "trip-gps",
    status: "finished",
    timestamps: {
      startedAt: "2026-05-19T10:00:00.000Z",
      finishedAt: "2026-05-19T10:02:00.000Z",
    },
    streams: {
      motion: [],
      gps: [
        {
          timestamp: 0,
          latitude: 0,
          longitude: 0,
          speedMetersPerSecond: 1.2,
          accuracyMeters: 8,
        },
        {
          timestamp: 60000,
          latitude: 0,
          longitude: 0.001,
          speedMetersPerSecond: 2.4,
          accuracyMeters: 42,
        },
        {
          timestamp: 120000,
          latitude: 0,
          longitude: 0.002,
          speedMetersPerSecond: 3.6,
          accuracyMeters: 12,
        },
      ],
    },
  }));

  assert.equal(report.tripId, "trip-gps");
  assert.equal(report.durationSeconds, 120);
  assert.equal(report.gps.pointCount, 3);
  assert.equal(report.gps.lowAccuracySamplePercentage, 33);
  assert.equal(report.gps.maximumSpeedMetersPerSecond, 3.6);
  assert.ok(report.gps.approximateDistanceMeters > 222);
  assert.ok(report.gps.approximateDistanceMeters < 223);
  assert.ok(report.gps.averageSpeedMetersPerSecond > 1.85);
  assert.ok(report.gps.averageSpeedMetersPerSecond < 1.86);
});

test("Comfort Report includes detected Comfort Events with explanations and intensity metrics", () => {
  const report = createComfortReport(compactTripFromMotionFixture({
    tripId: "trip-events",
    status: "finished",
    timestamps: {
      startedAt: "2026-05-19T10:00:00.000Z",
      finishedAt: "2026-05-19T10:00:02.000Z",
    },
    streams: {
      motion: [
        { timestamp: 0, acceleration: { x: 0, y: 0, z: 0 } },
        ...heldMotion(500, 2_000, { y: -3.2 }),
        { timestamp: 2000, acceleration: { x: 0, y: -0.2, z: 0 } },
      ],
      gps: [],
    },
  }));

  assert.equal(report.comfortEvents.length, 1);
  assert.equal(report.comfortEvents[0].type, "hard-braking");
  assert.equal(report.comfortEvents[0].eventId, "hard-braking-600-2000-0");
  assert.match(report.comfortEvents[0].explanation, /braking/i);
  assert.equal(report.comfortEvents[0].metrics.axis, "longitudinal");
  assert.equal(report.comfortEvents[0].metrics.peakAbsMetersPerSecondSquared, 3.2);
});

test("Comfort Report includes vertical event speed context and Driver Control interpretation", () => {
  const report = createComfortReport(compactTripFromMotionFixture({
    tripId: "trip-rough-road",
    status: "finished",
    timestamps: {
      startedAt: "2026-05-19T10:00:00.000Z",
      finishedAt: "2026-05-19T10:00:02.000Z",
    },
    streams: {
      motion: [
        { timestamp: 0, acceleration: { x: 0, y: 0, z: 0.1 } },
        { timestamp: 250, acceleration: { x: 0, y: 0, z: 1.7 } },
        { timestamp: 500, acceleration: { x: 0, y: 0, z: -1.8 } },
        { timestamp: 750, acceleration: { x: 0, y: 0, z: 1.9 } },
        { timestamp: 1000, acceleration: { x: 0, y: 0, z: -1.6 } },
        { timestamp: 1250, acceleration: { x: 0, y: 0, z: 0.2 } },
      ],
      gps: [
        {
          timestamp: 250,
          latitude: 0,
          longitude: 0,
          speedMetersPerSecond: 10.2,
          accuracyMeters: 8,
        },
        {
          timestamp: 1000,
          latitude: 0,
          longitude: 0.001,
          speedMetersPerSecond: 8.6,
          accuracyMeters: 8,
        },
      ],
    },
  }));

  assert.equal(report.comfortEvents.length, 1);
  assert.equal(report.comfortEvents[0].type, "rough-road-segment");
  assert.equal(report.comfortEvents[0].driverControl.speedResponse, "reduced");
  assert.match(report.comfortEvents[0].driverControl.interpretation, /Driver Control/);
  assert.equal(report.comfortEvents[0].metrics.speedAtStartMetersPerSecond, 10.2);
  assert.equal(report.comfortEvents[0].metrics.speedAtEndMetersPerSecond, 8.6);
});

test("Comfort Report includes Raw View and Trusted View without deleting raw events", () => {
  const report = createComfortReport(tripWithEventsAndConfidenceMarkers());

  assert.equal(report.comfortEvents.length, 2);
  assert.equal(report.confidenceMarkers.length, 1);
  assert.equal(report.rawView.label, "Raw View");
  assert.equal(report.trustedView.label, "Trusted View");
  assert.equal(report.rawView.comfortEvents.length, 2);
  assert.equal(report.trustedView.comfortEvents.length, 2);
  assert.equal(report.rawView.confidenceMarkers.length, 1);
  assert.equal(report.trustedView.confidenceMarkers.length, 1);
  assert.equal(report.trustedView.confidenceAdjustment.eventImpactMultiplier, 0.45);
  assert.match(report.trustedView.confidenceAdjustment.explanation, /reduced/i);
});

test("Comfort Index is experimental and changes classification when Confidence Markers reduce event influence", () => {
  const report = createComfortReport(tripWithEventsAndConfidenceMarkers());

  assert.equal(report.rawView.passengerComfort.comfortIndex.experimental, true);
  // Comfort Index v2: the 4-second fixture is scored over the 5-minute floor.
  // Hard braking 12 × (3.2 / 2.7) + rough road 24 × (2.1 / 1.5) = 47.8 impact,
  // 95.6 per 10 minutes → 100 × exp(−0.956) = 38. The Trusted View applies the
  // high moved-phone multiplier (0.45) to both events → 43.0 → 65.
  assert.equal(report.rawView.passengerComfort.comfortIndex.version, "comfort-index-v2");
  assert.equal(report.rawView.passengerComfort.comfortIndex.score, 38);
  assert.equal(report.rawView.passengerComfort.comfortIndex.classification, "Uncomfortable");
  assert.equal(report.trustedView.passengerComfort.comfortIndex.score, 65);
  assert.equal(report.trustedView.passengerComfort.comfortIndex.classification, "Mixed comfort");
});

test("a gps-unavailable Confidence Marker is listed but does not reduce Trusted View event influence", () => {
  const trip = tripWithEventsAndConfidenceMarkers();
  trip.confidenceMarkers = [
    {
      type: "gps-unavailable",
      severity: "medium",
      affectsEventInfluence: false,
      reason: "Location was unavailable during this Trip, so Comfort Events may be missing speed context.",
      startedAtMs: 1_700_000_000_000,
    },
  ];

  const report = createComfortReport(trip);

  assert.equal(report.confidenceMarkers.length, 1);
  assert.equal(report.trustedView.confidenceAdjustment.markerCount, 1);
  assert.equal(report.trustedView.confidenceAdjustment.eventImpactMultiplier, 1);
  assert.deepEqual(
    report.trustedView.passengerComfort.comfortIndex,
    report.rawView.passengerComfort.comfortIndex,
  );
});

test("storage markers keep full Trusted View influence unless persistence failure lost data", () => {
  const withStorageMarkers = tripWithEventsAndConfidenceMarkers();
  withStorageMarkers.confidenceMarkers = [
    createEventDetailReducedMarker({ startedAtMs: 1 }),
    createStoragePersistenceFailedMarker({ startedAtMs: 2 }),
  ];

  const report = createComfortReport(withStorageMarkers);

  assert.deepEqual(
    report.confidenceMarkers.map((marker) => [marker.type, marker.severity]),
    [
      ["event-detail-reduced", "medium"],
      ["storage-persistence-failed", "high"],
    ],
  );
  assert.equal(report.trustedView.confidenceAdjustment.eventImpactMultiplier, 1);
  assert.deepEqual(
    report.trustedView.passengerComfort.comfortIndex,
    report.rawView.passengerComfort.comfortIndex,
  );

  const withDataLoss = tripWithEventsAndConfidenceMarkers();
  withDataLoss.confidenceMarkers = [createStoragePersistenceFailedMarker({ dataLost: true })];

  assert.ok(createComfortReport(withDataLoss).trustedView.confidenceAdjustment.eventImpactMultiplier < 1);
});

test("calibration markers still reduce Trusted View influence alongside a gps-unavailable marker", () => {
  const trip = tripWithEventsAndConfidenceMarkers();
  trip.confidenceMarkers.push({
    type: "gps-unavailable",
    severity: "medium",
    affectsEventInfluence: false,
    reason: "Location access was denied.",
  });

  const report = createComfortReport(trip);

  assert.equal(report.trustedView.confidenceAdjustment.markerCount, 2);
  assert.equal(report.trustedView.confidenceAdjustment.eventImpactMultiplier, 0.45);
  // Same Trusted View score as without the gps-unavailable marker (see above).
  assert.equal(report.trustedView.passengerComfort.comfortIndex.score, 65);
});

test("Comfort Report separates Passenger Comfort from Driver Control", () => {
  const report = createComfortReport(tripWithEventsAndConfidenceMarkers());

  assert.equal(report.rawView.passengerComfort.eventCount, 2);
  assert.equal(report.rawView.driverControl.interpretations.length, 1);
  assert.match(report.rawView.driverControl.interpretations[0], /speed was reduced/i);
});

function tripWithEventsAndConfidenceMarkers() {
  return compactTripFromMotionFixture({
    tripId: "trip-index",
    status: "finished",
    timestamps: {
      startedAt: "2026-05-19T10:00:00.000Z",
      finishedAt: "2026-05-19T10:00:04.000Z",
    },
    confidenceMarkers: [
      {
        type: "moved-phone",
        severity: "high",
        reason: "Stopped-phone calibration detected a placement change while parked.",
      },
    ],
    streams: {
      motion: [
        { timestamp: 0, acceleration: { x: 0, y: 0, z: 0.1 } },
        ...heldMotion(250, 1_500, { y: -3.2, z: 0.1 }),
        { timestamp: 1750, acceleration: { x: 0, y: 0, z: 1.8 } },
        { timestamp: 2000, acceleration: { x: 0, y: 0, z: -1.9 } },
        { timestamp: 2250, acceleration: { x: 0, y: 0, z: 2.1 } },
        { timestamp: 2500, acceleration: { x: 0, y: 0, z: -1.7 } },
        { timestamp: 2750, acceleration: { x: 0, y: 0, z: 1.6 } },
        { timestamp: 3000, acceleration: { x: 0, y: 0, z: 0.2 } },
      ],
      gps: [
        {
          timestamp: 1750,
          latitude: 0,
          longitude: 0,
          speedMetersPerSecond: 11.9,
          accuracyMeters: 8,
        },
        {
          timestamp: 2750,
          latitude: 0,
          longitude: 0.001,
          speedMetersPerSecond: 9.7,
          accuracyMeters: 8,
        },
      ],
    },
  });
}

test("Comfort Report uses stored Comfort Events and captured summaries without re-running detection", () => {
  const report = createComfortReport({
    schemaVersion: "2",
    tripId: "trip-stored",
    status: "finished",
    timestamps: {
      startedAt: "2026-05-19T10:00:00.000Z",
      finishedAt: "2026-05-19T10:30:00.000Z",
    },
    streams: {
      // A stray motion array is ignored: stored Comfort Events are the source of truth.
      motion: [
        { timestamp: 0, acceleration: { x: 0, y: 0, z: 0 } },
        { timestamp: 500, acceleration: { x: 0, y: -3.2, z: 0 } },
        { timestamp: 1000, acceleration: { x: 0, y: 0, z: 0 } },
      ],
      gps: [{ timestamp: 0, latitude: 0, longitude: 0, accuracyMeters: 5 }],
    },
    motionSummary: { observedCount: 108000, retainedEventSampleCount: 12 },
    comfortEvents: [
      {
        eventId: "comfort-event-7",
        type: "uncomfortable-turn",
        startedAtMs: 4000,
        endedAtMs: 4500,
        explanation: "A turn produced sustained lateral acceleration.",
        metrics: { axis: "lateral", peakAbsMetersPerSecondSquared: 2.6, sampleCount: 3 },
      },
    ],
  });

  assert.deepEqual(
    report.comfortEvents.map((event) => [event.eventId, event.type]),
    [["comfort-event-7", "uncomfortable-turn"]],
  );
  assert.deepEqual(report.rawView.capturedData, {
    motionSamplesObserved: 108000,
    eventSamplesKept: 12,
    gpsSampleCount: 1,
  });
  assert.equal(report.rawView.passengerComfort.eventCount, 1);
});

test("Comfort Report for a compact no-event Trip shows captured summaries and no Comfort Events", () => {
  const report = createComfortReport({
    schemaVersion: "2",
    tripId: "trip-quiet",
    status: "finished",
    timestamps: {
      startedAt: "2026-05-19T10:00:00.000Z",
      finishedAt: "2026-05-19T10:10:00.000Z",
    },
    streams: { gps: [] },
    motionSummary: { observedCount: 36000, retainedEventSampleCount: 0 },
    comfortEvents: [],
    confidenceMarkers: [],
  });

  assert.deepEqual(report.comfortEvents, []);
  assert.equal(report.rawView.capturedData.motionSamplesObserved, 36000);
  assert.equal(report.rawView.capturedData.eventSamplesKept, 0);
  assert.equal(report.rawView.passengerComfort.comfortIndex.score, 100);
  assert.doesNotMatch(report.rawView.confidenceAdjustment.explanation, /raw/i);
});

// --- Comfort Index v2 and time-scoped Trusted View (#42) ---

const TRIP_START_MS = Date.parse("2026-05-19T10:00:00.000Z");

function storedTrip({ minutes, comfortEvents = [], confidenceMarkers = [] }) {
  return {
    schemaVersion: "2",
    tripId: `trip-${minutes}`,
    status: "finished",
    timestamps: {
      startedAt: new Date(TRIP_START_MS).toISOString(),
      finishedAt: new Date(TRIP_START_MS + minutes * 60_000).toISOString(),
    },
    streams: { gps: [] },
    motionSummary: { observedCount: 0, retainedEventSampleCount: 0 },
    comfortEvents,
    confidenceMarkers,
  };
}

function braking(atMinute, peak = 3, index = 0) {
  const startedAtMs = TRIP_START_MS + atMinute * 60_000;
  return {
    eventId: `braking-${atMinute}-${index}`,
    type: "hard-braking",
    startedAtMs,
    endedAtMs: startedAtMs + 800,
    metrics: { axis: "longitudinal", peakAbsMetersPerSecondSquared: peak },
  };
}

function rawIndex(trip) {
  return createComfortReport(trip).rawView.passengerComfort.comfortIndex;
}

test("Comfort Index model constants are frozen and versioned", () => {
  assert.equal(COMFORT_INDEX_MODEL.version, "comfort-index-v2");
  assert.ok(Object.isFrozen(COMFORT_INDEX_MODEL));
  assert.ok(Object.isFrozen(COMFORT_INDEX_MODEL.baseWeights));
  assert.equal(COMFORT_INDEX_MODEL.minimumMinutes, 5);
});

test("the same event rate over a 10-minute and a 60-minute Trip gives a similar Comfort Index", () => {
  // Two hard brakings every 10 minutes.
  const short = storedTrip({ minutes: 10, comfortEvents: [braking(2), braking(7)] });
  const long = storedTrip({
    minutes: 60,
    comfortEvents: Array.from({ length: 12 }, (_, index) => braking(2 + index * 5, 3, index)),
  });
  const shortIndex = rawIndex(short);
  const longIndex = rawIndex(long);

  assert.ok(Math.abs(shortIndex.score - longIndex.score) <= 3, `${shortIndex.score} vs ${longIndex.score}`);
  assert.ok(longIndex.score > 50, "a long Trip no longer drifts to 0");
  assert.equal(shortIndex.recordedMinutes, 10);
  assert.equal(longIndex.recordedMinutes, 60);
});

test("more severe peaks lower the Comfort Index, capped at twice the threshold", () => {
  const mild = rawIndex(storedTrip({ minutes: 10, comfortEvents: [braking(2, 2.8)] }));
  const severe = rawIndex(storedTrip({ minutes: 10, comfortEvents: [braking(2, 5.0)] }));
  const capped = rawIndex(storedTrip({ minutes: 10, comfortEvents: [braking(2, 5.4)] }));
  const beyondCap = rawIndex(storedTrip({ minutes: 10, comfortEvents: [braking(2, 9)] }));

  assert.ok(severe.score < mild.score, `${severe.score} < ${mild.score}`);
  assert.equal(capped.impactPer10Minutes, 24);
  assert.deepEqual(beyondCap, capped);
});

test("a very short Trip is scored over the minimum recorded minutes", () => {
  const veryShort = storedTrip({ minutes: 0.5, comfortEvents: [braking(0.1)] });
  const fiveMinutes = storedTrip({ minutes: 5, comfortEvents: [braking(0.1)] });

  assert.equal(rawIndex(veryShort).recordedMinutes, 5);
  assert.deepEqual(rawIndex(veryShort), rawIndex(fiveMinutes));
  assert.ok(rawIndex(veryShort).score > 0);
});

test("recording gaps are left out of the recorded minutes but never reduce event influence", () => {
  const gap = createRecordingGapMarker({
    startedAtMs: TRIP_START_MS + 10 * 60_000,
    endedAtMs: TRIP_START_MS + 40 * 60_000,
  });
  const withGap = createComfortReport(
    storedTrip({ minutes: 60, comfortEvents: [braking(5), braking(45)], confidenceMarkers: [gap] }),
  );
  const thirtyMinutes = createComfortReport(storedTrip({ minutes: 30, comfortEvents: [braking(5), braking(25)] }));

  assert.equal(withGap.rawView.passengerComfort.comfortIndex.recordedMinutes, 30);
  assert.equal(withGap.rawView.passengerComfort.comfortIndex.score, thirtyMinutes.rawView.passengerComfort.comfortIndex.score);
  assert.deepEqual(
    withGap.trustedView.comfortEvents.map((event) => event.trustedInfluence),
    [1, 1],
  );
  assert.equal(withGap.trustedView.confidenceAdjustment.eventImpactMultiplier, 1);
});

test("a time-ranged Confidence Marker reduces only the Comfort Event it overlaps", () => {
  const first = braking(2);
  const second = braking(8);
  const marker = {
    type: "unstable-phone",
    severity: "high",
    reason: "The phone moved for a while.",
    startedAtMs: first.startedAtMs - 1_000,
    endedAtMs: first.endedAtMs + 1_000,
  };
  const report = createComfortReport(
    storedTrip({ minutes: 10, comfortEvents: [first, second], confidenceMarkers: [marker] }),
  );

  assert.deepEqual(
    report.trustedView.comfortEvents.map((event) => [event.eventId, event.trustedInfluence]),
    [
      [first.eventId, 0.45],
      [second.eventId, 1],
    ],
  );
  assert.equal("trustedInfluence" in report.rawView.comfortEvents[0], false);
  assert.equal(report.trustedView.confidenceAdjustment.eventImpactMultiplier, 0.45);
  assert.equal(report.trustedView.confidenceAdjustment.averageEventMultiplier, 0.725);
  assert.equal(report.trustedView.confidenceAdjustment.reducedEventCount, 1);
  assert.match(report.trustedView.confidenceAdjustment.explanation, /1 of 2 Comfort Events/);

  // Trusted impact: 12 × (3 / 2.7) × (0.45 + 1) = 19.33 per 10 minutes.
  const trusted = report.trustedView.passengerComfort.comfortIndex;
  const raw = report.rawView.passengerComfort.comfortIndex;
  assert.equal(trusted.impactPer10Minutes, 19.33);
  assert.ok(trusted.score > raw.score);

  const touchingOnlyEdge = createComfortReport(
    storedTrip({
      minutes: 10,
      comfortEvents: [first, second],
      confidenceMarkers: [{ ...marker, startedAtMs: second.endedAtMs + 1, endedAtMs: second.endedAtMs + 60_000 }],
    }),
  );
  assert.equal(touchingOnlyEdge.trustedView.confidenceAdjustment.eventImpactMultiplier, 1);
});

test("a Confidence Marker without an end time reduces every Comfort Event", () => {
  const report = createComfortReport(
    storedTrip({
      minutes: 10,
      comfortEvents: [braking(2), braking(8)],
      confidenceMarkers: [
        { type: "vehicle-frame-estimated", severity: "medium", startedAtMs: TRIP_START_MS + 9 * 60_000 },
      ],
    }),
  );

  assert.deepEqual(report.trustedView.comfortEvents.map((event) => event.trustedInfluence), [0.7, 0.7]);
  assert.equal(report.trustedView.confidenceAdjustment.averageEventMultiplier, 0.7);
  assert.equal(report.trustedView.confidenceAdjustment.reducedEventCount, 2);
});

test("markers with affectsEventInfluence false never reduce influence, with or without a range", () => {
  const first = braking(2);
  const report = createComfortReport(
    storedTrip({
      minutes: 10,
      comfortEvents: [first, braking(8)],
      confidenceMarkers: [
        { type: "gps-unavailable", severity: "medium", affectsEventInfluence: false },
        {
          type: "event-detail-reduced",
          severity: "high",
          affectsEventInfluence: false,
          startedAtMs: first.startedAtMs,
          endedAtMs: first.endedAtMs,
        },
      ],
    }),
  );

  assert.deepEqual(report.trustedView.comfortEvents.map((event) => event.trustedInfluence), [1, 1]);
  assert.deepEqual(report.trustedView.passengerComfort.comfortIndex, report.rawView.passengerComfort.comfortIndex);
});

test("the Comfort Index version is in the report views and the Trip export", () => {
  const trip = storedTrip({ minutes: 10, comfortEvents: [braking(2)] });
  const report = createComfortReport(trip);
  const exported = createTripDatasetExport(trip);

  assert.equal(report.rawView.passengerComfort.comfortIndex.version, "comfort-index-v2");
  assert.equal(report.trustedView.passengerComfort.comfortIndex.version, "comfort-index-v2");
  assert.equal(exported.comfortIndexVersion, "comfort-index-v2");
  assert.equal(exported.comfortReport.trustedView.passengerComfort.comfortIndex.version, "comfort-index-v2");
});
