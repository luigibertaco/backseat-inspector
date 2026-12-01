import test from "node:test";
import assert from "node:assert/strict";

import { createComfortReport } from "../src/comfort-report.js";
import { RECORDING_GAP_MARKER } from "../src/recording-gap.js";
import {
  createMemoryTripStore,
  createTripRecorder,
  recoverInterruptedTrip,
} from "../src/trip-recorder.js";
import { createSettingsStore, SETTINGS_KEY } from "../src/settings.js";
import { createTripReview } from "../src/trip-review.js";
import { createTripSession } from "../src/trip-session.js";

function stableCalibrationSamples() {
  return Array.from({ length: 16 }, (_, index) => ({
    timestamp: 1_000 + index * 100,
    accelerationIncludingGravity: { x: index % 2 ? 0.01 : -0.01, y: 0, z: 9.81 },
  }));
}

function unstableCalibrationSamples() {
  return Array.from({ length: 16 }, (_, index) => ({
    timestamp: 1_000 + index * 100,
    accelerationIncludingGravity: { x: index % 2 ? 0.9 : -0.9, y: index % 3 ? 0.55 : -0.55, z: 9.81 },
  }));
}

const GRANTED = { motion: { permission: "granted" }, orientation: { permission: "granted" } };
const DENIED = { motion: { permission: "denied" }, orientation: { permission: "denied" } };

// Timers that never fire on their own, so nothing keeps the test process alive.
function createFakeTimers() {
  let nextId = 1;
  const active = new Map();

  return {
    active,
    setInterval(callback, ms) {
      const id = nextId++;
      active.set(id, { callback, ms });
      return id;
    },
    clearInterval(id) {
      active.delete(id);
    },
    setTimeout(callback, ms) {
      return this.setInterval(callback, ms);
    },
    clearTimeout(id) {
      active.delete(id);
    },
    fireAll() {
      for (const { callback } of [...active.values()]) {
        callback();
      }
    },
  };
}

function createHarness({
  permissions = GRANTED,
  store = createMemoryTripStore(),
  wakeLockRelease = async () => {},
  wakeLockRequest = async () => {},
  captureStart = () => {},
  // Each calibration run takes the next entry (the last one repeats); an
  // entry may be an array of samples or a function returning a promise.
  calibrationRuns = [stableCalibrationSamples()],
  settings = createSettingsStore(),
} = {}) {
  const calibrationCalls = [];
  const steps = [];
  const timers = createFakeTimers();
  const recorderTimers = createFakeTimers();
  const captures = [];
  const wakeLocks = [];
  const permissionFlow = {
    requests: 0,
    requestFromUserAction() {
      this.requests += 1;
      steps.push("permission-request");
      return Promise.resolve(structuredClone(permissions));
    },
  };
  let screen = "start";
  let fullRenders = 0;
  let liveRenders = 0;
  const recorderOptions = {
    now: () => "2026-05-19T10:00:00.000Z",
    createTripId: () => "trip-1",
    setInterval: (callback, ms) => recorderTimers.setInterval(callback, ms),
    clearInterval: (id) => recorderTimers.clearInterval(id),
    setTimeout: (callback, ms) => recorderTimers.setTimeout(callback, ms),
    clearTimeout: (id) => recorderTimers.clearTimeout(id),
    nowMs: () => 50_000,
  };

  const session = createTripSession({
    permissionFlow,
    store,
    deviceId: "device-1",
    navigate: (screenId) => {
      steps.push(`navigate:${screenId}`);
      screen = screenId;
    },
    requestFullRender: () => {
      fullRenders += 1;
    },
    renderLive: () => {
      liveRenders += 1;
    },
    createRecorder: (options) => createTripRecorder({ ...options, ...recorderOptions }),
    recoverTrip: async (options) => {
      const recovery = await recoverInterruptedTrip({ ...options, now: recorderOptions.now });

      if (recovery.continueTrip) {
        const continueTrip = recovery.continueTrip;
        recovery.continueTrip = () => continueTrip(recorderOptions);
      }

      return recovery;
    },
    createCapture: (options) => {
      const capture = {
        options,
        started: false,
        stopped: false,
        start() {
          steps.push("capture-start");
          captureStart();
          this.started = true;
        },
        stop() {
          steps.push("capture-stop");
          this.stopped = true;
        },
      };
      captures.push(capture);
      return capture;
    },
    createWakeLock: ({ onChange }) => {
      const wakeLock = {
        onChange,
        released: false,
        bindVisibilityRecovery() {},
        async request() {
          steps.push("wake-lock-request");
          await wakeLockRequest();
        },
        async release() {
          steps.push("wake-lock-release");
          this.released = true;
          await wakeLockRelease();
        },
        snapshot: () => ({ state: wakeLock.released ? "released" : "active" }),
      };
      wakeLocks.push(wakeLock);
      return wakeLock;
    },
    collectCalibrationSamples: (options) => {
      steps.push("calibration-collect");
      calibrationCalls.push(options);
      const run = calibrationRuns[Math.min(calibrationCalls.length - 1, calibrationRuns.length - 1)];
      return typeof run === "function" ? run(options) : Promise.resolve(structuredClone(run));
    },
    calibrationDurationMs: 2_500,
    clock: { now: () => 1_000 },
    timers,
    renderScheduler: {
      now: () => 0,
      setTimer: (callback, ms) => timers.setTimeout(callback, ms),
      clearTimer: (id) => timers.clearTimeout(id),
    },
    onError: (error) => steps.push(`error:${error.message}`),
    settings,
  });

  return {
    session,
    store,
    steps,
    timers,
    captures,
    wakeLocks,
    permissionFlow,
    calibrationCalls,
    get screen() {
      return screen;
    },
    get fullRenders() {
      return fullRenders;
    },
    get liveRenders() {
      return liveRenders;
    },
  };
}

