import {
  countEventMotionDetailSamples,
  createTripComfortEventDetector,
  enrichComfortEventSpeedContext,
  findNearestSpeedMetersPerSecond,
} from "./comfort-events.js";
import { createMotionSummary, observeMotionSample } from "./motion-summary.js";
import { createRecordingGapMarker, findLastRecordedTimeMs, RECORDING_GAP_MARKER } from "./recording-gap.js";
import {
  createEventDetailReducedMarker,
  createStoragePersistenceFailedMarker,
  enforceTripStorageBudget,
  isTripSizeTight,
  measureTripSize,
} from "./trip-storage-budget.js";
import { createVehicleFrameEstimatedMarker, isEstimatedVehicleFrame } from "./vehicle-frame.js";

// Schema "2" is the compact Trip contract from ADR 0004: full GPS samples,
// captured motion summaries, stored Comfort Events, and Confidence Markers.
// Ordinary motion readings are not stored.
export const TRIP_SCHEMA_VERSION = "2";
// While recording, the motion summary is checkpointed on this slow interval
// so interrupted-Trip recovery has a recent summary. No-event motion readings
// never write by themselves.
export const DEFAULT_SUMMARY_CHECKPOINT_INTERVAL_MS = 10_000;
// GPS-triggered writes are coalesced: the first GPS sample after the cooldown
// writes right away, later ones inside it share one trailing write.
export const DEFAULT_GPS_PERSIST_INTERVAL_MS = 5_000;
const STORAGE_PROBE_KEY = "backseat-inspector.storage-probe";

export const STORAGE_UNAVAILABLE_NOTICE =
  "This browser is not letting Backseat Inspector save data, so Trips are kept in memory only and will not survive a page reload.";
export const CORRUPT_TRIP_NOTICE =
  "A stored Trip could not be read and was discarded.";
export const STALE_SCHEMA_TRIP_NOTICE =
  "An interrupted Trip saved by an older version of Backseat Inspector was discarded because Trips are now stored in a compact format, so it cannot be recovered.";

