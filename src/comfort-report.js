import { COMFORT_EVENT_ALGORITHM } from "./comfort-events.js";
import { RECORDING_GAP_MARKER } from "./recording-gap.js";

const LOW_ACCURACY_THRESHOLD_METERS = 30;
const EARTH_RADIUS_METERS = 6371000;
const DEFAULT_EVENT_IMPACT_MULTIPLIER = 1;
const CONFIDENCE_MARKER_MULTIPLIERS = {
  low: 0.9,
  medium: 0.7,
  high: 0.45,
};

/**
 * Comfort Index model (experimental). Every constant that can change a Comfort
 * Index lives here, and any change to them bumps `version`, which report views
 * (`passengerComfort.comfortIndex.version`) and Trip exports carry.
 *
 * For each Comfort Event:
 *
 *   impact = baseWeight[type] × severity × influence
 *
 * - `baseWeight` is the event type's weight (`fallbackWeight` for unknown types).
 * - `severity = clamp(peak / threshold, 1, maxSeverity)`, where `peak` is the
 *   event's filtered peak metric and `threshold` the comfort-v2 detection
 *   threshold for its type (COMFORT_EVENT_ALGORITHM). An event just past its
 *   threshold counts 1×; one at twice its threshold or more counts 2×. Events
 *   without a usable peak count 1×.
 * - `influence` is 1 in the Raw View; in the Trusted View it is the event's
 *   `trustedInfluence` (lowest multiplier of the Confidence Markers that apply
 *   to it, see `trustedInfluenceForEvent`).
 *
 * Event impact is then normalised by recorded time, so long Trips do not drift
 * to 0 just because they are long:
 *
 *   recordedMinutes = max(minimumMinutes, (Trip duration − recording gaps) / 60 s)
 *   rate            = Σ impact × 10 / recordedMinutes      (impact per 10 minutes)
 *   Comfort Index   = round(100 × exp(−decayPerImpact × rate))
 *
 * The floor keeps one bump in a Trip of a few seconds from reading as an
 * extreme events-per-minute rate. The exponential curve is smooth,
 * starts at 100 with no events, never goes below 0, and with
 * `decayPerImpact = 0.01` one 1× hard braking (weight 12) per 10 minutes gives
 * about 89, and impact 50 per 10 minutes about 61. Classification bands are
 * unchanged from the first model.
 */
export const COMFORT_INDEX_MODEL = deepFreeze({
  version: "comfort-index-v2",
  experimental: true,
  baseWeights: {
    "hard-braking": 12,
    "strong-acceleration": 10,
    "uncomfortable-turn": 10,
    "abrupt-lateral-variation": 8,
    "vertical-impact": 8,
    "rough-road-segment": 24,
  },
  fallbackWeight: 6,
  maxSeverity: 2,
  minimumMinutes: 5,
  rateWindowMinutes: 10,
  decayPerImpact: 0.01,
  classificationBands: [
    { minimumScore: 90, classification: "Smooth" },
    { minimumScore: 75, classification: "Mostly comfortable" },
    { minimumScore: 55, classification: "Mixed comfort" },
    { minimumScore: 0, classification: "Uncomfortable" },
  ],
});

// Peak metric and detection threshold that define each event type's severity.
const SEVERITY_REFERENCES = {
  "hard-braking": {
    metric: "peakAbsMetersPerSecondSquared",
    threshold: Math.abs(COMFORT_EVENT_ALGORITHM.hardBraking.thresholdMetersPerSecondSquared),
  },
  "strong-acceleration": {
    metric: "peakAbsMetersPerSecondSquared",
    threshold: COMFORT_EVENT_ALGORITHM.strongAcceleration.thresholdMetersPerSecondSquared,
  },
  "uncomfortable-turn": {
    metric: "peakAbsMetersPerSecondSquared",
    threshold: COMFORT_EVENT_ALGORITHM.uncomfortableTurn.thresholdMetersPerSecondSquared,
  },
  "abrupt-lateral-variation": {
    metric: "lateralDeltaMetersPerSecondSquared",
    threshold: COMFORT_EVENT_ALGORITHM.abruptLateralVariation.deltaThresholdMetersPerSecondSquared,
  },
  "vertical-impact": {
    metric: "peakAbsMetersPerSecondSquared",
    threshold: COMFORT_EVENT_ALGORITHM.verticalImpact.thresholdMetersPerSecondSquared,
  },
  "rough-road-segment": {
    metric: "peakAbsMetersPerSecondSquared",
    threshold: COMFORT_EVENT_ALGORITHM.roughRoad.thresholdMetersPerSecondSquared,
  },
};

