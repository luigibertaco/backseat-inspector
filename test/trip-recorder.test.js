import test from "node:test";
import assert from "node:assert/strict";

import {
  CORRUPT_TRIP_NOTICE,
  STALE_SCHEMA_TRIP_NOTICE,
  STORAGE_UNAVAILABLE_NOTICE,
  TRIP_SCHEMA_VERSION,
  createLocalStorageTripStore,
  createResilientStorage,
  createMemoryTripStore,
  createTripRecorder,
  getOrCreateLocalDeviceId,
  recoverInterruptedTrip,
} from "../src/trip-recorder.js";
import { createMotionSummary } from "../src/motion-summary.js";

test("Trip recorder stores schema 2 Trips with full GPS samples and a motion summary instead of motion readings", async () => {
  const store = createMemoryTripStore();
  const recorder = createTripRecorder({
    store,
    now: sequenceClock("2026-05-19T10:00:00.000Z"),
    createTripId: () => "trip-123",
    deviceId: "device-local",
  });

  const trip = await recorder.startTrip({ mountingMode: "fixed-mount" });

  recorder.recordMotionSample({
    timestamp: 100,
    acceleration: { x: 0.1, y: -0.2, z: -0.1 },
    rotationRate: { alpha: 1, beta: 0, gamma: 0 },
  });
  recorder.recordGpsSample({
    timestamp: 250,
    latitude: -34.9285,
    longitude: 138.6007,
    speedMetersPerSecond: 12.4,
    accuracyMeters: 8,
  });

  await recorder.flush();

  const persisted = await store.loadActiveTrip();

  assert.equal(trip.tripId, "trip-123");
  assert.equal(trip.schemaVersion, TRIP_SCHEMA_VERSION);
  assert.equal(persisted.schemaVersion, "2");
  assert.equal(persisted.tripId, "trip-123");
  assert.equal(persisted.deviceId, "device-local");
  assert.equal(persisted.mountingMode, "fixed-mount");
  assert.equal(persisted.status, "recording");
  assert.equal(persisted.timestamps.startedAt, "2026-05-19T10:00:00.000Z");
  assert.deepEqual(Object.keys(persisted.streams), ["gps"]);
  assert.deepEqual(persisted.comfortEvents, []);
  assert.deepEqual(persisted.motionSummary, {
    observedCount: 1,
    firstTimestamp: 100,
    lastTimestamp: 100,
    retainedEventSampleCount: 0,
    peakAbsAcceleration: { x: 0.1, y: 0.2, z: 0.1 },
    accelerationSampleCount: 1,
    rotationRateSampleCount: 1,
    maxGapMs: null,
  });
  assert.deepEqual(persisted.streams.gps, [
    {
      timestamp: 250,
      latitude: -34.9285,
      longitude: 138.6007,
      speedMetersPerSecond: 12.4,
      accuracyMeters: 8,
    },
  ]);
});

test("motion summaries track observed counts, time span, gaps, and axis peaks", async () => {
  const store = createMemoryTripStore();
  const recorder = createTripRecorder({ store, createTripId: () => "trip-summary", deviceId: "d" });

  await recorder.startTrip({ mountingMode: "fixed-mount" });
  await recorder.recordMotionSample({ timestamp: 1000, acceleration: { x: 0.5, y: -1.5, z: 0.2 } });
  await recorder.recordMotionSample({ timestamp: 1020, acceleration: { x: -0.9, y: 0.3, z: null } });
  await recorder.recordMotionSample({ timestamp: 1150, acceleration: null, rotationRate: null });

  const { motionSummary } = recorder.snapshot();

  assert.equal(motionSummary.observedCount, 3);
  assert.equal(motionSummary.firstTimestamp, 1000);
  assert.equal(motionSummary.lastTimestamp, 1150);
  assert.equal(motionSummary.maxGapMs, 130);
  assert.equal(motionSummary.accelerationSampleCount, 2);
  assert.equal(motionSummary.rotationRateSampleCount, 0);
  assert.deepEqual(motionSummary.peakAbsAcceleration, { x: 0.9, y: 1.5, z: 0.2 });
  assert.equal(motionSummary.retainedEventSampleCount, 0);
});

test("a long no-event Trip stays compact while motion is observed", async () => {
  const store = createMemoryTripStore();
  const recorder = createTripRecorder({ store, createTripId: () => "trip-long", deviceId: "d" });
  const sampleCount = 60 * 60 * 30; // 30 minutes at 60 Hz

  // Calibrated flat on a console, matching the fixture's device axes, so no
  // vehicle-frame-estimated Confidence Marker is added.
  await recorder.startTrip({
    mountingMode: "horizontal-console",
    calibration: { placement: { gravity: { x: 0, y: 0, z: 9.81 } } },
  });
  const emptyTripLength = JSON.stringify(recorder.snapshot()).length;

  for (let index = 0; index < sampleCount; index += 1) {
    await recorder.recordMotionSample({
      timestamp: 1_700_000_000_000 + index * 16,
      acceleration: { x: 0.05, y: -0.1, z: 0.08 },
      accelerationIncludingGravity: { x: 0.05, y: -0.1, z: 9.81 },
      rotationRate: { alpha: 0.2, beta: 0.1, gamma: 0 },
      intervalMs: 16,
    });
  }

  await recorder.flush();
  const persisted = await store.loadActiveTrip();
  const persistedLength = JSON.stringify(persisted).length;

  assert.equal(persisted.motionSummary.observedCount, sampleCount);
  assert.deepEqual(persisted.comfortEvents, []);
  assert.equal(persisted.motionSummary.retainedEventSampleCount, 0);
  assert.equal(persisted.streams.motion, undefined);
  assert.ok(persistedLength < 2 * 1024 * 1024);
  // Size does not grow with the number of motion readings observed.
  assert.ok(persistedLength < emptyTripLength + 200, `persisted ${persistedLength} bytes`);

  const finished = await recorder.finishTrip();

  assert.equal(finished.motionSummary.observedCount, sampleCount);
  assert.ok(JSON.stringify(finished).length < emptyTripLength + 300);
});

