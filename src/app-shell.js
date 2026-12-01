import { createComfortReport } from "./comfort-report.js";
import { escapeHtml } from "./html.js";
import {
  EVENT_LABELS,
  PERCEIVED_ACCURACY_OPTIONS,
  PERCEIVED_COMFORT_OPTIONS,
} from "./trip-review.js";

const SCREENS = [
  {
    id: "start",
    title: "Start Trip",
    eyebrow: "Ready",
    body: "Prepare permissions, mounting mode, and calibration before recording a Trip.",
    action: "Start Trip",
  },
  {
    id: "recording",
    title: "Trip",
    eyebrow: "Recording",
    body: "Keep the Trip screen focused on operational status and a finish action.",
    action: "Finish Trip",
  },
  {
    id: "comfort-report",
    title: "Comfort Report",
    eyebrow: "Review",
    body: "Summarize Passenger Comfort, Confidence Markers, and Trip Review data.",
    action: "Review Report",
  },
];

const MOUNTING_MODES = [
  {
    id: "fixed-mount",
    label: "Fixed mount",
    description: "Phone is secured in a mount and should stay in one orientation.",
  },
  {
    id: "horizontal-console",
    label: "Horizontal console",
    description: "Phone is lying flat on the console and must be level and stable.",
  },
];

export function createAppShell(initialScreenId = "start") {
  let currentScreen =
    findScreen(initialScreenId) ?? SCREENS[0];
  let currentMountingMode = MOUNTING_MODES[0];
  // Two-step delete for Stored Trips: the Trip whose Delete was tapped once
  // and now shows "Confirm delete" and "Cancel".
  let pendingTripDeletionId = null;

  return {
    get currentScreen() {
      return currentScreen;
    },
    get currentMountingMode() {
      return currentMountingMode;
    },
    get pendingTripDeletionId() {
      return pendingTripDeletionId;
    },
    screens: SCREENS,
    mountingModes: MOUNTING_MODES,
    goToScreen(screenId) {
      currentScreen = findScreen(screenId) ?? currentScreen;
      pendingTripDeletionId = null;
      return currentScreen;
    },
    requestTripDeletion(tripId) {
      pendingTripDeletionId = tripId ?? null;
    },
    cancelTripDeletion() {
      pendingTripDeletionId = null;
    },
    selectMountingMode(mountingModeId) {
      currentMountingMode = findMountingMode(mountingModeId) ?? currentMountingMode;
      return currentMountingMode;
    },
    activatePrimaryAction() {
      const currentIndex = SCREENS.findIndex((screen) => screen.id === currentScreen.id);
      const nextScreen = SCREENS[Math.min(currentIndex + 1, SCREENS.length - 1)];
      currentScreen = nextScreen;
      return currentScreen;
    },
  };
}

function findScreen(screenId) {
  return SCREENS.find((screen) => screen.id === screenId);
}

function findMountingMode(mountingModeId) {
  return MOUNTING_MODES.find((mode) => mode.id === mountingModeId);
}

export function renderAppShell(shell = createAppShell(), permissionDiagnostics = null, tripRecording = null) {
  const calibration = shell.currentScreen.id === "start" ? (tripRecording?.calibration ?? null) : null;

  return `
    <section class="app-panel" aria-labelledby="screen-title">
      ${renderComfortSignalCue(shell, tripRecording)}
      <header class="app-header">
        <div class="brand-mark" aria-hidden="true">BI</div>
        <div>
          <p class="eyebrow">${shell.currentScreen.eyebrow}</p>
          <h1 id="screen-title">${shell.currentScreen.title}</h1>
        </div>
      </header>
      <p class="screen-copy">${shell.currentScreen.body}</p>
      ${renderAppNotices(tripRecording?.error, tripRecording?.notices)}
      ${renderCalibration(shell, calibration)}
      ${renderTripSetup(shell, permissionDiagnostics, tripRecording, calibration)}
      ${renderTripRecordingStatus(shell, tripRecording?.recordingStatus, tripRecording?.wakeLock)}
      ${renderComfortReport(shell, tripRecording?.activeTrip)}
      ${renderScreenTabs(shell)}
      ${renderLocationNotice(shell)}
      ${renderPrimaryAction(shell, calibration)}
    </section>
  `;
}

