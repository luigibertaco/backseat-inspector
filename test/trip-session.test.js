import test from "node:test";
import assert from "node:assert/strict";

import { createComfortReport } from "../src/comfort-report.js";
import { RECORDING_GAP_MARKER } from "../src/recording-gap.js";
import {
  createMemoryTripStore,
  createTripRecorder,
  recoverInterruptedTrip,
} from "../src/trip-recorder.js";
import { createTripReview } from "../src/trip-review.js";
import { createTripSession } from "../src/trip-session.js";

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
} = {}) {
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
    clock: { now: () => 1_000 },
    timers,
    renderScheduler: {
      now: () => 0,
      setTimer: (callback, ms) => timers.setTimeout(callback, ms),
      clearTimer: (id) => timers.clearTimeout(id),
    },
    onError: (error) => steps.push(`error:${error.message}`),
  });

  return {
    session,
    store,
    steps,
    timers,
    captures,
    wakeLocks,
    permissionFlow,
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

test("start, samples and finish lead to a Comfort Report for the finished Trip", async () => {
  const harness = createHarness();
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
  const harness = createHarness();

  await harness.session.start({ mountingMode: "fixed-mount" });
  const before = harness.liveRenders;
  harness.timers.fireAll();
  assert.ok(harness.liveRenders > before);
  await harness.session.finish();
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