test("no-event motion readings never write by themselves, however many arrive", async () => {
  const store = createMemoryTripStore();
  const interval = createFakeInterval();
  const recorder = createTripRecorder({
    store,
    createTripId: () => "trip-quiet",
    deviceId: "d",
    ...interval.options,
  });

  await recorder.startTrip({ mountingMode: "fixed-mount" });
  assert.equal(store.writes.length, 1);

  for (let index = 0; index < 600; index += 1) {
    await recorder.recordMotionSample(quietMotion(index));
  }

  assert.equal(store.writes.length, 1);
  assert.equal(recorder.hasUnsavedChanges, true);
  assert.equal(recorder.recordingStatus().motionSamplesObserved, 600);
  assert.equal((await store.loadActiveTrip()).motionSummary.observedCount, 0);
});

test("GPS writes are coalesced: 10 samples over 4 s cause one leading and one trailing write", async () => {
  const store = createMemoryTripStore();
  const timeouts = createFakeTimeouts();
  const recorder = createTripRecorder({
    store,
    createTripId: () => "trip-gps",
    deviceId: "d",
    ...createFakeInterval().options,
    ...timeouts.options,
  });

  await recorder.startTrip({ mountingMode: "horizontal-console" });
  await recorder.recordMotionSample(quietMotion(0));
  await recorder.recordMotionSample(quietMotion(1));
  const writesAfterStart = store.writes.length;

  for (let index = 0; index < 10; index += 1) {
    await recorder.recordGpsSample(gpsSample(index * 400));

    if (index === 0) {
      // The first GPS sample persists right away, with the motion summary.
      assert.equal(store.writes.length, writesAfterStart + 1);
      assert.equal((await store.loadActiveTrip()).motionSummary.observedCount, 2);
    }

    await timeouts.advance(400);
  }

  assert.equal(store.writes.length, writesAfterStart + 1);
  assert.equal(recorder.hasPendingGpsWrite, true);
  assert.equal(timeouts.lastDelayMs, 5_000);

  await timeouts.advance(1_000);

  assert.equal(store.writes.length, writesAfterStart + 2);
  assert.equal(recorder.hasPendingGpsWrite, false);
  assert.equal(recorder.hasUnsavedChanges, false);
  assert.deepEqual(
    (await store.loadActiveTrip()).streams.gps.map((sample) => sample.timestamp),
    Array.from({ length: 10 }, (_, index) => index * 400),
  );

  // The trailing write restarts the cooldown; with nothing new, it ends quietly.
  await timeouts.advance(10_000);
  assert.equal(store.writes.length, writesAfterStart + 2);
  assert.equal(timeouts.pendingCount, 0);
});

test("an immediate write absorbs a pending trailing GPS write", async () => {
  const store = createMemoryTripStore();
  const timeouts = createFakeTimeouts();
  const recorder = createTripRecorder({
    store,
    createTripId: () => "trip-gps-event",
    deviceId: "d",
    ...createFakeInterval().options,
    ...timeouts.options,
  });

  await recorder.startTrip({ mountingMode: "fixed-mount" });
  await recorder.recordGpsSample(gpsSample(0));
  await recorder.recordGpsSample(gpsSample(1000));
  const writesBefore = store.writes.length;

  assert.equal(recorder.hasPendingGpsWrite, true);

  // A Confidence Marker (like a finalized Comfort Event) writes immediately
  // and carries the waiting GPS sample with it.
  await recorder.recordConfidenceMarker({ type: "gps-unavailable", severity: "medium" });

  assert.equal(store.writes.length, writesBefore + 1);
  assert.equal(recorder.hasPendingGpsWrite, false);
  assert.equal(timeouts.pendingCount, 0);
  assert.equal((await store.loadActiveTrip()).streams.gps.length, 2);

  await timeouts.advance(10_000);
  assert.equal(store.writes.length, writesBefore + 1);

  // With the cooldown cleared, the next GPS sample writes right away again.
  await recorder.recordGpsSample(gpsSample(2000));
  assert.equal(store.writes.length, writesBefore + 2);
});