// Lint allow-list: ESLint's complexity counts each defaulted option below, so
// this factory's injectable dependencies (not branching) put it over 15.
// eslint-disable-next-line complexity -- TODO(#49): revisit if the body grows branches
export function createTripRecorder({
  store,
  now = () => new Date().toISOString(),
  createTripId = () => crypto.randomUUID(),
  deviceId,
  schemaVersion = TRIP_SCHEMA_VERSION,
  initialTrip = null,
  summaryCheckpointIntervalMs = DEFAULT_SUMMARY_CHECKPOINT_INTERVAL_MS,
  setInterval: startInterval = (callback, ms) => globalThis.setInterval(callback, ms),
  clearInterval: stopInterval = (handle) => globalThis.clearInterval(handle),
  gpsPersistIntervalMs = DEFAULT_GPS_PERSIST_INTERVAL_MS,
  setTimeout: startTimeout = (callback, ms) => globalThis.setTimeout(callback, ms),
  clearTimeout: stopTimeout = (handle) => globalThis.clearTimeout(handle),
  // Millisecond clock for Confidence Marker times (kept apart from `now` so
  // marker bookkeeping never shifts Trip timestamps).
  nowMs = () => Date.now(),
} = {}) {
  let activeTrip = initialTrip ? normalizeCompactTrip(clone(initialTrip)) : null;
  // True when the in-memory Trip has changes (only motion summary updates)
  // that have not been written yet.
  let hasUnsavedChanges = false;
  // Outcome of the latest write: null before any, "saved", or "failed" (the
  // store threw, or the Trip was over budget with no Event Motion Detail left
  // to reduce). See currentStorageStatus().
  let lastWriteOutcome = initialTrip ? "saved" : null;
  let tripSizeChars = activeTrip ? measureTripSize(activeTrip) : 0;
  // While finishing, repeat finish calls share this promise (no double finish).
  let finishing = null;
  let checkpointTimer = null;
  // In-flight checkpoint() write, shared by overlapping checkpoint calls.
  let checkpointing = null;
  // GPS write cooldown: while it runs, GPS samples set gpsWritePending and
  // one trailing write happens when it ends.
  let gpsCooldownTimer = null;
  let gpsWritePending = false;
  // Detector state is not persisted: after recovery it starts fresh and only
  // finalized Comfort Events (and the next event sequence) carry over.
  let detector = createDetector();

  if (activeTrip?.status === "recording") {
    startSummaryCheckpoints();
  }

  return {
    // `calibration` is the stopped-phone calibration kept on the Trip (see
    // createTripCalibration); `confidenceMarkers` (e.g. calibration warnings)
    // apply to the whole Trip from its start.
    async startTrip({ mountingMode, calibration = null, confidenceMarkers = [] } = {}) {
      activeTrip = {
        schemaVersion,
        tripId: createTripId(),
        deviceId,
        mountingMode,
        calibration: calibration ? clone(calibration) : null,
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
      const startedAtMs = nowMs();

      for (const marker of confidenceMarkers) {
        addConfidenceMarker(activeTrip, { startedAtMs, ...clone(marker) });
      }

      detector = createDetector();
      await persist();
      startSummaryCheckpoints();
      return clone(activeTrip);
    },
    // Motion readings are summarized and fed to streaming Comfort Event
    // detection, then dropped. Only Event Motion Detail on finalized Comfort
    // Events is stored, and a finalized event is persisted right away (with
    // the motion summary). A no-event reading never writes; its summary
    // update waits for the next write or summary checkpoint.
    async recordMotionSample(sample) {
      ensureRecording(activeTrip);
      observeMotionSample(activeTrip.motionSummary, sample);
      const finalized = detector.push(sample);

      if (finalized.length > 0) {
        storeFinalizedComfortEvents(activeTrip, finalized);
        await persist();
      } else {
        hasUnsavedChanges = true;
      }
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

      // GPS is a preserved Trip fact, so it is written promptly for
      // interrupted-Trip recovery, but at most once per gpsPersistIntervalMs
      // so a growing Trip is not re-serialized on every fix.
      if (gpsCooldownTimer === null) {
        await persist();
        startGpsCooldown();
      } else {
        hasUnsavedChanges = true;
        gpsWritePending = true;
      }

      return clone(sample);
    },
    async recordConfidenceMarker(marker) {
      ensureRecording(activeTrip);
      if (!addConfidenceMarker(activeTrip, clone(marker))) {
        return null;
      }

      await persist();
      return clone(marker);
    },
    async flush() {
      ensureRecording(activeTrip);
      await persist();
      return clone(activeTrip);
    },
    // Writes the Trip only if it has unsaved changes (the motion summary).
    // Runs on the summary checkpoint interval and when the page is hidden or
    // unloaded. Returns whether a write happened. A checkpoint requested while
    // one is still writing (e.g. `visibilitychange` then `pagehide` back to
    // back) shares that write instead of writing again.
    checkpoint() {
      if (checkpointing) {
        return checkpointing.then(() => false);
      }

      if (activeTrip?.status !== "recording" || !hasUnsavedChanges) {
        return Promise.resolve(false);
      }

      checkpointing = persist()
        .then(() => true)
        .finally(() => {
          checkpointing = null;
        });
      return checkpointing;
    },
    // Finishing order (the caller stops browser capture first):
    // 1. stop background writes; 2. set one stable `finishedAt`; 3. force-
    // finalize pending Comfort Events (their Event Motion Detail notes an
    // incomplete post window); 4. trim to the storage budget; 5. attempt the
    // final save. Steps 1-3 run synchronously, so no reading can slip in
    // between. A failed final save never rejects: it adds a
    // `storage-persistence-failed` Confidence Marker and resolves with the
    // in-memory Trip so the Comfort Report can still be shown. Calls made
    // while finishing share the same result.
    finishTrip() {
      if (finishing) {
        return finishing;
      }

      try {
        ensureRecording(activeTrip);
      } catch (error) {
        return Promise.reject(error);
      }

      const trip = activeTrip;

      stopTimers();
      trip.timestamps = { ...trip.timestamps, finishedAt: now() };
      storeFinalizedComfortEvents(trip, detector.finish());
      trip.status = "finished";

      finishing = persistFinishedTrip({ store, trip, nowMs }).finally(() => {
        activeTrip = null;
        hasUnsavedChanges = false;
        finishing = null;
      });
      return finishing;
    },
    get isFinishing() {
      return finishing !== null;
    },
    // Stops background writes (summary checkpoints and the trailing GPS
    // write) without finishing the Trip, e.g. when capture is abandoned and
    // the stored Trip is left for interrupted-Trip recovery.
    dispose() {
      stopTimers();
    },
    get hasUnsavedChanges() {
      return hasUnsavedChanges;
    },
    get hasPendingGpsWrite() {
      return gpsWritePending;
    },
    get hasPendingTimers() {
      return checkpointTimer !== null || gpsCooldownTimer !== null;
    },
    // Cheap counters for the recording screen; safe to call on every render
    // tick because it never clones the Trip.
    recordingStatus() {
      if (!activeTrip) {
        return null;
      }

      return {
        status: activeTrip.status,
        motionSamplesObserved: activeTrip.motionSummary?.observedCount ?? 0,
        eventSamplesKept: activeTrip.motionSummary?.retainedEventSampleCount ?? 0,
        comfortEvents: activeTrip.comfortEvents.length,
        gpsSamples: activeTrip.streams.gps.length,
        storage: currentStorageStatus(),
      };
    },
    // Full deep copy of the active Trip. Not for per-reading use.
    snapshot() {
      return activeTrip ? clone(activeTrip) : null;
    },
  };

  // Every write first holds the Trip to the storage budget. A Trip still over
  // budget with no Event Motion Detail left is not written (the stored copy
  // keeps its last good state for recovery); the in-memory Trip keeps
  // everything and gets a `storage-persistence-failed` marker. A store that
  // throws, or silently falls back to memory during this write, gets the same
  // marker (once per Trip); a throw is still rethrown to the caller.
  async function persist() {
    const trip = activeTrip;
    const budget = holdTripToBudget(trip, nowMs);

    tripSizeChars = budget.sizeChars;

    if (!budget.withinBudget) {
      lastWriteOutcome = "failed";
      hasUnsavedChanges = true;
      addConfidenceMarker(trip, createStoragePersistenceFailedMarker({ startedAtMs: nowMs(), overBudget: true }));
      stopGpsCooldown();
      return;
    }

    const wasPersistent = store?.persistent !== false;

    try {
      await persistActiveTrip(store, trip, budget.json);
    } catch (error) {
      lastWriteOutcome = "failed";
      hasUnsavedChanges = true;
      addConfidenceMarker(trip, createStoragePersistenceFailedMarker({ startedAtMs: nowMs() }));
      throw error;
    }

    lastWriteOutcome = "saved";
    hasUnsavedChanges = false;

    if (wasPersistent && store?.persistent === false) {
      // The write landed in the memory fallback: it will not survive a reload.
      // The marker is written to that fallback with the next write.
      hasUnsavedChanges = addConfidenceMarker(
        trip,
        createStoragePersistenceFailedMarker({ startedAtMs: nowMs() }),
      );
    }

    // Any write includes the GPS samples a trailing write was waiting for.
    stopGpsCooldown();
  }

  // Storage status shown while recording: "saved" after a successful write,
  // "tight" once the Trip passes about 1.5 MB, "memory-only" when the store
  // has fallen back to memory (it will not survive a reload), and "failed"
  // when the latest write threw or the Trip could not be held to budget.
  function currentStorageStatus() {
    if (lastWriteOutcome === null) {
      return null;
    }

    if (lastWriteOutcome === "failed") {
      return "failed";
    }

    if (store?.persistent === false) {
      return "memory-only";
    }

    return isTripSizeTight(tripSizeChars) ? "tight" : "saved";
  }

  function startGpsCooldown() {
    stopGpsCooldown();

    if (!(gpsPersistIntervalMs > 0)) {
      return;
    }

    gpsCooldownTimer = startTimeout(() => {
      gpsCooldownTimer = null;

      if (!gpsWritePending || activeTrip?.status !== "recording") {
        gpsWritePending = false;
        return;
      }

      // The trailing write restarts the cooldown, so GPS causes at most one
      // write per interval. The storage status reflects a failed write.
      persist()
        .then(startGpsCooldown)
        .catch(() => {});
    }, gpsPersistIntervalMs);
    gpsCooldownTimer?.unref?.();
    gpsCooldownTimer ??= null;
  }

  function stopGpsCooldown() {
    if (gpsCooldownTimer !== null) {
      stopTimeout(gpsCooldownTimer);
    }

    gpsCooldownTimer = null;
    gpsWritePending = false;
  }

  function stopTimers() {
    stopSummaryCheckpoints();
    stopGpsCooldown();
  }

  function startSummaryCheckpoints() {
    stopSummaryCheckpoints();

    if (!(summaryCheckpointIntervalMs > 0)) {
      return;
    }

    checkpointTimer = startInterval(() => {
      if (activeTrip?.status !== "recording" || !hasUnsavedChanges) {
        return;
      }

      // The storage status already reflects a failed write.
      persist().catch(() => {});
    }, summaryCheckpointIntervalMs);
    // Never keep a non-browser runtime (such as the test runner) alive.
    checkpointTimer?.unref?.();
  }

  function stopSummaryCheckpoints() {
    if (checkpointTimer !== null && checkpointTimer !== undefined) {
      stopInterval(checkpointTimer);
    }

    checkpointTimer = null;
  }

  // The detector turns readings into vehicle axes from the Trip's
  // calibration gravity and mounting mode. Without usable calibration it
  // estimates them from the first readings, and the Trip gets a
  // `vehicle-frame-estimated` Confidence Marker (written with the next save).
  function createDetector() {
    const trip = activeTrip;

    return createTripComfortEventDetector({
      calibration: trip?.calibration ?? null,
      mountingMode: trip?.mountingMode ?? null,
      findSpeedMetersPerSecond: findTripSpeed,
      onVehicleFrame(frameInfo) {
        if (
          trip &&
          isEstimatedVehicleFrame(frameInfo) &&
          addConfidenceMarker(
            trip,
            createVehicleFrameEstimatedMarker({
              source: frameInfo.source,
              usedFallbackForward: frameInfo.usedFallbackForward,
              startedAtMs: nowMs(),
            }),
          )
        ) {
          hasUnsavedChanges = true;
        }
      },
    });
  }

  function findTripSpeed(timestamp) {
    return findNearestSpeedMetersPerSecond(activeTrip?.streams?.gps ?? [], timestamp);
  }
}

export async function recoverInterruptedTrip({ store, now = () => new Date().toISOString() } = {}) {
  await store?.discardStaleSchemaTrips?.();
  const loadedTrip = await store?.loadActiveTrip?.();
  const notices = store?.consumeNotices?.() ?? [];
  const interruptedTrip = await discardOlderSchemaTrip(store, loadedTrip, notices);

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
    // Continuing records a `recording-gap` Confidence Marker from the last
    // known recorded time to now (epoch ms) and writes it right away, so a
    // second interruption keeps it. A failed write does not stop continuing:
    // the marker stays in memory and the storage status shows the failure.
    async continueTrip(recorderOptions = {}) {
      const recorder = createTripRecorder({
        ...recorderOptions,
        store,
        now,
        deviceId: interruptedTrip.deviceId,
        schemaVersion: interruptedTrip.schemaVersion,
        initialTrip: interruptedTrip,
      });
      const resumedAtMs = (recorderOptions.nowMs ?? (() => Date.now()))();

      await recorder
        .recordConfidenceMarker(
          createRecordingGapMarker({
            startedAtMs: findLastRecordedTimeMs(interruptedTrip),
            endedAtMs: resumedAtMs,
          }),
        )
        .catch(() => {});
      return recorder;
    },
    async finishTrip() {
      const trip = clone(interruptedTrip);

      trip.status = "finished";
      trip.timestamps = { ...trip.timestamps, finishedAt: now() };
      return persistFinishedTrip({ store, trip });
    },
    async discardTrip() {
      await store.clearActiveTrip();
      await store.deleteTrip?.(interruptedTrip.tripId);
    },
  };
}