// Mounting modes and permission diagnostics are hidden while calibrating;
// Trip recovery and stored Trips while any calibration is shown. Joined with
// the same line breaks and indentation as the rest of the shell markup.
function renderTripSetup(shell, permissionDiagnostics, tripRecording, calibration) {
  const calibrating = calibration?.status === "calibrating";

  return [
    calibrating ? "" : renderMountingModes(shell),
    calibrating ? "" : renderComfortSignalSetting(shell, tripRecording?.showComfortSignal),
    calibrating ? "" : renderPermissionDiagnostics(shell, permissionDiagnostics),
    calibration ? "" : renderTripRecovery(shell, tripRecording?.recovery),
    calibration ? "" : renderStoredTrips(shell, tripRecording?.storedTrips),
  ].join("\n      ");
}

// While calibrating, Start Trip is disabled; once calibration has warnings,
// its own actions (Calibrate again, Start anyway) replace Start Trip.
function renderPrimaryAction(shell, calibration) {
  if (shell.currentScreen.id === "start" && calibration?.status === "calibrating") {
    return `<button class="primary-action" type="button" data-action="primary" disabled>Calibrating…</button>`;
  }

  if (shell.currentScreen.id === "start" && calibration?.status === "needs-decision") {
    return "";
  }

  return `<button class="primary-action" type="button" data-action="primary">${shell.currentScreen.action}</button>`;
}

function renderCalibration(shell, calibration) {
  if (shell.currentScreen.id !== "start" || !calibration) {
    return "";
  }

  if (calibration.status === "calibrating") {
    return `
    <section class="calibration" role="status" aria-live="polite" aria-label="Calibration">
      <h2>Calibrating</h2>
      <p>Keep the car stopped and the phone still.</p>
    </section>
  `;
  }

  const warnings = calibration.result?.warnings ?? [];

  return `
    <section class="calibration" role="status" aria-live="polite" aria-label="Calibration">
      <h2>Calibration warnings</h2>
      <ul class="calibration-warnings">
        ${warnings.map((warning) => `<li>${escapeHtml(warning)}</li>`).join("")}
      </ul>
      <p>Calibrate again, or start anyway: the Trusted View will then give Comfort Events less influence.</p>
      <div class="calibration-actions">
        <button type="button" data-calibration="again">Calibrate again</button>
        <button type="button" data-calibration="start-anyway">Start anyway (lower confidence)</button>
      </div>
    </section>
  `;
}

/**
 * The parts of the recording screen that change while a Trip records: the
 * Comfort Signal cue's class (null when the cue is off) and the recording
 * status list. The render scheduler patches only these, so the Finish button
 * and the rest of the screen are not recreated on every tick (a recreated
 * button can swallow a tap whose pointerdown and pointerup land on different
 * elements).
 */
export function renderRecordingLiveView(shell, tripRecording = null) {
  return {
    cueClass: comfortSignalCueClass(shell, tripRecording),
    statusHtml: renderTripRecordingStatus(shell, tripRecording?.recordingStatus, tripRecording?.wakeLock).trim(),
  };
}

const STORAGE_STATUS_LABELS = {
  saved: "Saved",
  // Calm wording: nothing is lost yet; Event Motion Detail may be reduced.
  tight: "Tight",
  "memory-only": "Memory only",
  failed: "Not saved",
};

export function formatActionError(error) {
  const detail = error?.message || (typeof error === "string" ? error : "");
  const suffix = detail ? ` (${String(detail).slice(0, 160)})` : "";

  return `That did not work${suffix}. You can try again.`;
}

function renderAppNotices(error, notices = []) {
  const messages = (notices ?? []).filter(Boolean);

  if (!error && messages.length === 0) {
    return "";
  }

  return `
    <section class="app-notices" role="status" aria-live="polite" aria-label="Notices">
      ${error ? `<p class="app-notice app-notice-error">${escapeHtml(error)}</p>` : ""}
      ${messages.map((message) => `<p class="app-notice">${escapeHtml(message)}</p>`).join("")}
      <button class="app-notice-dismiss" type="button" data-action="dismiss-notices">Dismiss</button>
    </section>
  `;
}

const COMFORT_SIGNAL_TONES = new Set(["calm", "noticeable", "uncomfortable", "strong"]);

// The live Comfort Signal is off by default (ADR 0006). When it is on, the
// recording screen shows only a thin, low-contrast bar along the panel's top
// edge; the panel itself is never recoloured. Returns null for no cue.
function comfortSignalCueClass(shell, tripRecording) {
  const tone = tripRecording?.comfortSignal?.tone;

  if (shell.currentScreen.id !== "recording" || tripRecording?.showComfortSignal !== true || !tone) {
    return null;
  }

  return `comfort-cue comfort-cue-${COMFORT_SIGNAL_TONES.has(tone) ? tone : "calm"}`;
}

