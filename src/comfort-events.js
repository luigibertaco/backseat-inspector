const HARD_BRAKING_THRESHOLD = -2.7;
const STRONG_ACCELERATION_THRESHOLD = 2.7;
const UNCOMFORTABLE_TURN_THRESHOLD = 2.2;
const ABRUPT_LATERAL_DELTA_THRESHOLD = 2.4;
const ABRUPT_LATERAL_JERK_THRESHOLD = 9;
const VERTICAL_IMPACT_THRESHOLD = 3.5;
const ROUGH_ROAD_VERTICAL_THRESHOLD = 1.5;
const ROUGH_ROAD_MIN_SAMPLE_COUNT = 4;
const ROUGH_ROAD_MIN_DURATION_MS = 750;
const ROUGH_ROAD_SPEED_REDUCTION_THRESHOLD = 1;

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

// The pre-event ring buffer is the only motion history kept while no Comfort
// Event is open or pending, so memory stays bounded during long quiet Trips.
const PRE_EVENT_RING_CAPACITY = EVENT_MOTION_DETAIL_LIMITS.preSampleCap + 1;

/**
 * Batch Comfort Event detection for tests and offline tuning. It feeds every
 * motion reading through the same streaming detector core used while
 * recording, then force-finalizes whatever is still open or pending.
 *
 * Accepts a Trip-like object with `streams.motion` (and optional
 * `streams.gps` for speed context) or a plain array of motion readings.
 * Returned events carry Event Motion Detail but no `eventId`; event identity
 * is assigned by the Trip recorder when events finalize.
 */
