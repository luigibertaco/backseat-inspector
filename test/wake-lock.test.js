import test from "node:test";
import assert from "node:assert/strict";

import { createWakeLockController } from "../src/wake-lock.js";

test("wake lock controller requests a screen wake lock and reports active status", async () => {
  const sentinel = createWakeLockSentinel();
  const requests = [];
  const controller = createWakeLockController({
    wakeLock: {
      request: async (type) => {
        requests.push(type);
        return sentinel;
      },
    },
  });

  const status = await controller.request();

  assert.deepEqual(requests, ["screen"]);
  assert.equal(status.state, "active");
  assert.equal(controller.snapshot().state, "active");

  sentinel.releaseFromBrowser();

  assert.equal(controller.snapshot().state, "released");
});

test("wake lock controller reports unavailable when the browser has no wake lock support", async () => {
  const controller = createWakeLockController();

  const status = await controller.request();

  assert.equal(status.state, "unavailable");
  assert.equal(status.label, "Unavailable");
});

test("wake lock controller reacquires a released wake lock when the page becomes visible", async () => {
  const firstSentinel = createWakeLockSentinel();
  const secondSentinel = createWakeLockSentinel();
  const sentinels = [firstSentinel, secondSentinel];
  const document = createFakeDocument();
  const controller = createWakeLockController({
    document,
    wakeLock: {
      request: async () => sentinels.shift(),
    },
  });

  controller.bindVisibilityRecovery();
  await controller.request();

  document.visibilityState = "hidden";
  firstSentinel.releaseFromBrowser();
  document.emit("visibilitychange");

  assert.equal(controller.snapshot().state, "released");

  document.visibilityState = "visible";
  document.emit("visibilitychange");
  await document.flushAsyncHandlers();

  assert.equal(controller.snapshot().state, "active");
});

test("wake lock controller does not reacquire after the app releases it", async () => {
  const document = createFakeDocument();
  const requests = [];
  const controller = createWakeLockController({
    document,
    wakeLock: {
      request: async (type) => {
        requests.push(type);
        return createWakeLockSentinel();
      },
    },
  });

  controller.bindVisibilityRecovery();
  await controller.request();
  await controller.release();

  document.visibilityState = "hidden";
  document.emit("visibilitychange");
  document.visibilityState = "visible";
  document.emit("visibilitychange");
  await document.flushAsyncHandlers();
  await controller.recoverIfVisible();

  assert.deepEqual(requests, ["screen"]);
  assert.equal(controller.snapshot().state, "released");
});

test("wake lock controller removes its visibility listener on release", async () => {
  const document = createFakeDocument();
  const controller = createWakeLockController({
    document,
    wakeLock: { request: async () => createWakeLockSentinel() },
  });

  controller.bindVisibilityRecovery();
  controller.bindVisibilityRecovery();

  assert.equal(document.listenerCount("visibilitychange"), 1);

  await controller.request();
  await controller.release();

  assert.equal(document.listenerCount("visibilitychange"), 0);
});

test("wake locks for successive trips do not accumulate visibility listeners", async () => {
  const document = createFakeDocument();
  const wakeLock = { request: async () => createWakeLockSentinel() };

  for (let trip = 0; trip < 3; trip += 1) {
    const controller = createWakeLockController({ document, wakeLock });

    controller.bindVisibilityRecovery();
    await controller.request();

    assert.equal(document.listenerCount("visibilitychange"), 1);

    await controller.release();
  }

  assert.equal(document.listenerCount("visibilitychange"), 0);
});

test("wake lock controller releases a lock granted after the app already released it", async () => {
  const sentinel = createWakeLockSentinel();
  let grant;
  const controller = createWakeLockController({
    wakeLock: {
      request: () => new Promise((resolve) => {
        grant = resolve;
      }),
    },
  });

  const pendingRequest = controller.request();
  await controller.release();
  grant(sentinel);
  await pendingRequest;

  assert.equal(sentinel.released, true);
  assert.equal(controller.snapshot().state, "released");
});

function createWakeLockSentinel() {
  const listeners = new Map();

  return {
    addEventListener(type, listener) {
      listeners.set(type, listener);
    },
    releaseFromBrowser() {
      listeners.get("release")?.();
    },
    released: false,
    async release() {
      this.released = true;
      this.releaseFromBrowser();
    },
  };
}

function createFakeDocument() {
  const listeners = new Map();
  const pending = [];

  return {
    visibilityState: "visible",
    addEventListener(type, listener) {
      if (!listeners.has(type)) {
        listeners.set(type, new Set());
      }

      listeners.get(type).add(listener);
    },
    removeEventListener(type, listener) {
      listeners.get(type)?.delete(listener);
    },
    listenerCount(type) {
      return listeners.get(type)?.size ?? 0;
    },
    emit(type) {
      for (const listener of listeners.get(type) ?? []) {
        const result = listener();

        if (result?.then) {
          pending.push(result);
        }
      }
    },
    async flushAsyncHandlers() {
      await Promise.all(pending.splice(0));
    },
  };
}
