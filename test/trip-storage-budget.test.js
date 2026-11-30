import test from "node:test";
import assert from "node:assert/strict";

import { createComfortReport } from "../src/comfort-report.js";
import {
  createLocalStorageTripStore,
  createMemoryTripStore,
  createResilientStorage,
  createTripRecorder,
  recoverInterruptedTrip,
  saveTripReview,
} from "../src/trip-recorder.js";
import {
  ACTIVE_TRIP_BUDGET_CHARS,
  STORAGE_BUDGET_REDUCTION,
  TIGHT_TRIP_SIZE_CHARS,
  enforceTripStorageBudget,
  measureTripSize,
} from "../src/trip-storage-budget.js";

test("Trip size is the JSON string length, tight at 1.5 MB with a 2 MB budget", () => {
  const trip = { tripId: "t", note: "é" };

  assert.equal(measureTripSize(trip), JSON.stringify(trip).length);
  assert.equal(TIGHT_TRIP_SIZE_CHARS, 1.5 * 1024 * 1024);
  assert.equal(ACTIVE_TRIP_BUDGET_CHARS, 2 * 1024 * 1024);
});

test("a Trip within budget is left untouched", () => {
  const trip = tripWithEvents(3, 10);
  const before = structuredClone(trip);
  const result = enforceTripStorageBudget(trip, { budgetChars: measureTripSize(trip) });

  assert.deepEqual(trip, before);
  assert.deepEqual(result, {
    sizeChars: measureTripSize(trip),
    withinBudget: true,
    reducedEventIds: [],
    json: JSON.stringify(trip),
  });
});

test("storage pressure reduces Event Motion Detail of the oldest events first, keeping report facts", () => {
  const trip = tripWithEvents(4, 20);
  const before = structuredClone(trip);
  const oneEventSaving =
    JSON.stringify(trip.comfortEvents[0].motionDetail).length - 1500; // roughly one reduced event
  const result = enforceTripStorageBudget(trip, { budgetChars: measureTripSize(trip) - oneEventSaving });

  assert.equal(result.withinBudget, true);
  assert.equal(result.sizeChars, measureTripSize(trip));
  // The oldest event (stored last) is reduced first; newer ones keep their detail.
  assert.deepEqual(result.reducedEventIds, ["trip-ce-1"]);

  const oldest = trip.comfortEvents.find((event) => event.eventId === "trip-ce-1");
  const beforeOldest = before.comfortEvents.find((event) => event.eventId === "trip-ce-1");

  assert.deepEqual(oldest.motionDetail.pre, []);
  assert.deepEqual(oldest.motionDetail.post, []);
  assert.deepEqual(
    oldest.motionDetail.during.map((sample) => sample.timestamp),
    [beforeOldest.motionDetail.during[0].timestamp, peakTimestamp(beforeOldest), beforeOldest.motionDetail.during.at(-1).timestamp],
  );
  assert.deepEqual(oldest.motionDetail.counts, { pre: 0, during: 3, post: 0 });
  assert.deepEqual(oldest.motionDetail.reductionReasons, ["sample-cap", STORAGE_BUDGET_REDUCTION]);
  // Contributing sample count is a metric, not retained detail: it is kept.
  assert.equal(oldest.motionDetail.sampleCount, beforeOldest.motionDetail.sampleCount);
  assert.equal(trip.motionSummary.retainedEventSampleCount, before.motionSummary.retainedEventSampleCount - 57);

  // Comfort Event summaries and metrics, GPS, Trip Review, and markers stay.
  assert.equal(trip.comfortEvents.length, 4);
  for (const [index, event] of trip.comfortEvents.entries()) {
    const { motionDetail: _detail, ...summary } = event;
    const { motionDetail: _beforeDetail, ...beforeSummary } = before.comfortEvents[index];
    assert.deepEqual(summary, beforeSummary);
  }
  assert.deepEqual(trip.streams.gps, before.streams.gps);
  assert.deepEqual(trip.tripReview, before.tripReview);
  assert.deepEqual(trip.confidenceMarkers, before.confidenceMarkers);
  assert.deepEqual(trip.comfortEvents.filter((event) => event.eventId !== "trip-ce-1"), before.comfortEvents.filter((event) => event.eventId !== "trip-ce-1"));
});

