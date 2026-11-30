import test from "node:test";
import assert from "node:assert/strict";

import { createTripFinisher } from "../src/trip-finish.js";
import { createMemoryTripStore, createTripRecorder } from "../src/trip-recorder.js";
import { createWakeLockController } from "../src/wake-lock.js";

test("finish stops capture, finishes the Trip, then releases the wake lock", async () => {
  const steps = [];
  const finisher = createTripFinisher({
    stopCapture: () => steps.push("stop-capture"),
    finishTrip: async () => {
      steps.push("finish-trip:start");
      await Promise.resolve();
      steps.push("finish-trip:saved");
      return { tripId: "t", status: "finished" };
    },
    releaseWakeLock: async () => steps.push("release-wake-lock"),
  });

  const trip = await finisher.finish();

  assert.deepEqual(trip, { tripId: "t", status: "finished" });
  assert.deepEqual(steps, ["stop-capture", "finish-trip:start", "finish-trip:saved", "release-wake-lock"]);
});

test("the finish action cannot double-submit while finalization is running", async () => {
  let finishCalls = 0;
  let resolveFinish;
  const finisher = createTripFinisher({
    finishTrip: () => {
      finishCalls += 1;
      return new Promise((resolve) => {
        resolveFinish = resolve;
      });
    },
  });

  const first = finisher.finish();
  const second = finisher.finish();

  assert.equal(first, second);
  assert.equal(finisher.isFinishing, true);
  await Promise.resolve();
  resolveFinish({ tripId: "t" });
  assert.deepEqual(await first, { tripId: "t" });
  assert.equal(finishCalls, 1);
  assert.equal(finisher.isFinishing, false);
});

test("a wake-lock release failure does not block the finished Trip", async () => {
  const errors = [];
  const finisher = createTripFinisher({
    finishTrip: async () => ({ tripId: "t", status: "finished" }),
    releaseWakeLock: async () => {
      throw new Error("release failed");
    },
    onError: (error) => errors.push(error.message),
  });

  assert.deepEqual(await finisher.finish(), { tripId: "t", status: "finished" });
  assert.deepEqual(errors, ["release failed"]);
});

test("the wake lock is still released if finishing the Trip throws", async () => {
  const steps = [];
  const finisher = createTripFinisher({
    finishTrip: async () => {
      throw new Error("not recording");
    },
    releaseWakeLock: async () => steps.push("release-wake-lock"),
  });

  await assert.rejects(finisher.finish(), /not recording/);
  assert.deepEqual(steps, ["release-wake-lock"]);
  assert.equal(finisher.isFinishing, false);
});

test("with a real recorder, the final save is attempted before wake lock release, and a failed save still yields the report Trip", async () => {
  const steps = [];
  const store = createMemoryTripStore();
  let sentinelReleased = false;
  const wakeLock = createWakeLockController({
    wakeLock: {
      request: async () => ({
        addEventListener() {},
        release: async () => {
          steps.push("wake-lock-released");
          sentinelReleased = true;
          throw new Error("release rejected");
        },
      }),
    },
  });
  const recorder = createTripRecorder({
    store,
    createTripId: () => "trip-real",
    deviceId: "d",
    setInterval: () => null,
    clearInterval: () => {},
    setTimeout: () => null,
    clearTimeout: () => {},
  });
  let capturing = true;

  await recorder.startTrip({ mountingMode: "fixed-mount" });
  await wakeLock.request();
  await recorder.recordGpsSample({ timestamp: 1, latitude: 1, longitude: 2 });

  store.saveTrip = async () => {
    steps.push(`save-attempted:capturing=${capturing}:wakeLock=${wakeLock.snapshot().state}`);
    throw new Error("QuotaExceededError");
  };

  const finisher = createTripFinisher({
    stopCapture: () => {
      capturing = false;
      steps.push("capture-stopped");
    },
    finishTrip: () => recorder.finishTrip(),
    releaseWakeLock: () => wakeLock.release(),
    onError: (error) => steps.push(`error:${error.message}`),
  });

  const trip = await finisher.finish();

  assert.deepEqual(steps, [
    "capture-stopped",
    "save-attempted:capturing=false:wakeLock=active",
    "wake-lock-released",
    "error:release rejected",
  ]);
  assert.equal(sentinelReleased, true);
  assert.equal(trip.status, "finished");
  assert.equal(trip.streams.gps.length, 1);
  assert.deepEqual(trip.confidenceMarkers.map((marker) => marker.type), ["storage-persistence-failed"]);
});
