import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";

import {
  LOCATION_NOTICE,
  createAppShell,
  formatActionError,
  formatTripStart,
  renderAppShell,
  renderRecordingLiveView,
} from "../src/app-shell.js";
import { compactTripFromMotionFixture } from "./support/compact-trip.js";
import { heldMotion } from "./support/motion-fixtures.js";

test("app shell starts in the Start state with paths for Trip and Comfort Report", () => {
  const shell = createAppShell();

  assert.equal(shell.currentScreen.id, "start");
  assert.equal(shell.currentScreen.title, "Start Trip");
  assert.deepEqual(
    shell.screens.map((screen) => screen.id),
    ["start", "recording", "comfort-report"],
  );
});

test("start flow supports fixed mount and horizontal console mounting modes", () => {
  const shell = createAppShell();

  assert.equal(shell.currentMountingMode.id, "fixed-mount");

  shell.selectMountingMode("horizontal-console");

  assert.equal(shell.currentMountingMode.id, "horizontal-console");

  const html = renderAppShell(shell);

  assert.match(html, /Fixed mount/);
  assert.match(html, /Horizontal console/);
  assert.match(html, /data-mounting-mode="horizontal-console" aria-pressed="true"/);
});

test("app shell advances through the Trip flow", () => {
  const shell = createAppShell();

  shell.activatePrimaryAction();
  assert.equal(shell.currentScreen.id, "recording");

  shell.activatePrimaryAction();
  assert.equal(shell.currentScreen.id, "comfort-report");
});

test("start screen shows permission and GPS diagnostics", () => {
  const html = renderAppShell(createAppShell(), {
    motion: { availability: "available", permission: "not-requested" },
    orientation: { availability: "available", permission: "granted" },
    gyroscope: { availability: "unavailable", permission: "unavailable" },
    gps: {
      availability: "available",
      permission: "granted",
      active: true,
      accuracyMeters: 8,
    },
  });

  assert.match(html, /Motion/);
  assert.match(html, /Not requested/);
  assert.match(html, /Orientation/);
  assert.match(html, /Granted/);
  assert.match(html, /Gyroscope/);
  assert.match(html, /Unavailable/);
  assert.match(html, /GPS/);
  assert.match(html, /Active \(8 m accuracy\)/);
});

test("start screen offers interrupted Trip recovery actions", () => {
  const html = renderAppShell(createAppShell(), null, {
    recovery: {
      hasInterruptedTrip: true,
      trip: {
        tripId: "trip-interrupted",
        timestamps: {
          startedAt: "2026-05-19T10:00:00.000Z",
        },
      },
      actions: ["continue", "finish", "discard"],
    },
  });

  assert.match(html, /Interrupted Trip/);
  assert.match(html, /Continue Trip/);
  assert.match(html, /Finish With Existing Data/);
  assert.match(html, /Discard Trip/);
  assert.match(html, /data-trip-recovery="continue"/);
});

test("recording screen stays minimal with compact-storage status, wake lock status, and finish action", () => {
  const html = renderAppShell(createAppShell("recording"), null, {
    recordingStatus: {
      status: "recording",
      motionSamplesObserved: 4321,
      eventSamplesKept: 0,
      comfortEvents: 0,
      gpsSamples: 2,
      storage: "saved",
    },
    wakeLock: {
      state: "active",
      label: "Active",
    },
  });

  assert.match(html, /Trip recording status/);
  assert.match(html, /<dt>Motion Samples Observed<\/dt>\s*<dd>4321<\/dd>/);
  assert.match(html, /<dt>Event Samples Kept<\/dt>\s*<dd>0<\/dd>/);
  assert.match(html, /<dt>Comfort Events<\/dt>\s*<dd>0<\/dd>/);
  assert.match(html, /<dt>GPS Samples<\/dt>\s*<dd>2<\/dd>/);
  assert.match(html, /<dt>Storage<\/dt>\s*<dd>Saved<\/dd>/);
  assert.match(html, /<dt>Wake Lock<\/dt>\s*<dd>Active<\/dd>/);
  assert.doesNotMatch(html, /<dt>Motion Samples<\/dt>/);
  assert.match(html, /Wake Lock/);
  assert.match(html, /Active/);
  assert.match(html, /Finish Trip/);
  assert.doesNotMatch(html, /data-screen="start"/);
});