test("when key samples are not enough, remaining detail is dropped before reporting over budget", () => {
  const trip = tripWithEvents(2, 20);
  const factsOnly = structuredClone(trip);

  for (const event of factsOnly.comfortEvents) {
    event.motionDetail = { ...event.motionDetail, pre: [], during: [], post: [], counts: { pre: 0, during: 0, post: 0 }, reductionReasons: ["sample-cap", "storage-budget"] };
  }

  const fits = enforceTripStorageBudget(structuredClone(trip), { budgetChars: measureTripSize(factsOnly) + 10 });
  assert.equal(fits.withinBudget, true);

  const result = enforceTripStorageBudget(trip, { budgetChars: 1000 });

  assert.equal(result.withinBudget, false);
  assert.deepEqual(result.reducedEventIds.sort(), ["trip-ce-1", "trip-ce-2"]);
  assert.equal(trip.comfortEvents.length, 2);
  assert.equal(trip.streams.gps.length, 50);
  assert.ok(trip.comfortEvents.every((event) => event.motionDetail.during.length === 0));
  assert.equal(trip.motionSummary.retainedEventSampleCount, 0);
  assert.equal(result.sizeChars, measureTripSize(trip));
});

test("a recording Trip over 2 MB is trimmed before it is written, with one event-detail-reduced marker", async () => {
  const store = createMemoryTripStore();
  const initialTrip = tripWithEvents(220, 47);
  const before = structuredClone(initialTrip);

  assert.ok(measureTripSize(initialTrip) > ACTIVE_TRIP_BUDGET_CHARS);

  const recorder = createTripRecorder({ store, initialTrip, deviceId: "d", nowMs: () => 42, ...noTimers() });

  await recorder.recordGpsSample(gpsSample(9_000));
  const persisted = await store.loadActiveTrip();

  assert.ok(JSON.stringify(persisted).length <= ACTIVE_TRIP_BUDGET_CHARS);
  assert.equal(persisted.comfortEvents.length, 220);
  assert.equal(persisted.streams.gps.length, 51);
  assert.deepEqual(
    persisted.confidenceMarkers.map(({ type, severity, affectsEventInfluence }) => ({ type, severity, affectsEventInfluence })),
    [
      { type: "moved-phone", severity: "high", affectsEventInfluence: undefined },
      { type: "event-detail-reduced", severity: "medium", affectsEventInfluence: false },
    ],
  );

  const reduced = persisted.comfortEvents.filter((event) =>
    event.motionDetail.reductionReasons.includes(STORAGE_BUDGET_REDUCTION),
  );
  assert.ok(reduced.length > 0 && reduced.length < 220);
  // The oldest events (earliest start) are the reduced ones.
  const oldestStart = Math.max(...reduced.map((event) => event.startedAtMs));
  assert.ok(
    persisted.comfortEvents
      .filter((event) => !reduced.includes(event))
      .every((event) => event.startedAtMs > oldestStart),
  );
  assert.equal(recorder.recordingStatus().storage, "tight");
  assert.equal(recorder.recordingStatus().eventSamplesKept, persisted.motionSummary.retainedEventSampleCount);

  // A later trim does not add a second marker.
  for (let index = 0; index < 3; index += 1) {
    await recorder.flush();
    await recorder.recordGpsSample(gpsSample(10_000 + index));
  }
  const later = await store.loadActiveTrip();
  assert.equal(later.confidenceMarkers.filter((marker) => marker.type === "event-detail-reduced").length, 1);
  assert.ok(JSON.stringify(later).length <= ACTIVE_TRIP_BUDGET_CHARS);
  assert.deepEqual(later.streams.gps.slice(0, 50), before.streams.gps);

  // Trusted View is not reduced by event-detail-reduced.
  const finished = await recorder.finishTrip();
  const report = createComfortReport({ ...finished, confidenceMarkers: finished.confidenceMarkers.slice(1) });
  assert.equal(report.trustedView.confidenceAdjustment.eventImpactMultiplier, 1);
});

