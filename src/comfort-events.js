import {
  createVehicleFrame,
  defaultGravityForMountingMode,
  flatConsoleToVehicle,
  isUsableGravity,
} from "./vehicle-frame.js";

/**
 * Every Comfort Event detection threshold and signal-conditioning constant,
 * exported together with the algorithm version that Trip exports carry. Any
 * change to these values that can change detected events bumps `version`.
 *
 * Detection runs on low-pass filtered vehicle-frame acceleration: a
 * first-order exponential filter driven by reading timestamps,
 * `alpha = 1 - exp(-dt / timeConstantMs)`, so the result does not depend on
 * the sensor sample rate. Each signal family has its own time constant:
 * sustained longitudinal/lateral events use a heavier filter, abrupt lateral
 * variation a lighter one, and vertical a very light one so short impacts
 * survive. A gap longer than `resetGapMs` (or a reading whose timestamp does
 * not advance) never feeds the filter across the discontinuity: after a gap
 * the filter restarts from the next reading and open segments are closed.
 *
 * Hard braking, strong acceleration, and uncomfortable turns must stay past
 * their threshold for at least `minDurationMs` (first to last contributing
 * reading); shorter segments are dropped with their Event Motion Detail.
 *
 * Jerk is the slope of the filtered signal across `jerkWindowMs` (value now
 * minus the value interpolated `jerkWindowMs` earlier), never the difference
 * of adjacent readings, so it is also sample-rate independent.
 *
 * Abrupt lateral variation (comfort-v2 re-tune): the change of the lightly
 * filtered lateral signal across `deltaWindowMs` must reach
 * `deltaThresholdMetersPerSecondSquared`, and the strongest windowed jerk in
 * the same direction within that window must reach
 * `jerkThresholdMetersPerSecondCubed`. The thresholds keep their comfort-v1
 * values (2.4 m/s², 9 m/s³); only the adjacent-sample delta and jerk became
 * windowed. A side-to-side swing of about 2.5 m/s² or more within roughly
 * 150 ms still qualifies; the same change spread over a slower ramp does not.
 *
 * Vertical readings above the rough-road threshold that are separated by at
 * most `bridgeGapMs` of quieter readings belong to one vertical segment,
 * because a filtered vibration crosses zero between its peaks.
 */
export const COMFORT_EVENT_ALGORITHM = deepFreeze({
  version: "comfort-v2",
  filter: {
    sustainedTimeConstantMs: 300,
    abruptLateralTimeConstantMs: 100,
    verticalTimeConstantMs: 20,
    resetGapMs: 1000,
  },
  jerkWindowMs: 150,
  hardBraking: {
    thresholdMetersPerSecondSquared: -2.7,
    minDurationMs: 400,
  },
  strongAcceleration: {
    thresholdMetersPerSecondSquared: 2.7,
    minDurationMs: 400,
  },
  uncomfortableTurn: {
    thresholdMetersPerSecondSquared: 2.2,
    minDurationMs: 500,
  },
  abruptLateralVariation: {
    deltaWindowMs: 300,
    deltaThresholdMetersPerSecondSquared: 2.4,
    jerkThresholdMetersPerSecondCubed: 9,
  },
  verticalImpact: {
    thresholdMetersPerSecondSquared: 3.5,
  },
  roughRoad: {
    thresholdMetersPerSecondSquared: 1.5,
    minSampleCount: 4,
    minDurationMs: 750,
    bridgeGapMs: 250,
    speedReductionThresholdMetersPerSecond: 1,
  },
});

const {
  filter: FILTER,
  jerkWindowMs: JERK_WINDOW_MS,
  hardBraking: HARD_BRAKING,
  strongAcceleration: STRONG_ACCELERATION,
  uncomfortableTurn: UNCOMFORTABLE_TURN,
  abruptLateralVariation: ABRUPT_LATERAL,
  verticalImpact: VERTICAL_IMPACT,
  roughRoad: ROUGH_ROAD,
} = COMFORT_EVENT_ALGORITHM;
// Filtered history only needs to reach back across the longest window.
const FILTER_HISTORY_MS = Math.max(JERK_WINDOW_MS, ABRUPT_LATERAL.deltaWindowMs);

// Event Motion Detail limits. Pre/post windows are measured from the first and
// last samples that contributed to the event; during-event detail is capped
// with representative sampling. A Comfort Event therefore never retains more
// than PRE + DURING + POST sample caps (140) motion readings.
export const EVENT_MOTION_DETAIL_LIMITS = Object.freeze({
  preWindowMs: 500,
  postWindowMs: 500,
  preSampleCap: 40,
  duringSampleCap: 60,
  postSampleCap: 40,
});
export const SAMPLE_CAP_REDUCTION = "sample-cap";
// GPS speed context only counts when the nearest GPS sample with a speed is
// this close in time; otherwise speed context is unknown rather than guessed
// from a distant fix (ADR 0003).
export const MAX_SPEED_CONTEXT_GAP_MS = 2000;
export const POST_WINDOW_INCOMPLETE_NOTE = "post-window-incomplete";

// Without calibration gravity, the Trip detector estimates "up" from the
// mean accelerationIncludingGravity of the readings in this first window
// (bounded by the sample cap), holding them back until the frame is known.
export const VEHICLE_FRAME_ESTIMATE_WINDOW_MS = 1000;
export const VEHICLE_FRAME_ESTIMATE_SAMPLE_CAP = 120;

// The pre-event ring buffer is the only motion history kept while no Comfort
// Event is open or pending, so memory stays bounded during long quiet Trips.
const PRE_EVENT_RING_CAPACITY = EVENT_MOTION_DETAIL_LIMITS.preSampleCap + 1;

/**
 * Batch Comfort Event detection for tests and offline tuning. It feeds every
 * motion reading through the same Trip detector used while recording
 * (createTripComfortEventDetector, so the vehicle frame is resolved the same
 * way), then force-finalizes whatever is still open or pending.
 *
 * Accepts a Trip-like object with `streams.motion` (and optional
 * `streams.gps` for speed context, `calibration` and `mountingMode` for the
 * vehicle frame) or a plain array of motion readings. Returned events carry
 * Event Motion Detail but no `eventId`; event identity is assigned by the
 * Trip recorder when events finalize.
 */