export function detectComfortEvents(input) {
  const motionSamples = Array.isArray(input)
    ? input
    : Array.isArray(input?.streams?.motion)
      ? input.streams.motion
      : [];
  const gpsSamples = !Array.isArray(input) && Array.isArray(input?.streams?.gps) ? input.streams.gps : [];
  const detector = createComfortEventDetector({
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
 * Streaming Comfort Event detector core.
 *
 * `push(sample)` consumes one normalized motion reading and returns the
 * Comfort Events that finalized because of it (usually none). An event
 * finalizes once its post-event window has elapsed, so it can carry Event
 * Motion Detail from before, during, and after the event. `finish()`
 * force-finalizes open segments and pending events, noting
 * `post-window-incomplete` where the post-event window was cut short.
 *
 * Readings that never become part of a finalized event are dropped: only a
 * small pre-event ring buffer and the detail for open or pending events is
 * held in memory.
 */
export function createComfortEventDetector({ findSpeedMetersPerSecond = () => null } = {}) {
  const ring = [];
  const pending = [];
  let previousSample = null;
  let brakingSegment = null;
  let accelerationSegment = null;
  let turnSegment = null;
  let verticalSegment = null;

  return {
    push(sample) {
      if (!sample || typeof sample !== "object") {
        return [];
      }

      for (const pendingEvent of pending) {
        observePostSample(pendingEvent, sample);
      }

      const created = [];
      const longitudinal = sample.acceleration?.y;
      const lateral = sample.acceleration?.x;
      const vertical = sample.acceleration?.z;

      if (previousSample) {
        const abruptLateralEvent = detectAbruptLateralVariation(previousSample, sample);

        if (abruptLateralEvent) {
          created.push(
            createPendingEvent({
              build: () => abruptLateralEvent,
              pre: snapshotPreWindow(ring, previousSample),
              duringSamples: [previousSample, sample],
              duringReduced: false,
              sampleCount: 2,
              lastSample: sample,
            }),
          );
        }
      }

      if (Number.isFinite(longitudinal) && longitudinal <= HARD_BRAKING_THRESHOLD) {
        brakingSegment = appendSample(ring, brakingSegment, previousSample, sample, "y", longitudinal, Math.min);
      } else if (brakingSegment) {
        created.push(pendingFromSegment(brakingSegment, createHardBrakingEvent));
        brakingSegment = null;
      }

      if (Number.isFinite(longitudinal) && longitudinal >= STRONG_ACCELERATION_THRESHOLD) {
        accelerationSegment = appendSample(ring, accelerationSegment, previousSample, sample, "y", longitudinal, Math.max);
      } else if (accelerationSegment) {
        created.push(pendingFromSegment(accelerationSegment, createStrongAccelerationEvent));
        accelerationSegment = null;
      }

      if (Number.isFinite(lateral) && Math.abs(lateral) >= UNCOMFORTABLE_TURN_THRESHOLD) {
        turnSegment = appendSample(ring, turnSegment, previousSample, sample, "x", lateral, strongestAbs);
      } else if (turnSegment) {
        created.push(pendingFromSegment(turnSegment, createUncomfortableTurnEvent));
        turnSegment = null;
      }

      if (Number.isFinite(vertical) && Math.abs(vertical) >= ROUGH_ROAD_VERTICAL_THRESHOLD) {
        verticalSegment = appendSample(ring, verticalSegment, previousSample, sample, "z", vertical, strongestAbs);
      } else if (verticalSegment) {
        if (isVerticalEventSegment(verticalSegment)) {
          created.push(pendingFromSegment(verticalSegment, createVerticalEvent));
        }

        verticalSegment = null;
      }

      for (const pendingEvent of created) {
        observePostSample(pendingEvent, sample);
        pending.push(pendingEvent);
      }

      ring.push(sample);

      if (ring.length > PRE_EVENT_RING_CAPACITY) {
        ring.shift();
      }

      previousSample = sample;

      // Finalize in detection order so streaming and batch detection emit the
      // same sequence of events.
      const finalized = [];

      while (pending.length > 0 && pending[0].postComplete) {
        finalized.push(finalizePendingEvent(pending.shift(), findSpeedMetersPerSecond));
      }

      return finalized;
    },
    finish() {
      if (brakingSegment) {
        pending.push(pendingFromSegment(brakingSegment, createHardBrakingEvent));
      }
      if (accelerationSegment) {
        pending.push(pendingFromSegment(accelerationSegment, createStrongAccelerationEvent));
      }
      if (turnSegment) {
        pending.push(pendingFromSegment(turnSegment, createUncomfortableTurnEvent));
      }
      if (verticalSegment && isVerticalEventSegment(verticalSegment)) {
        pending.push(pendingFromSegment(verticalSegment, createVerticalEvent));
      }

      const finalized = pending
        .splice(0, pending.length)
        .map((pendingEvent) => finalizePendingEvent(pendingEvent, findSpeedMetersPerSecond));

      brakingSegment = null;
      accelerationSegment = null;
      turnSegment = null;
      verticalSegment = null;
      previousSample = null;
      ring.length = 0;
      return finalized;
    },
    // Motion readings currently held in memory (ring buffer, open segments,
    // and pending events). Exposed so tests can prove memory stays bounded.
    get bufferedSampleCount() {
      const segments = [brakingSegment, accelerationSegment, turnSegment, verticalSegment].filter(Boolean);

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

function appendSample(ring, segment, previousSample, sample, axis, value, comparePeak) {
  const jerk = calculateJerk(previousSample, sample, axis, value);
  const peak = segment ? comparePeak(segment.peak, value) : value;
  const peakUpdated = !segment || peak === value;
  const peakJerk = updatePeakJerk(segment?.peakJerk, jerk);
  const peakJerkUpdated = Number.isFinite(jerk) && peakJerk === jerk && peakJerk !== segment?.peakJerk;
  const index = segment?.sampleCount ?? 0;
  const entry = { index, sample };
  const next = segment ?? {
    pre: snapshotPreWindow(ring, sample),
    first: entry,
    spaced: [],
    stride: 1,
    peakEntry: null,
    peakJerkEntry: null,
  };

  next.startedAtMs = segment?.startedAtMs ?? sample.timestamp;
  next.endedAtMs = sample.timestamp;
  next.sampleCount = index + 1;
  next.peak = peak;
  next.peakAtMs = peakUpdated ? sample.timestamp : segment.peakAtMs;
  next.peakJerk = peakJerk;
  next.last = entry;

  if (peakUpdated) {
    next.peakEntry = entry;
  }

  if (peakJerkUpdated) {
    next.peakJerkEntry = entry;
  }

  // Evenly spaced reservoir: keep every `stride`-th reading and double the
  // stride whenever it outgrows twice the during-event cap, so it always holds
  // enough readings to fill the cap but never grows with segment length.
  if (index % next.stride === 0) {
    next.spaced.push(entry);

    if (next.spaced.length > EVENT_MOTION_DETAIL_LIMITS.duringSampleCap * 2) {
      next.stride *= 2;
      next.spaced = next.spaced.filter((spacedEntry) => spacedEntry.index % next.stride === 0);
    }
  }

  return next;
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
    },
  };
}

function createStrongAccelerationEvent(segment) {
  return {
    type: "strong-acceleration",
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
    },
  };
}

function createUncomfortableTurnEvent(segment) {
  return {
    type: "uncomfortable-turn",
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
    },
  };
}

function createVerticalEvent(segment, findSpeed) {
  return isRoughRoadSegment(segment)
    ? createRoughRoadEvent(segment, findSpeed)
    : createVerticalImpactEvent(segment, findSpeed);
}

// A closed vertical segment becomes a Comfort Event only when it is a
// rough-road segment or an isolated impact; otherwise it is discarded.
function isVerticalEventSegment(segment) {
  return isRoughRoadSegment(segment) || Math.abs(segment.peak) >= VERTICAL_IMPACT_THRESHOLD;
}

function isRoughRoadSegment(segment) {
  return (
    segment.sampleCount >= ROUGH_ROAD_MIN_SAMPLE_COUNT &&
    segment.endedAtMs - segment.startedAtMs >= ROUGH_ROAD_MIN_DURATION_MS
  );
}

function createVerticalImpactEvent(segment, findSpeed) {
  const speedAtPeak = findSpeed(segment.peakAtMs);

  return {
    type: "vertical-impact",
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
    },
  };
}

function createRoughRoadEvent(segment, findSpeed) {
  const speedAtStart = findSpeed(segment.startedAtMs);
  const speedAtEnd = findSpeed(segment.endedAtMs);
  const speedResponse = classifySpeedResponse(speedAtStart, speedAtEnd);

  return {
    type: "rough-road-segment",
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
    },
  };
}