function renderComfortSignalCue(shell, tripRecording) {
  const cueClass = comfortSignalCueClass(shell, tripRecording);

  if (!cueClass) {
    return "";
  }

  return `<div class="${escapeHtml(cueClass)}" data-region="comfort-cue" aria-hidden="true"></div>`;
}

function renderComfortSignalSetting(shell, showComfortSignal) {
  if (shell.currentScreen.id !== "start") {
    return "";
  }

  const enabled = showComfortSignal === true;

  return `
    <div class="live-cue-setting">
      <button class="setting-toggle" type="button" data-action="toggle-comfort-signal" aria-pressed="${enabled}" aria-describedby="comfort-signal-help">
        Live Comfort Signal: ${enabled ? "On" : "Off"}
      </button>
      <p id="comfort-signal-help" class="setting-help">Shows a small cue while recording. Leave off if the driver can see the screen.</p>
    </div>
  `;
}

function renderScreenTabs(shell) {
  if (shell.currentScreen.id === "recording") {
    return "";
  }

  const screenTabs = shell.screens
    .map((screen) => {
      const active = screen.id === shell.currentScreen.id ? "true" : "false";

      return `<button class="screen-tab" type="button" data-screen="${screen.id}" aria-pressed="${active}">${screen.title}</button>`;
    })
    .join("");

  return `<div class="screen-tabs" aria-label="Trip flow">${screenTabs}</div>`;
}

function renderMountingModes(shell) {
  if (shell.currentScreen.id !== "start") {
    return "";
  }

  return `
    <div class="mounting-modes" aria-label="Mounting mode">
      ${shell.mountingModes
        .map((mode) => {
          const active = mode.id === shell.currentMountingMode.id ? "true" : "false";

          return `
            <button class="mounting-mode" type="button" data-mounting-mode="${mode.id}" aria-pressed="${active}">
              <span>${mode.label}</span>
              <small>${mode.description}</small>
            </button>
          `;
        })
        .join("")}
    </div>
  `;
}

function renderPermissionDiagnostics(shell, diagnostics) {
  if (shell.currentScreen.id !== "start" || !diagnostics) {
    return "";
  }

  const items = [
    ["Motion", formatPermission(diagnostics.motion)],
    ["Orientation", formatPermission(diagnostics.orientation)],
    ["Gyroscope", formatPermission(diagnostics.gyroscope)],
    ["GPS", formatGps(diagnostics.gps)],
  ];

  return `
    <dl class="diagnostics" aria-label="Permission diagnostics">
      ${items
        .map(
          ([label, value]) => `
            <div class="diagnostic">
              <dt>${label}</dt>
              <dd>${escapeHtml(value)}</dd>
            </div>
          `,
        )
        .join("")}
    </dl>
  `;
}

function renderTripRecovery(shell, recovery) {
  if (shell.currentScreen.id !== "start" || !recovery?.hasInterruptedTrip) {
    return "";
  }

  return `
    <section class="trip-recovery" aria-label="Interrupted Trip">
      <h2>Interrupted Trip</h2>
      <p>Started ${escapeHtml(recovery.trip?.timestamps?.startedAt)}</p>
      <div class="recovery-actions">
        ${recovery.actions
          .map(
            (action) => `
              <button type="button" data-trip-recovery="${escapeHtml(action)}">${escapeHtml(formatRecoveryAction(action))}</button>
            `,
          )
          .join("")}
      </div>
    </section>
  `;
}

export const LOCATION_NOTICE =
  "Backseat Inspector records your precise location during a Trip. It stays on this device unless you export it.";

function renderLocationNotice(shell) {
  if (shell.currentScreen.id !== "start") {
    return "";
  }

  return `<p class="location-notice">${escapeHtml(LOCATION_NOTICE)}</p>`;
}

