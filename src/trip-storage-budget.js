// Active Trip storage budget (ADR 0004). This is Trip recording policy, so it
// lives with the recorder, not the storage adapter: the adapter only stores
// what the recorder hands it.
//
// Size is measured as `JSON.stringify(trip).length` (UTF-16 code units), the
// same string the local store writes.
export const ACTIVE_TRIP_BUDGET_CHARS = 2 * 1024 * 1024;
// Around 1.5 MB the recording screen shows "Storage: Tight" so the user knows
// Event Motion Detail may soon be reduced.
export const TIGHT_TRIP_SIZE_CHARS = 1.5 * 1024 * 1024;
export const STORAGE_BUDGET_REDUCTION = "storage-budget";

export const EVENT_DETAIL_REDUCED_MARKER = "event-detail-reduced";
export const STORAGE_PERSISTENCE_FAILED_MARKER = "storage-persistence-failed";

export function measureTripSize(trip) {
  return JSON.stringify(trip).length;
}

export function isTripSizeTight(sizeChars) {
  return Number.isFinite(sizeChars) && sizeChars >= TIGHT_TRIP_SIZE_CHARS;
}

/**
 * Holds the Trip (mutated in place) to `budgetChars` by reducing Event Motion
 * Detail only, oldest Comfort Events first:
 *
 * 1. each event's detail is reduced to its first, last, and peak during-event
 *    readings (pre- and post-event windows are dropped);
 * 2. if that is not enough, remaining detail is dropped entirely.
 *
 * Comfort Event summaries and metrics, GPS samples, Trip Review data, and
 * Confidence Markers are never touched. Reduced events get the
 * `storage-budget` reduction reason, and the motion summary's retained event
 * sample count follows what is actually kept. If the Trip is still over budget
 * once no detail is left, `withinBudget` is false and the caller must surface
 * a persistence failure rather than delete report facts.
 */
//
// Pass `json` when the caller already serialized the Trip. The result carries
// `json` (the Trip's JSON) when nothing was reduced, so the caller can write
// that string instead of serializing again; it is null after a reduction.
export function enforceTripStorageBudget(
  trip,
  { budgetChars = ACTIVE_TRIP_BUDGET_CHARS, json = JSON.stringify(trip) } = {},
) {
  let sizeChars = json.length;
  const reducedEventIds = new Set();
  const events = Array.isArray(trip?.comfortEvents) ? trip.comfortEvents : [];

  for (const reduce of [reduceToKeySamples, dropAllSamples]) {
    for (const event of oldestFirst(events)) {
      if (sizeChars <= budgetChars) {
        break;
      }

      const delta = reduceEventMotionDetail(trip, event, reduce);

      if (delta !== null) {
        sizeChars -= delta;
        reducedEventIds.add(event.eventId);
      }
    }
  }

  return {
    sizeChars,
    withinBudget: sizeChars <= budgetChars,
    reducedEventIds: [...reducedEventIds],
    json: reducedEventIds.size === 0 ? json : null,
  };
}

/**
 * `event-detail-reduced`: Event Motion Detail was trimmed for storage. Event
 * summaries and metrics are intact, so it never reduces Trusted View event
 * influence.
 */
export function createEventDetailReducedMarker({ startedAtMs = null } = {}) {
  return {
    type: EVENT_DETAIL_REDUCED_MARKER,
    severity: "medium",
    affectsEventInfluence: false,
    reason:
      "Some Event Motion Detail was reduced to stay within local storage limits. Comfort Event summaries and metrics are unchanged.",
    startedAtMs,
  };
}

/**
 * `storage-persistence-failed`: the Trip could not be saved locally, so
 * interrupted-Trip recovery or later export may be incomplete.
 *
 * Trusted View rule: the marker reduces Comfort Event influence only when the
 * failure actually lost Comfort Events, GPS samples, timestamps, or metrics
 * (`dataLost`). The recorder keeps the whole Trip in memory when a write
 * fails, so the Comfort Report built from it has lost nothing and the marker
 * is recorded with `affectsEventInfluence: false`.
 */