test("storage status becomes Tight around 1.5 MB without reducing any detail", async () => {
  const store = createMemoryTripStore();
  const initialTrip = tripWithEvents(55, 47);
  const size = measureTripSize(initialTrip);

  assert.ok(size > TIGHT_TRIP_SIZE_CHARS && size < ACTIVE_TRIP_BUDGET_CHARS - 10_000, `size ${size}`);

  const recorder = createTripRecorder({ store, initialTrip, deviceId: "d", ...noTimers() });

  assert.equal(recorder.recordingStatus().storage, "tight");
  await recorder.flush();
  assert.equal(recorder.recordingStatus().storage, "tight");
  assert.deepEqual(
    (await store.loadActiveTrip()).comfortEvents.filter((event) =>
      event.motionDetail.reductionReasons.includes(STORAGE_BUDGET_REDUCTION),
    ),
    [],
  );
});

test("GPS alone over budget surfaces a persistence failure instead of deleting GPS or events", async () => {
  const store = createMemoryTripStore();
  const initialTrip = tripWithEvents(3, 10);

  initialTrip.streams.gps = Array.from({ length: 22_000 }, (_, index) => gpsSample(index));
  assert.ok(measureTripSize(initialTrip) > ACTIVE_TRIP_BUDGET_CHARS);

  const recorder = createTripRecorder({ store, initialTrip, deviceId: "d", nowMs: () => 7, ...noTimers() });

  await recorder.recordGpsSample(gpsSample(30_000));

  // Nothing over budget was written; the in-memory Trip keeps everything.
  assert.equal(store.writes.length, 0);
  assert.equal(recorder.recordingStatus().storage, "failed");
  assert.equal(recorder.recordingStatus().gpsSamples, 22_001);
  assert.equal(recorder.recordingStatus().comfortEvents, 3);

  const failed = recorder.snapshot().confidenceMarkers.find((marker) => marker.type === "storage-persistence-failed");
  assert.equal(failed.severity, "high");
  assert.equal(failed.affectsEventInfluence, false);
  assert.match(failed.reason, /storage budget/);

  const finished = await recorder.finishTrip();

  assert.equal(finished.status, "finished");
  assert.equal(finished.streams.gps.length, 22_001);
  assert.equal(finished.comfortEvents.length, 3);
  assert.equal(finished.confidenceMarkers.filter((marker) => marker.type === "storage-persistence-failed").length, 1);
  assert.equal(await store.loadTrip(finished.tripId), null);
});

test("a write that throws adds one storage-persistence-failed marker and recording continues in memory", async () => {
  const store = createMemoryTripStore();
  const recorder = createTripRecorder({ store, createTripId: () => "trip-throw", deviceId: "d", nowMs: () => 5, ...noTimers() });

  await recorder.startTrip({ mountingMode: "fixed-mount" });
  const saveActiveTrip = store.saveActiveTrip;
  store.saveActiveTrip = async () => {
    throw new Error("QuotaExceededError");
  };

  await assert.rejects(recorder.recordGpsSample(gpsSample(1)), /QuotaExceededError/);
  await assert.rejects(recorder.flush(), /QuotaExceededError/);
  await recorder.recordMotionSample(quietMotion(0));

  const snapshot = recorder.snapshot();
  assert.equal(recorder.recordingStatus().storage, "failed");
  assert.equal(snapshot.streams.gps.length, 1);
  assert.equal(snapshot.motionSummary.observedCount, 1);
  assert.deepEqual(snapshot.confidenceMarkers, [
    {
      type: "storage-persistence-failed",
      severity: "high",
      affectsEventInfluence: false,
      reason: snapshot.confidenceMarkers[0].reason,
      startedAtMs: 5,
    },
  ]);

  // Storage recovers: the marker is written with the next successful write.
  store.saveActiveTrip = saveActiveTrip;
  await recorder.flush();
  assert.equal(recorder.recordingStatus().storage, "saved");
  assert.equal((await store.loadActiveTrip()).confidenceMarkers.length, 1);
});

