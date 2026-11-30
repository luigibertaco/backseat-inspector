import { COMFORT_EVENT_ALGORITHM } from "./comfort-events.js";
import { COMFORT_INDEX_MODEL, createComfortReport } from "./comfort-report.js";
import { createMotionSummary } from "./motion-summary.js";
import { TRIP_SCHEMA_VERSION } from "./trip-recorder.js";

// Persistent per-phone ID; kept on stored Trips, never exported (ADR 0005).
const EXCLUDED_EXPORT_KEY = "deviceId";

export function createTripDatasetExport(trip, { algorithmVersion = COMFORT_EVENT_ALGORITHM.version } = {}) {
  if (trip?.status !== "finished") {
    throw new Error("Trip dataset export requires a finished Trip.");
  }

  const comfortReport = createComfortReport(trip);

  // Strip deeply so a nested Trip-shaped copy cannot carry deviceId out either.
  return omitKeyDeep({
    schemaVersion: trip.schemaVersion ?? TRIP_SCHEMA_VERSION,
    algorithmVersion,
    // Comfort Index model the export's Comfort Report was scored with.
    comfortIndexVersion: COMFORT_INDEX_MODEL.version,
    tripId: trip.tripId ?? null,
    status: trip.status,
    timestamps: clone(trip.timestamps ?? {}),
    mountingMode: trip.mountingMode ?? null,
    // Stopped-phone calibration from the start of the Trip (null for Trips
    // stored before calibration was kept).
    calibration: trip.calibration ? clone(trip.calibration) : null,
    // Schema "2" keeps full GPS samples but no Trip-length motion stream.
    streams: {
      gps: cloneArray(trip.streams?.gps),
    },
    motionSummary: clone(trip.motionSummary ?? createMotionSummary()),
    // Stored Comfort Events, including their Event Motion Detail.
    comfortEvents: cloneArray(trip.comfortEvents).map((event, index) => ({
      ...event,
      eventId: comfortReport.comfortEvents[index]?.eventId ?? event.eventId,
    })),
    confidenceMarkers: cloneArray(trip.confidenceMarkers),
    comfortReport: clone(comfortReport),
    tripReview: trip.tripReview ? clone(trip.tripReview) : null,
  }, EXCLUDED_EXPORT_KEY);
}

export function createTripDatasetExportJson(trip, options = {}) {
  return `${JSON.stringify(sortKeysDeep(createTripDatasetExport(trip, options)), null, 2)}\n`;
}

function sortKeysDeep(value) {
  if (Array.isArray(value)) {
    return value.map(sortKeysDeep);
  }

  if (!isPlainObject(value)) {
    return value;
  }

  return Object.fromEntries(
    Object.keys(value)
      .sort()
      .map((key) => [key, sortKeysDeep(value[key])]),
  );
}

function omitKeyDeep(value, excludedKey) {
  if (Array.isArray(value)) {
    return value.map((item) => omitKeyDeep(item, excludedKey));
  }

  if (!isPlainObject(value)) {
    return value;
  }

  return Object.fromEntries(
    Object.entries(value)
      .filter(([key]) => key !== excludedKey)
      .map(([key, item]) => [key, omitKeyDeep(item, excludedKey)]),
  );
}

function isPlainObject(value) {
  return Object.prototype.toString.call(value) === "[object Object]";
}

function cloneArray(values) {
  return Array.isArray(values) ? values.map((value) => clone(value)) : [];
}

function clone(value) {
  return structuredClone(value);
}