test("a finalized Comfort Event writes immediately and absorbs a pending GPS write", async () => {
  const store = createMemoryTripStore();
  const timeouts = createFakeTimeouts();
  const recorder = createTripRecorder({
    store,
    createTripId: () => "trip-gps-ce",
    deviceId: "d",
    ...createFakeInterval().options,
    ...timeouts.options,
  });

  await recorder.startTrip({ mountingMode: "fixed-mount" });
  await recorder.recordGpsSample(gpsSample(1_700_000_000_000));
  await recorder.recordGpsSample(gpsSample(1_700_000_000_500));
  assert.equal(recorder.hasPendingGpsWrite, true);

  let finalizedAt = null;

  for (const sample of hardBrakingMotion()) {
    const writesBefore = store.writes.length;
    await recorder.recordMotionSample(sample);

    if (recorder.recordingStatus().comfortEvents > 0) {
      finalizedAt = store.writes.length - writesBefore;
      break;
    }
  }

  assert.equal(finalizedAt, 1, "the finalizing reading wrote once");
  assert.equal(recorder.hasPendingGpsWrite, false);
  assert.equal(timeouts.pendingCount, 0);

  const persisted = await store.loadActiveTrip();
  assert.equal(persisted.comfortEvents.length, 1);
  assert.equal(persisted.streams.gps.length, 2);
});

test("finishing or disposing leaves no pending recorder timers", async () => {
  for (const end of ["finish", "dispose"]) {
    const store = createMemoryTripStore();
    const timeouts = createFakeTimeouts();
    const interval = createFakeInterval();
    const recorder = createTripRecorder({
      store,
      createTripId: () => `trip-${end}`,
      deviceId: "d",
      ...interval.options,
      ...timeouts.options,
    });

    await recorder.startTrip({ mountingMode: "fixed-mount" });
    await recorder.recordGpsSample(gpsSample(0));
    await recorder.recordGpsSample(gpsSample(1000));
    assert.equal(recorder.hasPendingTimers, true);

    if (end === "finish") {
      const finished = await recorder.finishTrip();
      assert.equal(finished.streams.gps.length, 2);
    } else {
      recorder.dispose();
    }

    const writes = store.writes.length;

    assert.equal(recorder.hasPendingTimers, false);
    assert.equal(timeouts.pendingCount, 0);
    assert.equal(interval.active, false);
    await timeouts.advance(10_000);
    assert.equal(store.writes.length, writes);
  }
});

test("the motion summary is checkpointed on a slow interval, only when it changed", async () => {
  const store = createMemoryTripStore();
  const interval = createFakeInterval();
  const recorder = createTripRecorder({
    store,
    createTripId: () => "trip-checkpoint",
    deviceId: "d",
    summaryCheckpointIntervalMs: 10_000,
    ...interval.options,
  });

  await recorder.startTrip({ mountingMode: "fixed-mount" });
  assert.equal(interval.delayMs, 10_000);

  // Nothing new yet: the checkpoint does not write.
  await interval.fire();
  assert.equal(store.writes.length, 1);

  for (let index = 0; index < 300; index += 1) {
    await recorder.recordMotionSample(quietMotion(index));
  }

  await interval.fire();
  assert.equal(store.writes.length, 2);
  assert.equal((await store.loadActiveTrip()).motionSummary.observedCount, 300);

  await interval.fire();
  assert.equal(store.writes.length, 2);

  await recorder.recordMotionSample(quietMotion(300));
  assert.equal(await recorder.checkpoint(), true);
  assert.equal(await recorder.checkpoint(), false);
  assert.equal(store.writes.length, 3);

  await recorder.finishTrip();
  assert.equal(interval.active, false);
});

test("a continued interrupted Trip resumes summary checkpoints", async () => {
  const store = createMemoryTripStore({
    schemaVersion: "2",
    tripId: "trip-resumed",
    deviceId: "d",
    status: "recording",
    timestamps: { startedAt: "2026-05-19T10:00:00.000Z", finishedAt: null },
    streams: { gps: [] },
    motionSummary: createMotionSummary(),
    comfortEvents: [],
    confidenceMarkers: [],
  });
  const interval = createFakeInterval();
  const recovery = await recoverInterruptedTrip({ store });
  const recorder = await recovery.continueTrip(interval.options);

  assert.equal(interval.active, true);
  // Continuing writes its recording-gap Confidence Marker once.
  assert.equal(store.writes.length, 1);
  await recorder.recordMotionSample(quietMotion(0));
  await interval.fire();

  assert.equal(store.writes.length, 2);
  assert.equal((await store.loadActiveTrip()).motionSummary.observedCount, 1);
});

test("recording status is a cheap counter view including Storage", async () => {
  const store = createMemoryTripStore();
  const recorder = createTripRecorder({
    store,
    createTripId: () => "trip-status",
    deviceId: "d",
    ...createFakeInterval().options,
  });

  assert.equal(recorder.recordingStatus(), null);

  await recorder.startTrip({ mountingMode: "fixed-mount" });
  await recorder.recordMotionSample(quietMotion(0));
  await recorder.recordGpsSample({ timestamp: 10, latitude: 1, longitude: 2 });

  assert.deepEqual(recorder.recordingStatus(), {
    status: "recording",
    motionSamplesObserved: 1,
    eventSamplesKept: 0,
    comfortEvents: 0,
    gpsSamples: 1,
    storage: "saved",
  });
});