test("Comfort Report screen shows GPS aggregates for a finished Trip without unsupported claims", () => {
  const html = renderAppShell(createAppShell("comfort-report"), null, {
    activeTrip: compactTripFromMotionFixture({
      tripId: "trip-gps",
      status: "finished",
      timestamps: {
        startedAt: "2026-05-19T10:00:00.000Z",
        finishedAt: "2026-05-19T10:02:00.000Z",
      },
      streams: {
        motion: [],
        gps: [
          {
            timestamp: 0,
            latitude: 0,
            longitude: 0,
            speedMetersPerSecond: 1.2,
            accuracyMeters: 8,
          },
          {
            timestamp: 60000,
            latitude: 0,
            longitude: 0.001,
            speedMetersPerSecond: 2.4,
            accuracyMeters: 42,
          },
          {
            timestamp: 120000,
            latitude: 0,
            longitude: 0.002,
            speedMetersPerSecond: 3.6,
            accuracyMeters: 12,
          },
        ],
      },
    }),
  });

  assert.match(html, /Comfort Report/);
  assert.match(html, /Duration/);
  assert.match(html, /2 min 0 sec/);
  assert.match(html, /Approximate Distance/);
  assert.match(html, /222 m/);
  assert.match(html, /Average Speed/);
  assert.match(html, /6\.7 km\/h/);
  assert.match(html, /Maximum Speed/);
  assert.match(html, /13\.0 km\/h/);
  assert.match(html, /GPS Points/);
  assert.match(html, /3/);
  assert.match(html, /Low-accuracy Samples/);
  assert.match(html, /33%/);
  assert.doesNotMatch(html, /safety|danger|fuel economy|efficiency/i);
});

test("Comfort Report screen renders detected Comfort Events with intensity details", () => {
  const html = renderAppShell(createAppShell("comfort-report"), null, {
    activeTrip: compactTripFromMotionFixture({
      tripId: "trip-events",
      status: "finished",
      timestamps: {
        startedAt: "2026-05-19T10:00:00.000Z",
        finishedAt: "2026-05-19T10:00:02.000Z",
      },
      streams: {
        motion: [
          { timestamp: 0, acceleration: { x: 0, y: 0, z: 0 } },
          // Entered and left in steps, so it is not abrupt lateral variation.
          ...heldMotion(500, 750, { x: 1.4 }),
          ...heldMotion(750, 2_250, { x: 2.8 }),
          ...heldMotion(2_250, 2_500, { x: 1.4 }),
          { timestamp: 2500, acceleration: { x: 0.1, y: 0, z: 0 } },
        ],
        gps: [],
      },
    }),
  });

  assert.match(html, /Comfort Events/);
  assert.match(html, /Uncomfortable turn/);
  assert.match(html, /sustained lateral acceleration/i);
  assert.match(html, /Peak lateral intensity/);
  assert.match(html, /2\.8 m\/s\^2/);
  assert.match(html, /Peak lateral jerk/);
  assert.match(html, /3\.6 m\/s\^3/);
  assert.doesNotMatch(html, /safety|danger|fuel economy|efficiency/i);
});

test("Comfort Report screen renders vertical Driver Control and speed response details", () => {
  const html = renderAppShell(createAppShell("comfort-report"), null, {
    activeTrip: compactTripFromMotionFixture({
      tripId: "trip-rough-road",
      status: "finished",
      timestamps: {
        startedAt: "2026-05-19T10:00:00.000Z",
        finishedAt: "2026-05-19T10:00:02.000Z",
      },
      streams: {
        motion: [
          { timestamp: 0, acceleration: { x: 0, y: 0, z: 0.1 } },
          { timestamp: 250, acceleration: { x: 0, y: 0, z: 1.7 } },
          { timestamp: 500, acceleration: { x: 0, y: 0, z: -1.8 } },
          { timestamp: 750, acceleration: { x: 0, y: 0, z: 1.9 } },
          { timestamp: 1000, acceleration: { x: 0, y: 0, z: -1.6 } },
          { timestamp: 1250, acceleration: { x: 0, y: 0, z: 0.2 } },
        ],
        gps: [
          {
            timestamp: 250,
            latitude: 0,
            longitude: 0,
            speedMetersPerSecond: 10.2,
            accuracyMeters: 8,
          },
          {
            timestamp: 1000,
            latitude: 0,
            longitude: 0.001,
            speedMetersPerSecond: 8.6,
            accuracyMeters: 8,
          },
        ],
      },
    }),
  });

  assert.match(html, /Rough-road segment/);
  assert.match(html, /Driver Control/);
  assert.match(html, /speed was reduced/i);
  assert.match(html, /Start speed/);
  assert.match(html, /36\.7 km\/h/);
  assert.match(html, /End speed/);
  assert.match(html, /31\.0 km\/h/);
  assert.match(html, /Speed response/);
  assert.match(html, /Reduced/);
  assert.doesNotMatch(html, /safety|danger|fuel economy|efficiency/i);
});

