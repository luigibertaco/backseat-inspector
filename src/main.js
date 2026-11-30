import { createAppShell, formatActionError, renderAppShell, renderRecordingLiveView } from "./app-shell.js";
import { createComfortReport } from "./comfort-report.js";
import { createComfortSignal } from "./comfort-signal.js";
import { createBrowserPermissionFlow, describeMotionBlock } from "./permissions.js";
import { createRenderScheduler } from "./render-scheduler.js";
import { createEpochClock } from "./sensor-normalization.js";
import { createBrowserTripCapture } from "./trip-capture.js";
import { createTripDatasetExportJson } from "./trip-export.js";
import { createTripFinisher } from "./trip-finish.js";
import {
  createLocalStorageTripStore,
  createResilientStorage,
  createTripRecorder,
  getOrCreateLocalDeviceId,
  recoverInterruptedTrip,
  saveTripReview,
} from "./trip-recorder.js";
import { createTripReviewFromFormData } from "./trip-review.js";
import { createBrowserWakeLockController } from "./wake-lock.js";

const app = document.querySelector("#app");
const shell = createAppShell();
const permissionFlow = createBrowserPermissionFlow(globalThis);
const storage = createResilientStorage(() => globalThis.localStorage);
const tripStore = createLocalStorageTripStore(storage);
const deviceId = getOrCreateLocalDeviceId(storage);
const epochClock = createEpochClock();
const NO_RECOVERY = { hasInterruptedTrip: false, trip: null, actions: [], notices: [] };
let recorder = null;
let activeTrip = null;
let appError = null;
let appNotices = [];
let tripRecovery = NO_RECOVERY;
let capture = null;
let comfortSignal = null;
let comfortSignalTimer = null;
let wakeLock = null;
// Live recording updates (motion, GPS, Comfort Signal decay, wake lock) go
// through this scheduler: at most one live render per 250 ms, and it patches
// only the recording status and panel class (see renderLive).
const liveRenderScheduler = createRenderScheduler({ render: renderLive });
let lastLiveStatusHtml = null;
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
  onError: (error) => console.error(error),
});

try {
  await refreshTripRecovery();
} catch (error) {
  console.error(error);
  appError = formatActionError(error);
}

if (app) {
  render();

  app.addEventListener("click", (event) => {
    const control = event.target.closest("button");

    if (!control) {
      return;
    }

    // handleClick must run synchronously up to its permission request so the
    // request stays inside the user gesture.
    runUserAction(control, () => handleClick(control));
  });

  app.addEventListener("submit", (event) => {
    const form = event.target.closest("[data-trip-review='form']");

    if (!form) {
      return;
    }

    event.preventDefault();
    runUserAction(form.querySelector("[data-trip-review-action='save']"), () =>
      submitTripReview(form),
    );
  });
}

// Leaving the page is the likeliest interruption, so checkpoint the motion
// summary right away instead of waiting for the next summary interval.
globalThis.document?.addEventListener?.("visibilitychange", () => {
  if (globalThis.document.visibilityState === "hidden") {
    recorder?.checkpoint().catch((error) => console.error(error));
  }
});

async function runUserAction(control, action) {
  try {
    await action();
  } catch (error) {
    console.error(error);
    appError = formatActionError(error);
  } finally {
    if (control) {
      control.disabled = false;
    }

    render();
  }
}

async function handleClick(control) {
  if (control.dataset.action === "dismiss-notices") {
    appError = null;
    appNotices = [];
    render();
    return;
  }

  if (control.dataset.screen) {
    shell.goToScreen(control.dataset.screen);
    render();
    return;
  }

  if (control.dataset.mountingMode) {
    shell.selectMountingMode(control.dataset.mountingMode);
    render();
    return;
  }

  if (control.dataset.tripRecovery) {
    control.disabled = true;
    appError = null;
    await applyTripRecovery(control.dataset.tripRecovery);
    render();
    return;
  }

  if (control.dataset.action === "export-json") {
    control.disabled = true;
    exportActiveTripDataset(globalThis, activeTrip);
    control.disabled = false;
    return;
  }

  if (control.dataset.action === "primary" && shell.currentScreen.id === "start") {
    control.disabled = true;
    appError = null;
    const permissions = await permissionFlow.requestFromUserAction();
    appError = describeMotionBlock(permissions);

    if (appError) {
      return;
    }

    await withCaptureCleanup(startTrip);
    render();
    return;
  }

  if (control.dataset.action === "primary" && shell.currentScreen.id === "recording") {
    control.disabled = true;

    // A tap while finishing must not finish (or navigate) twice.
    if (tripFinisher.isFinishing) {
      return;
    }

    await finishTrip();
    render();
    return;
  }

  if (control.dataset.action === "primary") {
    shell.activatePrimaryAction();
    render();
  }
}

async function refreshTripRecovery() {
  tripRecovery = await recoverInterruptedTrip({ store: tripStore });
  appNotices = [...new Set([...appNotices, ...(tripRecovery.notices ?? [])])];
}

function render() {
  if (app) {
    app.innerHTML = renderAppShell(shell, permissionFlow.snapshot(), appRenderState());
    app.querySelector("[aria-pressed='true']")?.focus();
  }

  // A full render supersedes any pending live render.
  liveRenderScheduler.cancel();
  lastLiveStatusHtml = null;
}

function appRenderState() {
  return {
    recovery: tripRecovery,
    activeTrip,
    recordingStatus: recorder?.recordingStatus() ?? null,
    comfortSignal: comfortSignal?.snapshot(),
    wakeLock: wakeLock?.snapshot(),
    error: appError,
    notices: appNotices,
  };
}