async function storeWithInterruptedTrip() {
  const store = createMemoryTripStore();
  const recorder = createTripRecorder({
    store,
    now: () => "2026-05-19T09:00:00.000Z",
    createTripId: () => "trip-interrupted",
    deviceId: "device-1",
    setInterval: () => 1,
    clearInterval: () => {},
    setTimeout: () => 1,
    clearTimeout: () => {},
  });

  await recorder.startTrip({ mountingMode: "fixed-mount" });
  recorder.recordGpsSample({ timestamp: 10_000, latitude: 1, longitude: 2, speedMetersPerSecond: 3, accuracyMeters: 5 });
  await recorder.flush();
  recorder.dispose();
  return store;
}

function comfortSignalOnSettings() {
  const settings = createSettingsStore();
  settings.save({ showComfortSignal: true });
  return settings;
}

test("start, samples and finish lead to a Comfort Report for the finished Trip", async () => {
  const harness = createHarness({ settings: comfortSignalOnSettings() });
  const { session } = harness;

  await session.initialize();
  await session.start({ mountingMode: "fixed-mount" });

  assert.equal(harness.screen, "recording");
  assert.equal(session.state.activeTrip, null);
  assert.equal(session.state.recordingStatus.status, "recording");
  assert.equal(harness.captures.length, 1);
  assert.equal(harness.captures[0].started, true);
  assert.equal(harness.wakeLocks.length, 1);
  assert.ok(session.state.comfortSignal);
  assert.ok(session.recorder);

  const { recorder, onSample, signal } = harness.captures[0].options;
  const sample = { timestamp: 1_000, acceleration: { x: 0.1, y: 0.2, z: 0.1 }, rotationRate: null };

  signal.observeMotionSample(sample);
  recorder.recordMotionSample(sample);
  recorder.recordGpsSample({ timestamp: 1_100, latitude: 1, longitude: 2, speedMetersPerSecond: 4, accuracyMeters: 6 });
  onSample();
  assert.equal(harness.liveRenders, 1, "live updates reach renderLive through the scheduler");

  harness.steps.length = 0;
  await session.finish();

  const { activeTrip } = session.state;
  assert.equal(activeTrip.status, "finished");
  assert.equal(activeTrip.mountingMode, "fixed-mount");
  assert.equal(activeTrip.motionSummary.observedCount, 1);
  assert.equal(activeTrip.streams.gps.length, 1);
  assert.equal(createComfortReport(activeTrip).rawView.capturedData.gpsSampleCount, 1);
  assert.equal(session.hasFinishedTrip, true);
  assert.equal(harness.screen, "comfort-report");
  assert.deepEqual(harness.steps, ["capture-stop", "wake-lock-release", "navigate:comfort-report"]);
  assert.equal(session.recorder, null);
  assert.equal(session.state.comfortSignal, undefined);
  assert.equal(harness.timers.active.size, 0, "Comfort Signal decay and live renders stop");
});