test("Comfort Report screen separates Raw View, Trusted View, Passenger Comfort, and Driver Control", () => {
  const html = renderAppShell(createAppShell("comfort-report"), null, {
    activeTrip: compactTripFromMotionFixture({
      tripId: "trip-index",
      status: "finished",
      timestamps: {
        startedAt: "2026-05-19T10:00:00.000Z",
        finishedAt: "2026-05-19T10:00:04.000Z",
      },
      confidenceMarkers: [
        {
          type: "moved-phone",
          severity: "high",
          reason: "Stopped-phone calibration detected a placement change while parked.",
        },
      ],
      streams: {
        motion: [
          { timestamp: 0, acceleration: { x: 0, y: 0, z: 0.1 } },
          ...heldMotion(250, 1_500, { y: -3.2, z: 0.1 }),
          { timestamp: 1750, acceleration: { x: 0, y: 0, z: 1.8 } },
          { timestamp: 2000, acceleration: { x: 0, y: 0, z: -1.9 } },
          { timestamp: 2250, acceleration: { x: 0, y: 0, z: 2.1 } },
          { timestamp: 2500, acceleration: { x: 0, y: 0, z: -1.7 } },
          { timestamp: 2750, acceleration: { x: 0, y: 0, z: 1.6 } },
          { timestamp: 3000, acceleration: { x: 0, y: 0, z: 0.2 } },
        ],
        gps: [
          {
            timestamp: 1750,
            latitude: 0,
            longitude: 0,
            speedMetersPerSecond: 11.9,
            accuracyMeters: 8,
          },
          {
            timestamp: 2750,
            latitude: 0,
            longitude: 0.001,
            speedMetersPerSecond: 9.7,
            accuracyMeters: 8,
          },
        ],
      },
    }),
  });

  assert.match(html, /Raw View/);
  assert.match(html, /captured Trip summaries and every detected Comfort Event before confidence weighting/);
  assert.match(html, /Motion readings outside Comfort Events are counted but not kept/);
  assert.match(html, /<dt>Motion Samples Observed<\/dt>\s*<dd>32<\/dd>/);
  assert.match(html, /<dt>Event Samples Kept<\/dt>\s*<dd>0<\/dd>/);
  assert.doesNotMatch(html, /raw Trip data|raw motion stream/i);
  assert.match(html, /Trusted View/);
  assert.match(html, /Experimental Comfort Index/);
  // Comfort Index v2: a 4-second Trip is scored over the 5-minute floor, so a
  // hard braking (3.2 / 2.7 → 1.19×) and a rough-road segment (2.1 / 1.5 →
  // 1.4×) give impact 95.6 per 10 minutes: Raw 38, Trusted (× 0.45) 65.
  assert.match(html, /<dt>Experimental Comfort Index<\/dt>\s*<dd>38<\/dd>/);
  assert.match(html, /<dt>Classification<\/dt>\s*<dd>Uncomfortable<\/dd>/);
  assert.match(html, /<dt>Experimental Comfort Index<\/dt>\s*<dd>65<\/dd>/);
  assert.match(html, /<dt>Classification<\/dt>\s*<dd>Mixed comfort<\/dd>/);
  assert.match(html, /<dt>Index version<\/dt>\s*<dd>comfort-index-v2<\/dd>/);
  assert.match(html, /Passenger Comfort/);
  assert.match(html, /Driver Control/);
  assert.match(html, /Confidence Markers/);
  assert.match(html, /Moved phone/);
  assert.match(html, /speed was reduced/i);
  assert.doesNotMatch(html, /safety|danger|fuel economy|efficiency/i);
});

test("Comfort Report screen offers JSON export with a sensitive route-data warning", () => {
  const html = renderAppShell(createAppShell("comfort-report"), null, {
    activeTrip: compactTripFromMotionFixture({
      tripId: "trip-export",
      status: "finished",
      timestamps: {
        startedAt: "2026-05-19T10:00:00.000Z",
        finishedAt: "2026-05-19T10:02:00.000Z",
      },
      confidenceMarkers: [],
      streams: {
        motion: [],
        gps: [
          {
            timestamp: 0,
            latitude: -34.9285,
            longitude: 138.6007,
            accuracyMeters: 8,
          },
        ],
      },
    }),
  });

  assert.match(html, /Export Trip JSON/);
  assert.match(html, /data-action="export-json"/);
  assert.match(html, /sensitive full route data/i);
  assert.match(html, /precise location history/i);
});

