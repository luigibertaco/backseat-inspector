import test from "node:test";
import assert from "node:assert/strict";

import { CALIBRATION_DURATION_MS, collectCalibrationSamples } from "../src/calibration-capture.js";

function createFakeBrowser() {
  const listeners = new Map();

  return {
    listeners,
    addEventListener(type, handler) {
      listeners.set(type, handler);
    },
    removeEventListener(type, handler) {
      if (listeners.get(type) === handler) {
        listeners.delete(type);
      }
    },
  };
}

test("calibration capture collects normalized motion readings for its duration, then stops listening", async () => {
  const browser = createFakeBrowser();
  const pending = [];
  const timers = {
    setTimeout(callback, ms) {
      pending.push({ callback, ms });
      return pending.length;
    },
  };
  const clock = { fromEventTimeStamp: (timeStamp) => 1_700_000_000_000 + timeStamp };

  const collecting = collectCalibrationSamples({ browser, clock, timers, durationMs: 2_500 });
  browser.listeners.get("devicemotion")({
    timeStamp: 10,
    accelerationIncludingGravity: { x: 0.1, y: 0, z: 9.8 },
    interval: 16,
  });

  assert.equal(pending[0].ms, 2_500);
  pending[0].callback();
  const samples = await collecting;

  assert.equal(browser.listeners.has("devicemotion"), false);
  assert.equal(samples.length, 1);
  assert.equal(samples[0].timestamp, 1_700_000_000_010);
  assert.deepEqual(samples[0].accelerationIncludingGravity, { x: 0.1, y: 0, z: 9.8 });
});

test("calibration capture resolves with no readings when the browser sends none", async () => {
  const pending = [];
  const timers = { setTimeout: (callback, ms) => pending.push({ callback, ms }) };
  const collecting = collectCalibrationSamples({ browser: {}, timers });

  assert.equal(pending[0].ms, CALIBRATION_DURATION_MS);
  pending[0].callback();
  assert.deepEqual(await collecting, []);
});