function calculateJerk(previousSample, sample, axis, value) {
  const previousValue = previousSample?.acceleration?.[axis];
  const elapsedSeconds = (sample?.timestamp - previousSample?.timestamp) / 1000;

  if (!Number.isFinite(previousValue) || !Number.isFinite(value) || elapsedSeconds <= 0) {
    return null;
  }

  return (value - previousValue) / elapsedSeconds;
}

function updatePeakJerk(currentPeakJerk, jerk) {
  if (!Number.isFinite(jerk)) {
    return currentPeakJerk;
  }

  return Number.isFinite(currentPeakJerk) ? strongestAbs(currentPeakJerk, jerk) : jerk;
}

function detectAbruptLateralVariation(previousSample, sample) {
  const previousLateral = previousSample?.acceleration?.x;
  const lateral = sample?.acceleration?.x;
  const elapsedSeconds = (sample?.timestamp - previousSample?.timestamp) / 1000;

  if (!Number.isFinite(previousLateral) || !Number.isFinite(lateral) || elapsedSeconds <= 0) {
    return null;
  }

  const lateralDelta = lateral - previousLateral;
  const jerk = lateralDelta / elapsedSeconds;

  if (
    Math.abs(lateralDelta) < ABRUPT_LATERAL_DELTA_THRESHOLD ||
    Math.abs(jerk) < ABRUPT_LATERAL_JERK_THRESHOLD
  ) {
    return null;
  }

  return {
    type: "abrupt-lateral-variation",
    startedAtMs: previousSample.timestamp,
    endedAtMs: sample.timestamp,
    explanation: "Abrupt lateral variation was detected from a fast side-to-side acceleration change.",
    metrics: {
      axis: "lateral",
      lateralDeltaMetersPerSecondSquared: roundMetric(lateralDelta),
      peakJerkMetersPerSecondCubed: roundMetric(jerk),
      peakAbsJerkMetersPerSecondCubed: roundMetric(Math.abs(jerk)),
    },
  };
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

  return speedAtEnd <= speedAtStart - ROUGH_ROAD_SPEED_REDUCTION_THRESHOLD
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