test("a quota error that flips resilient storage to memory is recorded once and shown as Memory only", async () => {
  const backing = new Map();
  let failing = false;
  const flaky = {
    getItem: (key) => backing.get(key) ?? null,
    setItem: (key, value) => {
      if (failing) {
        throw new DOMException("full", "QuotaExceededError");
      }
      backing.set(key, String(value));
    },
    removeItem: (key) => backing.delete(key),
  };
  const store = createLocalStorageTripStore(createResilientStorage(() => flaky));
  const recorder = createTripRecorder({ store, createTripId: () => "trip-flip", deviceId: "d", nowMs: () => 9, ...noTimers() });

  await recorder.startTrip({ mountingMode: "fixed-mount" });
  assert.equal(recorder.recordingStatus().storage, "saved");
  assert.deepEqual(recorder.snapshot().confidenceMarkers, []);

  failing = true;
  await recorder.recordGpsSample(gpsSample(1));

  assert.equal(recorder.recordingStatus().storage, "memory-only");
  assert.deepEqual(
    recorder.snapshot().confidenceMarkers.map((marker) => [marker.type, marker.severity, marker.affectsEventInfluence]),
    [["storage-persistence-failed", "high", false]],
  );
  // The marker is written to the memory fallback with the next write.
  assert.equal(recorder.hasUnsavedChanges, true);
  await recorder.flush();
  assert.equal((await store.loadActiveTrip()).confidenceMarkers.length, 1);
  await recorder.recordGpsSample(gpsSample(2));
  await recorder.flush();

  const finished = await recorder.finishTrip();
  assert.equal(finished.confidenceMarkers.length, 1);
  assert.equal((await store.loadTrip("trip-flip")).confidenceMarkers.length, 1);
});

test("storage unavailable from the start shows Memory only without a persistence-failed marker", async () => {
  const store = createLocalStorageTripStore(createResilientStorage(() => null));
  const recorder = createTripRecorder({ store, createTripId: () => "trip-mem", deviceId: "d", ...noTimers() });

  await recorder.startTrip({ mountingMode: "fixed-mount" });
  await recorder.recordGpsSample(gpsSample(1));

  assert.equal(recorder.recordingStatus().storage, "memory-only");
  assert.deepEqual((await recorder.finishTrip()).confidenceMarkers, []);
});

