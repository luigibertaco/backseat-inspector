import { collectCalibrationSamples } from "./calibration-capture.js";
import { createAppShell, renderAppShell, renderRecordingLiveView } from "./app-shell.js";
import { createComfortReport } from "./comfort-report.js";
import { patchRecordingLiveView } from "./live-view-patch.js";
import { bindTripPersistenceLifecycle } from "./page-lifecycle.js";
import { createBrowserPermissionFlow } from "./permissions.js";
import { createEpochClock } from "./sensor-normalization.js";
import { createBrowserTripCapture } from "./trip-capture.js";
import { createTripDatasetExportJson } from "./trip-export.js";
import {
  createLocalStorageTripStore,
  createResilientStorage,
  getOrCreateLocalDeviceId,
} from "./trip-recorder.js";
import { createSettingsStore } from "./settings.js";
import { createTripReviewFromFormData } from "./trip-review.js";
import { createTripSession } from "./trip-session.js";
import { createBrowserWakeLockController } from "./wake-lock.js";

// DOM wiring only: the Trip lifecycle lives in createTripSession.
const app = document.querySelector("#app");
const shell = createAppShell();
const permissionFlow = createBrowserPermissionFlow(globalThis);
const storage = createResilientStorage(() => globalThis.localStorage);
const tripStore = createLocalStorageTripStore(storage);
let lastLiveStatusHtml = null;
// A control to focus after the next full render instead of the first pressed
// button (so toggling a setting keeps focus on that toggle).
let focusAfterRender = null;
const session = createTripSession({
  permissionFlow,
  store: tripStore,
  deviceId: getOrCreateLocalDeviceId(storage),
  settings: createSettingsStore(storage),
  clock: createEpochClock(),
  navigate: (screenId) => shell.goToScreen(screenId),
  requestFullRender: render,
  renderLive,
  createCapture: (options) => createBrowserTripCapture({ ...options, browser: globalThis }),
  collectCalibrationSamples: (options) => collectCalibrationSamples({ ...options, browser: globalThis }),
  createWakeLock: (options) => createBrowserWakeLockController(globalThis, options),
});

await session.initialize();

if (app) {
  render();

  app.addEventListener("click", (event) => {
    const control = event.target.closest("button");

    if (!control) {
      return;
    }

    // handleClick must run synchronously up to its session command so the
    // permission request stays inside the user gesture.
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
bindTripPersistenceLifecycle({
  document: globalThis.document,
  window: globalThis,
  getRecorder: () => session.recorder,
});

async function runUserAction(control, action) {
  try {
    await action();
  } catch (error) {
    session.reportActionError(error);
  } finally {
    if (control) {
      control.disabled = false;
    }

    render();
  }
}

const CALIBRATION_COMMANDS = {
  // Uses the mounting mode selected now, so it can be changed after a warning.
  again: () => session.calibrateAgain({ mountingMode: shell.currentMountingMode.id }),
  "start-anyway": () => session.startAnyway(),
};

const RECOVERY_COMMANDS = {
  continue: () => session.continueInterrupted(),
  finish: () => session.finishRecovered(),
  discard: () => session.discardRecovered(),
};

// Delete takes two taps: "delete" only asks for confirmation (in-app, so it
// works under the Content Security Policy and without window.confirm).
const STORED_TRIP_COMMANDS = {
  open: (tripId) => session.openStoredTrip(tripId),
  delete: (tripId) => shell.requestTripDeletion(tripId),
  "cancel-delete": () => shell.cancelTripDeletion(),
  "confirm-delete": async (tripId) => {
    shell.cancelTripDeletion();
    await session.deleteStoredTrip(tripId);
  },
};

async function handleClick(control) {
  if (control.dataset.action === "dismiss-notices") {
    session.dismissNotices();
    return;
  }

  if (control.dataset.action === "toggle-comfort-signal") {
    focusAfterRender = "[data-action='toggle-comfort-signal']";
    session.setShowComfortSignal(!session.state.showComfortSignal);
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
    await RECOVERY_COMMANDS[control.dataset.tripRecovery]?.();
    render();
    return;
  }

  if (control.dataset.storedTrip) {
    control.disabled = true;
    await STORED_TRIP_COMMANDS[control.dataset.storedTrip]?.(control.dataset.tripId);
    return;
  }

  if (control.dataset.calibration) {
    control.disabled = true;
    await CALIBRATION_COMMANDS[control.dataset.calibration]?.();
    return;
  }

  await handleAction(control);
}

// Export and the primary action, after every more specific control above.
async function handleAction(control) {
  if (control.dataset.action === "export-json") {
    control.disabled = true;
    exportActiveTripDataset(globalThis, session.state.activeTrip);
    control.disabled = false;
    return;
  }

  if (control.dataset.action === "primary" && shell.currentScreen.id === "start") {
    control.disabled = true;
    await session.start({ mountingMode: shell.currentMountingMode.id });
    return;
  }

  if (control.dataset.action === "primary" && shell.currentScreen.id === "recording") {
    control.disabled = true;
    // The session ignores a tap while it is already finishing.
    await session.finish();
    return;
  }

  if (control.dataset.action === "primary") {
    shell.activatePrimaryAction();
    render();
  }
}

function render() {
  if (app) {
    app.innerHTML = renderAppShell(shell, permissionFlow.snapshot(), session.state);
    (
      (focusAfterRender && app.querySelector(focusAfterRender)) ||
      app.querySelector("[aria-pressed='true']")
    )?.focus();
  }

  focusAfterRender = null;

  // A full render supersedes any pending live render.
  session.cancelLiveRender();
  lastLiveStatusHtml = null;
}

// Patches the recording screen in place instead of replacing app.innerHTML,
// so the Finish button keeps its identity and taps are not lost mid-gesture.
// Does nothing off the recording screen: live updates must not re-render a
// screen while a user action (such as Start) is still running on it.
function renderLive() {
  if (!app || shell.currentScreen.id !== "recording") {
    return;
  }

  const patch = patchRecordingLiveView(app, renderRecordingLiveView(shell, session.state), lastLiveStatusHtml);

  if (patch.fullRender) {
    render();
    return;
  }

  lastLiveStatusHtml = patch.statusHtml;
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
  if (!session.hasFinishedTrip) {
    return;
  }

  const control = form.querySelector("[data-trip-review-action='save']");

  control.disabled = true;

  const review = createTripReviewFromFormData({
    report: createComfortReport(session.state.activeTrip),
    formData: new FormData(form),
  });

  await session.saveTripReview(review);
}
