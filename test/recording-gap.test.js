import test from "node:test";
import assert from "node:assert/strict";

import { createComfortReport } from "../src/comfort-report.js";
import { renderAppShell, createAppShell } from "../src/app-shell.js";
import { createMotionSummary, observeMotionSample } from "../src/motion-summary.js";
import { bindTripPersistenceLifecycle } from "../src/page-lifecycle.js";
import {
  RECORDING_GAP_MARKER,
  createRecordingGapMarker,
  findLastRecordedTimeMs,
  formatGapDuration,
} from "../src/recording-gap.js";
import { createMemoryTripStore, createTripRecorder, recoverInterruptedTrip } from "../src/trip-recorder.js";

const T0 = Date.parse("2026-05-19T10:00:00.000Z");

// --- Page lifecycle ---------------------------------------------------------

function createFakeTarget() {
  const listeners = new Map();

  return {
    addEventListener(type, listener) {
      listeners.set(type, [...(listeners.get(type) ?? []), listener]);
    },
    removeEventListener(type, listener) {
      listeners.set(
        type,
        (listeners.get(type) ?? []).filter((existing) => existing !== listener),
      );
    },
    dispatch(type) {
      for (const listener of listeners.get(type) ?? []) {
        listener({ type });
      }
    },
    count(type) {
      return (listeners.get(type) ?? []).length;
    },
  };
}

function createFakePage() {
  const document = { ...createFakeTarget(), visibilityState: "visible" };
  // Spreading loses nothing: the methods close over their own listener map.
  return { document, window: createFakeTarget() };
}

async function startRecording() {
  const store = createMemoryTripStore();
  const recorder = createTripRecorder({
    store,
    createTripId: () => "trip-lifecycle",
    deviceId: "d",
    summaryCheckpointIntervalMs: 0,
    gpsPersistIntervalMs: 0,
  });

  await recorder.startTrip({ mountingMode: "fixed-mount" });
  return { store, recorder };
}

const quietMotion = (timestamp) => ({
  timestamp,
  acceleration: { x: 0.05, y: -0.1, z: 0.08 },
  rotationRate: { alpha: 0.2, beta: 0.1, gamma: 0 },
  intervalMs: 16,
});

const settle = () => new Promise((resolve) => setImmediate(resolve));

test("pagehide checkpoints the active Trip", async () => {
  const { store, recorder } = await startRecording();
  const page = createFakePage();
  bindTripPersistenceLifecycle({ ...page, getRecorder: () => recorder });

  await recorder.recordMotionSample(quietMotion(T0));
  assert.equal(store.writes.length, 1);

  page.window.dispatch("pagehide");
  await settle();

  assert.equal(store.writes.length, 2);
  assert.equal((await store.loadActiveTrip()).motionSummary.observedCount, 1);
});

test("visibilitychange checkpoints only when the page becomes hidden", async () => {
  const { store, recorder } = await startRecording();
  const page = createFakePage();
  bindTripPersistenceLifecycle({ ...page, getRecorder: () => recorder });

  await recorder.recordMotionSample(quietMotion(T0));
  page.document.dispatch("visibilitychange");
  await settle();
  assert.equal(store.writes.length, 1);

  page.document.visibilityState = "hidden";
  page.document.dispatch("visibilitychange");
  await settle();
  assert.equal(store.writes.length, 2);
});

test("hidden then pagehide back to back writes once, and nothing changed writes nothing", async () => {
  const { store, recorder } = await startRecording();
  const page = createFakePage();
  bindTripPersistenceLifecycle({ ...page, getRecorder: () => recorder });

  // Nothing changed since the start write: no write at all.
  page.document.visibilityState = "hidden";
  page.document.dispatch("visibilitychange");
  page.window.dispatch("pagehide");
  await settle();
  assert.equal(store.writes.length, 1);

  // Both events in the same task (the in-flight write is shared).
  await recorder.recordMotionSample(quietMotion(T0));
  page.document.dispatch("visibilitychange");
  page.window.dispatch("pagehide");
  await settle();
  assert.equal(store.writes.length, 2);

  // And in separate tasks after the first write finished.
  await recorder.recordMotionSample(quietMotion(T0 + 16));
  page.document.dispatch("visibilitychange");
  await settle();
  page.window.dispatch("pagehide");
  await settle();
  assert.equal(store.writes.length, 3);
});

