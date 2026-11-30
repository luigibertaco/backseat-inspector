import test from "node:test";
import assert from "node:assert/strict";

import {
  canRecordMotion,
  createBrowserPermissionFlow,
  createPermissionFlow,
  describeMotionBlock,
} from "../src/permissions.js";

test("permission flow waits for an explicit user action before requesting access", async () => {
  const calls = [];
  const flow = createPermissionFlow({
    motion: {
      isAvailable: true,
      requestPermission: async () => {
        calls.push("motion");
        return "granted";
      },
    },
    location: {
      isAvailable: true,
      requestCurrentPosition: async () => {
        calls.push("location");
        return { coords: { accuracy: 12 } };
      },
    },
  });

  assert.deepEqual(calls, []);
  assert.equal(flow.snapshot().motion.permission, "not-requested");
  assert.equal(flow.snapshot().gps.permission, "not-requested");

  await flow.requestFromUserAction();

  assert.deepEqual(calls, ["motion", "location"]);
});

test("permission flow reports granted sensor and active GPS diagnostics", async () => {
  const flow = createPermissionFlow({
    motion: { isAvailable: true, requestPermission: async () => "granted" },
    orientation: { isAvailable: true, requestPermission: async () => "granted" },
    gyroscope: { isAvailable: true },
    location: {
      isAvailable: true,
      requestCurrentPosition: async () => ({ coords: { accuracy: 8 } }),
    },
  });

  const diagnostics = await flow.requestFromUserAction();

  assert.equal(diagnostics.motion.permission, "granted");
  assert.equal(diagnostics.orientation.permission, "granted");
  assert.equal(diagnostics.gyroscope.availability, "available");
  assert.equal(diagnostics.gps.permission, "granted");
  assert.equal(diagnostics.gps.active, true);
  assert.equal(diagnostics.gps.accuracyMeters, 8);
});

test("permission flow reports denied sensor and GPS diagnostics", async () => {
  const flow = createPermissionFlow({
    motion: { isAvailable: true, requestPermission: async () => "denied" },
    orientation: { isAvailable: true, requestPermission: async () => "denied" },
    location: {
      isAvailable: true,
      requestCurrentPosition: async () => {
        throw new Error("denied");
      },
    },
  });

  const diagnostics = await flow.requestFromUserAction();

  assert.equal(diagnostics.motion.permission, "denied");
  assert.equal(diagnostics.orientation.permission, "denied");
  assert.equal(diagnostics.gps.permission, "denied");
  assert.equal(diagnostics.gps.active, false);
});

test("permission flow reports unavailable browser capabilities", async () => {
  const flow = createPermissionFlow();

  const diagnostics = await flow.requestFromUserAction();

  assert.equal(diagnostics.motion.permission, "unavailable");
  assert.equal(diagnostics.orientation.permission, "unavailable");
  assert.equal(diagnostics.gyroscope.permission, "unavailable");
  assert.equal(diagnostics.gps.permission, "unavailable");
});

test("browser permission flow adapts sensor and geolocation APIs", async () => {
  const calls = [];
  const flow = createBrowserPermissionFlow({
    DeviceMotionEvent: {
      requestPermission: async () => {
        calls.push("motion");
        return "granted";
      },
    },
    DeviceOrientationEvent: {
      requestPermission: async () => {
        calls.push("orientation");
        return "denied";
      },
    },
    Gyroscope: function Gyroscope() {},
    navigator: {
      geolocation: {
        getCurrentPosition: (resolve) => {
          calls.push("location");
          resolve({ coords: { accuracy: 14 } });
        },
      },
    },
  });

  assert.equal(flow.snapshot().motion.permission, "not-requested");

  const diagnostics = await flow.requestFromUserAction();

  assert.deepEqual(calls, ["motion", "orientation", "location"]);
  assert.equal(diagnostics.motion.permission, "granted");
  assert.equal(diagnostics.orientation.permission, "denied");
  assert.equal(diagnostics.gyroscope.availability, "available");
  assert.equal(diagnostics.gps.active, true);
});