test("finish stops timers, sets a stable finishedAt before finalizing, then trims and saves once", async () => {
  const store = createMemoryTripStore();
  const steps = [];
  const clock = ["2026-05-19T10:00:00.000Z", "2026-05-19T10:05:00.000Z", "2026-05-19T10:09:00.000Z"];
  const recorder = createTripRecorder({
    store,
    now: () => {
      steps.push("now");
      return clock.shift();
    },
    createTripId: () => "trip-order",
    deviceId: "d",
    ...noTimers(),
  });

  await recorder.startTrip({ mountingMode: "fixed-mount" });
  // An open hard-braking pulse with no post window yet.
  for (const sample of brakingPulse()) {
    await recorder.recordMotionSample(sample);
  }
  assert.equal(recorder.recordingStatus().comfortEvents, 0);

  const saveTrip = store.saveTrip;
  store.saveTrip = async (trip) => {
    steps.push(`saveTrip:${trip.timestamps.finishedAt}:${trip.comfortEvents.length}`);
    return saveTrip(trip);
  };
  const clearActiveTrip = store.clearActiveTrip;
  store.clearActiveTrip = async () => {
    steps.push("clearActiveTrip");
    return clearActiveTrip();
  };
  steps.length = 0;

  const first = recorder.finishTrip();
  const second = recorder.finishTrip();

  assert.equal(first, second, "a second finish call shares the running finish");
  assert.equal(recorder.isFinishing, true);
  await assert.rejects(recorder.recordMotionSample(quietMotion(999)), /Start a Trip/);

  const finished = await first;

  assert.deepEqual(steps, ["now", "saveTrip:2026-05-19T10:05:00.000Z:1", "clearActiveTrip"]);
  assert.equal(finished.timestamps.finishedAt, "2026-05-19T10:05:00.000Z");
  assert.equal(finished.comfortEvents.length, 1);
  assert.deepEqual(finished.comfortEvents[0].motionDetail.notes, ["post-window-incomplete"]);
  assert.deepEqual(await store.loadTrip("trip-order"), finished);
  assert.equal(recorder.isFinishing, false);
  assert.equal(recorder.hasPendingTimers, false);
  await assert.rejects(recorder.finishTrip(), /Start a Trip/);
});

test("finish trims an over-budget Trip before the final save", async () => {
  const store = createMemoryTripStore();
  const initialTrip = tripWithEvents(220, 47);
  const recorder = createTripRecorder({ store, initialTrip, deviceId: "d", ...noTimers() });

  const finished = await recorder.finishTrip();
  const stored = await store.loadTrip(finished.tripId);

  assert.ok(JSON.stringify(stored).length <= ACTIVE_TRIP_BUDGET_CHARS);
  assert.equal(stored.comfortEvents.length, 220);
  assert.ok(stored.confidenceMarkers.some((marker) => marker.type === "event-detail-reduced"));
  assert.deepEqual(stored, finished);
});

test("a failed final save still resolves with the in-memory Trip and a persistence-failed marker", async () => {
  const store = createMemoryTripStore();
  const recorder = createTripRecorder({
    store,
    createTripId: () => "trip-final-fail",
    deviceId: "d",
    nowMs: () => 11,
    ...noTimers(),
  });

  await recorder.startTrip({ mountingMode: "fixed-mount" });
  await recorder.recordGpsSample(gpsSample(1));
  store.saveTrip = async () => {
    throw new Error("QuotaExceededError");
  };

  const finished = await recorder.finishTrip();

  assert.equal(finished.status, "finished");
  assert.equal(finished.streams.gps.length, 1);
  assert.deepEqual(
    finished.confidenceMarkers.map((marker) => [marker.type, marker.severity, marker.affectsEventInfluence]),
    [["storage-persistence-failed", "high", false]],
  );
  // The last good active copy is kept so it can still be recovered.
  assert.equal((await store.loadActiveTrip()).tripId, "trip-final-fail");

  const report = createComfortReport(finished);
  assert.equal(report.trustedView.confidenceAdjustment.eventImpactMultiplier, 1);
  assert.equal(report.confidenceMarkers.length, 1);
});

test("finishing an interrupted Trip from recovery also survives a failed save", async () => {
  const store = createMemoryTripStore();
  const recorder = createTripRecorder({ store, createTripId: () => "trip-recover", deviceId: "d", ...noTimers() });

  await recorder.startTrip({ mountingMode: "fixed-mount" });
  recorder.dispose();
  store.saveTrip = async () => {
    throw new Error("disk full");
  };

  const recovery = await recoverInterruptedTrip({ store, now: () => "2026-05-19T11:00:00.000Z" });
  const finished = await recovery.finishTrip();

  assert.equal(finished.status, "finished");
  assert.equal(finished.timestamps.finishedAt, "2026-05-19T11:00:00.000Z");
  assert.deepEqual(finished.confidenceMarkers.map((marker) => marker.type), ["storage-persistence-failed"]);
});