test("Comfort Report screen renders Trip Review controls for Event Labels and whole-Trip review", () => {
  const html = renderAppShell(createAppShell("comfort-report"), null, {
    activeTrip: tripForReview(),
  });

  assert.match(html, /Trip Review/);
  assert.match(html, /Event Labels/);
  assert.match(html, /Correct/);
  assert.match(html, /False positive/);
  assert.match(html, /Too mild/);
  assert.match(html, /Too severe/);
  assert.match(html, /Perceived comfort/);
  assert.match(html, /Perceived app accuracy/);
  assert.match(html, /Missed Comfort Events/);
  assert.match(html, /Review notes/);
  assert.match(html, /data-trip-review-action="save"/);
  assert.match(html, /eventLabel:hard-braking-600-1450-0/);
});

test("Comfort Report screen renders a saved Trip Review summary", () => {
  const html = renderAppShell(createAppShell("comfort-report"), null, {
    activeTrip: compactTripFromMotionFixture({
      ...tripForReview(),
      tripReview: {
        tripId: "trip-review-ui",
        submittedAt: "2026-05-19T10:20:00.000Z",
        eventLabels: [
          {
            eventId: "hard-braking-600-1450-0",
            eventType: "hard-braking",
            eventStartedAtMs: 600,
            eventEndedAtMs: 1450,
            label: "correct",
            note: "Passenger felt this one.",
          },
        ],
        overall: {
          perceivedComfort: "mixed",
          perceivedAccuracy: "mostly-accurate",
          missedComfortEvents: "One small bump near the end.",
          notes: "Try the same route again.",
        },
      },
    }),
  });

  assert.match(html, /Saved Trip Review/);
  assert.match(html, /Mostly accurate/);
  assert.match(html, /Passenger felt this one/);
  assert.match(html, /One small bump near the end/);
  assert.match(html, /Try the same route again/);
});

const TEXTAREA_BREAKOUT = "</textarea><img src=x onerror=alert(1)>";
const ATTRIBUTE_BREAKOUT = '" onmouseover="x';
const HOSTILE_TEXT = `${TEXTAREA_BREAKOUT}${ATTRIBUTE_BREAKOUT}`;
const ESCAPED_HOSTILE_TEXT =
  "&lt;/textarea&gt;&lt;img src=x onerror=alert(1)&gt;&quot; onmouseover=&quot;x";

function tripWithHostileText() {
  return {
    ...tripForReview(),
    confidenceMarkers: [{ type: "moved-phone", severity: "high", reason: HOSTILE_TEXT }],
    tripReview: {
      tripId: "trip-review-ui",
      submittedAt: "2026-05-19T10:20:00.000Z",
      eventLabels: [
        {
          eventId: "hard-braking-600-1450-0",
          eventType: "hard-braking",
          eventStartedAtMs: 600,
          eventEndedAtMs: 1450,
          label: "correct",
          note: HOSTILE_TEXT,
        },
      ],
      overall: {
        perceivedComfort: "mixed",
        perceivedAccuracy: "mostly-accurate",
        missedComfortEvents: HOSTILE_TEXT,
        notes: HOSTILE_TEXT,
      },
    },
  };
}

test("Comfort Report screen escapes stored Trip text instead of rendering it as HTML", () => {
  const html = renderAppShell(createAppShell("comfort-report"), null, {
    activeTrip: tripWithHostileText(),
  });

  assert.doesNotMatch(html, /<img/i);
  assert.doesNotMatch(html, /<\/textarea><img/i);
  assert.doesNotMatch(html, /" onmouseover="/);
  assert.equal(html.split("</textarea>").length - 1, html.split("<textarea").length - 1);
  // Confidence Marker reason, saved event note, saved missed events, saved notes,
  // plus the event note and two whole-Trip textareas.
  assert.equal(html.split(ESCAPED_HOSTILE_TEXT).length - 1, 7);
});

test("Trip Review textareas round-trip escaped stored text", () => {
  const html = renderAppShell(createAppShell("comfort-report"), null, {
    activeTrip: tripWithHostileText(),
  });

  for (const name of ["missedComfortEvents", "notes", "eventNote:hard-braking-600-1450-0"]) {
    const match = html.match(new RegExp(`<textarea name="${name}" rows="2">([\\s\\S]*?)</textarea>`));

    assert.ok(match, `expected textarea ${name}`);
    assert.equal(match[1], ESCAPED_HOSTILE_TEXT);
    assert.equal(decodeHtmlText(match[1]), HOSTILE_TEXT);
  }
});

