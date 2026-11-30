import { formatActionError } from "./app-shell.js";
import { createComfortSignal as createDefaultComfortSignal } from "./comfort-signal.js";
import { describeMotionBlock } from "./permissions.js";
import { createRenderScheduler } from "./render-scheduler.js";
import { createEpochClock } from "./sensor-normalization.js";
import { createTripFinisher } from "./trip-finish.js";
import {
  createTripRecorder,
  recoverInterruptedTrip,
  saveTripReview as saveDefaultTripReview,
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
 */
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
  clock = createEpochClock(),
  timers = globalThis,
  renderScheduler: schedulerOptions = {},
  formatError = formatActionError,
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
        wakeLock: wakeLock?.snapshot(),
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
    },
    reportActionError,
    dismissNotices() {
      error = null;
      notices = [];
      requestFullRender();
    },
    cancelLiveRender() {
      liveRenderScheduler.cancel();
    },
    start({ mountingMode } = {}) {
      error = null;
      // Synchronous, so the permission request stays inside the user gesture.
      return beginRecordingAfterPermission(permissionFlow.requestFromUserAction(), async () => {
        recorder = createRecorder({ store, deviceId });
        await recorder.startTrip({ mountingMode });
        await refreshTripRecovery();
      });
    },
    continueInterrupted() {
      error = null;

      if (!recovery?.hasInterruptedTrip) {
        return Promise.resolve();
      }

      const continuedRecovery = recovery;

      // Permissions do not survive a reload; re-request them from this click.
      return beginRecordingAfterPermission(permissionFlow.requestFromUserAction(), async () => {
        recorder = await continuedRecovery.continueTrip();
      });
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
      requestFullRender();
    },
  };

  function reportActionError(caught) {
    onError(caught);
    error = formatError(caught);
  }

  // Start and continue share this path. `permissionRequest` was started
  // synchronously by the command; `openRecorder` sets `recorder` (before its
  // first await where it can, so a failure disposes it).
  async function beginRecordingAfterPermission(permissionRequest, openRecorder) {
    const permissions = await permissionRequest;
    error = describeMotionBlock(permissions);

    if (error) {
      return;
    }

    await withCaptureCleanup(async () => {
      await openRecorder();
      // While recording, the screen reads recorder.recordingStatus(); the
      // full Trip is only copied out when the Trip finishes.
      activeTrip = null;
      comfortSignal = createComfortSignal();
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