test("the Comfort Signal decays on a timer and requests live renders", async () => {
  const harness = createHarness({ settings: comfortSignalOnSettings() });

  await harness.session.start({ mountingMode: "fixed-mount" });
  const before = harness.liveRenders;
  harness.timers.fireAll();
  assert.ok(harness.liveRenders > before);
  await harness.session.finish();
});

test("with the live Comfort Signal off (the default), recording runs no Comfort Signal or decay timer", async () => {
  const harness = createHarness();

  assert.equal(harness.session.state.showComfortSignal, false);
  await harness.session.start({ mountingMode: "fixed-mount" });

  assert.equal(harness.screen, "recording");
  assert.equal(harness.session.state.comfortSignal, undefined);
  assert.equal(harness.captures[0].options.signal, null, "capture observes no Comfort Signal");
  assert.equal(harness.timers.active.size, 0, "no decay timer");

  const before = harness.liveRenders;
  harness.captures[0].options.onSample();
  assert.ok(harness.liveRenders > before, "samples still request live status renders");
  await harness.session.finish();
  assert.equal(harness.timers.active.size, 0);
});

test("toggling the live Comfort Signal persists the setting and applies to the next recording", async () => {
  const items = new Map();
  const storage = { getItem: (key) => items.get(key) ?? null, setItem: (key, value) => items.set(key, value) };
  const harness = createHarness({ settings: createSettingsStore(storage) });
  const rendersBefore = harness.fullRenders;

  harness.session.setShowComfortSignal(true);

  assert.equal(harness.session.state.showComfortSignal, true);
  assert.ok(harness.fullRenders > rendersBefore, "the start screen re-renders");
  assert.deepEqual(JSON.parse(items.get(SETTINGS_KEY)), { showComfortSignal: true });

  await harness.session.start({ mountingMode: "fixed-mount" });
  assert.equal(harness.session.state.comfortSignal.tone, "calm");
  assert.ok(harness.captures[0].options.signal);
  await harness.session.finish();

  const reloaded = createHarness({ settings: createSettingsStore(storage) });
  assert.equal(reloaded.session.state.showComfortSignal, true, "kept across page loads");
  reloaded.session.setShowComfortSignal(false);
  assert.equal(createSettingsStore(storage).load().showComfortSignal, false);
});

test("the permission request starts synchronously inside the command", async () => {
  const harness = createHarness();

  const starting = harness.session.start({ mountingMode: "fixed-mount" });
  assert.equal(harness.permissionFlow.requests, 1, "requested before the command yields");
  await starting;
  await harness.session.finish();

  const interrupted = createHarness({ store: await storeWithInterruptedTrip() });
  await interrupted.session.initialize();
  const continuing = interrupted.session.continueInterrupted();
  assert.equal(interrupted.permissionFlow.requests, 1, "continue requests before the command yields");
  await continuing;
  await interrupted.session.finish();
});

test("denied motion permission starts no Trip and explains why", async () => {
  const harness = createHarness({ permissions: DENIED });

  await harness.session.start({ mountingMode: "fixed-mount" });

  assert.match(harness.session.state.error, /Motion access was not allowed/);
  assert.equal(harness.calibrationCalls.length, 0, "no calibration without motion access");
  assert.equal(harness.session.state.calibration, null);
  assert.equal(harness.captures.length, 0);
  assert.equal(harness.wakeLocks.length, 0);
  assert.equal(harness.session.recorder, null);
  assert.equal(harness.screen, "start");
  assert.equal(await harness.store.loadActiveTrip(), null);
});

