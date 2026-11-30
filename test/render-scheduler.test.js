import test from "node:test";
import assert from "node:assert/strict";

import { DEFAULT_RENDER_INTERVAL_MS, createRenderScheduler } from "../src/render-scheduler.js";

test("render scheduler defaults to a 250 ms cadence", () => {
  assert.equal(DEFAULT_RENDER_INTERVAL_MS, 250);
});

test("60 Hz render requests render at most once per 250 ms, leading and trailing", () => {
  const time = createFakeTime();
  const renders = [];
  const scheduler = createRenderScheduler({ render: () => renders.push(time.now()), ...time.options });

  // One second of 60 Hz motion readings, each requesting a render.
  for (let index = 0; index < 60; index += 1) {
    scheduler.request();
    time.advance(1000 / 60);
  }

  time.advance(250);

  assert.equal(renders[0], 0, "first request renders immediately");
  assert.ok(renders.length <= 5, `rendered ${renders.length} times`);
  assert.ok(renders.length >= 4);

  for (let index = 1; index < renders.length; index += 1) {
    assert.ok(renders[index] - renders[index - 1] >= 250);
  }
});

test("requests inside the interval coalesce into one trailing render", () => {
  const time = createFakeTime();
  let renders = 0;
  const scheduler = createRenderScheduler({ render: () => (renders += 1), ...time.options });

  scheduler.request();
  assert.equal(renders, 1);

  time.advance(10);
  scheduler.request();
  scheduler.request();
  scheduler.request();
  assert.equal(renders, 1);
  assert.equal(scheduler.pending, true);

  time.advance(239);
  assert.equal(renders, 1);
  time.advance(1);
  assert.equal(renders, 2);
  assert.equal(scheduler.pending, false);

  // After a quiet period, the next request renders right away again.
  time.advance(1000);
  scheduler.request();
  assert.equal(renders, 3);
});

test("flush renders a pending request now and cancel drops it", () => {
  const time = createFakeTime();
  let renders = 0;
  const scheduler = createRenderScheduler({ render: () => (renders += 1), ...time.options });

  scheduler.request();
  scheduler.request();
  scheduler.flush();
  assert.equal(renders, 2);
  time.advance(1000);
  assert.equal(renders, 2);

  scheduler.flush();
  assert.equal(renders, 2, "flush without a pending render does nothing");

  scheduler.request();
  assert.equal(renders, 3, "leading render after a quiet period");
  scheduler.request();
  assert.equal(scheduler.pending, true);
  scheduler.cancel();
  time.advance(1000);
  assert.equal(renders, 3);
  assert.equal(scheduler.pending, false);
});

function createFakeTime() {
  let current = 0;
  let timers = [];
  let nextId = 1;

  return {
    now: () => current,
    advance(ms) {
      const target = current + ms;

      for (;;) {
        const due = timers
          .filter((timer) => timer.at <= target)
          .sort((a, b) => a.at - b.at)[0];

        if (!due) {
          break;
        }

        timers = timers.filter((timer) => timer !== due);
        current = due.at;
        due.callback();
      }

      current = target;
    },
    options: {
      now: () => current,
      setTimer(callback, delayMs) {
        const id = nextId;
        nextId += 1;
        timers.push({ id, at: current + delayMs, callback });
        return id;
      },
      clearTimer(id) {
        timers = timers.filter((timer) => timer.id !== id);
      },
    },
  };
}
