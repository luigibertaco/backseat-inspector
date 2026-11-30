/**
 * Checkpoints the active Trip when the page is hidden or unloaded, the
 * likeliest moments for an interruption. `pagehide` is listed as well as
 * `visibilitychange` because Safari fires it more reliably than unload, and
 * either may fire without the other. When both fire back to back the second
 * checkpoint does not write again: a checkpoint writes only unsaved changes
 * and shares a write that is still in flight.
 *
 * Returns a function that removes the listeners.
 */
export function bindTripPersistenceLifecycle({
  document,
  window,
  getRecorder,
  onError = (error) => console.error(error),
} = {}) {
  const checkpoint = () => {
    const recorder = getRecorder?.();

    if (!recorder) {
      return;
    }

    // Called synchronously so a synchronous store (localStorage) is written
    // before the page is frozen or unloaded.
    try {
      Promise.resolve(recorder.checkpoint()).catch(onError);
    } catch (error) {
      onError(error);
    }
  };
  const onVisibilityChange = () => {
    if (document?.visibilityState === "hidden") {
      checkpoint();
    }
  };

  document?.addEventListener?.("visibilitychange", onVisibilityChange);
  window?.addEventListener?.("pagehide", checkpoint);

  return () => {
    document?.removeEventListener?.("visibilitychange", onVisibilityChange);
    window?.removeEventListener?.("pagehide", checkpoint);
  };
}
