import { createEpochClock, normalizeMotionEvent } from "./sensor-normalization.js";

export const CALIBRATION_DURATION_MS = 2500;

/**
 * Listens to `devicemotion` for `durationMs` while the car is stopped and
 * resolves with the normalized motion readings (possibly none, e.g. on a
 * desktop browser). The listener is always removed when it resolves.
 */
export function collectCalibrationSamples({
  browser = globalThis,
  clock = createEpochClock(),
  durationMs = CALIBRATION_DURATION_MS,
  timers = globalThis,
} = {}) {
  const samples = [];
  const motionHandler = (event) => {
    samples.push(normalizeMotionEvent(event, clock));
  };

  browser.addEventListener?.("devicemotion", motionHandler);

  return new Promise((resolve) => {
    timers.setTimeout(() => {
      browser.removeEventListener?.("devicemotion", motionHandler);
      resolve(samples);
    }, durationMs);
  });
}
