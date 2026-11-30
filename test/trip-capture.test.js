import test from "node:test";
import assert from "node:assert/strict";

import { createComfortSignal } from "../src/comfort-signal.js";
import { createBrowserTripCapture } from "../src/trip-capture.js";
import { createMemoryTripStore, createTripRecorder } from "../src/trip-recorder.js";

const PERMISSION_DENIED = 1;
const POSITION_UNAVAILABLE = 2;
const TIMEOUT = 3;

test("Trip capture watches GPS with high accuracy, no cached fixes and a timeout", async () => {
  const { browser } = await startCapture();

  assert.equal(browser.watches.length, 1);
  assert.equal(typeof browser.watches[0].error, "function");
  assert.deepEqual(browser.watches[0].options, {
    enableHighAccuracy: true,
    maximumAge: 0,
    timeout: 15000,
  });
});

test("Trip capture summarizes motion readings and records GPS samples on the active Trip", async () => {
  const { browser, recorder, changes } = await startCapture();

  browser.emitMotion({ timeStamp: 10, acceleration: { x: 0.1, y: 0.2, z: 0.3 } });
  browser.emitPosition({
    timestamp: 1_700_000_000_500,
    coords: { latitude: 1, longitude: 2, altitude: null, speed: 12, heading: 90, accuracy: 5 },
  });
  await settle();

  const trip = recorder.snapshot();
  assert.equal(trip.streams.motion, undefined);
  assert.equal(trip.motionSummary.observedCount, 1);
  assert.equal(trip.motionSummary.lastTimestamp, 1_700_000_000_010);
  assert.equal(trip.streams.gps[0].speedMetersPerSecond, 12);
  assert.equal(changes.length, 2);
});

test("Comfort Signal observes every live motion reading even though no-event readings are not retained", async () => {
  const observed = [];
  const comfortSignal = createComfortSignal();
  const signal = {
    observeMotionSample(sample) {
      observed.push(sample);
      return comfortSignal.observeMotionSample(sample);
    },
  };
  const { browser, recorder, store } = await startCapture({ signal });
  const writesAfterStart = store.writes.length;

  for (let index = 0; index < 120; index += 1) {
    browser.emitMotion({ timeStamp: index * 16, acceleration: { x: 0.05, y: 0.02, z: 0.01 } });
  }

  // A single jolt shows in the Comfort Signal right away; it has not become a stored Comfort Event.
  browser.emitMotion({ timeStamp: 120 * 16, acceleration: { x: 3.0, y: 0, z: 0 } });
  await settle();

  assert.equal(observed.length, 121);
  assert.equal(observed.at(-1).timestamp, 1_700_000_000_000 + 120 * 16);
  assert.notEqual(comfortSignal.snapshot().tone, "calm");

  const status = recorder.recordingStatus();
  assert.equal(status.motionSamplesObserved, 121);
  assert.equal(status.eventSamplesKept, 0);
  assert.equal(status.comfortEvents, 0);

  const trip = recorder.snapshot();
  assert.deepEqual(Object.keys(trip.streams), ["gps"]);
  assert.equal(JSON.stringify(trip).includes(String(1_700_000_000_000 + 16)), false);
  assert.equal(store.writes.length, writesAfterStart);
});

test("denied location during a Trip adds one gps-unavailable Confidence Marker", async () => {
  const { browser, recorder, store, changes } = await startCapture();

  browser.emitPositionError(PERMISSION_DENIED);
  await settle();

  const [marker] = recorder.snapshot().confidenceMarkers;
  assert.equal(marker.type, "gps-unavailable");
  assert.equal(marker.severity, "medium");
  assert.equal(marker.affectsEventInfluence, false);
  assert.equal(marker.startedAtMs, 1_700_000_000_123);
  assert.match(marker.reason, /speed context/);
  assert.deepEqual((await store.loadActiveTrip()).confidenceMarkers, [marker]);
  assert.equal(changes.length, 1);
});

test("repeated location errors do not duplicate the gps-unavailable marker", async () => {
  const { browser, recorder } = await startCapture();

  browser.emitPositionError(POSITION_UNAVAILABLE);
  browser.emitPositionError(PERMISSION_DENIED);
  browser.emitPositionError(POSITION_UNAVAILABLE);
  await settle();

  assert.deepEqual(
    recorder.snapshot().confidenceMarkers.map((marker) => marker.type),
    ["gps-unavailable"],
  );
});

test("a GPS timeout does not add a Confidence Marker because the watch keeps retrying", async () => {
  const { browser, recorder } = await startCapture();

  browser.emitPositionError(TIMEOUT);
  await settle();

  assert.deepEqual(recorder.snapshot().confidenceMarkers, []);
});

test("stopping capture clears the GPS watch and removes the motion listener", async () => {
  const { browser, capture } = await startCapture();

  capture.stop();

  assert.deepEqual(browser.clearedWatchIds, [browser.watches[0].id]);
  assert.equal(browser.motionListeners.size, 0);
});

test("samples still in flight when the Trip finishes are dropped without unhandled rejections", async () => {
  const { browser, recorder, capture } = await startCapture();
  const unhandled = [];
  const onUnhandled = (reason) => unhandled.push(reason);
  process.on("unhandledRejection", onUnhandled);

  try {
    await recorder.finishTrip();
    browser.emitMotion({ timeStamp: 20 });
    capture.stop();
    await settle();
    await new Promise((resolve) => setImmediate(resolve));
  } finally {
    process.off("unhandledRejection", onUnhandled);
  }

  assert.deepEqual(unhandled, []);
});

async function startCapture({ signal = null } = {}) {
  const store = createMemoryTripStore();
  const recorder = createTripRecorder({ store, createTripId: () => "trip-1", deviceId: "device-1" });
  await recorder.startTrip({ mountingMode: "fixed-mount" });
  const browser = createFakeBrowser();
  const changes = [];
  const capture = createBrowserTripCapture({
    browser,
    recorder,
    clock: {
      now: () => 1_700_000_000_123,
      fromEventTimeStamp: (timeStamp) => 1_700_000_000_000 + timeStamp,
    },
    onSample: (value) => changes.push(value),
    signal,
  });

  capture.start();
  return { browser, recorder, store, capture, changes };
}

function createFakeBrowser() {
  const motionListeners = new Set();
  const watches = [];
  const clearedWatchIds = [];

  return {
    motionListeners,
    watches,
    clearedWatchIds,
    addEventListener(type, listener) {
      if (type === "devicemotion") motionListeners.add(listener);
    },
    removeEventListener(type, listener) {
      if (type === "devicemotion") motionListeners.delete(listener);
    },
    navigator: {
      geolocation: {
        watchPosition(success, error, options) {
          const id = watches.length + 1;
          watches.push({ id, success, error, options });
          return id;
        },
        clearWatch(id) {
          clearedWatchIds.push(id);
        },
      },
    },
    emitMotion(event) {
      for (const listener of motionListeners) listener(event);
    },
    emitPosition(position) {
      for (const watch of watches) watch.success(position);
    },
    emitPositionError(code) {
      for (const watch of watches) watch.error({ code, message: "fake" });
    },
  };
}

function settle() {
  return new Promise((resolve) => setTimeout(resolve, 0));
}