test("a Trip Review can be saved after a failed final save, kept in memory with the marker", async () => {
  const store = createMemoryTripStore();
  const recorder = createTripRecorder({ store, createTripId: () => "trip-review-fail", deviceId: "d", ...noTimers() });

  await recorder.startTrip({ mountingMode: "fixed-mount" });
  store.saveTrip = async () => {
    throw new Error("QuotaExceededError");
  };
  const finished = await recorder.finishTrip();
  const review = { tripId: "trip-review-fail", eventLabels: [], overall: { perceivedComfort: "smooth" } };

  const reviewed = await saveTripReview({ store, trip: finished, review });

  assert.deepEqual(reviewed.tripReview, review);
  assert.deepEqual(reviewed.confidenceMarkers.map((marker) => marker.type), ["storage-persistence-failed"]);
  assert.equal(finished.tripReview, undefined, "the given Trip is not mutated");
  // The last good active copy is still kept for recovery.
  assert.equal((await store.loadActiveTrip()).tripId, "trip-review-fail");
});

test("a Trip Review saved from the in-memory Trip persists it once storage works again", async () => {
  const store = createMemoryTripStore();
  const recorder = createTripRecorder({ store, createTripId: () => "trip-review-ok", deviceId: "d", ...noTimers() });

  await recorder.startTrip({ mountingMode: "fixed-mount" });
  const saveTrip = store.saveTrip;
  store.saveTrip = async () => {
    throw new Error("QuotaExceededError");
  };
  const finished = await recorder.finishTrip();
  store.saveTrip = saveTrip;
  const review = { tripId: "trip-review-ok", eventLabels: [], overall: {} };

  const reviewed = await saveTripReview({ store, trip: finished, review });
  const stored = await store.loadTrip("trip-review-ok");

  assert.deepEqual(stored, reviewed);
  assert.deepEqual(stored.tripReview, review);
  // Now that the finished Trip is saved, its leftover active copy is cleared.
  assert.equal(await store.loadActiveTrip(), null);
});

test("a Trip Review save leaves another Trip's active copy alone", async () => {
  const store = createMemoryTripStore();

  await store.saveActiveTrip({ tripId: "other", status: "recording" });
  const trip = { ...tripWithEvents(1, 3), status: "finished" };
  const reviewed = await saveTripReview({ store, trip, review: { tripId: "trip", eventLabels: [] } });

  assert.equal((await store.loadTrip("trip")).tripReview.tripId, "trip");
  assert.equal(reviewed.tripReview.tripId, "trip");
  assert.equal((await store.loadActiveTrip()).tripId, "other");
});

test("each Trip write serializes the Trip only once", async () => {
  const backing = new Map();
  const store = createLocalStorageTripStore({
    getItem: (key) => backing.get(key) ?? null,
    setItem: (key, value) => backing.set(key, String(value)),
    removeItem: (key) => backing.delete(key),
  });
  const recorder = createTripRecorder({ store, createTripId: () => "trip-once", deviceId: "d", ...noTimers() });
  const stringify = JSON.stringify;
  let tripSerializations = 0;

  await recorder.startTrip({ mountingMode: "fixed-mount" });
  JSON.stringify = function (value, ...rest) {
    if (value?.tripId === "trip-once" && value?.streams) {
      tripSerializations += 1;
    }
    return stringify.call(this, value, ...rest);
  };

  try {
    await recorder.recordGpsSample(gpsSample(1));
    assert.equal(tripSerializations, 1, "active Trip write");

    tripSerializations = 0;
    const finished = await recorder.finishTrip();
    assert.equal(tripSerializations, 1, "final save");

    tripSerializations = 0;
    await saveTripReview({ store, trip: finished, review: { tripId: "trip-once", eventLabels: [] } });
    assert.equal(tripSerializations, 1, "Trip Review save");
  } finally {
    JSON.stringify = stringify;
  }

  assert.equal(JSON.parse(backing.get("backseat-inspector.trip.finished.trip-once")).tripReview.tripId, "trip-once");
  assert.equal(JSON.parse(backing.get("backseat-inspector.trip.finished.trip-once")).streams.gps.length, 1);
});