export function detectComfortEvents(input) {
  const isTripLike = !Array.isArray(input);
  const motionSamples = Array.isArray(input)
    ? input
    : Array.isArray(input?.streams?.motion)
      ? input.streams.motion
      : [];
  const gpsSamples = isTripLike && Array.isArray(input?.streams?.gps) ? input.streams.gps : [];
  const detector = createTripComfortEventDetector({
    calibration: isTripLike ? input?.calibration : null,
    mountingMode: isTripLike ? input?.mountingMode : null,
    findSpeedMetersPerSecond: (timestamp) => findNearestSpeedMetersPerSecond(gpsSamples, timestamp),
  });
  const events = [];

  for (const sample of motionSamples) {
    events.push(...detector.push(sample));
  }

  events.push(...detector.finish());
  return events;
}

/**
 * Trip-level streaming detector: resolves the Trip's vehicle frame, then runs
 * the detector core on vehicle-frame values. Same `push`/`finish` contract as
 * the core.
 *
 * The frame's "up" comes from `calibration.placement.gravity` when it is
 * usable (`source: "calibration"`). Otherwise readings are held back for the
 * first VEHICLE_FRAME_ESTIMATE_WINDOW_MS (at most
 * VEHICLE_FRAME_ESTIMATE_SAMPLE_CAP readings) and "up" is the mean of their
 * `accelerationIncludingGravity` (`source: "estimated"`), or the mounting
 * mode's default placement when they carry no usable gravity
 * (`source: "default"`); the held readings are then fed to the core in order.
 * Forward comes from `mountingMode` (see vehicle-frame.js).
 *
 * `onVehicleFrame(info)` is called once when the frame is resolved, with
 * `{ source, gravity, mountingMode, usedFallbackForward }`, so the recorder
 * can add a `vehicle-frame-estimated` Confidence Marker. A Trip that ends
 * before any reading arrives never resolves a frame.
 */
export function createTripComfortEventDetector({
  calibration = null,
  mountingMode = null,
  findSpeedMetersPerSecond = () => null,
  onVehicleFrame = () => {},
} = {}) {
  const calibrationGravity = calibration?.placement?.gravity;
  let core = null;
  let vehicleFrame = null;
  const held = [];

  if (isUsableGravity(calibrationGravity)) {
    resolve("calibration", calibrationGravity);
  }

  return {
    push(sample) {
      if (core) {
        return core.push(sample);
      }

      if (!sample || typeof sample !== "object") {
        return [];
      }

      held.push(sample);

      const firstTimestamp = held[0].timestamp;
      const windowElapsed =
        !Number.isFinite(firstTimestamp) ||
        !Number.isFinite(sample.timestamp) ||
        sample.timestamp - firstTimestamp >= VEHICLE_FRAME_ESTIMATE_WINDOW_MS;

      if (!windowElapsed && held.length < VEHICLE_FRAME_ESTIMATE_SAMPLE_CAP) {
        return [];
      }

      resolveFromHeldReadings();
      return flushHeld();
    },
    finish() {
      if (!core) {
        if (held.length === 0) {
          return [];
        }

        resolveFromHeldReadings();
        return [...flushHeld(), ...core.finish()];
      }

      return core.finish();
    },
    get vehicleFrame() {
      return vehicleFrame;
    },
    get bufferedSampleCount() {
      return held.length + (core?.bufferedSampleCount ?? 0);
    },
    get pendingEventCount() {
      return core?.pendingEventCount ?? 0;
    },
  };

  function resolveFromHeldReadings() {
    const estimated = estimateGravity(held);

    if (isUsableGravity(estimated)) {
      resolve("estimated", estimated);
    } else {
      resolve("default", defaultGravityForMountingMode(mountingMode));
    }
  }

  function resolve(source, gravity) {
    const frame = createVehicleFrame({ gravity, mountingMode });

    core = createComfortEventDetector({ findSpeedMetersPerSecond, toVehicle: frame.toVehicle });
    vehicleFrame = {
      source,
      gravity: { x: gravity.x, y: gravity.y, z: gravity.z },
      mountingMode: mountingMode ?? null,
      usedFallbackForward: frame.usedFallbackForward,
    };
    onVehicleFrame({ ...vehicleFrame, gravity: { ...vehicleFrame.gravity } });
  }

  function flushHeld() {
    const finalized = [];

    for (const sample of held.splice(0, held.length)) {
      finalized.push(...core.push(sample));
    }

    return finalized;
  }
}

function estimateGravity(samples) {
  const vectors = samples
    .map((sample) => sample?.accelerationIncludingGravity)
    .filter((vector) => Number.isFinite(vector?.x) && Number.isFinite(vector?.y) && Number.isFinite(vector?.z));

  if (vectors.length === 0) {
    return null;
  }

  const total = vectors.reduce(
    (sum, vector) => ({ x: sum.x + vector.x, y: sum.y + vector.y, z: sum.z + vector.z }),
    { x: 0, y: 0, z: 0 },
  );

  return { x: total.x / vectors.length, y: total.y / vectors.length, z: total.z / vectors.length };
}