export function createStoragePersistenceFailedMarker({
  startedAtMs = null,
  dataLost = false,
  overBudget = false,
} = {}) {
  return {
    type: STORAGE_PERSISTENCE_FAILED_MARKER,
    severity: "high",
    affectsEventInfluence: dataLost === true,
    reason: overBudget
      ? "This Trip grew beyond the local storage budget, so it could not be fully saved on this device. This Comfort Report uses the Trip kept in memory."
      : "This Trip could not be saved on this device, so it may not survive a page reload. This Comfort Report uses the Trip kept in memory.",
    startedAtMs,
  };
}

// Returns the size reduction in characters, or null when the event had no
// detail this step could remove.
function reduceEventMotionDetail(trip, event, reduce) {
  const detail = event?.motionDetail;

  if (!detail || typeof detail !== "object") {
    return null;
  }

  const before = JSON.stringify(detail).length;
  const keptBefore = countKept(detail);
  const next = reduce(detail);

  if (!next) {
    return null;
  }

  next.counts = { pre: next.pre.length, during: next.during.length, post: next.post.length };
  const reasons = Array.isArray(detail.reductionReasons) ? detail.reductionReasons : [];
  next.reductionReasons = reasons.includes(STORAGE_BUDGET_REDUCTION)
    ? reasons
    : [...reasons, STORAGE_BUDGET_REDUCTION];
  event.motionDetail = next;

  // Replacing a property value changes the Trip JSON by exactly the
  // difference in that value's JSON length.
  let delta = before - JSON.stringify(next).length;
  const summary = trip?.motionSummary;

  if (summary && Number.isFinite(summary.retainedEventSampleCount)) {
    const previous = summary.retainedEventSampleCount;

    summary.retainedEventSampleCount = Math.max(0, previous - (keptBefore - countKept(next)));
    delta += JSON.stringify(previous).length - JSON.stringify(summary.retainedEventSampleCount).length;
  }

  return delta;
}

function reduceToKeySamples(detail) {
  const during = Array.isArray(detail.during) ? detail.during : [];
  const keySamples = selectKeySamples(during);
  const pre = Array.isArray(detail.pre) ? detail.pre : [];
  const post = Array.isArray(detail.post) ? detail.post : [];

  if (pre.length === 0 && post.length === 0 && keySamples.length === during.length) {
    return null;
  }

  return { ...detail, pre: [], during: keySamples, post: [] };
}

function dropAllSamples(detail) {
  if (countKept(detail) === 0) {
    return null;
  }

  return { ...detail, pre: [], during: [], post: [] };
}

// First, last, and peak-acceleration readings, in their original order.
function selectKeySamples(samples) {
  if (samples.length <= 3) {
    return samples;
  }

  let peakIndex = 0;
  let peakValue = -Infinity;

  samples.forEach((sample, index) => {
    const value = peakAccelerationComponent(sample);

    if (value > peakValue) {
      peakValue = value;
      peakIndex = index;
    }
  });

  return [...new Set([0, peakIndex, samples.length - 1])].sort((a, b) => a - b).map((index) => samples[index]);
}

function peakAccelerationComponent(sample) {
  const acceleration = sample?.acceleration ?? {};

  return Math.max(
    ...["x", "y", "z"].map((axis) => (Number.isFinite(acceleration[axis]) ? Math.abs(acceleration[axis]) : -Infinity)),
  );
}

function countKept(detail) {
  return ["pre", "during", "post"].reduce(
    (total, key) => total + (Array.isArray(detail?.[key]) ? detail[key].length : 0),
    0,
  );
}

function oldestFirst(events) {
  return events
    .map((event, index) => ({ event, index }))
    .sort((a, b) => {
      const aStart = Number.isFinite(a.event?.startedAtMs) ? a.event.startedAtMs : Infinity;
      const bStart = Number.isFinite(b.event?.startedAtMs) ? b.event.startedAtMs : Infinity;
      return aStart - bStart || a.index - b.index;
    })
    .map(({ event }) => event);
}