// Builds the Comfort Report from what a schema "2" Trip stores: Comfort Events,
// the captured motion summary, full GPS samples, and Confidence Markers.
// Detection is never re-run here, because ordinary motion readings are not
// part of the stored Trip (ADR 0004).
export function createComfortReport(trip) {
  const durationSeconds = calculateDurationSeconds(trip?.timestamps);
  const gpsSamples = Array.isArray(trip?.streams?.gps) ? trip.streams.gps : [];
  const confidenceMarkers = Array.isArray(trip?.confidenceMarkers) ? trip.confidenceMarkers : [];
  const approximateDistanceMeters = calculateApproximateDistanceMeters(gpsSamples);
  const comfortEvents = (Array.isArray(trip?.comfortEvents) ? trip.comfortEvents : []).map(
    withComfortEventId,
  );
  const capturedData = createCapturedDataSummary(trip?.motionSummary, gpsSamples);
  const recordedMinutes = calculateRecordedMinutes(trip?.timestamps, confidenceMarkers);
  const trustedInfluences = comfortEvents.map((event) =>
    trustedInfluenceForEvent(event, confidenceMarkers),
  );
  const rawView = createComfortReportView({
    id: "raw",
    label: "Raw View",
    comfortEvents,
    confidenceMarkers,
    eventInfluences: comfortEvents.map(() => DEFAULT_EVENT_IMPACT_MULTIPLIER),
    tripWideMultiplier: DEFAULT_EVENT_IMPACT_MULTIPLIER,
    recordedMinutes,
    capturedData,
  });
  const trustedView = createComfortReportView({
    id: "trusted",
    label: "Trusted View",
    comfortEvents: comfortEvents.map((event, index) => ({
      ...event,
      trustedInfluence: trustedInfluences[index],
    })),
    confidenceMarkers,
    eventInfluences: trustedInfluences,
    tripWideMultiplier: calculateTripWideMultiplier(confidenceMarkers),
    recordedMinutes,
    capturedData,
  });

  return {
    tripId: trip?.tripId ?? null,
    durationSeconds,
    comfortEvents,
    confidenceMarkers,
    rawView,
    trustedView,
    gps: {
      pointCount: gpsSamples.length,
      approximateDistanceMeters,
      averageSpeedMetersPerSecond:
        durationSeconds > 0 ? approximateDistanceMeters / durationSeconds : 0,
      maximumSpeedMetersPerSecond: calculateMaximumSpeedMetersPerSecond(gpsSamples),
      lowAccuracySamplePercentage: calculateLowAccuracySamplePercentage(gpsSamples),
    },
  };
}

function createComfortReportView({
  id,
  label,
  comfortEvents,
  confidenceMarkers,
  eventInfluences,
  tripWideMultiplier,
  recordedMinutes,
  capturedData,
}) {
  return {
    id,
    label,
    capturedData,
    comfortEvents: cloneArray(comfortEvents),
    confidenceMarkers: cloneArray(confidenceMarkers),
    confidenceAdjustment: createConfidenceAdjustment(
      confidenceMarkers,
      eventInfluences,
      tripWideMultiplier,
    ),
    passengerComfort: createPassengerComfortSummary(comfortEvents, eventInfluences, recordedMinutes),
    driverControl: createDriverControlSummary(comfortEvents),
  };
}