/**
 * Streaming Comfort Event detector core.
 *
 * Detection is axis-agnostic: `toVehicle(acceleration)` maps each reading's
 * device-frame `acceleration` to `{ longitudinal, lateral, vertical }`
 * (positive longitudinal = speeding up, negative = braking; positive lateral
 * = to the right; positive vertical = up). It defaults to a phone flat on a
 * console (device y, x, z). Trips use createTripComfortEventDetector, which
 * supplies the Trip's vehicle frame.
 *
 * Thresholds are checked on the low-pass filtered vehicle-frame signal and
 * jerk is measured across a time window (see COMFORT_EVENT_ALGORITHM), so
 * reported peaks are filtered values. Sustained events shorter than their
 * minimum duration are dropped together with their retained detail. Event
 * Motion Detail keeps the device-frame readings unfiltered as raw evidence.
 *
 * `push(sample)` consumes one normalized motion reading and returns the
 * Comfort Events that finalized because of it (usually none). An event
 * finalizes once its post-event window has elapsed, so it can carry Event
 * Motion Detail from before, during, and after the event. `finish()`
 * force-finalizes open segments and pending events, noting
 * `post-window-incomplete` where the post-event window was cut short.
 *
 * Readings that never become part of a finalized event are dropped: only a
 * small pre-event ring buffer, a short filtered-value history (numbers only),
 * and the detail for open or pending events is held in memory. Readings
 * without a finite timestamp, or whose timestamp does not advance, are not
 * used for detection.
 */
export function createComfortEventDetector({
  findSpeedMetersPerSecond = () => null,
  toVehicle = flatConsoleToVehicle,
} = {}) {
  const ring = [];
  const pending = [];
  const signal = createFilteredSignal();
  // One handler per event family, in detection order: events created by the
  // same reading are queued (and therefore finalized) in this order.
  const handlers = createSegmentHandlers();
  let lastTimestamp = null;

  return {
    push(sample) {
      if (!sample || typeof sample !== "object") {
        return [];
      }

      observePendingPostSample(sample);

      if (!advancesTimestamp(sample.timestamp)) {
        return drainFinalized();
      }

      const created = resetAcrossGap(sample.timestamp);

      lastTimestamp = sample.timestamp;
      created.push(...detectSegments(sample, readSignals(sample)));
      queueCreated(created, sample);
      rememberInRing(sample);
      return drainFinalized();
    },
    finish() {
      const created = closeOpenSegments();

      pending.push(...created);

      const finalized = pending
        .splice(0, pending.length)
        .map((pendingEvent) => finalizePendingEvent(pendingEvent, findSpeedMetersPerSecond));

      signal.reset();
      lastTimestamp = null;
      ring.length = 0;
      return finalized;
    },
    // Motion readings currently held in memory (ring buffer, open segments,
    // and pending events). Exposed so tests can prove memory stays bounded.
    get bufferedSampleCount() {
      const segments = handlers.map((handler) => handler.segment).filter(Boolean);

      return (
        ring.length +
        segments.reduce((total, segment) => total + segment.pre.samples.length + countSegmentDetail(segment), 0) +
        pending.reduce(
          (total, pendingEvent) =>
            total + pendingEvent.pre.samples.length + pendingEvent.during.length + pendingEvent.post.length,
          0,
        )
      );
    },
    get pendingEventCount() {
      return pending.length;
    },
  };

  // Every reading (even one not used for detection) can belong to the post
  // window of an already pending event.
  function observePendingPostSample(sample) {
    for (const pendingEvent of pending) {
      observePostSample(pendingEvent, sample);
    }
  }

  // Readings without a finite timestamp, or whose timestamp does not
  // advance, are not used for detection.
  function advancesTimestamp(timestamp) {
    return Number.isFinite(timestamp) && (lastTimestamp === null || timestamp > lastTimestamp);
  }

  // Never filter or extend a segment across a recording gap: returns the
  // events created by closing the open segments (empty without a gap).
  function resetAcrossGap(timestamp) {
    if (lastTimestamp === null || timestamp - lastTimestamp <= FILTER.resetGapMs) {
      return [];
    }

    const created = closeOpenSegments();

    signal.reset();
    return created;
  }

  // All detection runs on filtered vehicle-frame values; Event Motion Detail
  // keeps the device-frame readings as raw evidence. Every slope is computed
  // on every reading because windowed lookups reuse the cached history values.
  function readSignals(sample) {
    const filtered = signal.update(sample.timestamp, toVehicle(sample.acceleration ?? null));
    const longitudinalJerk = signal.slope("longitudinal", JERK_WINDOW_MS);
    const lateralJerk = signal.slope("lateral", JERK_WINDOW_MS);
    const verticalJerk = signal.slope("vertical", JERK_WINDOW_MS);
    const abruptLateralDelta = signal.delta("abruptLateral", ABRUPT_LATERAL.deltaWindowMs);
    const abruptLateralJerk = signal.strongestSlopeWithin(
      "abruptLateral",
      JERK_WINDOW_MS,
      ABRUPT_LATERAL.deltaWindowMs,
      Math.sign(abruptLateralDelta),
    );

    return {
      longitudinal: filtered.longitudinal,
      lateral: filtered.lateral,
      vertical: filtered.vertical,
      longitudinalJerk,
      lateralJerk,
      verticalJerk,
      abruptLateralDelta,
      abruptLateralJerk,
    };
  }

  function detectSegments(sample, readings) {
    const created = [];

    for (const handler of handlers) {
      pushIfCreated(created, handler.observe(ring, sample, readings));
    }

    return created;
  }

  function queueCreated(created, sample) {
    for (const pendingEvent of created) {
      observePostSample(pendingEvent, sample);
      pending.push(pendingEvent);
    }
  }

  function rememberInRing(sample) {
    ring.push(sample);

    if (ring.length > PRE_EVENT_RING_CAPACITY) {
      ring.shift();
    }
  }

  // Closes every open segment in detection order (same order as `push`).
  function closeOpenSegments() {
    const created = [];

    for (const handler of handlers) {
      pushIfCreated(created, handler.close(ring));
    }

    return created;
  }

  // Finalize in detection order so streaming and batch detection emit the
  // same sequence of events.
  function drainFinalized() {
    const finalized = [];

    while (pending.length > 0 && pending[0].postComplete) {
      finalized.push(finalizePendingEvent(pending.shift(), findSpeedMetersPerSecond));
    }

    return finalized;
  }
}

function pushIfCreated(created, pendingEvent) {
  if (pendingEvent) {
    created.push(pendingEvent);
  }
}

/**
 * The per-family segment handlers in detection order. Each owns its open
 * segment: `observe(ring, sample, readings)` extends, opens, or closes it and
 * returns the pending event it created (or null); `close(ring)` closes it
 * unconditionally; `segment` exposes it for memory accounting.
 */