// `storedTrips` are the store's lightweight summaries (see listTrips() in
// trip-recorder.js), newest first. Delete takes two taps: the first turns the
// row's actions into "Confirm delete" and "Cancel".
function renderStoredTrips(shell, storedTrips) {
  if (shell.currentScreen.id !== "start") {
    return "";
  }

  const trips = Array.isArray(storedTrips) ? storedTrips : [];

  if (trips.length === 0) {
    return `
    <section class="stored-trips" aria-label="Stored Trips">
      <h2>Stored Trips</h2>
      <p class="stored-trips-empty">No finished Trips are stored on this device yet.</p>
    </section>
  `;
  }

  return `
    <section class="stored-trips" aria-label="Stored Trips">
      <h2>Stored Trips</h2>
      <ul class="stored-trip-list">
        ${trips.map((trip) => renderStoredTrip(trip, shell.pendingTripDeletionId === trip.tripId)).join("")}
      </ul>
    </section>
  `;
}

function renderStoredTrip(trip, confirmingDelete) {
  const tripId = escapeHtml(trip.tripId);
  const actions = confirmingDelete
    ? `
          <button type="button" class="stored-trip-confirm" data-stored-trip="confirm-delete" data-trip-id="${tripId}">Confirm delete</button>
          <button type="button" data-stored-trip="cancel-delete" data-trip-id="${tripId}">Cancel</button>
        `
    : `
          <button type="button" data-stored-trip="open" data-trip-id="${tripId}">Open</button>
          <button type="button" data-stored-trip="delete" data-trip-id="${tripId}">Delete</button>
        `;

  return `
      <li class="stored-trip">
        <p class="stored-trip-summary">
          <time datetime="${escapeHtml(trip.startedAt ?? "")}">${escapeHtml(formatTripStart(trip.startedAt))}</time>
          · ${escapeHtml(formatDuration(trip.durationSeconds ?? 0))}
          · ${escapeHtml(formatComfortEventCount(trip.comfortEventCount))}${trip.hasTripReview ? " · Reviewed" : ""}
        </p>
        <div class="stored-trip-actions">${actions}</div>
      </li>
  `;
}