function createCapturedDataSummary(motionSummary, gpsSamples) {
  return {
    motionSamplesObserved: finiteCount(motionSummary?.observedCount),
    eventSamplesKept: finiteCount(motionSummary?.retainedEventSampleCount),
    gpsSampleCount: gpsSamples.length,
  };
}

function finiteCount(value) {
  return Number.isFinite(value) ? value : 0;
}

function createPassengerComfortSummary(comfortEvents, eventInfluences, recordedMinutes) {
  return {
    eventCount: comfortEvents.length,
    comfortIndex: calculateComfortIndex(comfortEvents, eventInfluences, recordedMinutes),
  };
}

function createDriverControlSummary(comfortEvents) {
  const interpretations = comfortEvents
    .map((event) => event.driverControl?.interpretation)
    .filter(Boolean);

  return {
    eventCount: interpretations.length,
    interpretations,
  };
}

// Comfort Index v2; the formula is documented on COMFORT_INDEX_MODEL.
function calculateComfortIndex(comfortEvents, eventInfluences, recordedMinutes) {
  const totalImpact = comfortEvents.reduce(
    (total, event, index) =>
      total + eventBaseWeight(event) * eventSeverity(event) * (eventInfluences[index] ?? 1),
    0,
  );
  const impactPerWindow = (totalImpact * COMFORT_INDEX_MODEL.rateWindowMinutes) / recordedMinutes;
  const score = clampComfortIndex(
    Math.round(100 * Math.exp(-COMFORT_INDEX_MODEL.decayPerImpact * impactPerWindow)),
  );

  return {
    experimental: COMFORT_INDEX_MODEL.experimental,
    version: COMFORT_INDEX_MODEL.version,
    score,
    classification: classifyComfortIndex(score),
    recordedMinutes: roundTo(recordedMinutes, 2),
    impactPer10Minutes: roundTo(impactPerWindow, 2),
  };
}

function eventBaseWeight(event) {
  return COMFORT_INDEX_MODEL.baseWeights[event.type] ?? COMFORT_INDEX_MODEL.fallbackWeight;
}

// How far the event's peak went past its detection threshold, as a factor
// clamped to [1, maxSeverity].
function eventSeverity(event) {
  const reference = SEVERITY_REFERENCES[event?.type];
  const peak = Math.abs(event?.metrics?.[reference?.metric]);

  if (!reference || !Number.isFinite(peak) || !(reference.threshold > 0)) {
    return 1;
  }

  return Math.min(COMFORT_INDEX_MODEL.maxSeverity, Math.max(1, peak / reference.threshold));
}

// Minutes the Trip was actually recording: Trip duration minus recording gaps
// (clipped to the Trip and merged when they overlap), never below the floor.
function calculateRecordedMinutes(timestamps = {}, confidenceMarkers) {
  const startedAtMs = Date.parse(timestamps?.startedAt);
  const finishedAtMs = Date.parse(timestamps?.finishedAt);

  if (!Number.isFinite(startedAtMs) || !Number.isFinite(finishedAtMs) || finishedAtMs <= startedAtMs) {
    return COMFORT_INDEX_MODEL.minimumMinutes;
  }

  const gaps = confidenceMarkers
    .filter((marker) => marker?.type === RECORDING_GAP_MARKER && hasTimeRange(marker))
    .map((marker) => [
      Math.max(startedAtMs, marker.startedAtMs),
      Math.min(finishedAtMs, marker.endedAtMs),
    ])
    .filter(([start, end]) => end > start)
    .sort((a, b) => a[0] - b[0]);
  let gapMs = 0;
  let coveredUntil = -Infinity;

  for (const [start, end] of gaps) {
    const from = Math.max(start, coveredUntil);

    if (end > from) {
      gapMs += end - from;
    }

    coveredUntil = Math.max(coveredUntil, end);
  }

  const recordedMinutes = (finishedAtMs - startedAtMs - gapMs) / 60_000;
  return Math.max(COMFORT_INDEX_MODEL.minimumMinutes, recordedMinutes);
}