function createSegmentHandlers() {
  return [
    createAbruptLateralHandler(),
    createSustainedSegmentHandler({
      select: (readings) => [readings.longitudinal, readings.longitudinalJerk],
      isPast: (value) => value <= HARD_BRAKING.thresholdMetersPerSecondSquared,
      comparePeak: Math.min,
      minDurationMs: HARD_BRAKING.minDurationMs,
      createEvent: createHardBrakingEvent,
    }),
    createSustainedSegmentHandler({
      select: (readings) => [readings.longitudinal, readings.longitudinalJerk],
      isPast: (value) => value >= STRONG_ACCELERATION.thresholdMetersPerSecondSquared,
      comparePeak: Math.max,
      minDurationMs: STRONG_ACCELERATION.minDurationMs,
      createEvent: createStrongAccelerationEvent,
    }),
    createSustainedSegmentHandler({
      select: (readings) => [readings.lateral, readings.lateralJerk],
      isPast: (value) => Math.abs(value) >= UNCOMFORTABLE_TURN.thresholdMetersPerSecondSquared,
      comparePeak: strongestAbs,
      minDurationMs: UNCOMFORTABLE_TURN.minDurationMs,
      createEvent: createUncomfortableTurnEvent,
    }),
    createVerticalHandler(),
  ];
}

/**
 * Open/extend/close tracker shared by every family whose segment lasts
 * exactly as long as its readings stay active. `close(segment, ring)` turns a
 * closed segment into a pending event, or null to drop it.
 */
function createSegmentTracker({ select, isActive, comparePeak, close }) {
  let segment = null;

  return {
    get segment() {
      return segment;
    },
    observe(ring, sample, readings) {
      const [value, jerk] = select(readings);

      if (!isActive(value, jerk)) {
        return this.close(ring);
      }

      segment = appendSample(ring, segment, sample, value, jerk, comparePeak);
      return null;
    },
    close(ring) {
      const closed = segment ? close(segment, ring) : null;

      segment = null;
      return closed;
    },
  };
}

// Hard braking, strong acceleration, and uncomfortable turns: segments
// shorter than the family's minimum duration are dropped with their detail.
function createSustainedSegmentHandler({ select, isPast, comparePeak, minDurationMs, createEvent }) {
  return createSegmentTracker({
    select,
    isActive: (value) => Number.isFinite(value) && isPast(value),
    comparePeak,
    close: (segment) => (meetsMinDuration(segment, minDurationMs) ? pendingFromSegment(segment, createEvent) : null),
  });
}

// Abrupt lateral variation: both the windowed lateral delta and the
// strongest same-direction jerk within that window must reach their
// thresholds. There is no minimum duration.
function createAbruptLateralHandler() {
  return createSegmentTracker({
    select: (readings) => [readings.abruptLateralDelta, readings.abruptLateralJerk],
    isActive: (delta, jerk) =>
      Number.isFinite(delta) &&
      Number.isFinite(jerk) &&
      Math.abs(delta) >= ABRUPT_LATERAL.deltaThresholdMetersPerSecondSquared &&
      Math.abs(jerk) >= ABRUPT_LATERAL.jerkThresholdMetersPerSecondCubed,
    comparePeak: strongestAbs,
    close: (segment) => pendingFromSegment(segment, createAbruptLateralEvent),
  });
}

// Vertical impacts and rough road: a vertical segment survives quieter
// readings for up to bridgeGapMs, because a filtered vibration crosses zero
// between its peaks. It closes (before this reading is considered) once the
// gap since its last contributing reading exceeds that.
function createVerticalHandler() {
  let segment = null;

  return {
    get segment() {
      return segment;
    },
    observe(ring, sample, { vertical, verticalJerk }) {
      const closed = segment && sample.timestamp - segment.endedAtMs > ROUGH_ROAD.bridgeGapMs ? this.close(ring) : null;

      if (Number.isFinite(vertical) && Math.abs(vertical) >= ROUGH_ROAD.thresholdMetersPerSecondSquared) {
        segment = appendSample(ring, segment, sample, vertical, verticalJerk, strongestAbs);
      }

      return closed;
    },
    close(ring) {
      const closed = segment ? closeVerticalSegment(segment, ring) : null;

      segment = null;
      return closed;
    },
  };
}

// A closed vertical segment becomes a Comfort Event only when it is a
// rough-road segment or an isolated impact; otherwise it is discarded. Its
// post-event window starts at its last contributing reading, so readings
// already seen while the segment was bridging a quiet gap are replayed from
// the ring buffer.
function closeVerticalSegment(segment, ring) {
  if (!isVerticalEventSegment(segment)) {
    return null;
  }

  const pendingEvent = pendingFromSegment(segment, createVerticalEvent);
  const lastIndex = ring.indexOf(pendingEvent.lastSample);

  if (lastIndex === -1 && ring.length > 0) {
    // The last contributing reading already left the ring buffer.
    pendingEvent.postTruncated = true;
  }

  for (const sample of ring.slice(lastIndex + 1)) {
    observePostSample(pendingEvent, sample);
  }

  return pendingEvent;
}

function meetsMinDuration(segment, minDurationMs) {
  return segment.endedAtMs - segment.startedAtMs >= minDurationMs;
}

/**
 * Timestamp-driven first-order low-pass filter for each signal family, plus a
 * short history of filtered values (numbers only, covering FILTER_HISTORY_MS)
 * for windowed deltas and jerk. `update` returns the filtered values for the
 * reading; an axis whose raw value is missing restarts its filter.
 */
