import {
  countEventMotionDetailSamples,
  createComfortEventDetector,
  enrichComfortEventSpeedContext,
  findNearestSpeedMetersPerSecond,
} from "./comfort-events.js";
import { createMotionSummary, observeMotionSample } from "./motion-summary.js";

// Schema "2" is the compact Trip contract from ADR 0004: full GPS samples,
// captured motion summaries, stored Comfort Events, and Confidence Markers.
// Ordinary motion readings are not stored.
export const TRIP_SCHEMA_VERSION = "2";
const DEFAULT_BATCH_SIZE = 25;
const STORAGE_PROBE_KEY = "backseat-inspector.storage-probe";

export const STORAGE_UNAVAILABLE_NOTICE =
  "This browser is not letting Backseat Inspector save data, so Trips are kept in memory only and will not survive a page reload.";
export const CORRUPT_TRIP_NOTICE =
  "A stored Trip could not be read and was discarded.";
export const STALE_SCHEMA_TRIP_NOTICE =
  "An interrupted Trip saved by an older version of Backseat Inspector was discarded because Trips are now stored in a compact format, so it cannot be recovered.";

export function createTripRecorder({
  store,
  now = () => new Date().toISOString(),
  createTripId = () => crypto.randomUUID(),
  deviceId,
  schemaVersion = TRIP_SCHEMA_VERSION,
  batchSize = DEFAULT_BATCH_SIZE,
  initialTrip = null,
} = {}) {
  let activeTrip = initialTrip ? normalizeCompactTrip(clone(initialTrip)) : null;
  let pendingSamples = 0;
  // Detector state is not persisted: after recovery it starts fresh and only
  // finalized Comfort Events (and the next event sequence) carry over.
  let detector = createDetector();

  return {
    async startTrip({ mountingMode } = {}) {
      activeTrip = {
        schemaVersion,
        tripId: createTripId(),
        deviceId,
        mountingMode,
        status: "recording",
        timestamps: {
          startedAt: now(),
          finishedAt: null,
        },
        streams: {
          gps: [],
        },
        motionSummary: createMotionSummary(),
        comfortEvents: [],
        nextComfortEventSequence: 1,
        confidenceMarkers: [],
      };
      pendingSamples = 0;
      detector = createDetector();
      await persistActiveTrip(store, activeTrip);
      return clone(activeTrip);
    },
    // Motion readings are summarized and fed to streaming Comfort Event
    // detection, then dropped. Only Event Motion Detail on finalized Comfort
    // Events is stored, and a finalized event is persisted right away.
    async recordMotionSample(sample) {
      ensureRecording(activeTrip);
      observeMotionSample(activeTrip.motionSummary, sample);
      const finalized = detector.push(sample);

      if (finalized.length > 0) {
        storeFinalizedComfortEvents(activeTrip, finalized);
        await persistActiveTrip(store, activeTrip);
        pendingSamples = 0;
      } else {
        pendingSamples += 1;
        await flushBatchIfReady();
      }

      return clone(activeTrip.motionSummary);
    },
    async recordGpsSample(sample) {
      ensureRecording(activeTrip);
      activeTrip.streams.gps.push(clone(sample));

      // GPS context enrichment happens only while recording; finished Trips
      // are never enriched.
      if (Number.isFinite(sample?.speedMetersPerSecond)) {
        for (const event of activeTrip.comfortEvents) {
          enrichComfortEventSpeedContext(event, findTripSpeed);
        }
      }

      pendingSamples += 1;
      await flushBatchIfReady();
      return clone(sample);
    },
    async recordConfidenceMarker(marker) {
      ensureRecording(activeTrip);
      activeTrip.confidenceMarkers ??= [];

      if (activeTrip.confidenceMarkers.some((existing) => existing.type === marker.type)) {
        return null;
      }

      activeTrip.confidenceMarkers.push(clone(marker));
      await persistActiveTrip(store, activeTrip);
      pendingSamples = 0;
      return clone(marker);
    },
    async flush() {
      ensureRecording(activeTrip);
      await persistActiveTrip(store, activeTrip);
      pendingSamples = 0;
      return clone(activeTrip);
    },
    async finishTrip() {
      ensureRecording(activeTrip);
      // Force-finalize open and pending Comfort Events so recent events are
      // kept; their Event Motion Detail notes an incomplete post window.
      storeFinalizedComfortEvents(activeTrip, detector.finish());
      const finishedTrip = await finishStoredTrip({
        store,
        trip: activeTrip,
        finishedAt: now(),
      });
      activeTrip = null;
      pendingSamples = 0;
      return finishedTrip;
    },
    get pendingSamples() {
      return pendingSamples;
    },
    get shouldFlushBatch() {
      return pendingSamples >= batchSize;
    },
    snapshot() {
      return activeTrip ? clone(activeTrip) : null;
    },
  };

  function createDetector() {
    return createComfortEventDetector({ findSpeedMetersPerSecond: findTripSpeed });
  }

  function findTripSpeed(timestamp) {
    return findNearestSpeedMetersPerSecond(activeTrip?.streams?.gps ?? [], timestamp);
  }

  async function flushBatchIfReady() {
    if (pendingSamples >= batchSize) {
      await persistActiveTrip(store, activeTrip);
      pendingSamples = 0;
    }
  }
}

