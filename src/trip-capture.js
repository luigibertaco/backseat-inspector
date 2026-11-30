import { createEpochClock, normalizeGpsPosition, normalizeMotionEvent } from "./sensor-normalization.js";

export const GPS_WATCH_OPTIONS = Object.freeze({
  enableHighAccuracy: true,
  maximumAge: 0,
  timeout: 15000,
});

const GEOLOCATION_PERMISSION_DENIED = 1;
const GEOLOCATION_POSITION_UNAVAILABLE = 2;

const GPS_UNAVAILABLE_REASONS = {
  [GEOLOCATION_PERMISSION_DENIED]:
    "Location access was denied, so Comfort Events in this Trip may be missing speed context.",
  [GEOLOCATION_POSITION_UNAVAILABLE]:
    "Location was unavailable during this Trip, so Comfort Events may be missing speed context.",
};

/**
 * Streams browser motion and GPS readings into a recording Trip.
 *
 * GPS watch errors that mean location will not arrive (permission denied or
 * position unavailable) add one `gps-unavailable` Confidence Marker to the Trip.
 * Timeouts are ignored because `watchPosition` keeps retrying.
 */
export function createBrowserTripCapture({
  browser = globalThis,
  recorder,
  clock = createEpochClock(),
  onSample = () => {},
  signal = null,
} = {}) {
  let gpsWatchId = null;
  let stopped = false;

  const motionHandler = (event) => {
    const sample = normalizeMotionEvent(event, clock);
    signal?.observeMotionSample(sample);
    track(recorder.recordMotionSample(sample));
  };

  const gpsHandler = (position) => {
    track(recorder.recordGpsSample(normalizeGpsPosition(position)));
  };

  const gpsErrorHandler = (error) => {
    const reason = GPS_UNAVAILABLE_REASONS[error?.code];

    if (!reason || stopped) {
      return;
    }

    track(
      recorder.recordConfidenceMarker({
        type: "gps-unavailable",
        severity: "medium",
        // Lost GPS removes speed context only; motion-derived Comfort Events keep full influence.
        affectsEventInfluence: false,
        reason,
        startedAtMs: clock.now(),
      }),
    );
  };

  return {
    start() {
      stopped = false;
      browser.addEventListener?.("devicemotion", motionHandler);

      if (browser.navigator?.geolocation?.watchPosition) {
        gpsWatchId = browser.navigator.geolocation.watchPosition(
          gpsHandler,
          gpsErrorHandler,
          { ...GPS_WATCH_OPTIONS },
        );
      }
    },
    stop() {
      stopped = true;
      browser.removeEventListener?.("devicemotion", motionHandler);

      if (gpsWatchId !== null && browser.navigator?.geolocation?.clearWatch) {
        browser.navigator.geolocation.clearWatch(gpsWatchId);
      }

      gpsWatchId = null;
    },
  };

  function track(pending) {
    void Promise.resolve(pending)
      .then(onSample)
      .catch((error) => {
        // Writes still in flight when the Trip finishes are expected to fail; drop them.
        if (!stopped && recorder.recordingStatus?.()?.status === "recording") {
          throw error;
        }
      });
  }
}