test("recording status shows Memory only when storage fell back, and failed when a write throws", async () => {
  const throwingStorage = createFakeStorage();
  throwingStorage.setItem = () => {
    throw new Error("QuotaExceededError");
  };
  const memoryOnly = createTripRecorder({
    store: createLocalStorageTripStore(throwingStorage),
    createTripId: () => "trip-memory",
    deviceId: "d",
    ...createFakeInterval().options,
  });

  await memoryOnly.startTrip({ mountingMode: "fixed-mount" });
  assert.equal(memoryOnly.recordingStatus().storage, "memory-only");

  const store = createMemoryTripStore();
  const failing = createTripRecorder({ store, createTripId: () => "trip-fail", deviceId: "d", ...createFakeInterval().options });

  await failing.startTrip({ mountingMode: "fixed-mount" });
  store.saveActiveTrip = async () => {
    throw new Error("disk full");
  };

  await assert.rejects(failing.recordGpsSample({ timestamp: 1, latitude: 1, longitude: 2 }), /disk full/);
  assert.equal(failing.recordingStatus().storage, "failed");
});

test("finishing a Trip keeps full GPS samples and the motion summary, and clears interrupted recovery", async () => {
  const store = createMemoryTripStore();
  const recorder = createTripRecorder({
    store,
    now: sequenceClock("2026-05-19T10:00:00.000Z", "2026-05-19T10:12:00.000Z"),
    createTripId: () => "trip-finished",
    deviceId: "device-local",
  });
  const gpsSamples = Array.from({ length: 5 }, (_, index) => ({
    timestamp: 1000 * index,
    latitude: -34.9285 + index * 0.0001,
    longitude: 138.6007,
    altitudeMeters: null,
    speedMetersPerSecond: 10 + index,
    headingDegrees: 90,
    accuracyMeters: 6,
  }));

  await recorder.startTrip({ mountingMode: "fixed-mount" });
  await recorder.recordMotionSample({
    timestamp: 120,
    acceleration: { x: -0.2, y: 0, z: 0.1 },
  });

  for (const sample of gpsSamples) {
    await recorder.recordGpsSample(sample);
  }

  const finished = await recorder.finishTrip();
  const stored = await store.loadTrip("trip-finished");

  assert.equal(finished.status, "finished");
  assert.equal(finished.schemaVersion, "2");
  assert.equal(finished.timestamps.finishedAt, "2026-05-19T10:12:00.000Z");
  assert.equal(await store.loadActiveTrip(), null);
  assert.deepEqual(stored.streams, { gps: gpsSamples });
  assert.equal(stored.motionSummary.observedCount, 1);
});

test("interrupted Trip recovery can continue, finish with existing data, or discard", async () => {
  const interruptedTrip = {
    schemaVersion: "2",
    tripId: "trip-interrupted",
    deviceId: "device-local",
    mountingMode: "fixed-mount",
    status: "recording",
    timestamps: {
      startedAt: "2026-05-19T10:00:00.000Z",
      finishedAt: null,
    },
    streams: {
      gps: [],
    },
    motionSummary: { ...createMotionSummary(), observedCount: 40, firstTimestamp: 0, lastTimestamp: 640 },
    comfortEvents: [],
    confidenceMarkers: [],
  };
  const store = createMemoryTripStore(interruptedTrip);

  const recovery = await recoverInterruptedTrip({
    store,
    now: sequenceClock("2026-05-19T10:08:00.000Z"),
  });

  assert.equal(recovery.hasInterruptedTrip, true);
  assert.deepEqual(recovery.actions, ["continue", "finish", "discard"]);

  const continued = await recovery.continueTrip();
  await continued.recordMotionSample({ timestamp: 700, acceleration: { x: 0, y: 0, z: 0 } });
  await continued.recordGpsSample({
    timestamp: 1000,
    latitude: -34.9285,
    longitude: 138.6007,
    accuracyMeters: 6,
  });
  await continued.flush();

  assert.equal((await store.loadActiveTrip()).tripId, "trip-interrupted");
  assert.equal((await store.loadActiveTrip()).streams.gps.length, 1);
  assert.equal((await store.loadActiveTrip()).motionSummary.observedCount, 41);
  assert.equal((await store.loadActiveTrip()).motionSummary.lastTimestamp, 700);

  const finishRecovery = await recoverInterruptedTrip({
    store,
    now: sequenceClock("2026-05-19T10:09:00.000Z"),
  });
  const finished = await finishRecovery.finishTrip();

  assert.equal(finished.status, "finished");
  assert.equal(finished.timestamps.finishedAt, "2026-05-19T10:09:00.000Z");
  assert.equal(await store.loadActiveTrip(), null);

  const discardStore = createMemoryTripStore(interruptedTrip);
  const discardRecovery = await recoverInterruptedTrip({ store: discardStore });

  await discardRecovery.discardTrip();

  assert.equal(await discardStore.loadActiveTrip(), null);
  assert.equal(await discardStore.loadTrip("trip-interrupted"), null);
});