test("a start failure part-way cleans up and offers recovery for the stored Trip", async () => {
  const harness = createHarness({
    wakeLockRequest: async () => {
      throw new Error("wake lock exploded");
    },
  });

  await assert.rejects(harness.session.start({ mountingMode: "fixed-mount" }), /wake lock exploded/);

  assert.equal(harness.captures[0].stopped, true);
  assert.equal(harness.wakeLocks[0].released, true);
  assert.equal(harness.screen, "start");
  assert.equal(harness.session.recorder, null);
  assert.equal(harness.session.state.comfortSignal, undefined);
  assert.equal(harness.timers.active.size, 0);
  assert.equal(harness.session.state.recovery.hasInterruptedTrip, true);
  assert.equal(harness.session.state.recovery.trip.tripId, "trip-1");

  harness.session.reportActionError(new Error("wake lock exploded"));
  assert.match(harness.session.state.error, /That did not work \(wake lock exploded\)/);
});

test("continuing an interrupted Trip records a gap and resumes capture", async () => {
  const harness = createHarness({ store: await storeWithInterruptedTrip() });
  const { session } = harness;

  await session.initialize();
  assert.equal(session.state.recovery.hasInterruptedTrip, true);

  await session.continueInterrupted();

  assert.equal(harness.screen, "recording");
  assert.equal(harness.captures[0].started, true);
  assert.equal(harness.wakeLocks.length, 1);
  const stored = await harness.store.loadActiveTrip();
  const gap = stored.confidenceMarkers.find((marker) => marker.type === RECORDING_GAP_MARKER);
  assert.ok(gap, "gap marker stored");
  assert.equal(gap.endedAtMs, 50_000);
  assert.equal(harness.captures[0].options.recorder, session.recorder);

  await session.finish();
  assert.equal(session.state.activeTrip.tripId, "trip-interrupted");
  assert.equal(session.state.activeTrip.status, "finished");
});

test("finishing a recovered Trip shows its Comfort Report", async () => {
  const harness = createHarness({ store: await storeWithInterruptedTrip() });

  await harness.session.initialize();
  await harness.session.finishRecovered();

  assert.equal(harness.session.state.activeTrip.status, "finished");
  assert.equal(harness.session.state.recovery.hasInterruptedTrip, false);
  assert.equal(harness.screen, "comfort-report");
});

test("discarding an interrupted Trip removes it", async () => {
  const harness = createHarness({ store: await storeWithInterruptedTrip() });

  await harness.session.initialize();
  await harness.session.discardRecovered();

  assert.equal(await harness.store.loadActiveTrip(), null);
  assert.equal(harness.session.state.recovery.hasInterruptedTrip, false);
  assert.equal(harness.session.state.activeTrip, null);
  assert.equal(harness.screen, "start");
  assert.equal(harness.permissionFlow.requests, 0);
});

test("recovery commands do nothing without an interrupted Trip", async () => {
  const harness = createHarness();

  await harness.session.initialize();
  await harness.session.continueInterrupted();
  await harness.session.discardRecovered();
  await harness.session.finishRecovered();

  assert.equal(harness.permissionFlow.requests, 0);
  assert.equal(harness.screen, "start");
});

test("finishing twice finishes the Trip once", async () => {
  const harness = createHarness();
  await harness.session.start({ mountingMode: "fixed-mount" });
  const recorder = harness.session.recorder;
  let finishCalls = 0;
  const finishTrip = recorder.finishTrip.bind(recorder);
  recorder.finishTrip = () => {
    finishCalls += 1;
    return finishTrip();
  };
  harness.steps.length = 0;

  const first = harness.session.finish();
  assert.equal(harness.session.isFinishing, true);
  const second = harness.session.finish();
  await Promise.all([first, second]);

  assert.equal(finishCalls, 1);
  assert.equal(harness.steps.filter((step) => step === "navigate:comfort-report").length, 1);
  assert.equal(harness.session.state.activeTrip.status, "finished");
});

test("a wake-lock release failure still yields the Comfort Report", async () => {
  const harness = createHarness({
    wakeLockRelease: async () => {
      throw new Error("release failed");
    },
  });

  await harness.session.start({ mountingMode: "fixed-mount" });
  await harness.session.finish();

  assert.equal(harness.session.state.activeTrip.status, "finished");
  assert.equal(harness.screen, "comfort-report");
  assert.ok(harness.steps.includes("error:release failed"));
});

