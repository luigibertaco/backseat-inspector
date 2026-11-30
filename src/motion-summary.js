const AXES = ["x", "y", "z"];

/**
 * Captured motion summary for a schema "2" Trip.
 *
 * Ordinary motion readings are transient capture input (ADR 0004): the Trip
 * keeps these aggregates instead of the readings themselves. Event Motion
 * Detail retained around Comfort Events is counted in
 * `retainedEventSampleCount`.
 */
export function createMotionSummary() {
  return {
    observedCount: 0,
    firstTimestamp: null,
    lastTimestamp: null,
    retainedEventSampleCount: 0,
    peakAbsAcceleration: { x: 0, y: 0, z: 0 },
    accelerationSampleCount: 0,
    rotationRateSampleCount: 0,
    maxGapMs: null,
  };
}

/**
 * Folds one motion reading into the summary in place and returns it. The
 * reading itself is not referenced afterwards.
 */
export function observeMotionSample(summary, sample) {
  const timestamp = sample?.timestamp;

  summary.observedCount += 1;

  if (Number.isFinite(timestamp)) {
    if (Number.isFinite(summary.lastTimestamp)) {
      const gapMs = timestamp - summary.lastTimestamp;

      if (gapMs >= 0 && (summary.maxGapMs === null || gapMs > summary.maxGapMs)) {
        summary.maxGapMs = gapMs;
      }
    }

    summary.firstTimestamp ??= timestamp;
    summary.lastTimestamp = timestamp;
  }

  const acceleration = sample?.acceleration;

  if (acceleration && AXES.some((axis) => Number.isFinite(acceleration[axis]))) {
    summary.accelerationSampleCount += 1;

    for (const axis of AXES) {
      const value = acceleration[axis];

      if (Number.isFinite(value) && Math.abs(value) > summary.peakAbsAcceleration[axis]) {
        summary.peakAbsAcceleration[axis] = Math.abs(value);
      }
    }
  }

  const rotationRate = sample?.rotationRate;

  if (rotationRate && Object.values(rotationRate).some(Number.isFinite)) {
    summary.rotationRateSampleCount += 1;
  }

  return summary;
}