test("startup schema cleanup discards schema 1 Trips visibly and keeps the device id", async () => {
  const storage = createFakeStorage();
  const deviceId = getOrCreateLocalDeviceId(storage, () => "device-stable");
  const schema1Active = {
    schemaVersion: "1",
    tripId: "trip-old-active",
    status: "recording",
    timestamps: { startedAt: "2026-05-19T09:00:00.000Z", finishedAt: null },
    streams: { motion: [{ timestamp: 0, acceleration: { x: 0, y: 0, z: 0 } }], gps: [] },
    confidenceMarkers: [],
  };

  storage.setItem("backseat-inspector.trip.active", JSON.stringify(schema1Active));
  storage.setItem(
    "backseat-inspector.trip.finished.trip-old-finished",
    JSON.stringify({ ...schema1Active, tripId: "trip-old-finished", status: "finished" }),
  );
  storage.setItem(
    "backseat-inspector.trip.finished.trip-new",
    JSON.stringify({ schemaVersion: "2", tripId: "trip-new", status: "finished" }),
  );
  storage.setItem("unrelated.key", "keep me");

  const store = createLocalStorageTripStore(storage);
  const recovery = await recoverInterruptedTrip({ store });

  assert.equal(recovery.hasInterruptedTrip, false);
  assert.deepEqual(recovery.notices, [STALE_SCHEMA_TRIP_NOTICE]);
  assert.equal(storage.getItem("backseat-inspector.trip.active"), null);
  assert.equal(storage.getItem("backseat-inspector.trip.finished.trip-old-finished"), null);
  assert.equal((await store.loadTrip("trip-new")).schemaVersion, "2");
  assert.equal(storage.getItem("unrelated.key"), "keep me");
  assert.equal(storage.getItem("backseat-inspector.device-id"), "device-stable");
  assert.equal(getOrCreateLocalDeviceId(storage, () => "device-new"), deviceId);

  const nextRecovery = await recoverInterruptedTrip({ store: createLocalStorageTripStore(storage) });

  assert.deepEqual(nextRecovery.notices, []);
});

test("schema cleanup removes old finished Trips silently and keeps a schema 2 interrupted Trip", async () => {
  const storage = createFakeStorage();
  const schema2Active = {
    schemaVersion: "2",
    tripId: "trip-current",
    status: "recording",
    timestamps: { startedAt: "2026-05-19T10:00:00.000Z", finishedAt: null },
    streams: { gps: [] },
    motionSummary: createMotionSummary(),
    comfortEvents: [],
    confidenceMarkers: [],
  };

  storage.setItem("backseat-inspector.trip.active", JSON.stringify(schema2Active));
  storage.setItem(
    "backseat-inspector.trip.finished.trip-old",
    JSON.stringify({ schemaVersion: "1", tripId: "trip-old", status: "finished" }),
  );

  const recovery = await recoverInterruptedTrip({ store: createLocalStorageTripStore(storage) });

  assert.equal(recovery.hasInterruptedTrip, true);
  assert.equal(recovery.trip.tripId, "trip-current");
  assert.deepEqual(recovery.notices, []);
  assert.equal(storage.getItem("backseat-inspector.trip.finished.trip-old"), null);
});

test("recovery never resumes an older-schema Trip, even from a store without startup cleanup", async () => {
  const store = createMemoryTripStore({
    schemaVersion: "1",
    tripId: "trip-old",
    status: "recording",
    timestamps: { startedAt: "2026-05-19T09:00:00.000Z", finishedAt: null },
    streams: { motion: [], gps: [] },
  });

  const recovery = await recoverInterruptedTrip({ store });

  assert.equal(recovery.hasInterruptedTrip, false);
  assert.deepEqual(recovery.notices, [STALE_SCHEMA_TRIP_NOTICE]);
  assert.equal(await store.loadActiveTrip(), null);
});

test("local Trip store survives reloads and keeps a stable local device id", async () => {
  const storage = createFakeStorage();
  const store = createLocalStorageTripStore(storage);
  const activeTrip = {
    schemaVersion: "2",
    tripId: "trip-local",
    deviceId: "device-local",
    mountingMode: "fixed-mount",
    status: "recording",
    timestamps: {
      startedAt: "2026-05-19T10:00:00.000Z",
      finishedAt: null,
    },
    streams: {
      gps: [],
    },
    motionSummary: createMotionSummary(),
    comfortEvents: [],
    confidenceMarkers: [],
  };

  await store.saveActiveTrip(activeTrip);

  const reloadedStore = createLocalStorageTripStore(storage);

  assert.deepEqual(await reloadedStore.loadActiveTrip(), activeTrip);

  await reloadedStore.saveTrip({ ...activeTrip, status: "finished" });
  await reloadedStore.clearActiveTrip();

  assert.equal(await reloadedStore.loadActiveTrip(), null);
  assert.equal((await reloadedStore.loadTrip("trip-local")).status, "finished");

  const deviceId = getOrCreateLocalDeviceId(storage, () => "device-generated");

  assert.equal(deviceId, "device-generated");
  assert.equal(getOrCreateLocalDeviceId(storage, () => "device-next"), "device-generated");
});