export async function recoverInterruptedTrip({ store, now = () => new Date().toISOString() } = {}) {
  await store?.discardStaleSchemaTrips?.();
  let interruptedTrip = await store?.loadActiveTrip?.();
  const notices = store?.consumeNotices?.() ?? [];

  // Stores without startup cleanup still must not resume an older-schema Trip.
  if (interruptedTrip && interruptedTrip.schemaVersion !== TRIP_SCHEMA_VERSION) {
    await store.clearActiveTrip?.();
    await store.deleteTrip?.(interruptedTrip.tripId);

    if (interruptedTrip.status === "recording" && !notices.includes(STALE_SCHEMA_TRIP_NOTICE)) {
      notices.push(STALE_SCHEMA_TRIP_NOTICE);
    }

    interruptedTrip = null;
  }

  if (!interruptedTrip || interruptedTrip.status !== "recording") {
    return {
      hasInterruptedTrip: false,
      trip: null,
      actions: [],
      notices,
    };
  }

  return {
    hasInterruptedTrip: true,
    notices,
    trip: clone(interruptedTrip),
    actions: ["continue", "finish", "discard"],
    async continueTrip({ batchSize = DEFAULT_BATCH_SIZE } = {}) {
      return createTripRecorder({
        store,
        now,
        deviceId: interruptedTrip.deviceId,
        schemaVersion: interruptedTrip.schemaVersion,
        batchSize,
        initialTrip: interruptedTrip,
      });
    },
    async finishTrip() {
      return finishStoredTrip({
        store,
        trip: interruptedTrip,
        finishedAt: now(),
      });
    },
    async discardTrip() {
      await store.clearActiveTrip();
      await store.deleteTrip?.(interruptedTrip.tripId);
    },
  };
}

export function createMemoryTripStore(initialTrip = null) {
  let activeTrip = initialTrip ? clone(initialTrip) : null;
  const trips = new Map();
  const writes = [];

  return {
    writes,
    async saveActiveTrip(trip) {
      activeTrip = clone(trip);
      writes.push(clone(trip));
      return clone(activeTrip);
    },
    async loadActiveTrip() {
      return activeTrip ? clone(activeTrip) : null;
    },
    async saveTrip(trip) {
      trips.set(trip.tripId, clone(trip));
      writes.push(clone(trip));
      return clone(trip);
    },
    async loadTrip(tripId) {
      const trip = trips.get(tripId);
      return trip ? clone(trip) : null;
    },
    async deleteTrip(tripId) {
      trips.delete(tripId);
    },
    async clearActiveTrip() {
      activeTrip = null;
    },
  };
}