function tripWithEvents(eventCount, samplesPerWindow) {
  const start = 1_700_000_000_000;
  // Newest first so "oldest first" is not just array order.
  const comfortEvents = Array.from({ length: eventCount }, (_, index) => {
    const sequence = eventCount - index;
    const startedAtMs = start + sequence * 10_000;
    const window = (offset) =>
      Array.from({ length: samplesPerWindow }, (_, sampleIndex) => motionReading(startedAtMs + offset + sampleIndex * 16, sampleIndex === 7 && offset === 0 ? -6 : -3));

    return {
      eventId: `trip-ce-${sequence}`,
      type: "hard-braking",
      startedAtMs,
      endedAtMs: startedAtMs + 1000,
      metrics: { peakMetersPerSecondSquared: -6, durationMs: 1000, sampleCount: samplesPerWindow },
      motionDetail: {
        windowMs: { pre: 500, post: 500 },
        sampleCount: samplesPerWindow,
        counts: { pre: samplesPerWindow, during: samplesPerWindow, post: samplesPerWindow },
        pre: window(-1000),
        during: window(0),
        post: window(2000),
        reductionReasons: ["sample-cap"],
        notes: [],
      },
    };
  });

  return {
    schemaVersion: "2",
    tripId: "trip",
    deviceId: "d",
    mountingMode: "fixed-mount",
    status: "recording",
    timestamps: { startedAt: "2026-05-19T10:00:00.000Z", finishedAt: null },
    streams: { gps: Array.from({ length: 50 }, (_, index) => gpsSample(index * 1000)) },
    motionSummary: {
      observedCount: 100_000,
      firstTimestamp: start,
      lastTimestamp: start + 100_000,
      retainedEventSampleCount: eventCount * samplesPerWindow * 3,
      peakAbsAcceleration: { x: 1, y: 6, z: 1 },
      accelerationSampleCount: 100_000,
      rotationRateSampleCount: 100_000,
      maxGapMs: 20,
    },
    comfortEvents,
    nextComfortEventSequence: eventCount + 1,
    confidenceMarkers: [{ type: "moved-phone", severity: "high", reason: "Phone moved." }],
    tripReview: { tripId: "trip", notes: "kept" },
  };
}

function motionReading(timestamp, y) {
  return {
    timestamp,
    acceleration: { x: 0.12345, y, z: 0.23456 },
    accelerationIncludingGravity: { x: 0.12345, y, z: 9.81234 },
    rotationRate: { alpha: 1.2345, beta: 0.5432, gamma: 0.1111 },
    intervalMs: 16,
  };
}

function peakTimestamp(event) {
  return event.motionDetail.during.find((sample) => sample.acceleration.y === -6).timestamp;
}

function gpsSample(timestamp) {
  return {
    timestamp,
    latitude: -34.928512,
    longitude: 138.600712,
    altitudeMeters: 50.5,
    speedMetersPerSecond: 12.5,
    headingDegrees: 90,
    accuracyMeters: 7,
  };
}

function quietMotion(index) {
  return {
    timestamp: 1_700_000_000_000 + index * 16,
    acceleration: { x: 0.05, y: -0.1, z: 0.08 },
    intervalMs: 16,
  };
}

// A hard-braking pulse that is still open (no quiet readings after it).
function brakingPulse() {
  const start = 1_700_000_000_000;

  return Array.from({ length: 120 }, (_, index) => ({
    timestamp: start + Math.round((index * 1000) / 60),
    acceleration: { x: 0, y: index >= 60 ? -4 : 0, z: 0 },
    intervalMs: 16,
  }));
}

function noTimers() {
  return {
    setInterval: () => null,
    clearInterval: () => {},
    setTimeout: () => null,
    clearTimeout: () => {},
  };
}
