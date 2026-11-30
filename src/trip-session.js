import { formatActionError } from "./app-shell.js";
import { calibrateStoppedPhone, createTripCalibration } from "./calibration.js";
import {
  CALIBRATION_DURATION_MS,
  collectCalibrationSamples as collectDefaultCalibrationSamples,
} from "./calibration-capture.js";
import { createComfortSignal as createDefaultComfortSignal } from "./comfort-signal.js";
import { describeMotionBlock } from "./permissions.js";
import { createRenderScheduler } from "./render-scheduler.js";
import { createEpochClock } from "./sensor-normalization.js";
import { createSettingsStore } from "./settings.js";
import { createTripFinisher } from "./trip-finish.js";
import {
  createTripRecorder,
  recoverInterruptedTrip,
  saveTripReview as saveDefaultTripReview,
  TRIP_SCHEMA_VERSION,
} from "./trip-recorder.js";

const NO_RECOVERY = Object.freeze({ hasInterruptedTrip: false, trip: null, actions: [], notices: [] });
export const COMFORT_SIGNAL_DECAY_INTERVAL_MS = 250;

/**
 * Owns the Trip lifecycle: starting or continuing a Trip (permission request,
 * recorder, capture, Comfort Signal, wake lock), finishing it, resolving an
 * interrupted Trip, and saving its Trip Review. Browser services are injected,
 * so the orchestration runs without a DOM.
 *
 * Rendering stays with the caller:
 * - `requestFullRender()` is called after a command changed what the screen
 *   shows;
 * - `renderLive()` patches the recording screen in place; live updates
 *   (motion, GPS, Comfort Signal decay, wake lock) reach it through a render
 *   scheduler, at most once per 250 ms. A full render should call
 *   `cancelLiveRender()`, since it supersedes any pending live render.
 *
 * `start()` and `continueInterrupted()` call `permissionFlow.requestFromUserAction()`
 * synchronously, before any await, so the request stays inside the user
 * gesture that called the command.
 *
 * Starting a Trip calibrates first: `state.calibration` is
 * `{ status: "calibrating" }` while `collectCalibrationSamples` gathers
 * stopped-phone readings for `calibrationDurationMs`. A high-confidence
 * calibration starts recording right away; otherwise `state.calibration` is
 * `{ status: "needs-decision", result }` and the user chooses
 * `calibrateAgain()` or `startAnyway()` (the Trip then carries the
 * calibration's Confidence Markers). Continuing an interrupted Trip keeps its
 * stored calibration and does not calibrate again.
 *
 * The live Comfort Signal is a per-device setting (`settings`, off by
 * default; ADR 0006). When it is off, recording creates no Comfort Signal,
 * runs no decay timer, and passes no signal to capture: nothing else reads
 * it (Comfort Events are detected by the recorder), so there is no reason to
 * observe samples for it. The setting applies when recording begins.
 */