test("corrupt stored active Trip JSON is discarded with a one-time notice", async () => {
  const storage = createFakeStorage();
  storage.setItem("backseat-inspector.trip.active", '{"tripId":"trip-broken","status":"record');
  const store = createLocalStorageTripStore(storage);

  const recovery = await recoverInterruptedTrip({ store });

  assert.equal(recovery.hasInterruptedTrip, false);
  assert.deepEqual(recovery.notices, [CORRUPT_TRIP_NOTICE]);
  assert.equal(storage.getItem("backseat-inspector.trip.active"), null);

  const nextRecovery = await recoverInterruptedTrip({ store });

  assert.deepEqual(nextRecovery.notices, []);
});

test("corrupt finished Trip JSON loads as missing instead of throwing", async () => {
  const storage = createFakeStorage();
  storage.setItem("backseat-inspector.trip.finished.trip-1", "not json");
  const store = createLocalStorageTripStore(storage);

  assert.equal(await store.loadTrip("trip-1"), null);
  assert.deepEqual(store.consumeNotices(), [CORRUPT_TRIP_NOTICE]);
});

test("throwing storage falls back to memory with an ephemeral device id and a notice", async () => {
  const throwingStorage = {
    getItem() {
      throw new DOMException("blocked", "SecurityError");
    },
    setItem() {
      throw new DOMException("blocked", "SecurityError");
    },
    removeItem() {
      throw new DOMException("blocked", "SecurityError");
    },
  };
  const storage = createResilientStorage(() => throwingStorage);
  const store = createLocalStorageTripStore(storage);
  const trip = {
    schemaVersion: "2",
    tripId: "trip-memory",
    status: "recording",
    timestamps: { startedAt: "2026-05-19T10:00:00.000Z", finishedAt: null },
    streams: { gps: [] },
    confidenceMarkers: [],
  };

  assert.equal(storage.persistent, false);
  await store.saveActiveTrip(trip);
  assert.deepEqual(await store.loadActiveTrip(), trip);

  const recovery = await recoverInterruptedTrip({ store });

  assert.equal(recovery.hasInterruptedTrip, true);
  assert.deepEqual(recovery.notices, [STORAGE_UNAVAILABLE_NOTICE]);

  let nextId = 0;
  const createId = () => `ephemeral-${++nextId}`;

  assert.equal(getOrCreateLocalDeviceId(throwingStorage, createId), "ephemeral-1");
  assert.equal(getOrCreateLocalDeviceId(throwingStorage, createId), "ephemeral-2");
  assert.equal(getOrCreateLocalDeviceId(storage, createId), "ephemeral-3");
  assert.equal(getOrCreateLocalDeviceId(storage, createId), "ephemeral-3");

  const afterReload = createResilientStorage(() => throwingStorage);

  assert.equal(getOrCreateLocalDeviceId(afterReload, createId), "ephemeral-4");
});

test("storage whose accessor throws or is missing still yields a working store", async () => {
  const blocked = createResilientStorage(() => {
    throw new DOMException("The operation is insecure.", "SecurityError");
  });
  const missing = createResilientStorage(() => undefined);

  for (const storage of [blocked, missing]) {
    const store = createLocalStorageTripStore(storage);

    assert.equal(storage.persistent, false);
    assert.equal(await store.loadActiveTrip(), null);
    await store.saveTrip({ tripId: "t", status: "finished" });
    assert.equal((await store.loadTrip("t")).status, "finished");
    assert.deepEqual(store.consumeNotices(), [STORAGE_UNAVAILABLE_NOTICE]);
  }
});

test("storage that starts throwing mid-Trip switches to memory without losing writes", async () => {
  const backing = createFakeStorage();
  let failing = false;
  const flaky = {
    getItem: (key) => backing.getItem(key),
    setItem: (key, value) => {
      if (failing) {
        throw new DOMException("full", "QuotaExceededError");
      }
      backing.setItem(key, value);
    },
    removeItem: (key) => backing.removeItem(key),
  };
  const storage = createResilientStorage(() => flaky);
  const store = createLocalStorageTripStore(storage);

  assert.equal(storage.persistent, true);
  failing = true;
  await store.saveActiveTrip({ tripId: "trip-q", status: "recording" });

  assert.equal(storage.persistent, false);
  assert.equal((await store.loadActiveTrip()).tripId, "trip-q");
  assert.deepEqual(store.consumeNotices(), [STORAGE_UNAVAILABLE_NOTICE]);
});

function createFakeStorage() {
  const values = new Map();

  return {
    get length() {
      return values.size;
    },
    key(index) {
      return [...values.keys()][index] ?? null;
    },
    getItem(key) {
      return values.get(key) ?? null;
    },
    setItem(key, value) {
      values.set(key, String(value));
    },
    removeItem(key) {
      values.delete(key);
    },
  };
}

function gpsSample(timestamp) {
  return { timestamp, latitude: -34.9285, longitude: 138.6007, speedMetersPerSecond: 12, accuracyMeters: 7 };
}