// Stores without startup cleanup still must not resume an older-schema Trip:
// such a Trip is deleted (with a notice when it was still recording) and
// null is returned in its place.
async function discardOlderSchemaTrip(store, trip, notices) {
  if (!trip || trip.schemaVersion === TRIP_SCHEMA_VERSION) {
    return trip;
  }

  await store.clearActiveTrip?.();
  await store.deleteTrip?.(trip.tripId);

  if (trip.status === "recording" && !notices.includes(STALE_SCHEMA_TRIP_NOTICE)) {
    notices.push(STALE_SCHEMA_TRIP_NOTICE);
  }

  return null;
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
    async listTrips() {
      return summarizeFinishedTrips(trips.values(), activeTrip?.tripId);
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
    // False once storage has fallen back to memory for this page load.
    get persistent() {
      return storage.persistent !== false;
    },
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
    // Pre-serialized variants: the recorder already has the Trip JSON from
    // its storage-budget check, so it is not serialized twice per write.
    async saveActiveTripJson(json) {
      storage.setItem(activeTripKey(keyPrefix), json);
    },
    async saveTripJson(tripId, json) {
      storage.setItem(tripKey(keyPrefix, tripId), json);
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
    // Lightweight summaries of the stored finished Trips, newest first. Each
    // entry is parsed, summarized and dropped one at a time, so full Trips are
    // not held in memory together. Unreadable or older-schema entries are
    // skipped silently (opening one goes through loadTrip(), which discards
    // it with a notice). The active Trip, and any finished copy of it, is
    // left out so it cannot be opened or deleted from the list.
    async listTrips() {
      const finishedPrefix = tripKey(keyPrefix, "");
      const activeTripId = parseJsonOrNull(storage.getItem(activeTripKey(keyPrefix)))?.tripId;
      const summaries = [];

      for (const key of storage.keys?.() ?? []) {
        if (!key?.startsWith(finishedPrefix)) {
          continue;
        }

        const summary = summarizeFinishedTrip(parseJsonOrNull(storage.getItem(key)));

        if (summary && summary.tripId === key.slice(finishedPrefix.length) && summary.tripId !== activeTripId) {
          summaries.push(summary);
        }
      }

      return sortNewestFirst(summaries);
    },
  };
}

// The fields the start screen lists for one finished schema "2" Trip, or null
// when the value is not one.
export function summarizeFinishedTrip(trip) {
  if (
    !trip ||
    trip.schemaVersion !== TRIP_SCHEMA_VERSION ||
    trip.status !== "finished" ||
    typeof trip.tripId !== "string" ||
    trip.tripId === ""
  ) {
    return null;
  }

  const startedAt = typeof trip.timestamps?.startedAt === "string" ? trip.timestamps.startedAt : null;
  const finishedAt = typeof trip.timestamps?.finishedAt === "string" ? trip.timestamps.finishedAt : null;
  const startedAtMs = Date.parse(startedAt);
  const finishedAtMs = Date.parse(finishedAt);

  return {
    tripId: trip.tripId,
    startedAt,
    finishedAt,
    durationSeconds:
      Number.isFinite(startedAtMs) && Number.isFinite(finishedAtMs)
        ? Math.max(0, Math.round((finishedAtMs - startedAtMs) / 1000))
        : 0,
    comfortEventCount: Array.isArray(trip.comfortEvents) ? trip.comfortEvents.length : 0,
    hasTripReview: Boolean(trip.tripReview),
  };
}

function summarizeFinishedTrips(trips, excludedTripId) {
  const summaries = [];

  for (const trip of trips) {
    const summary = summarizeFinishedTrip(trip);

    if (summary && summary.tripId !== excludedTripId) {
      summaries.push(summary);
    }
  }

  return sortNewestFirst(summaries);
}

function sortNewestFirst(summaries) {
  const sortTime = (summary) => {
    const ms = Date.parse(summary.startedAt ?? summary.finishedAt);
    return Number.isFinite(ms) ? ms : -Infinity;
  };

  return summaries.sort(
    (a, b) => sortTime(b) - sortTime(a) || (a.tripId < b.tripId ? -1 : a.tripId > b.tripId ? 1 : 0),
  );
}

// Attaches a Trip Review to a finished Trip and attempts to save it.
//
// Pass the finished Trip the Comfort Report was built from as `trip` (the app
// does): it may exist only in memory when the final save failed, so the review
// is attached to it, held to the storage budget, and saved best-effort. A
// failed save never rejects; the returned Trip carries the review and a
// `storage-persistence-failed` marker. Passing only `tripId` loads the
// finished Trip from the store instead.
export async function saveTripReview({ store, trip: givenTrip = null, tripId = givenTrip?.tripId, review } = {}) {
  assertTripReviewSaveable({ store, givenTrip, tripId, review });

  const trip = givenTrip ? clone(givenTrip) : await store.loadTrip(tripId);

  if (!trip || trip.status !== "finished") {
    throw new Error("Trip Review can only be saved for a finished Trip.");
  }

  trip.tripReview = clone(review);
  return persistFinishedTrip({ store, trip, clearActiveOnlyIfSameTrip: true });
}

function assertTripReviewSaveable({ store, givenTrip, tripId, review }) {
  if (!store?.saveTrip || (!givenTrip && !store?.loadTrip)) {
    throw new Error("Trip Review persistence requires a store with loadTrip() and saveTrip().");
  }

  if (!tripId || review?.tripId !== tripId || (givenTrip && givenTrip.tripId !== tripId)) {
    throw new Error("Trip Review must belong to the same Trip before it can be saved.");
  }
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

// `json` is the Trip's JSON from the budget check; stores that accept a
// pre-serialized Trip get it, others (such as the memory store) get the Trip.
async function persistActiveTrip(store, trip, json) {
  if (typeof store?.saveActiveTripJson === "function") {
    await store.saveActiveTripJson(json);
    return;
  }

  if (!store?.saveActiveTrip) {
    throw new Error("Trip recorder requires a store with saveActiveTrip().");
  }

  await store.saveActiveTrip(trip);
}

async function persistTrip(store, trip, json) {
  if (typeof store?.saveTripJson === "function") {
    await store.saveTripJson(trip.tripId, json);
    return;
  }

  await store.saveTrip(trip);
}

// Final persistence for a finished Trip (mutated in place, then returned as a
// copy). It never rejects because of storage: the in-memory Trip is the best
// available Comfort Report source, so a failure only adds a
// `storage-persistence-failed` Confidence Marker. When the finished Trip could
// not be saved, the stored active Trip is left in place so its last good copy
// can still be recovered after a reload.
//
// With `clearActiveOnlyIfSameTrip` (Trip Review saves), the stored active Trip
// is cleared only if it is this Trip's leftover copy.
async function persistFinishedTrip({
  store,
  trip,
  nowMs = () => Date.now(),
  clearActiveOnlyIfSameTrip = false,
}) {
  const budget = holdTripToBudget(trip, nowMs);

  if (!budget.withinBudget) {
    addConfidenceMarker(trip, createStoragePersistenceFailedMarker({ startedAtMs: nowMs(), overBudget: true }));
    return clone(trip);
  }

  const wasPersistent = store?.persistent !== false;

  try {
    await persistTrip(store, trip, budget.json);
  } catch {
    addConfidenceMarker(trip, createStoragePersistenceFailedMarker({ startedAtMs: nowMs() }));
    return clone(trip);
  }

  if (
    wasPersistent &&
    store?.persistent === false &&
    addConfidenceMarker(trip, createStoragePersistenceFailedMarker({ startedAtMs: nowMs() }))
  ) {
    // Keep the memory copy (used by Trip Review saves) in step with the marker.
    await Promise.resolve()
      .then(() => store.saveTrip(trip))
      .catch(() => {});
  }

  await clearFinishedActiveTrip(store, trip, clearActiveOnlyIfSameTrip);
  return clone(trip);
}

async function clearFinishedActiveTrip(store, trip, clearActiveOnlyIfSameTrip) {
  try {
    if (!clearActiveOnlyIfSameTrip || (await store.loadActiveTrip?.())?.tripId === trip.tripId) {
      await store.clearActiveTrip?.();
    }
  } catch {
    // The finished Trip is saved; a leftover active copy only means recovery
    // may offer it again, where it can be discarded.
  }
}

// Trims Event Motion Detail to the active Trip budget and, when it did, adds
// one `event-detail-reduced` marker (re-checking the budget with it included).
// The returned `json` is the Trip's JSON to write: in the usual case (no
// reduction) it is the one serialization made for the size check.
function holdTripToBudget(trip, nowMs) {
  let budget = enforceTripStorageBudget(trip);

  if (
    budget.reducedEventIds.length > 0 &&
    addConfidenceMarker(trip, createEventDetailReducedMarker({ startedAtMs: nowMs() }))
  ) {
    budget = enforceTripStorageBudget(trip);
  }

  // Only after a reduction (rare) is the trimmed Trip serialized again.
  return budget.json === null ? { ...budget, json: JSON.stringify(trip) } : budget;
}

// Adds a Confidence Marker unless the Trip already has the same one: one per
// type, except `recording-gap`, where each interruption is its own marker
// (one per gap start). Returns whether it was added.
function addConfidenceMarker(trip, marker) {
  trip.confidenceMarkers ??= [];

  if (trip.confidenceMarkers.some((existing) => isSameConfidenceMarker(existing, marker))) {
    return false;
  }

  trip.confidenceMarkers.push(marker);
  return true;
}

function isSameConfidenceMarker(existing, marker) {
  if (existing.type !== marker.type) {
    return false;
  }

  return marker.type !== RECORDING_GAP_MARKER || existing.startedAtMs === marker.startedAtMs;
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
  trip.calibration ??= null;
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
