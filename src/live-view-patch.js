/**
 * Applies a recording live view (see `renderRecordingLiveView`) to the
 * recording screen in place: updates the Comfort Signal cue's class and
 * replaces the status region only when its markup changed. Nothing else is
 * touched, so the Finish button keeps its identity.
 *
 * Returns `{ fullRender: true }` when the screen does not match the live view
 * (no status region, or the cue's presence differs: it is shown for the whole
 * Trip or not at all) and the caller should render the screen fully;
 * otherwise `{ fullRender: false, statusHtml }` with the markup now shown.
 */
export function patchRecordingLiveView(root, { cueClass, statusHtml }, lastStatusHtml = null) {
  const statusRegion = root.querySelector("[data-region='recording-status']");
  const cue = root.querySelector("[data-region='comfort-cue']");

  if (!statusRegion || Boolean(cue) !== Boolean(cueClass)) {
    return { fullRender: true };
  }

  if (cue && cue.className !== cueClass) {
    cue.className = cueClass;
  }

  if (statusHtml !== lastStatusHtml) {
    statusRegion.outerHTML = statusHtml;
  }

  return { fullRender: false, statusHtml };
}