test("Comfort Report screen escapes stored values used in attributes and status labels", () => {
  const trip = tripWithHostileText();

  trip.confidenceMarkers = [
    { type: { not: "a string" }, severity: 3, reason: "Placement changed." },
    { type: 'moved" autofocus onfocus="alert(1)', severity: "-", reason: "Placement changed." },
  ];

  const html = renderAppShell(createAppShell("comfort-report"), null, { activeTrip: trip });

  assert.match(html, /\[object Object\]/);
  assert.match(html, /<dd>3<\/dd>/);
  assert.match(html, /aria-label="Moved&quot; autofocus onfocus=&quot;alert\(1\) confidence marker"/);
  assert.doesNotMatch(html, /" autofocus onfocus="/);
});

test("Interrupted Trip recovery escapes the stored start timestamp", () => {
  const html = renderAppShell(createAppShell("start"), null, {
    recovery: {
      hasInterruptedTrip: true,
      trip: { timestamps: { startedAt: TEXTAREA_BREAKOUT } },
      actions: ["continue", "finish", "discard"],
    },
  });

  assert.doesNotMatch(html, /<img/i);
  assert.match(html, /Started &lt;\/textarea&gt;&lt;img src=x onerror=alert\(1\)&gt;/);
});

function decodeHtmlText(text) {
  return text
    .replaceAll("&lt;", "<")
    .replaceAll("&gt;", ">")
    .replaceAll("&quot;", '"')
    .replaceAll("&#39;", "'")
    .replaceAll("&amp;", "&");
}

test("recording status labels each Storage state and escapes the status values", () => {
  const status = (storage) =>
    renderAppShell(createAppShell("recording"), null, {
      recordingStatus: {
        status: "<b>recording</b>",
        motionSamplesObserved: 10,
        eventSamplesKept: 3,
        comfortEvents: 1,
        gpsSamples: 0,
        storage,
      },
    });

  assert.match(status("saved"), /<dt>Storage<\/dt>\s*<dd>Saved<\/dd>/);
  assert.match(status("memory-only"), /<dt>Storage<\/dt>\s*<dd>Memory only<\/dd>/);
  assert.match(status("tight"), /<dt>Storage<\/dt>\s*<dd>Tight<\/dd>/);
  assert.match(status("failed"), /<dt>Storage<\/dt>\s*<dd>Not saved<\/dd>/);
  assert.match(status(null), /<dt>Storage<\/dt>\s*<dd>Not saved yet<\/dd>/);
  assert.match(status("saved"), /<dt>Event Samples Kept<\/dt>\s*<dd>3<\/dd>/);
  assert.match(status("saved"), /<dt>Wake Lock<\/dt>\s*<dd>Unavailable<\/dd>/);
  assert.match(status("saved"), /&lt;b&gt;recording&lt;\/b&gt;/);
});

const RECORDING_STATUS = {
  status: "recording",
  motionSamplesObserved: 99,
  eventSamplesKept: 0,
  comfortEvents: 0,
  gpsSamples: 4,
  storage: "memory-only",
};

test("recording live view renders only the status region and Comfort Signal cue, matching the full screen", () => {
  const shell = createAppShell("recording");
  const tripRecording = {
    recordingStatus: RECORDING_STATUS,
    comfortSignal: { level: 0.4, tone: "noticeable" },
    showComfortSignal: true,
    wakeLock: { state: "active", label: "Active" },
  };
  const live = renderRecordingLiveView(shell, tripRecording);
  const full = renderAppShell(shell, null, tripRecording);

  assert.equal(live.cueClass, "comfort-cue comfort-cue-noticeable");
  assert.equal(live.panelClass, undefined, "the panel class no longer changes while recording");
  assert.match(live.statusHtml, /^<dl[^>]+data-region="recording-status"/);
  assert.doesNotMatch(live.statusHtml, /Finish Trip|data-action="primary"/);
  assert.ok(full.includes(live.statusHtml));
  assert.ok(full.includes(`class="${live.cueClass}" data-region="comfort-cue"`));
  assert.deepEqual(renderRecordingLiveView(createAppShell("start"), tripRecording).statusHtml, "");
  assert.equal(renderRecordingLiveView(createAppShell("start"), tripRecording).cueClass, null);
});

test("recording screen with the live Comfort Signal off shows no cue and no Comfort Signal classes", () => {
  const shell = createAppShell("recording");
  const tripRecording = {
    recordingStatus: RECORDING_STATUS,
    // Even a stray Comfort Signal is not shown while the setting is off.
    comfortSignal: { level: 1, tone: "strong" },
    showComfortSignal: false,
  };
  const html = renderAppShell(shell, null, tripRecording);

  assert.match(html, /<section class="app-panel" aria-labelledby="screen-title">/);
  assert.doesNotMatch(html, /comfort-signal-|comfort-cue|data-region="comfort-cue"/);
  assert.equal(renderRecordingLiveView(shell, tripRecording).cueClass, null);
  assert.equal(renderRecordingLiveView(shell, { recordingStatus: RECORDING_STATUS }).cueClass, null);
});