// Wraps a Web Storage object so the app keeps working when storage is missing,
// blocked (e.g. a SecurityError when reading `localStorage`), or starts throwing.
// On the first failure it falls back to an in-memory map for the rest of the
// page's life and queues a one-time notice.
export function createResilientStorage(resolveStorage = () => globalThis.localStorage) {
  const memory = new Map();
  const notices = [];
  let primary = null;

  try {
    primary = typeof resolveStorage === "function" ? resolveStorage() : resolveStorage;

    if (!primary) {
      throw new Error("Storage is unavailable.");
    }

    primary.setItem(STORAGE_PROBE_KEY, "1");
    primary.removeItem(STORAGE_PROBE_KEY);
  } catch {
    fallBackToMemory();
  }

  return {
    get persistent() {
      return primary !== null;
    },
    getItem(key) {
      return attempt(() => primary.getItem(key), () => memory.get(key) ?? null);
    },
    keys() {
      return attempt(() => listStorageKeys(primary), () => [...memory.keys()]);
    },
    setItem(key, value) {
      attempt(
        () => primary.setItem(key, value),
        () => memory.set(key, String(value)),
      );
    },
    removeItem(key) {
      attempt(() => primary.removeItem(key), () => memory.delete(key));
    },
    consumeNotices() {
      return notices.splice(0, notices.length);
    },
  };

  function attempt(usePrimary, useMemory) {
    if (primary) {
      try {
        return usePrimary();
      } catch {
        fallBackToMemory();
      }
    }

    return useMemory();
  }

  function fallBackToMemory() {
    primary = null;

    if (!notices.includes(STORAGE_UNAVAILABLE_NOTICE)) {
      notices.push(STORAGE_UNAVAILABLE_NOTICE);
    }
  }
}

export function createLocalStorageTripStore(storage, keyPrefix = "backseat-inspector.trip") {
  if (storage === undefined) {
    storage = createResilientStorage();
  } else if (typeof storage?.consumeNotices !== "function") {
    const rawStorage = storage;
    storage = createResilientStorage(() => rawStorage);
  }

  const notices = [];
  let staleSchemaCleanupDone = false;

  return {
    // Startup cleanup for the schema "2" contract: removes older-schema active
    // and finished Trips once per page load. Other keys (such as the local
    // device id) are left alone. Discarding an interrupted Trip queues a notice
    // so the user can see why recovery is unavailable.
    async discardStaleSchemaTrips() {
      if (staleSchemaCleanupDone) {
        return;
      }

      staleSchemaCleanupDone = true;
      const activeKey = activeTripKey(keyPrefix);
      const activeTrip = parseJsonOrNull(storage.getItem(activeKey));

      if (activeTrip && activeTrip.schemaVersion !== TRIP_SCHEMA_VERSION) {
        storage.removeItem(activeKey);

        if (activeTrip.status === "recording" && !notices.includes(STALE_SCHEMA_TRIP_NOTICE)) {
          notices.push(STALE_SCHEMA_TRIP_NOTICE);
        }
      }

      const finishedPrefix = tripKey(keyPrefix, "");

      for (const key of storage.keys?.() ?? []) {
        if (!key?.startsWith(finishedPrefix)) {
          continue;
        }

        const trip = parseJsonOrNull(storage.getItem(key));

        if (trip?.schemaVersion !== TRIP_SCHEMA_VERSION) {
          storage.removeItem(key);
        }
      }
    },
    consumeNotices() {
      return [...storage.consumeNotices(), ...notices.splice(0, notices.length)];
    },
    async saveActiveTrip(trip) {
      storage.setItem(activeTripKey(keyPrefix), JSON.stringify(trip));
      return clone(trip);
    },
    async loadActiveTrip() {
      return readJson(storage, activeTripKey(keyPrefix), notices);
    },
    async clearActiveTrip() {
      storage.removeItem(activeTripKey(keyPrefix));
    },
    async saveTrip(trip) {
      storage.setItem(tripKey(keyPrefix, trip.tripId), JSON.stringify(trip));
      return clone(trip);
    },
    async loadTrip(tripId) {
      return readJson(storage, tripKey(keyPrefix, tripId), notices);
    },
    async deleteTrip(tripId) {
      storage.removeItem(tripKey(keyPrefix, tripId));
    },
  };
}

export async function saveTripReview({ store, tripId, review } = {}) {
  if (!store?.loadTrip || !store?.saveTrip) {
    throw new Error("Trip Review persistence requires a store with loadTrip() and saveTrip().");
  }

  if (!tripId || review?.tripId !== tripId) {
    throw new Error("Trip Review must belong to the same Trip before it can be saved.");
  }

  const trip = await store.loadTrip(tripId);

  if (!trip || trip.status !== "finished") {
    throw new Error("Trip Review can only be saved for a finished Trip.");
  }

  return store.saveTrip({
    ...clone(trip),
    tripReview: clone(review),
  });
}