test("lifecycle events without a recorder do nothing, and unbind removes the listeners", async () => {
  const page = createFakePage();
  const errors = [];
  let recorder = null;
  const unbind = bindTripPersistenceLifecycle({
    ...page,
    getRecorder: () => recorder,
    onError: (error) => errors.push(error),
  });

  page.document.visibilityState = "hidden";
  page.document.dispatch("visibilitychange");
  page.window.dispatch("pagehide");

  let checkpoints = 0;
  recorder = {
    checkpoint() {
      checkpoints += 1;
      return Promise.reject(new Error("storage full"));
    },
  };
  page.window.dispatch("pagehide");
  await settle();
  assert.equal(checkpoints, 1);
  assert.deepEqual(
    errors.map((error) => error.message),
    ["storage full"],
  );

  unbind();
  assert.equal(page.document.count("visibilitychange"), 0);
  assert.equal(page.window.count("pagehide"), 0);
  page.window.dispatch("pagehide");
  assert.equal(checkpoints, 1);
});

// --- Recording gap ------------------------------------------------------------

function interruptedTrip(overrides = {}) {
  const motionSummary = createMotionSummary();
  observeMotionSample(motionSummary, quietMotion(T0 + 60_000));

  return {
    schemaVersion: "2",
    tripId: "trip-gap",
    deviceId: "d",
    mountingMode: "fixed-mount",
    status: "recording",
    timestamps: { startedAt: new Date(T0).toISOString(), finishedAt: null },
    streams: {
      gps: [{ timestamp: T0 + 90_000, latitude: -34.9, longitude: 138.6, accuracyMeters: 5 }],
    },
    motionSummary,
    comfortEvents: [],
    nextComfortEventSequence: 1,
    confidenceMarkers: [],
    ...overrides,
  };
}

test("the last recorded time is the latest motion, GPS, or earlier gap end, else the Trip start", () => {
  assert.equal(findLastRecordedTimeMs(interruptedTrip()), T0 + 90_000);
  assert.equal(findLastRecordedTimeMs(interruptedTrip({ streams: { gps: [] } })), T0 + 60_000);
  assert.equal(
    findLastRecordedTimeMs(
      interruptedTrip({ confidenceMarkers: [createRecordingGapMarker({ startedAtMs: T0, endedAtMs: T0 + 120_000 })] }),
    ),
    T0 + 120_000,
  );
  assert.equal(
    findLastRecordedTimeMs(interruptedTrip({ streams: { gps: [] }, motionSummary: createMotionSummary() })),
    T0,
  );
});

test("continuing an interrupted Trip adds a recording-gap marker from the last recorded time to now", async () => {
  const store = createMemoryTripStore(interruptedTrip());
  const resumedAtMs = T0 + 90_000 + 5 * 60_000;
  const recorder = await (await recoverInterruptedTrip({ store })).continueTrip({
    nowMs: () => resumedAtMs,
    summaryCheckpointIntervalMs: 0,
  });

  const [marker] = (await store.loadActiveTrip()).confidenceMarkers;
  assert.equal(marker.type, RECORDING_GAP_MARKER);
  assert.equal(marker.severity, "medium");
  assert.equal(marker.affectsEventInfluence, false);
  assert.equal(marker.startedAtMs, T0 + 90_000);
  assert.equal(marker.endedAtMs, resumedAtMs);
  assert.match(marker.reason, /about 5 min/);

  const finished = await recorder.finishTrip();
  assert.deepEqual(finished.confidenceMarkers, [marker]);
});

