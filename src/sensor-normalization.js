const EPOCH_LIKE_TIMESTAMP_MS = 1e12;

/**
 * Puts every Trip stream on one Unix-epoch-millisecond clock.
 *
 * GPS positions already carry epoch-ms timestamps. Motion events carry
 * `event.timeStamp`, which is milliseconds since the page's time origin, so it
 * restarts near zero after a reload. Adding the time origin makes motion
 * timestamps comparable with GPS and monotonic across an interrupted Trip.
 */
export function createEpochClock({
  timeOrigin = globalThis.performance?.timeOrigin,
  performanceNow = () => globalThis.performance?.now?.(),
  dateNow = () => Date.now(),
} = {}) {
  // timeOrigin + performance.now() is monotonic but may drift slightly from GPS
  // wall-clock time over very long Trips; that is fine for nearest-sample speed lookup.
  const hasTimeOrigin = Number.isFinite(timeOrigin);

  return {
    now() {
      const elapsedMs = hasTimeOrigin ? performanceNow() : null;
      return Number.isFinite(elapsedMs) ? timeOrigin + elapsedMs : dateNow();
    },
    fromEventTimeStamp(timeStamp) {
      // Some older WebKit builds report Event.timeStamp as epoch ms already.
      if (Number.isFinite(timeStamp) && timeStamp > EPOCH_LIKE_TIMESTAMP_MS) {
        return timeStamp;
      }

      return hasTimeOrigin && Number.isFinite(timeStamp) ? timeOrigin + timeStamp : dateNow();
    },
  };
}

export function normalizeMotionEvent(event, clock = createEpochClock()) {
  return {
    timestamp: clock.fromEventTimeStamp(event.timeStamp),
    acceleration: normalizeVector(event.acceleration),
    accelerationIncludingGravity: normalizeVector(event.accelerationIncludingGravity),
    rotationRate: normalizeRotation(event.rotationRate),
    intervalMs: event.interval ?? null,
  };
}

export function normalizeGpsPosition(position) {
  return {
    timestamp: position.timestamp,
    latitude: position.coords.latitude,
    longitude: position.coords.longitude,
    altitude: position.coords.altitude,
    speedMetersPerSecond: position.coords.speed,
    headingDegrees: position.coords.heading,
    accuracyMeters: position.coords.accuracy,
  };
}

function normalizeVector(vector) {
  if (!vector) {
    return null;
  }

  return {
    x: vector.x ?? null,
    y: vector.y ?? null,
    z: vector.z ?? null,
  };
}

function normalizeRotation(rotationRate) {
  if (!rotationRate) {
    return null;
  }

  return {
    alpha: rotationRate.alpha ?? null,
    beta: rotationRate.beta ?? null,
    gamma: rotationRate.gamma ?? null,
  };
}
