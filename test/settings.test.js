import test from "node:test";
import assert from "node:assert/strict";

import { createSettingsStore, DEFAULT_SETTINGS, SETTINGS_KEY } from "../src/settings.js";
import { createResilientStorage } from "../src/trip-recorder.js";

function createFakeStorage(initial = {}) {
  const items = new Map(Object.entries(initial));

  return {
    items,
    getItem: (key) => (items.has(key) ? items.get(key) : null),
    setItem: (key, value) => items.set(key, String(value)),
    removeItem: (key) => items.delete(key),
  };
}

test("the live Comfort Signal is off by default", () => {
  assert.equal(DEFAULT_SETTINGS.showComfortSignal, false);
  assert.deepEqual(createSettingsStore(createFakeStorage()).load(), { showComfortSignal: false });
  assert.deepEqual(createSettingsStore().load(), { showComfortSignal: false });
});

test("the Comfort Signal preference persists under the settings key", () => {
  const storage = createFakeStorage();

  assert.deepEqual(createSettingsStore(storage).save({ showComfortSignal: true }), { showComfortSignal: true });
  assert.deepEqual(JSON.parse(storage.items.get(SETTINGS_KEY)), { showComfortSignal: true });
  assert.equal(createSettingsStore(storage).load().showComfortSignal, true, "a new page load reads it back");

  createSettingsStore(storage).save({ showComfortSignal: false });
  assert.equal(createSettingsStore(storage).load().showComfortSignal, false);
});

test("corrupt or unexpected stored settings read as off", () => {
  for (const stored of ["{not json", "null", "[]", "42", '"on"', '{"showComfortSignal":"true"}', '{"showComfortSignal":1}']) {
    const settings = createSettingsStore(createFakeStorage({ [SETTINGS_KEY]: stored }));
    assert.equal(settings.load().showComfortSignal, false, stored);
  }
});

test("blocked storage reads as off and a failed write does not throw", () => {
  const throwing = {
    getItem() {
      throw new Error("SecurityError");
    },
    setItem() {
      throw new Error("QuotaExceededError");
    },
  };
  const settings = createSettingsStore(throwing);

  assert.equal(settings.load().showComfortSignal, false);
  assert.deepEqual(settings.save({ showComfortSignal: true }), { showComfortSignal: true });
});

test("settings work through the app's resilient storage", () => {
  const raw = createFakeStorage();
  const settings = createSettingsStore(createResilientStorage(() => raw));

  settings.save({ showComfortSignal: true });
  assert.equal(settings.load().showComfortSignal, true);
  assert.ok(raw.items.has(SETTINGS_KEY));
});
