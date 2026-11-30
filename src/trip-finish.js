/**
 * Finishes a recording Trip in a fixed order, so the final save happens on a
 * stable boundary and nothing traps the user on the recording screen:
 *
 * 1. stop browser capture (no new readings reach the recorder);
 * 2. finish the Trip in the recorder (stable `finishedAt`, force-finalized
 *    Comfort Events, storage-budget trim, final save attempt; a failed save
 *    resolves with the in-memory Trip and a Confidence Marker);
 * 3. release the wake lock, only after the final save was attempted, so the
 *    screen stays awake mid-save. A release failure is reported to `onError`
 *    and never blocks the Comfort Report.
 *
 * `finish()` called again while finishing returns the same promise, so the
 * finish action cannot double-submit.
 */
export function createTripFinisher({
  stopCapture = () => {},
  finishTrip,
  releaseWakeLock = async () => {},
  onError = () => {},
} = {}) {
  let inFlight = null;

  return {
    get isFinishing() {
      return inFlight !== null;
    },
    finish() {
      inFlight ??= run().finally(() => {
        inFlight = null;
      });
      return inFlight;
    },
  };

  async function run() {
    try {
      stopCapture();
    } catch (error) {
      // The recorder finalizes synchronously, so its boundary stays stable.
      onError(error);
    }

    try {
      return await finishTrip();
    } finally {
      try {
        await releaseWakeLock();
      } catch (error) {
        onError(error);
      }
    }
  }
}