export function getOrCreateLocalDeviceId(
  storage,
  createDeviceId = () => crypto.randomUUID(),
  key = "backseat-inspector.device-id",
) {
  try {
    storage ??= globalThis.localStorage;
    const existingDeviceId = storage.getItem(key);

    if (existingDeviceId) {
      return existingDeviceId;
    }
  } catch {
    return createDeviceId();
  }

  const deviceId = createDeviceId();

  try {
    storage.setItem(key, deviceId);
  } catch {
    // Storage is unavailable: the id is ephemeral for this page load.
  }

  return deviceId;
}

async function persistActiveTrip(store, trip) {
  if (!store?.saveActiveTrip) {
    throw new Error("Trip recorder requires a store with saveActiveTrip().");
  }

  await store.saveActiveTrip(trip);
}

async function finishStoredTrip({ store, trip, finishedAt }) {
  const finishedTrip = {
    ...clone(trip),
    status: "finished",
    timestamps: {
      ...trip.timestamps,
      finishedAt,
    },
  };

  await store.saveTrip(finishedTrip);
  await store.clearActiveTrip();
  return clone(finishedTrip);
}

function activeTripKey(keyPrefix) {
  return `${keyPrefix}.active`;
}

function tripKey(keyPrefix, tripId) {
  return `${keyPrefix}.finished.${tripId}`;
}

function listStorageKeys(storage) {
  if (typeof storage?.key !== "function" || !Number.isInteger(storage.length)) {
    return [];
  }

  const keys = [];

  for (let index = 0; index < storage.length; index += 1) {
    keys.push(storage.key(index));
  }

  return keys;
}

function parseJsonOrNull(value) {
  if (!value) {
    return null;
  }

  try {
    const parsed = JSON.parse(value);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function normalizeCompactTrip(trip) {
  trip.streams = { gps: Array.isArray(trip.streams?.gps) ? trip.streams.gps : [] };
  trip.motionSummary ??= createMotionSummary();
  trip.comfortEvents = Array.isArray(trip.comfortEvents) ? trip.comfortEvents : [];
  trip.nextComfortEventSequence = resolveNextComfortEventSequence(trip);
  trip.confidenceMarkers ??= [];
  return trip;
}

/**
 * Comfort Event IDs are `${tripId}-ce-${sequence}`, assigned when an event
 * finalizes. The sequence is monotonic within a Trip and stored on the Trip as
 * `nextComfortEventSequence`.
 */
export function createComfortEventId(tripId, sequence) {
  return `${tripId}-ce-${sequence}`;
}

const COMFORT_EVENT_SEQUENCE_PATTERN = /-ce-(\d+)$/;

// The stored sequence is trusted only if it is ahead of every stored event,
// so a stale or missing value can never reissue an existing event ID.
export function resolveNextComfortEventSequence(trip) {
  const events = Array.isArray(trip?.comfortEvents) ? trip.comfortEvents : [];
  const stored = Number.isInteger(trip?.nextComfortEventSequence) ? trip.nextComfortEventSequence : 1;
  const highestStoredSequence = events.reduce((highest, event) => {
    const match = COMFORT_EVENT_SEQUENCE_PATTERN.exec(event?.eventId ?? "");
    return match ? Math.max(highest, Number(match[1])) : highest;
  }, 0);

  return Math.max(1, stored, highestStoredSequence + 1, events.length + 1);
}

function storeFinalizedComfortEvents(trip, events) {
  for (const event of events) {
    const sequence = resolveNextComfortEventSequence(trip);

    trip.comfortEvents.push({ eventId: createComfortEventId(trip.tripId, sequence), ...event });
    trip.nextComfortEventSequence = sequence + 1;
    trip.motionSummary.retainedEventSampleCount += countEventMotionDetailSamples(event);
  }
}

function readJson(storage, key, notices) {
  const value = storage.getItem(key);

  if (!value) {
    return null;
  }

  try {
    const parsed = JSON.parse(value);

    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      return parsed;
    }
  } catch {
    // Fall through to discard the unreadable entry.
  }

  storage.removeItem(key);

  if (!notices.includes(CORRUPT_TRIP_NOTICE)) {
    notices.push(CORRUPT_TRIP_NOTICE);
  }

  return null;
}

function ensureRecording(trip) {
  if (!trip || trip.status !== "recording") {
    throw new Error("Start a Trip before recording samples.");
  }
}

function clone(value) {
  return structuredClone(value);
}