// Lint allow-list: ESLint's complexity counts each defaulted option below, so
// this factory's injectable dependencies (not branching) put it over 15.
// eslint-disable-next-line complexity -- TODO(#49): revisit if the body grows branches
export function createTripSession({
  permissionFlow,
  store,
  deviceId,
  navigate = () => {},
  requestFullRender = () => {},
  renderLive = () => {},
  createRecorder = (options) => createTripRecorder(options),
  recoverTrip = (options) => recoverInterruptedTrip(options),
  saveReview = (options) => saveDefaultTripReview(options),
  createCapture,
  createWakeLock,
  createComfortSignal = () => createDefaultComfortSignal(),
  collectCalibrationSamples = (options) => collectDefaultCalibrationSamples(options),
  calibrationDurationMs = CALIBRATION_DURATION_MS,
  clock = createEpochClock(),
  timers = globalThis,
  renderScheduler: schedulerOptions = {},
  formatError = formatActionError,
  settings = createSettingsStore(),
  onError = (error) => console.error(error),
} = {}) {
  let recorder = null;
  let activeTrip = null;
  let error = null;
  let notices = [];
  let recovery = NO_RECOVERY;
  let capture = null;
  let comfortSignal = null;
  let comfortSignalTimer = null;
  let wakeLock = null;
  // null, { status: "calibrating", mountingMode }, or
  // { status: "needs-decision", mountingMode, result }.
  let calibration = null;
  // Bumped by each calibration run and by anything that supersedes it, so a
  // stale calibration result is ignored.
  let calibrationRun = 0;
  // Summaries of stored finished Trips for the start screen (see
  // store.listTrips()); refreshed after commands that change them.
  let storedTrips = [];
  let showComfortSignal = settings.load().showComfortSignal;

  const liveRenderScheduler = createRenderScheduler({ ...schedulerOptions, render: () => renderLive() });
  // Finish order lives in createTripFinisher: stop capture, finish in the
  // recorder (finalize, trim, final save), then release the wake lock.
  const tripFinisher = createTripFinisher({
    stopCapture() {
      capture?.stop();
      capture = null;
      liveRenderScheduler.cancel();
      stopComfortSignalDecay();
    },
    finishTrip: () => recorder?.finishTrip() ?? null,
    releaseWakeLock,
    onError,
  });

  return {
    /** Plain state for rendering. */
    get state() {
      return {
        recovery,
        activeTrip,
        recordingStatus: recorder?.recordingStatus() ?? null,
        comfortSignal: comfortSignal?.snapshot(),
        showComfortSignal,
        wakeLock: wakeLock?.snapshot(),
        calibration,
        storedTrips,
        error,
        notices,
      };
    },
    /** The recording Trip's recorder, for page lifecycle checkpoints. */
    get recorder() {
      return recorder;
    },
    get isFinishing() {
      return tripFinisher.isFinishing;
    },
    /** Loads interrupted-Trip recovery; a failure becomes the error message. */
    async initialize() {
      try {
        await refreshTripRecovery();
      } catch (caught) {
        reportActionError(caught);
      }

      await refreshStoredTrips();
    },
    reportActionError,
    dismissNotices() {
      error = null;
      notices = [];
      requestFullRender();
    },
    /** Turns the live Comfort Signal on or off for future recordings on this device. */
    setShowComfortSignal(enabled) {
      showComfortSignal = settings.save({ showComfortSignal: enabled === true }).showComfortSignal;
      requestFullRender();
    },
    cancelLiveRender() {
      liveRenderScheduler.cancel();
    },
    start({ mountingMode } = {}) {
      // A second tap while calibrating must not start a second calibration.
      if (calibration?.status === "calibrating") {
        return Promise.resolve();
      }

      error = null;
      calibration = null;
      // Synchronous, so the permission request stays inside the user gesture.
      const permissionRequest = permissionFlow.requestFromUserAction();

      return (async () => {
        if (await permissionsBlocked(permissionRequest)) {
          return;
        }

        await calibrateThenStart(mountingMode);
      })();
    },
    /** Re-runs calibration after warnings, with the (possibly changed) mounting mode. */
    calibrateAgain({ mountingMode = calibration?.mountingMode } = {}) {
      if (calibration?.status !== "needs-decision") {
        return Promise.resolve();
      }

      error = null;
      return calibrateThenStart(mountingMode);
    },
    /** Starts recording despite calibration warnings, with lower confidence. */
    startAnyway() {
      if (calibration?.status !== "needs-decision") {
        return Promise.resolve();
      }

      error = null;
      return startCalibratedTrip(calibration.result);
    },
    continueInterrupted() {
      error = null;

      if (!recovery?.hasInterruptedTrip) {
        return Promise.resolve();
      }

      const continuedRecovery = recovery;
      // Continuing keeps the Trip's stored calibration; any calibration in
      // progress for a new Trip is abandoned.
      cancelCalibration();

      // Permissions do not survive a reload; re-request them from this click.
      const permissionRequest = permissionFlow.requestFromUserAction();

      return (async () => {
        if (await permissionsBlocked(permissionRequest)) {
          return;
        }

        await beginRecording(async () => {
          recorder = await continuedRecovery.continueTrip();
        });
      })();
    },
    async finishRecovered() {
      error = null;

      if (!recovery?.hasInterruptedTrip) {
        return;
      }

      activeTrip = await recovery.finishTrip();
      comfortSignal = null;
      stopComfortSignalDecay();
      await releaseWakeLock();
      await refreshTripRecovery();
      await refreshStoredTrips();
      navigate("comfort-report");
      requestFullRender();
    },
    async discardRecovered() {
      error = null;

      if (!recovery?.hasInterruptedTrip) {
        return;
      }

      await recovery.discardTrip();
      activeTrip = null;
      recorder?.dispose();
      recorder = null;
      comfortSignal = null;
      stopComfortSignalDecay();
      await releaseWakeLock();
      await refreshTripRecovery();
      await refreshStoredTrips();
      requestFullRender();
    },
    async finish() {
      // A tap while finishing must not finish (or navigate) twice.
      if (tripFinisher.isFinishing) {
        return;
      }

      // Resolves with the best available Trip even when the final save failed
      // (it then carries a storage-persistence-failed Confidence Marker).
      const finishedTrip = await tripFinisher.finish();

      if (finishedTrip) {
        activeTrip = finishedTrip;
      }

      recorder = null;
      comfortSignal = null;
      // Recovery state is refreshed best-effort: it must not keep the Comfort
      // Report from showing.
      await refreshTripRecovery().catch(onError);
      await refreshStoredTrips();
      navigate("comfort-report");
      requestFullRender();
    },
    /** True when a finished Trip is shown, so it can be reviewed or exported. */
    get hasFinishedTrip() {
      return activeTrip?.status === "finished";
    },
    async saveTripReview(review) {
      if (!activeTrip || activeTrip.status !== "finished") {
        return;
      }

      // Saves from the in-memory finished Trip, so a Trip whose final save
      // failed can still be reviewed; a failed save keeps the review in memory.
      activeTrip = await saveReview({ store, trip: activeTrip, review });
      await refreshStoredTrips();
      requestFullRender();
    },
    /** Re-reads the stored finished Trip summaries (newest first). */
    async listStoredTrips() {
      await refreshStoredTrips({ rethrow: true });
      return storedTrips;
    },
    /**
     * Opens a stored finished Trip's Comfort Report. Ignored while a Trip is
     * recording or calibrating, so the recording Trip is never replaced.
     */
    async openStoredTrip(tripId) {
      if (recorder || calibration?.status === "calibrating" || isActiveTripId(tripId)) {
        return;
      }

      error = null;
      const trip = await store.loadTrip?.(tripId);
      const storeNotices = store.consumeNotices?.() ?? [];

      notices = [...new Set([...notices, ...storeNotices])];

      if (!trip || trip.status !== "finished" || trip.schemaVersion !== TRIP_SCHEMA_VERSION) {
        await refreshStoredTrips();

        if (storeNotices.length === 0) {
          throw new Error("That stored Trip could not be opened.");
        }

        requestFullRender();
        return;
      }

      cancelCalibration();
      activeTrip = trip;
      navigate("comfort-report");
      requestFullRender();
    },
    /**
     * Deletes a stored finished Trip. Deleting the Trip whose Comfort Report
     * is open clears it and returns to the start screen. The recording or
     * interrupted Trip cannot be deleted this way (recovery owns it).
     */
    async deleteStoredTrip(tripId) {
      if (!tripId || isActiveTripId(tripId)) {
        return;
      }

      error = null;
      await store.deleteTrip(tripId);

      if (activeTrip?.tripId === tripId) {
        activeTrip = null;
        navigate("start");
      }

      await refreshStoredTrips();
      requestFullRender();
    },
  };

  // The recording Trip or the interrupted Trip offered for recovery.
  function isActiveTripId(tripId) {
    return (
      (recovery?.hasInterruptedTrip && recovery.trip?.tripId === tripId) ||
      (recorder !== null && recorder.snapshot?.()?.tripId === tripId)
    );
  }

  // Best effort unless `rethrow`: a listing failure must not block the
  // command that changed the stored Trips.
  async function refreshStoredTrips({ rethrow = false } = {}) {
    try {
      storedTrips = (await store.listTrips?.()) ?? [];
    } catch (caught) {
      onError(caught);

      if (rethrow) {
        throw caught;
      }
    }
  }

  function reportActionError(caught) {
    onError(caught);
    error = formatError(caught);
  }

  // `permissionRequest` was started synchronously by the command. Returns
  // true (with `error` explaining why) when motion is blocked.
  async function permissionsBlocked(permissionRequest) {
    const permissions = await permissionRequest;
    error = describeMotionBlock(permissions);
    return Boolean(error);
  }

  // Collects stopped-phone readings, then starts recording when calibration
  // has high confidence, or waits for the user's choice when it has warnings.
  async function calibrateThenStart(mountingMode) {
    const run = ++calibrationRun;

    calibration = { status: "calibrating", mountingMode };
    requestFullRender();

    let samples;

    try {
      samples = await collectCalibrationSamples({ clock, durationMs: calibrationDurationMs, timers });
    } catch (caught) {
      if (run === calibrationRun) {
        calibration = null;
      }

      throw caught;
    }

    if (run !== calibrationRun) {
      return;
    }

    const result = calibrateStoppedPhone({ mountingMode, samples });

    if (result.canStartHighConfidence) {
      await startCalibratedTrip(result);
      return;
    }

    calibration = { status: "needs-decision", mountingMode, result };
    requestFullRender();
  }

  function startCalibratedTrip(result) {
    cancelCalibration();
    return beginRecording(async () => {
      recorder = createRecorder({ store, deviceId });
      await recorder.startTrip({
        mountingMode: result.mountingMode,
        calibration: createTripCalibration(result),
        confidenceMarkers: result.confidenceMarkers,
      });
      await refreshTripRecovery();
    });
  }

  function cancelCalibration() {
    calibrationRun += 1;
    calibration = null;
  }

  // Start and continue share this path once permissions are granted.
  // `openRecorder` sets `recorder` (before its first await where it can, so a
  // failure disposes it).
  async function beginRecording(openRecorder) {
    await withCaptureCleanup(async () => {
      await openRecorder();
      // While recording, the screen reads recorder.recordingStatus(); the
      // full Trip is only copied out when the Trip finishes.
      activeTrip = null;
      comfortSignal = showComfortSignal ? createComfortSignal() : null;
      startComfortSignalDecay();
      capture = createCapture({
        recorder,
        clock,
        onSample: requestLiveRender,
        signal: comfortSignal,
      });
      capture.start();
      await acquireWakeLock();
      navigate("recording");
    });
    requestFullRender();
  }

  // If starting or continuing capture fails part-way, stop whatever began and
  // leave the stored Trip to the interrupted-Trip recovery on the start screen.
  async function withCaptureCleanup(begin) {
    try {
      await begin();
    } catch (caught) {
      capture?.stop();
      capture = null;
      liveRenderScheduler.cancel();
      recorder?.dispose();
      recorder = null;
      activeTrip = null;
      comfortSignal = null;
      stopComfortSignalDecay();
      await releaseWakeLock().catch(() => {});
      await refreshTripRecovery().catch(() => {});
      navigate("start");
      throw caught;
    }
  }

  async function refreshTripRecovery() {
    recovery = await recoverTrip({ store });
    notices = [...new Set([...notices, ...(recovery.notices ?? [])])];
  }

  async function acquireWakeLock() {
    await releaseWakeLock();
    wakeLock = createWakeLock({ onChange: requestLiveRender });
    wakeLock.bindVisibilityRecovery();
    await wakeLock.request();
  }

  async function releaseWakeLock() {
    const released = wakeLock;
    wakeLock = null;
    await released?.release();
  }

  function requestLiveRender() {
    liveRenderScheduler.request();
  }

  function startComfortSignalDecay() {
    stopComfortSignalDecay();

    if (!comfortSignal) {
      return;
    }

    comfortSignalTimer = timers.setInterval?.(() => {
      comfortSignal?.tick(clock.now());
      requestLiveRender();
    }, COMFORT_SIGNAL_DECAY_INTERVAL_MS);
  }

  function stopComfortSignalDecay() {
    if (comfortSignalTimer !== null) {
      timers.clearInterval?.(comfortSignalTimer);
      comfortSignalTimer = null;
    }
  }
}