function createFilteredSignal() {
  const channels = [
    { key: "longitudinal", axis: "longitudinal", timeConstantMs: FILTER.sustainedTimeConstantMs },
    { key: "lateral", axis: "lateral", timeConstantMs: FILTER.sustainedTimeConstantMs },
    { key: "abruptLateral", axis: "lateral", timeConstantMs: FILTER.abruptLateralTimeConstantMs },
    { key: "vertical", axis: "vertical", timeConstantMs: FILTER.verticalTimeConstantMs },
  ];
  let state = null;
  let previousTimestamp = null;
  const history = [];

  return {
    reset() {
      state = null;
      previousTimestamp = null;
      history.length = 0;
    },
    update(timestamp, raw) {
      const dt = previousTimestamp === null ? null : timestamp - previousTimestamp;
      const next = {};

      for (const { key, axis, timeConstantMs } of channels) {
        const value = raw?.[axis];
        const previous = state?.[key];

        if (!Number.isFinite(value)) {
          next[key] = null;
        } else if (!Number.isFinite(previous) || dt === null) {
          next[key] = value;
        } else {
          const alpha = 1 - Math.exp(-dt / timeConstantMs);
          next[key] = previous + alpha * (value - previous);
        }
      }

      state = next;
      previousTimestamp = timestamp;
      history.push({ timestamp, ...next });

      // Keep exactly one entry at or before the oldest window start.
      while (history.length >= 2 && history[1].timestamp <= timestamp - FILTER_HISTORY_MS) {
        history.shift();
      }

      return {
        longitudinal: next.longitudinal,
        lateral: next.lateral,
        vertical: next.vertical,
        abruptLateral: next.abruptLateral,
      };
    },
    // Change of a filtered channel across the last `windowMs`, using the
    // value linearly interpolated at the window start; null until the
    // history reaches back that far.
    delta(key, windowMs) {
      const current = history.at(-1);
      const start = interpolate(history, key, current.timestamp - windowMs);

      return Number.isFinite(current?.[key]) && Number.isFinite(start) ? current[key] - start : null;
    },
    slope(key, windowMs) {
      const current = history.at(-1);
      const slopeKey = `${key}Slope${windowMs}`;

      if (!(slopeKey in current)) {
        const change = this.delta(key, windowMs);
        current[slopeKey] = Number.isFinite(change) ? change / (windowMs / 1000) : null;
      }

      return current[slopeKey];
    },
    // Strongest windowed slope with the given sign among the readings of the
    // last `withinMs` (including this one); null when there is none.
    strongestSlopeWithin(key, windowMs, withinMs, sign) {
      this.slope(key, windowMs);

      const slopeKey = `${key}Slope${windowMs}`;
      const since = history.at(-1).timestamp - withinMs;
      let strongest = null;

      for (const entry of history) {
        const value = entry[slopeKey];

        if (entry.timestamp >= since && Number.isFinite(value) && Math.sign(value) === sign && sign !== 0) {
          strongest = strongest === null || Math.abs(value) > Math.abs(strongest) ? value : strongest;
        }
      }

      return strongest;
    },
  };
}

function interpolate(history, key, timestamp) {
  if (history.length === 0 || history[0].timestamp > timestamp) {
    return null;
  }

  for (let index = 0; index < history.length - 1; index += 1) {
    const before = history[index];
    const after = history[index + 1];

    if (after.timestamp >= timestamp) {
      if (!Number.isFinite(before[key]) || !Number.isFinite(after[key])) {
        return null;
      }

      const fraction = (timestamp - before.timestamp) / (after.timestamp - before.timestamp);
      return before[key] + fraction * (after[key] - before[key]);
    }
  }

  return null;
}

function snapshotPreWindow(ring, firstSample) {
  const { preWindowMs, preSampleCap } = EVENT_MOTION_DETAIL_LIMITS;
  const candidates = ring.filter((sample) => sample !== firstSample);
  const firstTimestamp = firstSample?.timestamp;
  const windowed = Number.isFinite(firstTimestamp)
    ? candidates.filter(
        (sample) =>
          Number.isFinite(sample?.timestamp) &&
          sample.timestamp < firstTimestamp &&
          sample.timestamp >= firstTimestamp - preWindowMs,
      )
    : candidates;
  // A full ring whose oldest reading is still inside the window means older
  // in-window readings were already dropped (very high sample rates).
  const truncated =
    windowed.length > preSampleCap ||
    (windowed.length > 0 && ring.length === PRE_EVENT_RING_CAPACITY && windowed.length === candidates.length);

  return {
    samples: windowed.slice(-preSampleCap),
    truncated,
  };
}

function createPendingEvent({ build, pre, duringSamples, duringReduced, sampleCount, lastSample }) {
  return {
    build,
    pre,
    during: duringSamples,
    duringReduced,
    sampleCount,
    lastSample,
    post: [],
    postComplete: false,
    postTruncated: false,
  };
}

function pendingFromSegment(segment, createEvent) {
  const { samples, reduced } = selectRepresentativeSamples(segment);
  const eventSegment = {
    startedAtMs: segment.startedAtMs,
    endedAtMs: segment.endedAtMs,
    sampleCount: segment.sampleCount,
    peak: segment.peak,
    peakAtMs: segment.peakAtMs,
    peakJerk: segment.peakJerk,
  };

  return createPendingEvent({
    build: (findSpeed) => createEvent(eventSegment, findSpeed),
    pre: segment.pre,
    duringSamples: samples,
    duringReduced: reduced,
    sampleCount: segment.sampleCount,
    lastSample: segment.last.sample,
  });
}

function observePostSample(pendingEvent, sample) {
  if (pendingEvent.postComplete || sample === pendingEvent.lastSample) {
    return;
  }

  const { postWindowMs, postSampleCap } = EVENT_MOTION_DETAIL_LIMITS;
  const lastTimestamp = pendingEvent.lastSample?.timestamp;
  const timestamp = sample?.timestamp;

  if (!Number.isFinite(lastTimestamp) || !Number.isFinite(timestamp)) {
    pendingEvent.postComplete = true;
    return;
  }

  if (timestamp <= lastTimestamp) {
    return;
  }

  if (timestamp > lastTimestamp + postWindowMs) {
    pendingEvent.postComplete = true;
    return;
  }

  if (pendingEvent.post.length >= postSampleCap) {
    pendingEvent.postTruncated = true;
    pendingEvent.postComplete = true;
    return;
  }

  pendingEvent.post.push(sample);
}