// Patches the recording screen in place instead of replacing app.innerHTML,
// so the Finish button keeps its identity and taps are not lost mid-gesture.
// Does nothing off the recording screen: live updates must not re-render a
// screen while a user action (such as Start) is still running on it.
function renderLive() {
  if (!app || shell.currentScreen.id !== "recording") {
    return;
  }

  const panel = app.querySelector(".app-panel");
  const statusRegion = app.querySelector("[data-region='recording-status']");

  if (!panel || !statusRegion) {
    render();
    return;
  }

  const { panelClass, statusHtml } = renderRecordingLiveView(shell, appRenderState());

  if (panel.className !== panelClass) {
    panel.className = panelClass;
  }

  if (statusHtml !== lastLiveStatusHtml) {
    statusRegion.outerHTML = statusHtml;
    lastLiveStatusHtml = statusHtml;
  }
}

async function startTrip() {
  recorder = createTripRecorder({
    store: tripStore,
    deviceId,
  });
  await recorder.startTrip({
    mountingMode: shell.currentMountingMode.id,
  });
  // While recording, the screen reads recorder.recordingStatus(); the full
  // Trip is only copied out when the Trip finishes.
  activeTrip = null;
  comfortSignal = createComfortSignal();
  startComfortSignalDecay();
  await refreshTripRecovery();
  capture = createBrowserTripCapture({
    browser: globalThis,
    recorder,
    clock: epochClock,
    onSample: requestLiveRender,
    signal: comfortSignal,
  });
  capture.start();
  await acquireWakeLock();
  shell.goToScreen("recording");
}

async function finishTrip() {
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
  await refreshTripRecovery().catch((error) => console.error(error));
  shell.goToScreen("comfort-report");
}

async function acquireWakeLock() {
  await releaseWakeLock();
  wakeLock = createBrowserWakeLockController(globalThis, { onChange: requestLiveRender });
  wakeLock.bindVisibilityRecovery();
  await wakeLock.request();
}

async function releaseWakeLock() {
  const released = wakeLock;
  wakeLock = null;
  await released?.release();
}

async function applyTripRecovery(action) {
  if (!tripRecovery?.hasInterruptedTrip) {
    return;
  }

  if (action === "continue") {
    // Permissions do not survive a reload; re-request them from this click.
    const permissions = await permissionFlow.requestFromUserAction();
    appError = describeMotionBlock(permissions);

    if (appError) {
      return;
    }

    await withCaptureCleanup(continueInterruptedTrip);
    return;
  }

  if (action === "finish") {
    activeTrip = await tripRecovery.finishTrip();
    comfortSignal = null;
    stopComfortSignalDecay();
    await releaseWakeLock();
    await refreshTripRecovery();
    shell.goToScreen("comfort-report");
    return;
  }

  if (action === "discard") {
    await tripRecovery.discardTrip();
    activeTrip = null;
    recorder?.dispose();
    recorder = null;
    comfortSignal = null;
    stopComfortSignalDecay();
    await releaseWakeLock();
    await refreshTripRecovery();
  }
}

async function continueInterruptedTrip() {
  recorder = await tripRecovery.continueTrip();
  activeTrip = null;
  comfortSignal = createComfortSignal();
  startComfortSignalDecay();
  capture = createBrowserTripCapture({
    browser: globalThis,
    recorder,
    clock: epochClock,
    onSample: requestLiveRender,
    signal: comfortSignal,
  });
  capture.start();
  await acquireWakeLock();
  shell.goToScreen("recording");
}

// If starting or continuing capture fails part-way, stop whatever began and
// leave the stored Trip to the interrupted-Trip recovery on the start screen.
async function withCaptureCleanup(begin) {
  try {
    await begin();
  } catch (error) {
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
    shell.goToScreen("start");
    throw error;
  }
}

function exportActiveTripDataset(browser, trip) {
  if (!trip || trip.status !== "finished") {
    return;
  }

  const json = createTripDatasetExportJson(trip);
  const blob = new browser.Blob([json], { type: "application/json" });
  const url = browser.URL.createObjectURL(blob);
  const link = browser.document.createElement("a");

  link.href = url;
  link.download = `${trip.tripId ?? "trip"}-dataset.json`;
  link.hidden = true;
  browser.document.body?.append(link);
  link.click();
  link.remove();
  browser.setTimeout?.(() => browser.URL.revokeObjectURL(url), 0) ??
    browser.URL.revokeObjectURL(url);
}

async function submitTripReview(form) {
  if (!activeTrip || activeTrip.status !== "finished") {
    return;
  }

  const control = form.querySelector("[data-trip-review-action='save']");

  control.disabled = true;

  const report = createComfortReport(activeTrip);
  const review = createTripReviewFromFormData({
    report,
    formData: new FormData(form),
  });

  // Saves from the in-memory finished Trip, so a Trip whose final save failed
  // can still be reviewed; a failed save keeps the review in memory.
  activeTrip = await saveTripReview({
    store: tripStore,
    trip: activeTrip,
    review,
  });

  render();
}

function requestLiveRender() {
  liveRenderScheduler.request();
}

function startComfortSignalDecay() {
  stopComfortSignalDecay();
  comfortSignalTimer = globalThis.setInterval?.(() => {
    comfortSignal?.tick(epochClock.now());
    requestLiveRender();
  }, 250);
}

function stopComfortSignalDecay() {
  if (comfortSignalTimer !== null) {
    globalThis.clearInterval?.(comfortSignalTimer);
    comfortSignalTimer = null;
  }
}
