import test from "node:test";
import assert from "node:assert/strict";

import { createAppShell, renderAppShell, renderRecordingLiveView } from "../src/app-shell.js";
import { patchRecordingLiveView } from "../src/live-view-patch.js";

const STATUS = {
  status: "recording",
  motionSamplesObserved: 1,
  eventSamplesKept: 0,
  comfortEvents: 0,
  gpsSamples: 0,
  storage: "saved",
};

// A minimal stand-in for the recording screen's DOM: the regions the patch
// may touch, plus the Finish button it must leave alone.
function createRecordingRoot({ cueClass = null } = {}) {
  const statusRegion = { outerHTML: "<dl data-region=\"recording-status\"></dl>", replaced: 0 };
  const cue = cueClass ? { className: cueClass } : null;
  const finishButton = { id: "finish" };
  let statusHtml = statusRegion.outerHTML;

  Object.defineProperty(statusRegion, "outerHTML", {
    get: () => statusHtml,
    set(value) {
      statusHtml = value;
      statusRegion.replaced += 1;
    },
  });

  return {
    statusRegion,
    cue,
    finishButton,
    querySelector(selector) {
      return (
        {
          "[data-region='recording-status']": statusRegion,
          "[data-region='comfort-cue']": cue,
          "[data-action='primary']": finishButton,
        }[selector] ?? null
      );
    },
  };
}

test("a live patch updates the Comfort Signal cue tone in place without recreating the Finish button", () => {
  const shell = createAppShell("recording");
  const root = createRecordingRoot({ cueClass: "comfort-cue comfort-cue-calm" });
  const finishButton = root.querySelector("[data-action='primary']");
  const view = renderRecordingLiveView(shell, {
    recordingStatus: STATUS,
    comfortSignal: { tone: "uncomfortable" },
    showComfortSignal: true,
  });

  const first = patchRecordingLiveView(root, view, null);

  assert.equal(first.fullRender, false);
  assert.equal(root.cue.className, "comfort-cue comfort-cue-uncomfortable");
  assert.equal(root.statusRegion.replaced, 1);
  assert.equal(root.querySelector("[data-action='primary']"), finishButton);

  // Unchanged status markup is not replaced again.
  const second = patchRecordingLiveView(root, view, first.statusHtml);
  assert.equal(second.fullRender, false);
  assert.equal(root.statusRegion.replaced, 1);
});

test("a live patch with the Comfort Signal off leaves the screen without a cue", () => {
  const root = createRecordingRoot();
  const view = renderRecordingLiveView(createAppShell("recording"), {
    recordingStatus: STATUS,
    showComfortSignal: false,
  });

  assert.equal(patchRecordingLiveView(root, view, null).fullRender, false);
  assert.equal(root.cue, null);
});

test("a live patch asks for a full render when the screen does not match the live view", () => {
  const shell = createAppShell("recording");
  const on = renderRecordingLiveView(shell, { recordingStatus: STATUS, comfortSignal: { tone: "calm" }, showComfortSignal: true });
  const off = renderRecordingLiveView(shell, { recordingStatus: STATUS, showComfortSignal: false });

  assert.equal(patchRecordingLiveView(createRecordingRoot(), on).fullRender, true, "cue expected but missing");
  assert.equal(
    patchRecordingLiveView(createRecordingRoot({ cueClass: "comfort-cue comfort-cue-calm" }), off).fullRender,
    true,
    "cue shown but not expected",
  );
  assert.equal(patchRecordingLiveView({ querySelector: () => null }, off).fullRender, true, "no status region");
});

test("the full recording screen contains exactly the regions the live patch updates", () => {
  const html = renderAppShell(createAppShell("recording"), null, {
    recordingStatus: STATUS,
    comfortSignal: { tone: "calm" },
    showComfortSignal: true,
  });

  assert.equal(html.match(/data-region="comfort-cue"/g).length, 1);
  assert.equal(html.match(/data-region="recording-status"/g).length, 1);
});