function finalizePendingEvent(pendingEvent, findSpeedMetersPerSecond) {
  const event = pendingEvent.build(findSpeedMetersPerSecond);
  const reductionReasons = [];
  const notes = [];

  if (pendingEvent.pre.truncated || pendingEvent.duringReduced || pendingEvent.postTruncated) {
    reductionReasons.push(SAMPLE_CAP_REDUCTION);
  }

  if (!pendingEvent.postComplete) {
    notes.push(POST_WINDOW_INCOMPLETE_NOTE);
  }

  event.motionDetail = {
    windowMs: {
      pre: EVENT_MOTION_DETAIL_LIMITS.preWindowMs,
      post: EVENT_MOTION_DETAIL_LIMITS.postWindowMs,
    },
    sampleCount: pendingEvent.sampleCount,
    counts: {
      pre: pendingEvent.pre.samples.length,
      during: pendingEvent.during.length,
      post: pendingEvent.post.length,
    },
    pre: pendingEvent.pre.samples.map(cloneSample),
    during: pendingEvent.during.map(cloneSample),
    post: pendingEvent.post.map(cloneSample),
    reductionReasons,
    notes,
  };

  return event;
}

/** Number of motion readings retained as Event Motion Detail on an event. */
export function countEventMotionDetailSamples(event) {
  const counts = event?.motionDetail?.counts;

  if (!counts) {
    return 0;
  }

  return [counts.pre, counts.during, counts.post].reduce(
    (total, count) => total + (Number.isFinite(count) ? count : 0),
    0,
  );
}

// `value` is the filtered signal checked against the threshold and `jerk`
// its windowed jerk (null while the window is not yet covered).
function appendSample(ring, segment, sample, value, jerk, comparePeak) {
  const index = segment?.sampleCount ?? 0;
  const entry = { index, sample };
  const next = segment ?? openSegment(ring, entry);

  next.endedAtMs = sample.timestamp;
  next.sampleCount = index + 1;
  trackPeak(next, segment, entry, value, comparePeak);
  trackPeakJerk(next, entry, jerk);
  next.last = entry;
  addToSpacedReservoir(next, entry);
  return next;
}

function openSegment(ring, entry) {
  return {
    pre: snapshotPreWindow(ring, entry.sample),
    first: entry,
    spaced: [],
    stride: 1,
    peakEntry: null,
    peakJerkEntry: null,
    startedAtMs: entry.sample.timestamp,
    peakJerk: undefined,
  };
}

// `previous` is the segment before this reading (null for a new segment).
function trackPeak(next, previous, entry, value, comparePeak) {
  const peak = previous ? comparePeak(previous.peak, value) : value;

  next.peak = peak;

  if (!previous || peak === value) {
    next.peakAtMs = entry.sample.timestamp;
    next.peakEntry = entry;
  }
}

function trackPeakJerk(segment, entry, jerk) {
  const previousPeakJerk = segment.peakJerk;
  const peakJerk = updatePeakJerk(previousPeakJerk, jerk);

  segment.peakJerk = peakJerk;

  if (Number.isFinite(jerk) && peakJerk === jerk && peakJerk !== previousPeakJerk) {
    segment.peakJerkEntry = entry;
  }
}

// Evenly spaced reservoir: keep every `stride`-th reading and double the
// stride whenever it outgrows twice the during-event cap, so it always holds
// enough readings to fill the cap but never grows with segment length.
function addToSpacedReservoir(segment, entry) {
  if (entry.index % segment.stride !== 0) {
    return;
  }

  segment.spaced.push(entry);

  if (segment.spaced.length > EVENT_MOTION_DETAIL_LIMITS.duringSampleCap * 2) {
    segment.stride *= 2;
    segment.spaced = segment.spaced.filter((spacedEntry) => spacedEntry.index % segment.stride === 0);
  }
}

function countSegmentDetail(segment) {
  const extra = new Set(
    [segment.first, segment.last, segment.peakEntry, segment.peakJerkEntry].filter(Boolean).map((entry) => entry.index),
  );

  for (const entry of segment.spaced) {
    extra.delete(entry.index);
  }

  return segment.spaced.length + extra.size;
}

/**
 * Picks the during-event readings to retain. Segments within the cap keep
 * every contributing reading. Longer segments keep the start, end, peak
 * acceleration, and peak jerk readings plus evenly spaced readings.
 */
function selectRepresentativeSamples(segment) {
  const cap = EVENT_MOTION_DETAIL_LIMITS.duringSampleCap;

  if (segment.sampleCount <= cap) {
    return { samples: segment.spaced.map((entry) => entry.sample), reduced: false };
  }

  const selected = new Map();

  for (const entry of [segment.first, segment.last, segment.peakEntry, segment.peakJerkEntry]) {
    if (entry) {
      selected.set(entry.index, entry);
    }
  }

  const candidates = segment.spaced.filter((entry) => !selected.has(entry.index));
  const remaining = cap - selected.size;

  if (candidates.length <= remaining) {
    for (const entry of candidates) {
      selected.set(entry.index, entry);
    }
  } else if (remaining === 1) {
    const entry = candidates[Math.floor(candidates.length / 2)];
    selected.set(entry.index, entry);
  } else if (remaining > 1) {
    for (let pick = 0; pick < remaining; pick += 1) {
      const entry = candidates[Math.round((pick * (candidates.length - 1)) / (remaining - 1))];
      selected.set(entry.index, entry);
    }
  }

  return {
    samples: [...selected.values()].sort((a, b) => a.index - b.index).map((entry) => entry.sample),
    reduced: true,
  };
}

function cloneSample(sample) {
  return structuredClone(sample);
}

