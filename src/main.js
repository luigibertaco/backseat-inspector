import { createAppShell, formatActionError, renderAppShell } from "./app-shell.js";
import { createComfortReport } from "./comfort-report.js";
import { createComfortSignal } from "./comfort-signal.js";
import { createBrowserPermissionFlow, describeMotionBlock } from "./permissions.js";
import { createEpochClock } from "./sensor-normalization.js";
import { createBrowserTripCapture } from "./trip-capture.js";
import { createTripDatasetExportJson } from "./trip-export.js";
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
    app.innerHTML = renderAppShell(shell, permissionFlow.snapshot(), {
      recovery: tripRecovery,
      activeTrip,
      comfortSignal: comfortSignal?.snapshot(),
      wakeLock: wakeLock?.snapshot(),
      error: appError,
      notices: appNotices,
    });
    app.querySelector("[aria-pressed='true']")?.focus();
  }
}

async function startTrip() {
  recorder = createTripRecorder({
    store: tripStore,
    deviceId,
  });
  activeTrip = await recorder.startTrip({
    mountingMode: shell.currentMountingMode.id,
  });
  comfortSignal = createComfortSignal();
  startComfortSignalDecay();
  await refreshTripRecovery();
  capture = createBrowserTripCapture({
    browser: globalThis,
    recorder,
    clock: epochClock,
    onSample: updateActiveTrip,
    signal: comfortSignal,
  });
  capture.start();
  await acquireWakeLock();
  shell.goToScreen("recording");
}

async function finishTrip() {
  capture?.stop();
  capture = null;
  stopComfortSignalDecay();
  await releaseWakeLock();

  if (recorder) {
    activeTrip = await recorder.finishTrip();
  }

  recorder = null;
  comfortSignal = null;
  await refreshTripRecovery();
  shell.goToScreen("comfort-report");
}

async function acquireWakeLock() {
  await releaseWakeLock();
  wakeLock = createBrowserWakeLockController(globalThis, { onChange: render });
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
    recorder = null;
    comfortSignal = null;
    stopComfortSignalDecay();
    await releaseWakeLock();
    await refreshTripRecovery();
  }
}

async function continueInterruptedTrip() {
  recorder = await tripRecovery.continueTrip();
  activeTrip = recorder.snapshot();
  comfortSignal = createComfortSignal();
  startComfortSignalDecay();
  capture = createBrowserTripCapture({
    browser: globalThis,
    recorder,
    clock: epochClock,
    onSample: updateActiveTrip,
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

  activeTrip = await saveTripReview({
    store: tripStore,
    tripId: activeTrip.tripId,
    review,
  });

  render();
}

function updateActiveTrip() {
  activeTrip = recorder?.snapshot() ?? activeTrip;
  render();
}

function startComfortSignalDecay() {
  stopComfortSignalDecay();
  comfortSignalTimer = globalThis.setInterval?.(() => {
    comfortSignal?.tick(epochClock.now());
    render();
  }, 250);
}

function stopComfortSignalDecay() {
  if (comfortSignalTimer !== null) {
    globalThis.clearInterval?.(comfortSignalTimer);
    comfortSignalTimer = null;
  }
}