test("permission flow requests motion synchronously, before any await, then orientation", async () => {
  const calls = [];
  const flow = createPermissionFlow({
    motion: {
      isAvailable: true,
      requestPermission: async () => {
        calls.push("motion");
        return "granted";
      },
    },
    orientation: {
      isAvailable: true,
      requestPermission: async () => {
        calls.push("orientation");
        return "granted";
      },
    },
    location: {
      isAvailable: true,
      requestCurrentPosition: async () => {
        calls.push("location");
        return { coords: { accuracy: 5 } };
      },
    },
  });

  const pending = flow.requestFromUserAction();
  calls.push("returned-to-gesture-handler");
  await pending;

  assert.deepEqual(calls, ["motion", "orientation", "returned-to-gesture-handler", "location"]);
});

test("rejected motion permission resolves with an error diagnostic instead of throwing", async () => {
  const flow = createPermissionFlow({
    motion: {
      isAvailable: true,
      requestPermission: async () => {
        throw new Error("Requesting device motion access requires a user gesture");
      },
    },
    location: { isAvailable: true, requestCurrentPosition: async () => ({ coords: { accuracy: 9 } }) },
  });

  const diagnostics = await flow.requestFromUserAction();

  assert.equal(diagnostics.motion.permission, "error");
  assert.match(diagnostics.motion.message, /user gesture/);
  assert.equal(diagnostics.gps.permission, "granted");
  assert.equal(canRecordMotion(diagnostics), false);
  assert.equal(flow.canRecordMotion(), false);
  assert.match(describeMotionBlock(diagnostics), /could not be requested.*user gesture/);
});

test("synchronously throwing motion permission is recorded as an error", async () => {
  const flow = createPermissionFlow({
    motion: {
      isAvailable: true,
      requestPermission: () => {
        throw new TypeError("boom");
      },
    },
  });

  const diagnostics = await flow.requestFromUserAction();

  assert.equal(diagnostics.motion.permission, "error");
  assert.equal(diagnostics.motion.message, "boom");
});

test("denied or unavailable motion means a Trip cannot record motion", async () => {
  const denied = createPermissionFlow({
    motion: { isAvailable: true, requestPermission: async () => "denied" },
  });
  const deniedDiagnostics = await denied.requestFromUserAction();

  assert.equal(denied.canRecordMotion(), false);
  assert.match(describeMotionBlock(deniedDiagnostics), /not allowed/);

  const unavailable = createPermissionFlow();
  const unavailableDiagnostics = await unavailable.requestFromUserAction();

  assert.equal(canRecordMotion(unavailableDiagnostics), false);
  assert.match(describeMotionBlock(unavailableDiagnostics), /does not provide motion sensors/);

  const granted = createPermissionFlow({ motion: { isAvailable: true, requestPermission: null } });
  const grantedDiagnostics = await granted.requestFromUserAction();

  assert.equal(granted.canRecordMotion(), true);
  assert.equal(describeMotionBlock(grantedDiagnostics), null);
});

test("orientation rejection does not block motion or location", async () => {
  const calls = [];
  const flow = createPermissionFlow({
    motion: { isAvailable: true, requestPermission: async () => "granted" },
    orientation: {
      isAvailable: true,
      requestPermission: async () => {
        throw new Error("orientation failed");
      },
    },
    location: {
      isAvailable: true,
      requestCurrentPosition: async () => {
        calls.push("location");
        return { coords: { accuracy: 11 } };
      },
    },
  });

  const diagnostics = await flow.requestFromUserAction();

  assert.equal(diagnostics.motion.permission, "granted");
  assert.equal(diagnostics.orientation.permission, "error");
  assert.equal(diagnostics.orientation.message, "orientation failed");
  assert.deepEqual(calls, ["location"]);
  assert.equal(diagnostics.gps.active, true);
  assert.equal(canRecordMotion(diagnostics), true);
});