function createHardBrakingEvent(segment) {
  return {
    type: "hard-braking",
    algorithmVersion: COMFORT_EVENT_ALGORITHM.version,
    startedAtMs: segment.startedAtMs,
    endedAtMs: segment.endedAtMs,
    explanation: "Hard braking was detected from sustained longitudinal deceleration.",
    metrics: {
      axis: "longitudinal",
      peakMetersPerSecondSquared: roundMetric(segment.peak),
      peakAbsMetersPerSecondSquared: roundMetric(Math.abs(segment.peak)),
      peakJerkMetersPerSecondCubed: roundMetric(segment.peakJerk ?? 0),
      peakAbsJerkMetersPerSecondCubed: roundMetric(Math.abs(segment.peakJerk ?? 0)),
      sampleCount: segment.sampleCount,
      ...filteredSignalNote(FILTER.sustainedTimeConstantMs),
    },
  };
}

function createStrongAccelerationEvent(segment) {
  return {
    type: "strong-acceleration",
    algorithmVersion: COMFORT_EVENT_ALGORITHM.version,
    startedAtMs: segment.startedAtMs,
    endedAtMs: segment.endedAtMs,
    explanation: "Strong acceleration was detected from sustained longitudinal acceleration.",
    metrics: {
      axis: "longitudinal",
      peakMetersPerSecondSquared: roundMetric(segment.peak),
      peakAbsMetersPerSecondSquared: roundMetric(Math.abs(segment.peak)),
      peakJerkMetersPerSecondCubed: roundMetric(segment.peakJerk ?? 0),
      peakAbsJerkMetersPerSecondCubed: roundMetric(Math.abs(segment.peakJerk ?? 0)),
      sampleCount: segment.sampleCount,
      ...filteredSignalNote(FILTER.sustainedTimeConstantMs),
    },
  };
}

function createUncomfortableTurnEvent(segment) {
  return {
    type: "uncomfortable-turn",
    algorithmVersion: COMFORT_EVENT_ALGORITHM.version,
    startedAtMs: segment.startedAtMs,
    endedAtMs: segment.endedAtMs,
    explanation: "An uncomfortable turn was detected from sustained lateral acceleration.",
    metrics: {
      axis: "lateral",
      peakMetersPerSecondSquared: roundMetric(segment.peak),
      peakAbsMetersPerSecondSquared: roundMetric(Math.abs(segment.peak)),
      peakJerkMetersPerSecondCubed: roundMetric(segment.peakJerk ?? 0),
      peakAbsJerkMetersPerSecondCubed: roundMetric(Math.abs(segment.peakJerk ?? 0)),
      sampleCount: segment.sampleCount,
      ...filteredSignalNote(FILTER.sustainedTimeConstantMs),
    },
  };
}

function createVerticalEvent(segment, findSpeed) {
  return isRoughRoadSegment(segment)
    ? createRoughRoadEvent(segment, findSpeed)
    : createVerticalImpactEvent(segment, findSpeed);
}

function isVerticalEventSegment(segment) {
  return isRoughRoadSegment(segment) || Math.abs(segment.peak) >= VERTICAL_IMPACT.thresholdMetersPerSecondSquared;
}

function isRoughRoadSegment(segment) {
  return (
    segment.sampleCount >= ROUGH_ROAD.minSampleCount &&
    segment.endedAtMs - segment.startedAtMs >= ROUGH_ROAD.minDurationMs
  );
}

function createVerticalImpactEvent(segment, findSpeed) {
  const speedAtPeak = findSpeed(segment.peakAtMs);

  return {
    type: "vertical-impact",
    algorithmVersion: COMFORT_EVENT_ALGORITHM.version,
    startedAtMs: segment.peakAtMs,
    endedAtMs: segment.peakAtMs,
    explanation: "An isolated vertical impact was detected from a short vertical acceleration spike.",
    driverControl: {
      interpretation: createVerticalImpactDriverControlInterpretation(speedAtPeak),
    },
    metrics: {
      axis: "vertical",
      peakMetersPerSecondSquared: roundMetric(segment.peak),
      peakAbsMetersPerSecondSquared: roundMetric(Math.abs(segment.peak)),
      peakJerkMetersPerSecondCubed: roundMetric(segment.peakJerk ?? 0),
      peakAbsJerkMetersPerSecondCubed: roundMetric(Math.abs(segment.peakJerk ?? 0)),
      speedAtPeakMetersPerSecond: roundNullableMetric(speedAtPeak),
      sampleCount: segment.sampleCount,
      ...filteredSignalNote(FILTER.verticalTimeConstantMs),
    },
  };
}

function createRoughRoadEvent(segment, findSpeed) {
  const speedAtStart = findSpeed(segment.startedAtMs);
  const speedAtEnd = findSpeed(segment.endedAtMs);
  const speedResponse = classifySpeedResponse(speedAtStart, speedAtEnd);

  return {
    type: "rough-road-segment",
    algorithmVersion: COMFORT_EVENT_ALGORITHM.version,
    startedAtMs: segment.startedAtMs,
    endedAtMs: segment.endedAtMs,
    explanation: "A sustained rough-road segment was detected from repeated vertical acceleration changes.",
    driverControl: {
      speedResponse,
      interpretation: createRoughRoadDriverControlInterpretation(speedResponse),
    },
    metrics: {
      axis: "vertical",
      peakMetersPerSecondSquared: roundMetric(segment.peak),
      peakAbsMetersPerSecondSquared: roundMetric(Math.abs(segment.peak)),
      peakJerkMetersPerSecondCubed: roundMetric(segment.peakJerk ?? 0),
      peakAbsJerkMetersPerSecondCubed: roundMetric(Math.abs(segment.peakJerk ?? 0)),
      speedAtStartMetersPerSecond: roundNullableMetric(speedAtStart),
      speedAtEndMetersPerSecond: roundNullableMetric(speedAtEnd),
      speedResponse,
      sampleCount: segment.sampleCount,
      ...filteredSignalNote(FILTER.verticalTimeConstantMs),
    },
  };
}