test("recording screen with the live Comfort Signal on shows a small tone cue without recolouring the panel", () => {
  const html = renderAppShell(createAppShell("recording"), null, {
    recordingStatus: { ...RECORDING_STATUS, storage: "saved" },
    comfortSignal: { level: 0.9, tone: "strong" },
    showComfortSignal: true,
  });

  assert.match(html, /<div class="comfort-cue comfort-cue-strong" data-region="comfort-cue" aria-hidden="true"><\/div>/);
  assert.match(html, /<section class="app-panel" aria-labelledby="screen-title">/);
  assert.doesNotMatch(html, /comfort-signal-/);
  assert.match(html, /data-action="primary">Finish Trip/);
  assert.doesNotMatch(html, /Comfort Index/);
  assert.doesNotMatch(html, /safety/i);
  assert.doesNotMatch(html, /warning/i);
});

test("the Comfort Signal cue only uses known tone classes", () => {
  const live = renderRecordingLiveView(createAppShell("recording"), {
    recordingStatus: RECORDING_STATUS,
    comfortSignal: { tone: '"><script>' },
    showComfortSignal: true,
  });

  assert.equal(live.cueClass, "comfort-cue comfort-cue-calm");
});

test("start screen offers the live Comfort Signal toggle, off by default, near the mounting modes", () => {
  const off = renderAppShell(createAppShell("start"));
  const on = renderAppShell(createAppShell("start"), null, { showComfortSignal: true });

  assert.match(off, /data-action="toggle-comfort-signal" aria-pressed="false"[^>]*>\s*Live Comfort Signal: Off/);
  assert.match(on, /data-action="toggle-comfort-signal" aria-pressed="true"[^>]*>\s*Live Comfort Signal: On/);
  assert.match(off, /Shows a small cue while recording\. Leave off if the driver can see the screen\./);
  const toggleAt = off.indexOf("toggle-comfort-signal");
  assert.ok(off.indexOf('data-mounting-mode="horizontal-console"') < toggleAt, "after the mounting modes");
  assert.ok(toggleAt < off.indexOf('data-action="primary"'), "before Start Trip");
  assert.doesNotMatch(renderAppShell(createAppShell("recording")), /toggle-comfort-signal/);
  assert.doesNotMatch(renderAppShell(createAppShell("comfort-report")), /toggle-comfort-signal/);
});

test("static entrypoint mounts the app shell with a browser module", async () => {
  const html = await readFile(new URL("../index.html", import.meta.url), "utf8");

  assert.match(html, /<main[^>]+id="app"/);
  assert.match(html, /<script type="module" src="\.\/src\/main\.js"><\/script>/);
});

test("static entrypoint declares a restrictive Content Security Policy", async () => {
  const html = await readFile(new URL("../index.html", import.meta.url), "utf8");
  const csp = html.match(/<meta http-equiv="Content-Security-Policy" content="([^"]+)">/)?.[1];

  assert.ok(csp, "expected a CSP meta tag");
  assert.match(csp, /default-src 'self'/);
  assert.match(csp, /script-src 'self'(;|$)/);
  assert.match(csp, /object-src 'none'/);
  assert.match(csp, /base-uri 'none'/);
  assert.doesNotMatch(csp, /unsafe-inline|unsafe-eval/);
});

test("project exposes local development and test commands", async () => {
  const packageJson = JSON.parse(
    await readFile(new URL("../package.json", import.meta.url), "utf8"),
  );

  assert.equal(packageJson.scripts.dev, "node scripts/serve-static.js");
  assert.equal(packageJson.scripts.test, "node --test");
});

function tripForReview() {
  return compactTripFromMotionFixture({
    tripId: "trip-review-ui",
    status: "finished",
    timestamps: {
      startedAt: "2026-05-19T10:00:00.000Z",
      finishedAt: "2026-05-19T10:00:04.000Z",
    },
    confidenceMarkers: [],
    streams: {
      motion: [
        { timestamp: 0, acceleration: { x: 0, y: 0, z: 0.1 } },
        ...heldMotion(250, 1_500, { y: -3.2, z: 0.1 }),
      ],
      gps: [],
    },
  });
}

