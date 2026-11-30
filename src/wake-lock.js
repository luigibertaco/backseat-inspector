const ACTIVE = "active";
const RELEASED = "released";
const UNAVAILABLE = "unavailable";

export function createWakeLockController({
  wakeLock = null,
  document = null,
  onChange = () => {},
} = {}) {
  let state = wakeLock?.request ? RELEASED : UNAVAILABLE;
  let sentinel = null;
  let wanted = false;
  let visibilityListener = null;

  return {
    async request() {
      wanted = true;

      if (!wakeLock?.request) {
        state = UNAVAILABLE;
        notifyChange();
        return this.snapshot();
      }

      try {
        const requested = await wakeLock.request("screen");

        if (!wanted) {
          await requested?.release?.();
          return this.snapshot();
        }

        sentinel = requested;
        state = ACTIVE;
        requested.addEventListener?.("release", () => {
          if (sentinel !== requested) {
            return;
          }

          sentinel = null;
          state = RELEASED;
          notifyChange();
        });
      } catch {
        state = UNAVAILABLE;
      }

      notifyChange();
      return this.snapshot();
    },
    bindVisibilityRecovery() {
      if (visibilityListener || !document?.addEventListener) {
        return;
      }

      visibilityListener = () => this.recoverIfVisible();
      document.addEventListener("visibilitychange", visibilityListener);
    },
    unbindVisibilityRecovery() {
      if (!visibilityListener) {
        return;
      }

      document?.removeEventListener?.("visibilitychange", visibilityListener);
      visibilityListener = null;
    },
    async recoverIfVisible() {
      if (wanted && document?.visibilityState === "visible" && state === RELEASED) {
        return this.request();
      }

      return this.snapshot();
    },
    async release() {
      wanted = false;
      this.unbindVisibilityRecovery();
      const released = sentinel;
      sentinel = null;
      await released?.release?.();

      state = RELEASED;
      notifyChange();
      return this.snapshot();
    },
    snapshot() {
      return {
        state,
        label: formatWakeLockState(state),
      };
    },
  };

  function notifyChange() {
    onChange({
      state,
      label: formatWakeLockState(state),
    });
  }
}

export function createBrowserWakeLockController(browser = globalThis, options = {}) {
  return createWakeLockController({
    wakeLock: browser.navigator?.wakeLock,
    document: browser.document,
    ...options,
  });
}

function formatWakeLockState(state) {
  const labels = {
    [ACTIVE]: "Active",
    [RELEASED]: "Released",
    [UNAVAILABLE]: "Unavailable",
  };

  return labels[state] ?? "Unavailable";
}
