// Per-device preferences, stored as one JSON object in Web Storage. Reads
// tolerate missing, corrupt, or blocked storage and fall back to the defaults.
export const SETTINGS_KEY = "backseat-inspector.settings";

export const DEFAULT_SETTINGS = Object.freeze({
  // Off by default: the Trip screen may be visible to the driver (ADR 0006).
  showComfortSignal: false,
});

/**
 * `storage` is a Web Storage-like object (the app passes its resilient
 * storage); without one, settings live in memory for this page only.
 */
export function createSettingsStore(storage = createMemoryStorage(), key = SETTINGS_KEY) {
  return {
    load() {
      return normalizeSettings(readStoredSettings(storage, key));
    },
    save(changes = {}) {
      const next = normalizeSettings({ ...this.load(), ...changes });

      try {
        storage.setItem(key, JSON.stringify(next));
      } catch {
        // A failed write keeps the app working; the preference just is not kept.
      }

      return next;
    },
  };
}

function readStoredSettings(storage, key) {
  try {
    const parsed = JSON.parse(storage.getItem(key) ?? "null");
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

// Only an explicit `true` turns the Comfort Signal on.
function normalizeSettings(settings) {
  return {
    showComfortSignal: settings?.showComfortSignal === true,
  };
}

function createMemoryStorage() {
  const memory = new Map();

  return {
    getItem: (itemKey) => memory.get(itemKey) ?? null,
    setItem: (itemKey, value) => memory.set(itemKey, String(value)),
  };
}