test("app shell renders action errors and storage notices escaped with a dismiss control", () => {
  const html = renderAppShell(createAppShell(), null, {
    error: formatActionError(new Error("<img src=x onerror=alert(1)>")),
    notices: ["A stored Trip could not be read & was discarded.", "<script>x</script>"],
  });

  assert.match(html, /role="status"/);
  assert.match(html, /That did not work \(&lt;img src=x onerror=alert\(1\)&gt;\)\. You can try again\./);
  assert.match(html, /could not be read &amp; was discarded\./);
  assert.match(html, /&lt;script&gt;x&lt;\/script&gt;/);
  assert.doesNotMatch(html, /<img|<script/);
  assert.match(html, /data-action="dismiss-notices"/);
});

test("app shell omits the notice area when there is nothing to report", () => {
  const html = renderAppShell(createAppShell(), null, { notices: [] });

  assert.doesNotMatch(html, /app-notices/);
});

test("start screen shows a permission error message escaped in diagnostics", () => {
  const html = renderAppShell(createAppShell(), {
    motion: { availability: "available", permission: "error", message: "<b>gesture</b>" },
    orientation: { availability: "available", permission: "granted" },
    gyroscope: { availability: "unavailable", permission: "unavailable" },
    gps: { availability: "available", permission: "denied", active: false, message: "User denied" },
  });

  assert.match(html, /Error \(&lt;b&gt;gesture&lt;\/b&gt;\)/);
  assert.match(html, /Denied \(User denied\)/);
});

test("start screen shows a calm calibrating state with Start Trip disabled", () => {
  const html = renderAppShell(createAppShell("start"), null, {
    calibration: { status: "calibrating", mountingMode: "fixed-mount" },
    recovery: { hasInterruptedTrip: true, trip: { timestamps: {} }, actions: ["continue"] },
  });

  assert.match(html, /aria-label="Calibration"/);
  assert.match(html, /Keep the car stopped and the phone still/);
  assert.match(html, /data-action="primary" disabled>Calibrating/);
  assert.doesNotMatch(html, /data-mounting-mode=/, "mounting mode is fixed while calibrating");
  assert.doesNotMatch(html, /toggle-comfort-signal/, "the Comfort Signal setting is hidden while calibrating");
  assert.doesNotMatch(html, /data-trip-recovery=/);
  assert.doesNotMatch(html, /data-calibration=/);
});

test("start screen shows escaped calibration warnings with Calibrate again and Start anyway", () => {
  const html = renderAppShell(createAppShell("start"), null, {
    calibration: {
      status: "needs-decision",
      mountingMode: "fixed-mount",
      result: { warnings: ["Phone <b>moved</b> & slipped"] },
    },
  });

  assert.match(html, /Calibration warnings/);
  assert.match(html, /<li>Phone &lt;b&gt;moved&lt;\/b&gt; &amp; slipped<\/li>/);
  assert.match(html, /data-calibration="again">Calibrate again</);
  assert.match(html, /data-calibration="start-anyway">Start anyway \(lower confidence\)</);
  assert.match(html, /data-mounting-mode="horizontal-console"/, "mounting mode can change before calibrating again");
  assert.doesNotMatch(html, /data-action="primary"/, "the warning actions replace Start Trip");
});

test("calibration state is not shown off the start screen", () => {
  const html = renderAppShell(createAppShell("comfort-report"), null, {
    calibration: { status: "calibrating" },
  });

  assert.doesNotMatch(html, /aria-label="Calibration"/);
  assert.match(html, /data-action="primary">Review Report/);
});

const STORED_TRIPS = [
  {
    tripId: "trip-new",
    startedAt: "2026-05-03T09:00:00.000Z",
    finishedAt: "2026-05-03T09:12:05.000Z",
    durationSeconds: 725,
    comfortEventCount: 1,
    hasTripReview: true,
  },
  {
    tripId: "trip-old",
    startedAt: "2026-05-01T09:00:00.000Z",
    finishedAt: "2026-05-01T09:00:40.000Z",
    durationSeconds: 40,
    comfortEventCount: 3,
    hasTripReview: false,
  },
];

test("start screen lists stored Trips with start time, duration, event count, Open and Delete", () => {
  const html = renderAppShell(createAppShell(), null, { storedTrips: STORED_TRIPS });

  assert.match(html, /aria-label="Stored Trips"/);
  assert.match(html, /<h2>Stored Trips<\/h2>/);
  assert.match(html, new RegExp(`<time datetime="2026-05-03T09:00:00.000Z">${formatTripStart("2026-05-03T09:00:00.000Z")}</time>`));
  assert.match(html, /12 min 5 sec/);
  assert.match(html, /1 Comfort Event · Reviewed/);
  assert.match(html, /0 min 40 sec/);
  assert.match(html, /3 Comfort Events/);
  assert.match(html, /data-stored-trip="open" data-trip-id="trip-new">Open</);
  assert.match(html, /data-stored-trip="delete" data-trip-id="trip-old">Delete</);
  assert.doesNotMatch(html, /Confirm delete/);
  assert.ok(html.indexOf("trip-new") < html.indexOf("trip-old"), "keeps the given newest-first order");
});