function createAbruptLateralEvent(segment) {
  return {
    type: "abrupt-lateral-variation",
    algorithmVersion: COMFORT_EVENT_ALGORITHM.version,
    startedAtMs: segment.startedAtMs,
    endedAtMs: segment.endedAtMs,
    explanation: "Abrupt lateral variation was detected from a fast side-to-side acceleration change.",
    metrics: {
      axis: "lateral",
      lateralDeltaMetersPerSecondSquared: roundMetric(segment.peak),
      peakJerkMetersPerSecondCubed: roundMetric(segment.peakJerk ?? 0),
      peakAbsJerkMetersPerSecondCubed: roundMetric(Math.abs(segment.peakJerk ?? 0)),
      ...filteredSignalNote(FILTER.abruptLateralTimeConstantMs),
    },
  };
}

// Peaks, deltas, and jerk in event metrics come from the filtered signal.
function filteredSignalNote(timeConstantMs) {
  return { filtered: true, filterTimeConstantMs: timeConstantMs };
}

function updatePeakJerk(currentPeakJerk, jerk) {
  if (!Number.isFinite(jerk)) {
    return currentPeakJerk;
  }

  return Number.isFinite(currentPeakJerk) ? strongestAbs(currentPeakJerk, jerk) : jerk;
}

function strongestAbs(first, second) {
  return Math.abs(second) > Math.abs(first) ? second : first;
}

/**
 * Fills missing GPS speed context on a finalized Comfort Event in place.
 *
 * Only speed fields that are still null are filled, from GPS samples within
 * MAX_SPEED_CONTEXT_GAP_MS (the lookup enforces it), together with the Driver
 * Control wording derived from them. A rough-road speed response stays
 * "unknown" until both start and end speeds are known. Event identity, type, timestamps, and
 * core motion metrics never change. Returns true when anything was filled.
 * The Trip recorder calls this only while a Trip is recording.
 */
export function enrichComfortEventSpeedContext(event, findSpeed) {
  const metrics = event?.metrics;

  if (!metrics) {
    return false;
  }

  if (event.type === "vertical-impact") {
    if (Number.isFinite(metrics.speedAtPeakMetersPerSecond)) {
      return false;
    }

    const speedAtPeak = findSpeed(event.startedAtMs);

    if (!Number.isFinite(speedAtPeak)) {
      return false;
    }

    metrics.speedAtPeakMetersPerSecond = roundMetric(speedAtPeak);
    event.driverControl = {
      ...event.driverControl,
      interpretation: createVerticalImpactDriverControlInterpretation(speedAtPeak),
    };
    return true;
  }

  if (event.type === "rough-road-segment") {
    let changed = false;

    if (!Number.isFinite(metrics.speedAtStartMetersPerSecond)) {
      const speedAtStart = findSpeed(event.startedAtMs);

      if (Number.isFinite(speedAtStart)) {
        metrics.speedAtStartMetersPerSecond = roundMetric(speedAtStart);
        changed = true;
      }
    }

    if (!Number.isFinite(metrics.speedAtEndMetersPerSecond)) {
      const speedAtEnd = findSpeed(event.endedAtMs);

      if (Number.isFinite(speedAtEnd)) {
        metrics.speedAtEndMetersPerSecond = roundMetric(speedAtEnd);
        changed = true;
      }
    }

    if (changed) {
      // Rounded and unrounded speeds classify the same way except at the exact
      // 1 m/s boundary, which is acceptable for context enrichment.
      const speedResponse = classifySpeedResponse(
        metrics.speedAtStartMetersPerSecond,
        metrics.speedAtEndMetersPerSecond,
      );
      metrics.speedResponse = speedResponse;
      event.driverControl = {
        ...event.driverControl,
        speedResponse,
        interpretation: createRoughRoadDriverControlInterpretation(speedResponse),
      };
    }

    return changed;
  }

  return false;
}

function createVerticalImpactDriverControlInterpretation(speedAtPeak) {
  return `A single vertical impact is a limited Driver Control signal; it was recorded ${formatSpeedContext(speedAtPeak)}.`;
}

export function findNearestSpeedMetersPerSecond(samples, timestamp, maxGapMs = MAX_SPEED_CONTEXT_GAP_MS) {
  if (!Number.isFinite(timestamp)) {
    return null;
  }

  let nearestSample = null;
  let nearestDistance = Infinity;

  for (const sample of samples) {
    if (!Number.isFinite(sample?.timestamp) || !Number.isFinite(sample?.speedMetersPerSecond)) {
      continue;
    }

    const distance = Math.abs(sample.timestamp - timestamp);

    if (distance < nearestDistance) {
      nearestDistance = distance;
      nearestSample = sample;
    }
  }

  if (!nearestSample || nearestDistance > maxGapMs) {
    return null;
  }

  return nearestSample.speedMetersPerSecond;
}

function classifySpeedResponse(speedAtStart, speedAtEnd) {
  if (!Number.isFinite(speedAtStart) || !Number.isFinite(speedAtEnd)) {
    return "unknown";
  }

  return speedAtEnd <= speedAtStart - ROUGH_ROAD.speedReductionThresholdMetersPerSecond
    ? "reduced"
    : "maintained";
}

function createRoughRoadDriverControlInterpretation(speedResponse) {
  const interpretations = {
    reduced:
      "Driver Control: speed was reduced during the rough-road segment, suggesting a responsive speed choice.",
    maintained:
      "Driver Control: speed was maintained during the rough-road segment, so Passenger Comfort was affected while speed stayed steady.",
    unknown:
      "Driver Control: speed response could not be estimated because GPS speed context was unavailable.",
  };

  return interpretations[speedResponse] ?? interpretations.unknown;
}

function formatSpeedContext(speedMetersPerSecond) {
  if (!Number.isFinite(speedMetersPerSecond)) {
    return "without GPS speed context";
  }

  return `at about ${Math.round(speedMetersPerSecond * 3.6)} km/h`;
}

function roundMetric(value) {
  return Math.round(value * 10) / 10;
}

function roundNullableMetric(value) {
  return Number.isFinite(value) ? roundMetric(value) : null;
}

function deepFreeze(value) {
  for (const nested of Object.values(value)) {
    if (nested && typeof nested === "object") {
      deepFreeze(nested);
    }
  }

  return Object.freeze(value);
}