// A clear hard-braking pulse at 60 Hz followed by quiet readings, long enough
// for the streaming detector to finalize the event.
function hardBrakingMotion() {
  const start = 1_700_000_000_000;

  return Array.from({ length: 360 }, (_, index) => {
    const braking = index >= 60 && index < 120;

    return {
      timestamp: start + Math.round((index * 1000) / 60),
      acceleration: { x: 0, y: braking ? -4 : 0, z: 0 },
      intervalMs: 16,
    };
  });
}

// Fake setTimeout/clearTimeout with a controllable clock for GPS write coalescing.
function createFakeTimeouts() {
  let current = 0;
  let timers = [];
  let nextId = 1;

  return {
    lastDelayMs: null,
    get pendingCount() {
      return timers.length;
    },
    async advance(ms) {
      const target = current + ms;

      for (;;) {
        const due = timers.filter((timer) => timer.at <= target).sort((a, b) => a.at - b.at)[0];

        if (!due) {
          break;
        }

        timers = timers.filter((timer) => timer !== due);
        current = due.at;
        due.callback();
        // Let the async write (and any cooldown restart) settle.
        await new Promise((resolve) => setImmediate(resolve));
      }

      current = target;
    },
    get options() {
      const fake = this;

      return {
        setTimeout(callback, delayMs) {
          const id = nextId;
          nextId += 1;
          fake.lastDelayMs = delayMs;
          timers.push({ id, at: current + delayMs, callback });
          return id;
        },
        clearTimeout(id) {
          timers = timers.filter((timer) => timer.id !== id);
        },
      };
    },
  };
}

function quietMotion(index) {
  return {
    timestamp: 1_700_000_000_000 + index * 16,
    acceleration: { x: 0.05, y: -0.1, z: 0.08 },
    rotationRate: { alpha: 0.2, beta: 0.1, gamma: 0 },
    intervalMs: 16,
  };
}

// Fake setInterval/clearInterval for the recorder's summary checkpoints.
function createFakeInterval() {
  let callback = null;
  const fake = {
    delayMs: null,
    get active() {
      return callback !== null;
    },
    async fire() {
      callback?.();
      await new Promise((resolve) => setImmediate(resolve));
    },
    options: {
      setInterval(next, delayMs) {
        callback = next;
        fake.delayMs = delayMs;
        return 1;
      },
      clearInterval() {
        callback = null;
      },
    },
  };

  return fake;
}

function sequenceClock(...timestamps) {
  let index = 0;

  return () => timestamps[Math.min(index++, timestamps.length - 1)];
}

test("Trip recorder persists one Confidence Marker per type on the recording Trip", async () => {
  const store = createMemoryTripStore();
  const recorder = createTripRecorder({ store, createTripId: () => "trip-1", deviceId: "device-1" });
  const marker = {
    type: "gps-unavailable",
    severity: "medium",
    reason: "Location was unavailable during this Trip.",
    startedAtMs: 1_700_000_000_000,
  };

  await assert.rejects(recorder.recordConfidenceMarker(marker), /Start a Trip/);

  await recorder.startTrip({ mountingMode: "fixed-mount" });
  assert.deepEqual(await recorder.recordConfidenceMarker(marker), marker);
  assert.equal(await recorder.recordConfidenceMarker({ ...marker, startedAtMs: 2 }), null);

  assert.deepEqual((await store.loadActiveTrip()).confidenceMarkers, [marker]);
  assert.deepEqual((await recorder.finishTrip()).confidenceMarkers, [marker]);
});

test("a Trip starts with its stopped-phone calibration and calibration Confidence Markers stored", async () => {
  const store = createMemoryTripStore();
  const recorder = createTripRecorder({
    store,
    createTripId: () => "trip-calibrated",
    deviceId: "device-local",
    nowMs: () => 42_000,
    setInterval: () => 1,
    clearInterval: () => {},
  });
  const calibration = {
    mountingMode: "horizontal-console",
    confidence: "low",
    placement: { levelDegrees: 3, driftDegrees: 1, gravity: { x: 0, y: 0, z: 9.81 } },
    stability: { rmsNoise: 0.9 },
    sampleCount: 16,
    warnings: ["Keep the stopped phone stable before starting a high-confidence Trip."],
  };
  const marker = { type: "unstable-phone", severity: "medium", reason: "Too much variation." };

  const trip = await recorder.startTrip({
    mountingMode: "horizontal-console",
    calibration,
    confidenceMarkers: [marker, { ...marker }],
  });
  recorder.dispose();

  assert.deepEqual(trip.calibration, calibration);
  assert.deepEqual(trip.confidenceMarkers, [{ ...marker, startedAtMs: 42_000 }], "deduplicated by type");
  assert.deepEqual((await store.loadActiveTrip()).calibration, calibration);

  calibration.confidence = "changed";
  assert.equal(recorder.snapshot().calibration.confidence, "low", "stored as a copy");
});

test("a Trip started without calibration stores null calibration and no markers", async () => {
  const recorder = createTripRecorder({
    store: createMemoryTripStore(),
    createTripId: () => "trip-plain",
    setInterval: () => 1,
    clearInterval: () => {},
  });

  const trip = await recorder.startTrip({ mountingMode: "fixed-mount" });
  recorder.dispose();

  assert.equal(trip.calibration, null);
  assert.deepEqual(trip.confidenceMarkers, []);
});