// Time-scoped Trusted View. A Confidence Marker with both `startedAtMs` and
// `endedAtMs` applies only to Comfort Events overlapping that range; a marker
// without `endedAtMs` (calibration, vehicle-frame-estimated) applies to the
// whole Trip. Each event's influence is the lowest multiplier among the
// markers that apply to it. Events without a known time range get every
// marker, because overlap cannot be ruled out.
//
// Markers with `affectsEventInfluence: false` never reduce influence: lost GPS
// and storage markers only remove context, and the motion-derived Comfort
// Events stay as trustworthy. Recording gaps stay non-weighting too, even with
// a time range: there is no data inside a gap to weight, and events recorded
// before and after it are not less trustworthy. (Gaps instead shorten the
// recorded minutes the Comfort Index is normalised by.)
function trustedInfluenceForEvent(event, confidenceMarkers) {
  return influenceMarkers(confidenceMarkers)
    .filter((marker) => !hasTimeRange(marker) || eventOverlapsMarker(event, marker))
    .reduce((multiplier, marker) => Math.min(multiplier, markerMultiplier(marker)), DEFAULT_EVENT_IMPACT_MULTIPLIER);
}

function calculateTripWideMultiplier(confidenceMarkers) {
  return influenceMarkers(confidenceMarkers)
    .filter((marker) => !hasTimeRange(marker))
    .reduce((multiplier, marker) => Math.min(multiplier, markerMultiplier(marker)), DEFAULT_EVENT_IMPACT_MULTIPLIER);
}

function influenceMarkers(confidenceMarkers) {
  return confidenceMarkers.filter(
    (marker) => marker?.affectsEventInfluence !== false && marker?.type !== RECORDING_GAP_MARKER,
  );
}

function markerMultiplier(marker) {
  return CONFIDENCE_MARKER_MULTIPLIERS[marker.severity] ?? DEFAULT_EVENT_IMPACT_MULTIPLIER;
}

function hasTimeRange(marker) {
  return Number.isFinite(marker?.startedAtMs) && Number.isFinite(marker?.endedAtMs);
}

function eventOverlapsMarker(event, marker) {
  const startedAtMs = event?.startedAtMs;
  const endedAtMs = Number.isFinite(event?.endedAtMs) ? event.endedAtMs : startedAtMs;

  if (!Number.isFinite(startedAtMs) || !Number.isFinite(endedAtMs)) {
    return true;
  }

  return startedAtMs <= marker.endedAtMs && endedAtMs >= marker.startedAtMs;
}

// `eventImpactMultiplier` is the lowest influence any Comfort Event has in
// this view (or the Trip-wide multiplier when that is lower, e.g. a Trip with
// no events). `averageEventMultiplier` and `reducedEventCount` show how much
// of the Trip a time-scoped marker actually touched.
function createConfidenceAdjustment(confidenceMarkers, eventInfluences, tripWideMultiplier) {
  const eventImpactMultiplier = Math.min(tripWideMultiplier, ...eventInfluences);
  const reducedEventCount = eventInfluences.filter(
    (influence) => influence < DEFAULT_EVENT_IMPACT_MULTIPLIER,
  ).length;
  const averageEventMultiplier =
    eventInfluences.length > 0
      ? roundTo(eventInfluences.reduce((total, value) => total + value, 0) / eventInfluences.length, 3)
      : null;
  const hasAdjustment = eventImpactMultiplier < DEFAULT_EVENT_IMPACT_MULTIPLIER;
  const partial = reducedEventCount > 0 && reducedEventCount < eventInfluences.length;

  return {
    eventImpactMultiplier,
    averageEventMultiplier,
    reducedEventCount,
    explanation: !hasAdjustment
      ? "No Confidence Markers changed Comfort Event influence in this view."
      : partial
        ? `Confidence Markers reduced the influence of ${reducedEventCount} of ${eventInfluences.length} Comfort Events in this view, only where they overlapped lower-confidence time, without deleting captured Trip data.`
        : "Confidence Markers reduced Comfort Event influence in this view without deleting captured Trip data.",
    markerCount: confidenceMarkers.length,
  };
}

