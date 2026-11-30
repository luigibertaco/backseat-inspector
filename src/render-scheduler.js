export const DEFAULT_RENDER_INTERVAL_MS = 250;

/**
 * Coalesces render requests into at most one render per `intervalMs`.
 *
 * - Leading edge: a request made when no render happened in the last
 *   `intervalMs` renders immediately (synchronously).
 * - Trailing edge: requests made inside the interval are folded into one
 *   render scheduled for `lastRenderAt + intervalMs`, so the latest state is
 *   shown at most `intervalMs` after it changed.
 * - `flush()` runs a pending trailing render now; `cancel()` drops it.
 *
 * The clock and timer functions are injectable so cadence can be tested with
 * fake time.
 */
export function createRenderScheduler({
  render,
  intervalMs = DEFAULT_RENDER_INTERVAL_MS,
  now = () => globalThis.performance?.now?.() ?? Date.now(),
  setTimer = (callback, delayMs) => globalThis.setTimeout(callback, delayMs),
  clearTimer = (handle) => globalThis.clearTimeout(handle),
} = {}) {
  if (typeof render !== "function") {
    throw new Error("Render scheduler requires a render function.");
  }

  let lastRenderAt = -Infinity;
  let timer = null;

  return {
    request() {
      if (timer !== null) {
        return;
      }

      const waitMs = lastRenderAt + intervalMs - now();

      if (waitMs <= 0) {
        run();
        return;
      }

      timer = setTimer(() => {
        timer = null;
        run();
      }, waitMs);
    },
    flush() {
      if (timer !== null) {
        cancelTimer();
        run();
      }
    },
    cancel() {
      cancelTimer();
    },
    get pending() {
      return timer !== null;
    },
  };

  function run() {
    lastRenderAt = now();
    render();
  }

  function cancelTimer() {
    if (timer !== null) {
      clearTimer(timer);
      timer = null;
    }
  }
}