test("stored Trips appear below interrupted Trip recovery and only on the start screen", () => {
  const recovery = {
    hasInterruptedTrip: true,
    trip: { timestamps: { startedAt: "2026-05-19T09:00:00.000Z" } },
    actions: ["continue", "finish", "discard"],
  };
  const html = renderAppShell(createAppShell(), null, { recovery, storedTrips: STORED_TRIPS });

  assert.ok(html.indexOf('aria-label="Interrupted Trip"') < html.indexOf('aria-label="Stored Trips"'));
  assert.doesNotMatch(renderAppShell(createAppShell("comfort-report"), null, { storedTrips: STORED_TRIPS }), /Stored Trips/);
  assert.doesNotMatch(
    renderAppShell(createAppShell(), null, { storedTrips: STORED_TRIPS, calibration: { status: "calibrating" } }),
    /Stored Trips/,
  );
});

test("Delete asks for confirmation in the row before a stored Trip is deleted", () => {
  const shell = createAppShell();

  shell.requestTripDeletion("trip-old");
  const html = renderAppShell(shell, null, { storedTrips: STORED_TRIPS });

  assert.equal(shell.pendingTripDeletionId, "trip-old");
  assert.match(html, /data-stored-trip="confirm-delete" data-trip-id="trip-old">Confirm delete</);
  assert.match(html, /data-stored-trip="cancel-delete" data-trip-id="trip-old">Cancel</);
  assert.doesNotMatch(html, /data-stored-trip="open" data-trip-id="trip-old"/);
  assert.match(html, /data-stored-trip="delete" data-trip-id="trip-new">Delete</, "other rows are unchanged");
  assert.equal((html.match(/Confirm delete/g) ?? []).length, 1);

  shell.cancelTripDeletion();
  assert.doesNotMatch(renderAppShell(shell, null, { storedTrips: STORED_TRIPS }), /Confirm delete/);

  shell.requestTripDeletion("trip-new");
  shell.goToScreen("start");
  assert.equal(shell.pendingTripDeletionId, null, "navigating clears a pending delete");
});

test("stored Trip values are escaped in text and attributes", () => {
  const html = renderAppShell(createAppShell(), null, {
    storedTrips: [
      {
        tripId: '"><img src=x onerror=alert(1)>',
        startedAt: "<script>alert(1)</script>",
        finishedAt: null,
        durationSeconds: 0,
        comfortEventCount: 0,
        hasTripReview: false,
      },
    ],
  });

  assert.doesNotMatch(html, /<img src=x/);
  assert.doesNotMatch(html, /<script>/);
  assert.match(html, /data-trip-id="&quot;&gt;&lt;img src=x onerror=alert\(1\)&gt;"/);
  assert.match(html, /&lt;script&gt;alert\(1\)&lt;\/script&gt;/);
});

test("start screen shows a calm empty state when no finished Trips are stored", () => {
  const html = renderAppShell(createAppShell(), null, { storedTrips: [] });

  assert.match(html, /<h2>Stored Trips<\/h2>/);
  assert.match(html, /No finished Trips are stored on this device yet\./);
  assert.doesNotMatch(html, /data-stored-trip=/);
});

test("start screen tells the user precise location is recorded and stays on the device before Start", () => {
  const html = renderAppShell(createAppShell());

  assert.equal(
    LOCATION_NOTICE,
    "Backseat Inspector records your precise location during a Trip. It stays on this device unless you export it.",
  );
  assert.match(html, /class="location-notice">Backseat Inspector records your precise location during a Trip\. It stays on this device unless you export it\.</);
  assert.ok(html.indexOf("location-notice") < html.indexOf('data-action="primary"'), "the notice comes before Start Trip");
  assert.doesNotMatch(renderAppShell(createAppShell("recording")), /location-notice/);
});

test("stored Trip start times are formatted as local date and time", () => {
  const date = new Date("2026-05-03T09:07:00.000Z");
  const pad = (value) => String(value).padStart(2, "0");

  assert.equal(
    formatTripStart("2026-05-03T09:07:00.000Z"),
    `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`,
  );
  assert.equal(formatTripStart("not a date"), "not a date");
  assert.equal(formatTripStart(null), "Unknown start");
});