// Local date and time as YYYY-MM-DD HH:MM; the raw value when unparseable.
export function formatTripStart(startedAt) {
  const date = new Date(startedAt);

  if (typeof startedAt !== "string" || Number.isNaN(date.getTime())) {
    return startedAt ? String(startedAt) : "Unknown start";
  }

  const pad = (value) => String(value).padStart(2, "0");

  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

function formatComfortEventCount(count) {
  const value = Number.isInteger(count) ? count : 0;
  return `${value} Comfort ${value === 1 ? "Event" : "Events"}`;
}

// `recordingStatus` is the recorder's cheap status view (see
// `recordingStatus()` in trip-recorder.js), not a Trip.
function renderTripRecordingStatus(shell, recordingStatus, wakeLock) {
  if (shell.currentScreen.id !== "recording" || !recordingStatus) {
    return "";
  }

  const wakeLockStatus = wakeLock?.label ?? "Unavailable";
  const storageStatus = STORAGE_STATUS_LABELS[recordingStatus.storage] ?? "Not saved yet";

  return `
    <dl class="diagnostics" aria-label="Trip recording status" data-region="recording-status">
      <div class="diagnostic">
        <dt>Trip</dt>
        <dd>${escapeHtml(recordingStatus.status)}</dd>
      </div>
      <div class="diagnostic">
        <dt>Motion Samples Observed</dt>
        <dd>${escapeHtml(recordingStatus.motionSamplesObserved ?? 0)}</dd>
      </div>
      <div class="diagnostic">
        <dt>Event Samples Kept</dt>
        <dd>${escapeHtml(recordingStatus.eventSamplesKept ?? 0)}</dd>
      </div>
      <div class="diagnostic">
        <dt>Comfort Events</dt>
        <dd>${escapeHtml(recordingStatus.comfortEvents ?? 0)}</dd>
      </div>
      <div class="diagnostic">
        <dt>GPS Samples</dt>
        <dd>${escapeHtml(recordingStatus.gpsSamples ?? 0)}</dd>
      </div>
      <div class="diagnostic">
        <dt>Storage</dt>
        <dd>${escapeHtml(storageStatus)}</dd>
      </div>
      <div class="diagnostic">
        <dt>Wake Lock</dt>
        <dd>${escapeHtml(wakeLockStatus)}</dd>
      </div>
    </dl>
  `;
}

function renderComfortReport(shell, trip) {
  if (shell.currentScreen.id !== "comfort-report" || trip?.status !== "finished") {
    return "";
  }

  const report = createComfortReport(trip);

  return `
    <dl class="diagnostics" aria-label="Comfort Report GPS summary">
      <div class="diagnostic">
        <dt>Duration</dt>
        <dd>${escapeHtml(formatDuration(report.durationSeconds))}</dd>
      </div>
      <div class="diagnostic">
        <dt>Approximate Distance</dt>
        <dd>${escapeHtml(formatDistance(report.gps.approximateDistanceMeters))}</dd>
      </div>
      <div class="diagnostic">
        <dt>Average Speed</dt>
        <dd>${escapeHtml(formatSpeed(report.gps.averageSpeedMetersPerSecond))}</dd>
      </div>
      <div class="diagnostic">
        <dt>Maximum Speed</dt>
        <dd>${escapeHtml(formatSpeed(report.gps.maximumSpeedMetersPerSecond))}</dd>
      </div>
      <div class="diagnostic">
        <dt>GPS Points</dt>
        <dd>${escapeHtml(report.gps.pointCount)}</dd>
      </div>
      <div class="diagnostic">
        <dt>Low-accuracy Samples</dt>
        <dd>${escapeHtml(report.gps.lowAccuracySamplePercentage)}%</dd>
      </div>
    </dl>
    ${renderComfortReportViews(report)}
    ${renderConfidenceMarkers(report.confidenceMarkers)}
    ${renderComfortEvents(report.comfortEvents)}
    ${renderTripReview(report, trip.tripReview)}
    ${renderTripDatasetExport()}
  `;
}

function renderTripDatasetExport() {
  return `
    <section class="trip-export" aria-label="Trip dataset export">
      <h2>Export Trip JSON</h2>
      <p>Exported files may contain sensitive full route data, including precise location history. Review carefully before sharing.</p>
      <button class="secondary-action" type="button" data-action="export-json">Export Trip JSON</button>
    </section>
  `;
}

function renderComfortReportViews(report) {
  return `
    <section class="report-views" aria-label="Comfort Report views">
      ${renderComfortReportView(report.rawView)}
      ${renderComfortReportView(report.trustedView)}
    </section>
  `;
}

function renderComfortReportView(view) {
  return `
    <article class="report-view">
      <h2>${escapeHtml(view.label)}</h2>
      ${view.id === "raw" ? renderCapturedData(view.capturedData) : ""}
      <div class="report-view-section">
        <h3>Passenger Comfort</h3>
        <dl class="diagnostics" aria-label="${escapeHtml(view.label)} Passenger Comfort">
          <div class="diagnostic">
            <dt>Experimental Comfort Index</dt>
            <dd>${escapeHtml(view.passengerComfort.comfortIndex.score)}</dd>
          </div>
          <div class="diagnostic">
            <dt>Classification</dt>
            <dd>${escapeHtml(view.passengerComfort.comfortIndex.classification)}</dd>
          </div>
          <div class="diagnostic">
            <dt>Index version</dt>
            <dd>${escapeHtml(view.passengerComfort.comfortIndex.version)}</dd>
          </div>
          <div class="diagnostic">
            <dt>Comfort Events</dt>
            <dd>${escapeHtml(view.passengerComfort.eventCount)}</dd>
          </div>
          <div class="diagnostic">
            <dt>Event influence</dt>
            <dd>${escapeHtml(formatMultiplier(view.confidenceAdjustment.eventImpactMultiplier))}</dd>
          </div>
        </dl>
        <p>${escapeHtml(view.confidenceAdjustment.explanation)}</p>
      </div>
      <div class="report-view-section">
        <h3>Driver Control</h3>
        ${renderDriverControlSummary(view.driverControl)}
      </div>
    </article>
  `;
}

function renderCapturedData(capturedData) {
  return `
    <div class="report-view-section">
      <h3>Captured Data</h3>
      <p>Raw View uses captured Trip summaries and every detected Comfort Event before confidence weighting. Motion readings outside Comfort Events are counted but not kept.</p>
      <dl class="diagnostics" aria-label="Raw View captured data">
        <div class="diagnostic">
          <dt>Motion Samples Observed</dt>
          <dd>${escapeHtml(capturedData.motionSamplesObserved)}</dd>
        </div>
        <div class="diagnostic">
          <dt>Event Samples Kept</dt>
          <dd>${escapeHtml(capturedData.eventSamplesKept)}</dd>
        </div>
        <div class="diagnostic">
          <dt>GPS Samples</dt>
          <dd>${escapeHtml(capturedData.gpsSampleCount)}</dd>
        </div>
      </dl>
    </div>
  `;
}

function renderDriverControlSummary(driverControl) {
  if (!Array.isArray(driverControl?.interpretations) || driverControl.interpretations.length === 0) {
    return "<p>No Driver Control interpretation available for these Comfort Events.</p>";
  }

  return `
    <ul class="driver-control-list">
      ${driverControl.interpretations
        .map((interpretation) => `<li>${escapeHtml(interpretation)}</li>`)
        .join("")}
    </ul>
  `;
}

function renderConfidenceMarkers(confidenceMarkers) {
  if (!Array.isArray(confidenceMarkers) || confidenceMarkers.length === 0) {
    return `
      <section class="confidence-markers" aria-label="Confidence Markers">
        <h2>Confidence Markers</h2>
        <p>No Confidence Markers recorded.</p>
      </section>
    `;
  }

  return `
    <section class="confidence-markers" aria-label="Confidence Markers">
      <h2>Confidence Markers</h2>
      <div class="confidence-marker-list">
        ${confidenceMarkers
          .map(
            (marker) => `
              <article class="confidence-marker">
                <h3>${escapeHtml(formatStatus(marker.type))}</h3>
                <p>${escapeHtml(marker.reason)}</p>
                <dl class="diagnostics" aria-label="${escapeHtml(formatStatus(marker.type))} confidence marker">
                  <div class="diagnostic">
                    <dt>Severity</dt>
                    <dd>${escapeHtml(formatStatus(marker.severity))}</dd>
                  </div>
                </dl>
              </article>
            `,
          )
          .join("")}
      </div>
    </section>
  `;
}

function renderComfortEvents(events) {
  if (!Array.isArray(events) || events.length === 0) {
    return `
      <section class="comfort-events" aria-label="Comfort Events">
        <h2>Comfort Events</h2>
        <p>No Comfort Events detected.</p>
      </section>
    `;
  }

  return `
    <section class="comfort-events" aria-label="Comfort Events">
      <h2>Comfort Events</h2>
      <div class="comfort-event-list">
        ${events
          .map(
            (event) => `
              <article class="comfort-event">
                <h3>${escapeHtml(formatComfortEventType(event.type))}</h3>
                <p>${escapeHtml(event.explanation)}</p>
                ${renderDriverControl(event)}
                <dl class="diagnostics" aria-label="${escapeHtml(formatComfortEventType(event.type))} intensity">
                  ${renderComfortEventMetrics(event)}
                </dl>
              </article>
            `,
          )
          .join("")}
      </div>
    </section>
  `;
}

function renderTripReview(report, tripReview) {
  return `
    <section class="trip-review" aria-label="Trip Review">
      <h2>Trip Review</h2>
      ${tripReview ? renderSavedTripReview(tripReview) : ""}
      <form data-trip-review="form">
        <div class="trip-review-section">
          <h3>Event Labels</h3>
          ${renderEventLabelControls(report.comfortEvents, tripReview)}
        </div>
        <div class="trip-review-section">
          <h3>Whole Trip</h3>
          <div class="trip-review-fields">
            ${renderSelectField({
              label: "Perceived comfort",
              name: "perceivedComfort",
              options: PERCEIVED_COMFORT_OPTIONS,
              value: tripReview?.overall?.perceivedComfort,
            })}
            ${renderSelectField({
              label: "Perceived app accuracy",
              name: "perceivedAccuracy",
              options: PERCEIVED_ACCURACY_OPTIONS,
              value: tripReview?.overall?.perceivedAccuracy,
            })}
            ${renderTextareaField({
              label: "Missed Comfort Events",
              name: "missedComfortEvents",
              value: tripReview?.overall?.missedComfortEvents,
            })}
            ${renderTextareaField({
              label: "Review notes",
              name: "notes",
              value: tripReview?.overall?.notes,
            })}
          </div>
        </div>
        <button class="secondary-action" type="submit" data-trip-review-action="save">Save Trip Review</button>
      </form>
    </section>
  `;
}

function renderEventLabelControls(events, tripReview) {
  if (!Array.isArray(events) || events.length === 0) {
    return "<p>No Comfort Events available for Event Labels.</p>";
  }

  return events
    .map((event) => {
      const savedLabel = findSavedEventLabel(tripReview, event.eventId);

      return `
        <fieldset class="event-label-control">
          <legend>${escapeHtml(formatComfortEventType(event.type))}</legend>
          ${renderSelectField({
            label: "Event Label",
            name: `eventLabel:${event.eventId}`,
            options: EVENT_LABELS,
            value: savedLabel?.label,
          })}
          ${renderTextareaField({
            label: "Event note",
            name: `eventNote:${event.eventId}`,
            value: savedLabel?.note,
          })}
        </fieldset>
      `;
    })
    .join("");
}

function renderSavedTripReview(tripReview) {
  return `
    <article class="saved-trip-review">
      <h3>Saved Trip Review</h3>
      <dl class="diagnostics" aria-label="Saved Trip Review summary">
        <div class="diagnostic">
          <dt>Perceived comfort</dt>
          <dd>${escapeHtml(formatStatus(tripReview.overall?.perceivedComfort ?? ""))}</dd>
        </div>
        <div class="diagnostic">
          <dt>Perceived app accuracy</dt>
          <dd>${escapeHtml(formatStatus(tripReview.overall?.perceivedAccuracy ?? ""))}</dd>
        </div>
      </dl>
      ${renderSavedEventLabels(tripReview.eventLabels)}
      ${renderSavedReviewText("Missed Comfort Events", tripReview.overall?.missedComfortEvents)}
      ${renderSavedReviewText("Review notes", tripReview.overall?.notes)}
    </article>
  `;
}

function renderSavedEventLabels(eventLabels) {
  if (!Array.isArray(eventLabels) || eventLabels.length === 0) {
    return "";
  }

  return `
    <ul class="event-label-list">
      ${eventLabels
        .filter((eventLabel) => eventLabel.label || eventLabel.note)
        .map(
          (eventLabel) => `
            <li>
              <strong>${escapeHtml(formatComfortEventType(eventLabel.eventType))}</strong>:
              ${escapeHtml(formatStatus(eventLabel.label))}
              ${eventLabel.note ? `<span>${escapeHtml(eventLabel.note)}</span>` : ""}
            </li>
          `,
        )
        .join("")}
    </ul>
  `;
}

function renderSavedReviewText(label, value) {
  if (!value) {
    return "";
  }

  return `<p><strong>${escapeHtml(label)}:</strong> ${escapeHtml(value)}</p>`;
}

function renderSelectField({ label, name, options, value }) {
  return `
    <label class="form-field">
      <span>${escapeHtml(label)}</span>
      <select name="${escapeHtml(name)}">
        <option value="">Choose</option>
        ${options
          .map(
            (option) =>
              `<option value="${escapeHtml(option.value)}"${option.value === value ? " selected" : ""}>${escapeHtml(option.label)}</option>`,
          )
          .join("")}
      </select>
    </label>
  `;
}

function renderTextareaField({ label, name, value = "" }) {
  return `
    <label class="form-field">
      <span>${escapeHtml(label)}</span>
      <textarea name="${escapeHtml(name)}" rows="2">${escapeHtml(value)}</textarea>
    </label>
  `;
}

function findSavedEventLabel(tripReview, eventId) {
  return tripReview?.eventLabels?.find((eventLabel) => eventLabel.eventId === eventId);
}

function renderDriverControl(event) {
  if (!event?.driverControl?.interpretation) {
    return "";
  }

  return `<p>${escapeHtml(event.driverControl.interpretation)}</p>`;
}

function renderComfortEventMetrics(event) {
  const metrics = event.metrics ?? {};
  const sustainedJerkMetric = Number.isFinite(metrics.peakAbsJerkMetersPerSecondCubed)
    ? `
    <div class="diagnostic">
      <dt>Peak ${escapeHtml(metrics.axis)} jerk</dt>
      <dd>${escapeHtml(formatJerk(metrics.peakAbsJerkMetersPerSecondCubed))}</dd>
    </div>
  `
    : "";

  if (event.type === "abrupt-lateral-variation") {
    return `
      <div class="diagnostic">
        <dt>Peak lateral jerk</dt>
        <dd>${escapeHtml(formatJerk(metrics.peakAbsJerkMetersPerSecondCubed))}</dd>
      </div>
      <div class="diagnostic">
        <dt>Lateral change</dt>
        <dd>${escapeHtml(formatAcceleration(metrics.lateralDeltaMetersPerSecondSquared))}</dd>
      </div>
    `;
  }

  if (event.type === "vertical-impact") {
    return `
      <div class="diagnostic">
        <dt>Peak vertical intensity</dt>
        <dd>${escapeHtml(formatAcceleration(metrics.peakAbsMetersPerSecondSquared))}</dd>
      </div>
      ${sustainedJerkMetric}
      <div class="diagnostic">
        <dt>Speed at impact</dt>
        <dd>${escapeHtml(formatOptionalSpeed(metrics.speedAtPeakMetersPerSecond))}</dd>
      </div>
      <div class="diagnostic">
        <dt>Event samples</dt>
        <dd>${escapeHtml(metrics.sampleCount)}</dd>
      </div>
    `;
  }

  if (event.type === "rough-road-segment") {
    return `
      <div class="diagnostic">
        <dt>Peak vertical intensity</dt>
        <dd>${escapeHtml(formatAcceleration(metrics.peakAbsMetersPerSecondSquared))}</dd>
      </div>
      ${sustainedJerkMetric}
      <div class="diagnostic">
        <dt>Start speed</dt>
        <dd>${escapeHtml(formatOptionalSpeed(metrics.speedAtStartMetersPerSecond))}</dd>
      </div>
      <div class="diagnostic">
        <dt>End speed</dt>
        <dd>${escapeHtml(formatOptionalSpeed(metrics.speedAtEndMetersPerSecond))}</dd>
      </div>
      <div class="diagnostic">
        <dt>Speed response</dt>
        <dd>${escapeHtml(formatStatus(metrics.speedResponse))}</dd>
      </div>
      <div class="diagnostic">
        <dt>Event samples</dt>
        <dd>${escapeHtml(metrics.sampleCount)}</dd>
      </div>
    `;
  }

  return `
    <div class="diagnostic">
      <dt>Peak ${escapeHtml(metrics.axis)} intensity</dt>
      <dd>${escapeHtml(formatAcceleration(metrics.peakAbsMetersPerSecondSquared))}</dd>
    </div>
    ${sustainedJerkMetric}
    <div class="diagnostic">
      <dt>Event samples</dt>
      <dd>${escapeHtml(metrics.sampleCount)}</dd>
    </div>
  `;
}

function formatRecoveryAction(action) {
  const labels = {
    continue: "Continue Trip",
    finish: "Finish With Existing Data",
    discard: "Discard Trip",
  };

  return labels[action] ?? formatStatus(action);
}

function formatPermission(diagnostic) {
  const status = formatStatus(diagnostic?.permission ?? diagnostic?.availability ?? "unavailable");

  return diagnostic?.message ? `${status} (${diagnostic.message})` : status;
}

function formatGps(gps) {
  if (gps?.active && Number.isFinite(gps.accuracyMeters)) {
    return `Active (${Math.round(gps.accuracyMeters)} m accuracy)`;
  }

  return formatPermission(gps);
}

function formatStatus(status) {
  if (!status) {
    return "Not set";
  }

  const label = String(status).split("-").join(" ").trim();

  if (!label) {
    return "Not set";
  }

  return `${label[0].toUpperCase()}${label.slice(1)}`;
}

function formatDuration(durationSeconds) {
  const minutes = Math.floor(durationSeconds / 60);
  const seconds = durationSeconds % 60;

  return `${minutes} min ${seconds} sec`;
}

function formatDistance(distanceMeters) {
  if (distanceMeters >= 1000) {
    return `${(distanceMeters / 1000).toFixed(1)} km`;
  }

  return `${Math.round(distanceMeters)} m`;
}

function formatSpeed(speedMetersPerSecond) {
  return `${(speedMetersPerSecond * 3.6).toFixed(1)} km/h`;
}

function formatComfortEventType(type) {
  const labels = {
    "hard-braking": "Hard braking",
    "strong-acceleration": "Strong acceleration",
    "uncomfortable-turn": "Uncomfortable turn",
    "abrupt-lateral-variation": "Abrupt lateral variation",
    "vertical-impact": "Vertical impact",
    "rough-road-segment": "Rough-road segment",
  };

  return labels[type] ?? formatStatus(type);
}

function formatAcceleration(value) {
  return `${Number(value).toFixed(1)} m/s^2`;
}

function formatJerk(value) {
  return `${Number(value).toFixed(1)} m/s^3`;
}

function formatMultiplier(value) {
  return `${Math.round(value * 100)}%`;
}

function formatOptionalSpeed(speedMetersPerSecond) {
  if (!Number.isFinite(speedMetersPerSecond)) {
    return "Unavailable";
  }

  return formatSpeed(speedMetersPerSecond);
}
