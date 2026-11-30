const DEFAULT_SCHEMA_VERSION = "1";
const DEFAULT_BATCH_SIZE = 25;
const STORAGE_PROBE_KEY = "backseat-inspector.storage-probe";

export const STORAGE_UNAVAILABLE_NOTICE =
  "This browser is not letting Backseat Inspector save data, so Trips are kept in memory only and will not survive a page reload.";
export const CORRUPT_TRIP_NOTICE =
  "A stored Trip could not be read and was discarded.";

export function createTripRecorder({
  store,
  now = () => new Date().toISOString(),
  createTripId = () => crypto.randomUUID(),
  deviceId,
  schemaVersion = DEFAULT_SCHEMA_VERSION,
  batchSize = DEFAULT_BATCH_SIZE,
  initialTrip = null,
} = {}) {
  let activeTrip = initialTrip ? clone(initialTrip) : null;
  let pendingSamples = 0;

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
          motion: [],
          gps: [],
        },
        confidenceMarkers: [],
      };
      pendingSamples = 0;
      await persistActiveTrip(store, activeTrip);
      return clone(activeTrip);
    },
    async recordMotionSample(sample) {
      ensureRecording(activeTrip);
      activeTrip.streams.motion.push(clone(sample));
      pendingSamples += 1;
      await flushBatchIfReady();
      return clone(sample);
    },
    async recordGpsSample(sample) {
      ensureRecording(activeTrip);
      activeTrip.streams.gps.push(clone(sample));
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

  async function flushBatchIfReady() {
    if (pendingSamples >= batchSize) {
      await persistActiveTrip(store, activeTrip);
      pendingSamples = 0;
    }
  }
}

export async function recoverInterruptedTrip({ store, now = () => new Date().toISOString() } = {}) {
  const interruptedTrip = await store?.loadActiveTrip?.();
  const notices = store?.consumeNotices?.() ?? [];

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

  return {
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