test("a Trip Review is saved onto the finished Trip", async () => {
  const harness = createHarness();

  await harness.session.start({ mountingMode: "fixed-mount" });
  await harness.session.finish();
  const trip = harness.session.state.activeTrip;
  const review = createTripReview({
    tripId: trip.tripId,
    comfortEvents: createComfortReport(trip).rawView.comfortEvents,
    notes: "felt fine",
  });

  await harness.session.saveTripReview(review);

  assert.equal(harness.session.state.activeTrip.tripReview.overall.notes, "felt fine");
  assert.equal((await harness.store.loadTrip(trip.tripId)).tripReview.tripId, trip.tripId);
});

test("dismissing notices clears the error and notices", async () => {
  const harness = createHarness({ permissions: DENIED });

  await harness.session.start({ mountingMode: "fixed-mount" });
  assert.ok(harness.session.state.error);
  harness.session.dismissNotices();
  assert.equal(harness.session.state.error, null);
  assert.deepEqual(harness.session.state.notices, []);
});

function deferred() {
  let resolve;
  const promise = new Promise((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

test("starting calibrates the stopped phone first, then a high-confidence calibration starts recording", async () => {
  const collecting = deferred();
  const harness = createHarness({ calibrationRuns: [() => collecting.promise] });
  const { session } = harness;

  const starting = session.start({ mountingMode: "horizontal-console" });
  assert.equal(harness.permissionFlow.requests, 1, "permission requested before any await");
  await new Promise((resolve) => setImmediate(resolve));

  assert.equal(session.state.calibration.status, "calibrating");
  assert.equal(harness.calibrationCalls[0].durationMs, 2_500);
  assert.ok(harness.fullRenders > 0, "the calibrating state is rendered");
  assert.equal(harness.captures.length, 0, "no recording while calibrating");
  assert.equal(session.recorder, null);
  // A second tap while calibrating is ignored.
  await session.start({ mountingMode: "horizontal-console" });
  assert.equal(harness.permissionFlow.requests, 1);

  collecting.resolve(stableCalibrationSamples());
  await starting;

  assert.equal(session.state.calibration, null);
  assert.equal(harness.screen, "recording");
  assert.deepEqual(
    harness.steps.slice(0, 3),
    ["permission-request", "calibration-collect", "capture-start"],
  );
  const stored = await harness.store.loadActiveTrip();
  assert.equal(stored.calibration.mountingMode, "horizontal-console");
  assert.equal(stored.calibration.confidence, "high");
  assert.equal(stored.calibration.sampleCount, 16);
  assert.ok(stored.calibration.placement.levelDegrees < 5);
  assert.ok(Number.isFinite(stored.calibration.stability.rmsNoise));
  assert.deepEqual(stored.calibration.warnings, []);
  assert.deepEqual(stored.confidenceMarkers, []);

  await session.finish();
  const report = createComfortReport(session.state.activeTrip);
  assert.equal(report.trustedView.confidenceAdjustment.eventImpactMultiplier, 1);
});

test("calibration warnings wait for a choice; Start anyway records with lower-confidence markers", async () => {
  const harness = createHarness({ calibrationRuns: [unstableCalibrationSamples()] });
  const { session } = harness;

  await session.start({ mountingMode: "fixed-mount" });

  assert.equal(session.state.calibration.status, "needs-decision");
  assert.match(session.state.calibration.result.warnings.join("\n"), /stable/i);
  assert.equal(harness.screen, "start");
  assert.equal(harness.captures.length, 0);
  assert.equal(await harness.store.loadActiveTrip(), null, "no Trip before the choice");

  await session.startAnyway();

  assert.equal(session.state.calibration, null);
  assert.equal(harness.screen, "recording");
  assert.equal(harness.permissionFlow.requests, 1, "no second permission request");
  await session.finish();

  const trip = session.state.activeTrip;
  assert.equal(trip.calibration.confidence, "low");
  assert.match(trip.calibration.warnings.join("\n"), /stable/i);
  const marker = trip.confidenceMarkers.find((entry) => entry.type === "unstable-phone");
  assert.ok(marker, "calibration marker stored on the Trip");
  assert.equal(marker.startedAtMs, 50_000);
  assert.equal(marker.affectsEventInfluence, undefined);
  const report = createComfortReport(trip);
  assert.equal(report.trustedView.confidenceAdjustment.eventImpactMultiplier, 0.7);
  assert.equal(report.rawView.confidenceAdjustment.eventImpactMultiplier, 1);
});

test("Calibrate again re-runs calibration with the chosen mounting mode", async () => {
  const harness = createHarness({
    calibrationRuns: [unstableCalibrationSamples(), stableCalibrationSamples()],
  });
  const { session } = harness;

  await session.start({ mountingMode: "fixed-mount" });
  assert.equal(session.state.calibration.status, "needs-decision");

  await session.calibrateAgain({ mountingMode: "horizontal-console" });

  assert.equal(harness.calibrationCalls.length, 2);
  assert.equal(harness.permissionFlow.requests, 1);
  assert.equal(harness.screen, "recording");
  const stored = await harness.store.loadActiveTrip();
  assert.equal(stored.mountingMode, "horizontal-console");
  assert.equal(stored.calibration.confidence, "high");
  assert.deepEqual(stored.confidenceMarkers, []);
  await session.finish();
});

test("no motion readings during calibration is a warning that still allows Start anyway", async () => {
  const harness = createHarness({ calibrationRuns: [[]] });
  const { session } = harness;

  await session.start({ mountingMode: "fixed-mount" });

  assert.equal(session.state.calibration.status, "needs-decision");
  assert.match(session.state.calibration.result.warnings[0], /No motion readings/);

  await session.startAnyway();
  await session.finish();

  const trip = session.state.activeTrip;
  assert.equal(trip.calibration.sampleCount, 0);
  assert.equal(trip.calibration.placement.levelDegrees, null);
  assert.equal(trip.confidenceMarkers[0].type, "calibration-insufficient");
  assert.equal(createComfortReport(trip).trustedView.confidenceAdjustment.eventImpactMultiplier, 0.7);
});

test("calibration choices do nothing when no calibration is waiting", async () => {
  const harness = createHarness();

  await harness.session.startAnyway();
  await harness.session.calibrateAgain();

  assert.equal(harness.calibrationCalls.length, 0);
  assert.equal(harness.captures.length, 0);
});

test("continuing an interrupted Trip keeps its stored calibration without calibrating again", async () => {
  const store = createMemoryTripStore();
  const recorder = createTripRecorder({
    store,
    createTripId: () => "trip-calibrated",
    deviceId: "device-1",
    setInterval: () => 1,
    clearInterval: () => {},
    setTimeout: () => 1,
    clearTimeout: () => {},
  });
  const calibration = { mountingMode: "fixed-mount", confidence: "low", sampleCount: 3, warnings: ["few"] };
  await recorder.startTrip({
    mountingMode: "fixed-mount",
    calibration,
    confidenceMarkers: [{ type: "calibration-insufficient", severity: "medium", reason: "few" }],
  });
  recorder.dispose();

  const harness = createHarness({ store });
  await harness.session.initialize();
  await harness.session.continueInterrupted();

  assert.equal(harness.calibrationCalls.length, 0);
  assert.equal(harness.screen, "recording");
  await harness.session.finish();
  const trip = harness.session.state.activeTrip;
  assert.deepEqual(trip.calibration, calibration);
  assert.ok(trip.confidenceMarkers.some((marker) => marker.type === "calibration-insufficient"));
});

function finishedStoredTrip(tripId, startedAt, finishedAt) {
  return {
    schemaVersion: "2",
    tripId,
    status: "finished",
    timestamps: { startedAt, finishedAt },
    streams: { gps: [] },
    comfortEvents: [],
    confidenceMarkers: [],
  };
}

async function storeWithFinishedTrips() {
  const store = createMemoryTripStore();

  await store.saveTrip(finishedStoredTrip("trip-a", "2026-05-01T09:00:00.000Z", "2026-05-01T09:10:00.000Z"));
  await store.saveTrip(finishedStoredTrip("trip-b", "2026-05-02T09:00:00.000Z", "2026-05-02T09:20:00.000Z"));
  return store;
}

test("stored finished Trips are listed newest first after initialize and after a finish", async () => {
  const harness = createHarness({ store: await storeWithFinishedTrips() });
  const { session } = harness;

  await session.initialize();
  assert.deepEqual(session.state.storedTrips.map((trip) => trip.tripId), ["trip-b", "trip-a"]);
  assert.deepEqual((await session.listStoredTrips()).map((trip) => trip.tripId), ["trip-b", "trip-a"]);

  await session.start({ mountingMode: "fixed-mount" });
  await session.finish();

  assert.deepEqual(
    session.state.storedTrips.map((trip) => trip.tripId),
    ["trip-1", "trip-b", "trip-a"],
    "the just-finished Trip joins the list",
  );
});

test("opening a stored Trip loads it as the finished Trip and shows its Comfort Report", async () => {
  const harness = createHarness({ store: await storeWithFinishedTrips() });
  const { session } = harness;

  await session.initialize();
  const renders = harness.fullRenders;
  await session.openStoredTrip("trip-a");

  assert.equal(session.state.activeTrip.tripId, "trip-a");
  assert.equal(session.hasFinishedTrip, true);
  assert.equal(harness.screen, "comfort-report");
  assert.ok(harness.fullRenders > renders);
});

test("opening a missing stored Trip reports an error and refreshes the list", async () => {
  const store = await storeWithFinishedTrips();
  const harness = createHarness({ store });
  const { session } = harness;

  await session.initialize();
  await store.deleteTrip("trip-a");

  await assert.rejects(session.openStoredTrip("trip-a"), /could not be opened/);
  assert.equal(session.state.activeTrip, null);
  assert.equal(harness.screen, "start");
  assert.deepEqual(session.state.storedTrips.map((trip) => trip.tripId), ["trip-b"]);
});

test("deleting a stored Trip removes it from the store and the list", async () => {
  const store = await storeWithFinishedTrips();
  const harness = createHarness({ store });
  const { session } = harness;

  await session.initialize();
  await session.deleteStoredTrip("trip-a");

  assert.equal(await store.loadTrip("trip-a"), null);
  assert.deepEqual(session.state.storedTrips.map((trip) => trip.tripId), ["trip-b"]);
  assert.equal(harness.screen, "start");
});

test("deleting the open stored Trip clears it and returns to the start screen", async () => {
  const store = await storeWithFinishedTrips();
  const harness = createHarness({ store });
  const { session } = harness;

  await session.initialize();
  await session.openStoredTrip("trip-b");
  assert.equal(harness.screen, "comfort-report");

  await session.deleteStoredTrip("trip-b");

  assert.equal(session.state.activeTrip, null);
  assert.equal(session.hasFinishedTrip, false);
  assert.equal(harness.screen, "start");
  assert.equal(await store.loadTrip("trip-b"), null);
  assert.deepEqual(session.state.storedTrips.map((trip) => trip.tripId), ["trip-a"]);
});

test("the interrupted Trip is not listed and cannot be opened or deleted as a stored Trip", async () => {
  const store = await storeWithInterruptedTrip();
  // A leftover finished copy (for example, after the active copy failed to clear).
  await store.saveTrip(finishedStoredTrip("trip-interrupted", "2026-05-19T09:00:00.000Z", "2026-05-19T09:05:00.000Z"));
  const harness = createHarness({ store });
  const { session } = harness;

  await session.initialize();
  assert.equal(session.state.recovery.hasInterruptedTrip, true);
  assert.deepEqual(session.state.storedTrips, []);

  await session.openStoredTrip("trip-interrupted");
  assert.equal(session.state.activeTrip, null);

  await session.deleteStoredTrip("trip-interrupted");
  assert.ok(await store.loadTrip("trip-interrupted"));
  assert.ok(await store.loadActiveTrip());
});

test("opening a stored Trip is ignored while a Trip is recording", async () => {
  const harness = createHarness({ store: await storeWithFinishedTrips() });
  const { session } = harness;

  await session.initialize();
  await session.start({ mountingMode: "fixed-mount" });
  await session.openStoredTrip("trip-a");
  await session.deleteStoredTrip("trip-1");

  assert.equal(harness.screen, "recording");
  assert.equal(session.state.activeTrip, null);
  assert.equal(session.state.recordingStatus.status, "recording");
  assert.ok(await harness.store.loadActiveTrip());
});