function classifyComfortIndex(score) {
  return COMFORT_INDEX_MODEL.classificationBands.find((band) => score >= band.minimumScore)
    .classification;
}

function clampComfortIndex(score) {
  return Math.max(0, Math.min(100, score));
}

function roundTo(value, decimals) {
  const factor = 10 ** decimals;
  return Math.round(value * factor) / factor;
}

function deepFreeze(value) {
  for (const nested of Object.values(value)) {
    if (nested && typeof nested === "object") {
      deepFreeze(nested);
    }
  }

  return Object.freeze(value);
}

function calculateDurationSeconds(timestamps = {}) {
  const startedAtMs = Date.parse(timestamps.startedAt);
  const finishedAtMs = Date.parse(timestamps.finishedAt);

  if (!Number.isFinite(startedAtMs) || !Number.isFinite(finishedAtMs)) {
    return 0;
  }

  return Math.max(0, Math.round((finishedAtMs - startedAtMs) / 1000));
}

function calculateApproximateDistanceMeters(samples) {
  let distance = 0;

  for (let index = 1; index < samples.length; index += 1) {
    distance += distanceBetween(samples[index - 1], samples[index]);
  }

  return distance;
}

function calculateMaximumSpeedMetersPerSecond(samples) {
  const speeds = samples
    .map((sample) => sample.speedMetersPerSecond)
    .filter(Number.isFinite);

  return speeds.length > 0 ? Math.max(...speeds) : 0;
}

function calculateLowAccuracySamplePercentage(samples) {
  if (samples.length === 0) {
    return 0;
  }

  const lowAccuracySamples = samples.filter(
    (sample) =>
      Number.isFinite(sample.accuracyMeters) &&
      sample.accuracyMeters > LOW_ACCURACY_THRESHOLD_METERS,
  );

  return Math.round((lowAccuracySamples.length / samples.length) * 100);
}

function distanceBetween(start, end) {
  if (!hasCoordinates(start) || !hasCoordinates(end)) {
    return 0;
  }

  const startLatitude = toRadians(start.latitude);
  const endLatitude = toRadians(end.latitude);
  const latitudeDelta = toRadians(end.latitude - start.latitude);
  const longitudeDelta = toRadians(end.longitude - start.longitude);
  const haversine =
    Math.sin(latitudeDelta / 2) ** 2 +
    Math.cos(startLatitude) * Math.cos(endLatitude) * Math.sin(longitudeDelta / 2) ** 2;

  return EARTH_RADIUS_METERS * 2 * Math.atan2(Math.sqrt(haversine), Math.sqrt(1 - haversine));
}

function hasCoordinates(sample) {
  return Number.isFinite(sample?.latitude) && Number.isFinite(sample?.longitude);
}

function toRadians(degrees) {
  return (degrees * Math.PI) / 180;
}

function cloneArray(values) {
  return values.map((value) => structuredClone(value));
}

// Stored Comfort Events keep their own eventId. The fallback only covers
// events stored without one, so Trip Review controls always have a key.
// Event Motion Detail is evidence for tuning and export, not report content,
// so report copies of Comfort Events leave it out.
function withComfortEventId(event, index) {
  const { motionDetail: _motionDetail, ...summary } = structuredClone(event ?? {});

  if (summary.eventId) {
    return summary;
  }

  return {
    ...summary,
    eventId: `${event?.type}-${event?.startedAtMs}-${event?.endedAtMs}-${index}`,
  };
}