function storedFinishedTrip(tripId, startedAt, finishedAt, extra = {}) {
  return {
    schemaVersion: TRIP_SCHEMA_VERSION,
    tripId,
    status: "finished",
    timestamps: { startedAt, finishedAt },
    streams: { gps: [gpsSample(1), gpsSample(2)] },
    comfortEvents: [],
    confidenceMarkers: [],
    ...extra,
  };
}

test("listTrips returns lightweight summaries of finished schema 2 Trips, newest first", async () => {
  const storage = createFakeStorage();
  const store = createLocalStorageTripStore(storage);

  await store.saveTrip(storedFinishedTrip("trip-old", "2026-05-01T09:00:00.000Z", "2026-05-01T09:10:30.000Z"));
  await store.saveTrip(
    storedFinishedTrip("trip-new", "2026-05-03T09:00:00.000Z", "2026-05-03T09:00:45.400Z", {
      comfortEvents: [{ eventId: "trip-new-ce-1" }, { eventId: "trip-new-ce-2" }],
      tripReview: { tripId: "trip-new" },
    }),
  );
  await store.saveTrip(storedFinishedTrip("trip-mid", "2026-05-02T09:00:00.000Z", "2026-05-02T09:30:00.000Z"));
  storage.setItem("backseat-inspector.device-id", "device-1");

  const trips = await store.listTrips();

  assert.deepEqual(
    trips.map((trip) => trip.tripId),
    ["trip-new", "trip-mid", "trip-old"],
  );
  assert.deepEqual(trips[0], {
    tripId: "trip-new",
    startedAt: "2026-05-03T09:00:00.000Z",
    finishedAt: "2026-05-03T09:00:45.400Z",
    durationSeconds: 45,
    comfortEventCount: 2,
    hasTripReview: true,
  });
  assert.equal(trips[2].durationSeconds, 630);
  assert.equal(trips[2].hasTripReview, false);
  assert.equal("streams" in trips[0], false, "summaries carry no GPS samples");
});

test("listTrips skips corrupt, older-schema and unfinished entries silently and leaves them stored", async () => {
  const storage = createFakeStorage();
  const store = createLocalStorageTripStore(storage);

  await store.saveTrip(storedFinishedTrip("trip-good", "2026-05-01T09:00:00.000Z", "2026-05-01T09:10:00.000Z"));
  storage.setItem("backseat-inspector.trip.finished.trip-corrupt", "{not json");
  storage.setItem("backseat-inspector.trip.finished.trip-array", "[1,2]");
  storage.setItem(
    "backseat-inspector.trip.finished.trip-v1",
    JSON.stringify({ ...storedFinishedTrip("trip-v1", "2026-05-02T09:00:00.000Z", "2026-05-02T09:10:00.000Z"), schemaVersion: "1" }),
  );
  storage.setItem(
    "backseat-inspector.trip.finished.trip-recording",
    JSON.stringify({ ...storedFinishedTrip("trip-recording", "2026-05-02T09:00:00.000Z"), status: "recording" }),
  );

  const trips = await store.listTrips();

  assert.deepEqual(trips.map((trip) => trip.tripId), ["trip-good"]);
  assert.deepEqual(store.consumeNotices(), [], "listing raises no notices");
  assert.equal(storage.getItem("backseat-inspector.trip.finished.trip-corrupt"), "{not json");
});

test("listTrips leaves out the active Trip, including a leftover finished copy of it", async () => {
  const storage = createFakeStorage();
  const store = createLocalStorageTripStore(storage);

  await store.saveActiveTrip({
    ...storedFinishedTrip("trip-active", "2026-05-04T09:00:00.000Z"),
    status: "recording",
  });
  await store.saveTrip(storedFinishedTrip("trip-active", "2026-05-04T09:00:00.000Z", "2026-05-04T09:20:00.000Z"));
  await store.saveTrip(storedFinishedTrip("trip-done", "2026-05-01T09:00:00.000Z", "2026-05-01T09:10:00.000Z"));

  assert.deepEqual((await store.listTrips()).map((trip) => trip.tripId), ["trip-done"]);

  const memoryStore = createMemoryTripStore();
  await memoryStore.saveActiveTrip({ ...storedFinishedTrip("trip-active", "2026-05-04T09:00:00.000Z"), status: "recording" });
  await memoryStore.saveTrip(storedFinishedTrip("trip-done", "2026-05-01T09:00:00.000Z", "2026-05-01T09:10:00.000Z"));
  await memoryStore.saveTrip(storedFinishedTrip("trip-later", "2026-05-02T09:00:00.000Z", "2026-05-02T09:10:00.000Z"));

  assert.deepEqual((await memoryStore.listTrips()).map((trip) => trip.tripId), ["trip-later", "trip-done"]);
});

test("listTrips works on storage that fell back to memory", async () => {
  const store = createLocalStorageTripStore(createResilientStorage(() => null));

  await store.saveTrip(storedFinishedTrip("trip-memory", "2026-05-01T09:00:00.000Z", "2026-05-01T09:01:00.000Z"));

  assert.deepEqual((await store.listTrips()).map((trip) => trip.tripId), ["trip-memory"]);
});