test("two interruptions record two recording-gap markers while other markers stay one per type", async () => {
  const store = createMemoryTripStore(interruptedTrip());
  const firstResume = T0 + 200_000;
  const first = await (await recoverInterruptedTrip({ store })).continueTrip({
    nowMs: () => firstResume,
    summaryCheckpointIntervalMs: 0,
    gpsPersistIntervalMs: 0,
  });
  const gpsMarker = { type: "gps-unavailable", severity: "medium", affectsEventInfluence: false, reason: "x" };
  await first.recordConfidenceMarker({ ...gpsMarker, startedAtMs: firstResume + 1 });
  await first.recordGpsSample({ timestamp: firstResume + 30_000, latitude: -34.9, longitude: 138.6 });
  first.dispose();

  // Interrupted again; the second continue reuses the stored Trip.
  const secondResume = firstResume + 30_000 + 45 * 60_000;
  const second = await (await recoverInterruptedTrip({ store })).continueTrip({
    nowMs: () => secondResume,
    summaryCheckpointIntervalMs: 0,
    gpsPersistIntervalMs: 0,
  });
  assert.equal(await second.recordConfidenceMarker({ ...gpsMarker, startedAtMs: secondResume + 1 }), null);

  const finished = await second.finishTrip();
  const gaps = finished.confidenceMarkers.filter((marker) => marker.type === RECORDING_GAP_MARKER);

  assert.deepEqual(
    gaps.map((marker) => [marker.startedAtMs, marker.endedAtMs]),
    [
      [T0 + 90_000, firstResume],
      [firstResume + 30_000, secondResume],
    ],
  );
  assert.match(gaps[1].reason, /about 45 min/);
  assert.equal(finished.confidenceMarkers.filter((marker) => marker.type === "gps-unavailable").length, 1);
});

test("a continue with no data since the last resume starts its gap at that resume", async () => {
  const store = createMemoryTripStore(interruptedTrip());
  (await (await recoverInterruptedTrip({ store })).continueTrip({ nowMs: () => T0 + 100_000 })).dispose();
  (await (await recoverInterruptedTrip({ store })).continueTrip({ nowMs: () => T0 + 400_000 })).dispose();

  assert.deepEqual(
    (await store.loadActiveTrip()).confidenceMarkers.map((marker) => [marker.startedAtMs, marker.endedAtMs]),
    [
      [T0 + 90_000, T0 + 100_000],
      [T0 + 100_000, T0 + 400_000],
    ],
  );
});

test("a failed gap marker write does not stop continuing", async () => {
  const store = createMemoryTripStore(interruptedTrip());
  store.saveActiveTrip = async () => {
    throw new Error("quota");
  };
  const recorder = await (await recoverInterruptedTrip({ store })).continueTrip({ nowMs: () => T0 + 100_000 });

  assert.deepEqual(
    recorder.snapshot().confidenceMarkers.map((marker) => marker.type),
    [RECORDING_GAP_MARKER, "storage-persistence-failed"],
  );
  recorder.dispose();
});

test("a recording gap does not change the Trusted View and its reason renders escaped", () => {
  const trip = { ...interruptedTrip(), status: "finished" };
  trip.timestamps = { ...trip.timestamps, finishedAt: new Date(T0 + 3_600_000).toISOString() };
  const withoutGap = createComfortReport(trip);
  const gap = createRecordingGapMarker({ startedAtMs: T0 + 90_000, endedAtMs: T0 + 90_000 + 3 * 60_000 });
  const withGap = createComfortReport({ ...trip, confidenceMarkers: [gap] });

  // Gaps never weight Comfort Events: the Trusted View matches the Raw View.
  // (They only shorten the recorded minutes the Comfort Index is scored over.)
  assert.deepEqual(withGap.trustedView.passengerComfort.comfortIndex, withGap.rawView.passengerComfort.comfortIndex);
  assert.equal(withoutGap.rawView.passengerComfort.comfortIndex.score, 100);
  assert.equal(withGap.rawView.passengerComfort.comfortIndex.score, 100);
  assert.equal(withGap.trustedView.confidenceAdjustment.eventImpactMultiplier, 1);
  assert.equal(withGap.confidenceMarkers.length, 1);

  const hostile = { ...gap, reason: `${gap.reason} <img src=x onerror=alert(1)>` };
  const html = renderAppShell(createAppShell("comfort-report"), null, {
    activeTrip: { ...trip, confidenceMarkers: [hostile] },
  });

  assert.match(html, /Recording paused for about 3 min/);
  assert.doesNotMatch(html, /<img src=x/);
});

test("gap durations read in minutes and hours", () => {
  assert.equal(formatGapDuration(20_000), "under a minute");
  assert.equal(formatGapDuration(12 * 60_000), "about 12 min");
  assert.equal(formatGapDuration(120 * 60_000), "about 2 h");
  assert.equal(formatGapDuration(135 * 60_000), "about 2 h 15 min");
  assert.match(createRecordingGapMarker({ endedAtMs: T0 }).reason, /for a while/);
});
