import test from "node:test";
import assert from "node:assert/strict";

import {
  EVENT_MOTION_DETAIL_LIMITS,
  MAX_SPEED_CONTEXT_GAP_MS,
  POST_WINDOW_INCOMPLETE_NOTE,
  SAMPLE_CAP_REDUCTION,
  createComfortEventDetector,
  detectComfortEvents,
  findNearestSpeedMetersPerSecond,
} from "../src/comfort-events.js";
import { createComfortReport } from "../src/comfort-report.js";
import { createTripDatasetExport } from "../src/trip-export.js";
import {
  createMemoryTripStore,
  createTripRecorder,
  recoverInterruptedTrip,
} from "../src/trip-recorder.js";
import { createTripReview } from "../src/trip-review.js";
import { createMotionSummary } from "../src/motion-summary.js";
import { createAppShell, renderAppShell } from "../src/app-shell.js";

const T0 = 1_700_000_000_000;
const STEP_MS = 50;
const MAX_RETAINED_PER_EVENT =
  EVENT_MOTION_DETAIL_LIMITS.preSampleCap +
  EVENT_MOTION_DETAIL_LIMITS.duringSampleCap +
  EVENT_MOTION_DETAIL_LIMITS.postSampleCap;

test("streaming detection and the batch API produce the same Comfort Events from one core", () => {
  const motion = mixedEventMotion();
  const gps = mixedEventGps();
  const detector = createComfortEventDetector({
    findSpeedMetersPerSecond: (timestamp) => findNearestSpeedMetersPerSecond(gps, timestamp),
  });
  const streamed = [];

  for (const sample of motion) {
    streamed.push(...detector.push(sample));
  }

  streamed.push(...detector.finish());

  // Calibrated flat on a console, so the batch Trip detector's vehicle frame
  // is exactly the core's default device-axis mapping (an estimated frame
  // would tilt the axes very slightly and shift rounded jerk values).
  const batch = detectComfortEvents({
    mountingMode: "horizontal-console",
    calibration: { placement: { gravity: { x: 0, y: 0, z: 9.81 } } },
    streams: { motion, gps },
  });

  assert.deepEqual(
    batch.map((event) => event.type),
    [
      "hard-braking",
      "strong-acceleration",
      "uncomfortable-turn",
      "abrupt-lateral-variation",
      "vertical-impact",
      "rough-road-segment",
    ],
  );
  assert.deepEqual(streamed, batch);
  assert.equal(batch[4].metrics.speedAtPeakMetersPerSecond, 13);
  assert.equal(batch[5].metrics.speedResponse, "reduced");
  assert.deepEqual(detectComfortEvents(motion).map((event) => event.type), batch.map((event) => event.type));
});

test("live motion readings become stored Comfort Events with monotonic IDs, persisted when they finalize", async () => {
  const store = createMemoryTripStore();
  const recorder = createTripRecorder({ store, createTripId: () => "trip-live", deviceId: "d" });
  const motion = mixedEventMotion();
  const gps = mixedEventGps();

  await recorder.startTrip({ mountingMode: "fixed-mount" });

  for (const sample of gps) {
    await recorder.recordGpsSample(sample);
  }

  const writeCounts = [];
  let noEventWrites = 0;

  for (const sample of motion) {
    const before = recorder.recordingStatus().comfortEvents;
    const writesBefore = store.writes.length;
    await recorder.recordMotionSample(sample);

    if (recorder.recordingStatus().comfortEvents > before) {
      writeCounts.push(store.writes.length - writesBefore);
    } else {
      noEventWrites += store.writes.length - writesBefore;
    }
  }

  const persisted = await store.loadActiveTrip();
  const expected = detectComfortEvents({ streams: { motion, gps } });

  // Every finalized event caused an immediate write; no-event readings wrote nothing.
  assert.ok(writeCounts.length >= 5);
  assert.ok(writeCounts.every((count) => count === 1));
  assert.equal(noEventWrites, 0);
  assert.equal(persisted.streams.motion, undefined);
  assert.deepEqual(
    persisted.comfortEvents.map((event) => event.eventId),
    persisted.comfortEvents.map((_, index) => `trip-live-ce-${index + 1}`),
  );
  assert.equal(persisted.nextComfortEventSequence, persisted.comfortEvents.length + 1);

  const finished = await recorder.finishTrip();

  assert.deepEqual(
    finished.comfortEvents.map(({ eventId, ...event }) => event),
    expected,
  );
  assert.equal(
    finished.motionSummary.retainedEventSampleCount,
    finished.comfortEvents.reduce(
      (total, event) =>
        total + event.motionDetail.counts.pre + event.motionDetail.counts.during + event.motionDetail.counts.post,
      0,
    ),
  );
  assert.ok(finished.motionSummary.retainedEventSampleCount < finished.motionSummary.observedCount);
});

test("the next Comfort Event sequence survives interrupted Trip recovery", async () => {
  const store = createMemoryTripStore(
    interruptedTripWith({
      comfortEvents: [storedEvent("trip-recovered-ce-1"), storedEvent("trip-recovered-ce-2")],
      nextComfortEventSequence: 4,
    }),
  );
  const recovery = await recoverInterruptedTrip({ store });
  const recorder = await recovery.continueTrip();

  await recordAll(recorder, brakingMotion(T0 + 60_000));
  const finished = await recorder.finishTrip();

  assert.deepEqual(
    finished.comfortEvents.map((event) => event.eventId),
    ["trip-recovered-ce-1", "trip-recovered-ce-2", "trip-recovered-ce-4"],
  );
  assert.equal(finished.nextComfortEventSequence, 5);
});

test("the next Comfort Event sequence is derived from stored events when missing or stale", async () => {
  for (const nextComfortEventSequence of [undefined, 2]) {
    const store = createMemoryTripStore(
      interruptedTripWith({
        comfortEvents: [storedEvent("trip-recovered-ce-1"), storedEvent("trip-recovered-ce-5")],
        nextComfortEventSequence,
      }),
    );
    const recorder = await (await recoverInterruptedTrip({ store })).continueTrip();

    await recordAll(recorder, brakingMotion(T0 + 60_000));
    const ids = (await recorder.finishTrip()).comfortEvents.map((event) => event.eventId);

    assert.deepEqual(ids, ["trip-recovered-ce-1", "trip-recovered-ce-5", "trip-recovered-ce-6"]);
  }
});

test("Trip Review Event Labels bind to stored Comfort Event IDs with display context", async () => {
  const store = createMemoryTripStore();
  const recorder = createTripRecorder({ store, createTripId: () => "trip-reviewed", deviceId: "d" });

  await recorder.startTrip({ mountingMode: "fixed-mount" });
  await recordAll(recorder, mixedEventMotion());
  const finished = await recorder.finishTrip();
  const report = createComfortReport(finished);
  const firstId = finished.comfortEvents[0].eventId;
  const review = createTripReview({
    tripId: finished.tripId,
    comfortEvents: report.comfortEvents,
    eventLabels: { [firstId]: { label: "correct" } },
    now: () => "2026-05-19T10:20:00.000Z",
  });

  assert.deepEqual(
    review.eventLabels.map((label) => label.eventId),
    finished.comfortEvents.map((event) => event.eventId),
  );
  assert.deepEqual(review.eventLabels[0], {
    eventId: "trip-reviewed-ce-1",
    eventType: finished.comfortEvents[0].type,
    eventStartedAtMs: finished.comfortEvents[0].startedAtMs,
    eventEndedAtMs: finished.comfortEvents[0].endedAtMs,
    label: "correct",
    note: "",
  });
});

test("GPS enriches finalized Comfort Events during recording without changing identity or core metrics", async () => {
  const store = createMemoryTripStore();
  const recorder = createTripRecorder({ store, createTripId: () => "trip-gps", deviceId: "d" });

  await recorder.startTrip({ mountingMode: "fixed-mount" });
  await recordAll(recorder, [
    ...verticalImpactMotion(T0),
    ...roughRoadMotion(T0 + 5_000, 100), // T0 + 5 s .. T0 + 9.95 s
    ...quietMotion(T0 + 10_000, 20),
  ]);

  const [impactBefore, roughBefore] = recorder.snapshot().comfortEvents;

  assert.equal(impactBefore.metrics.speedAtPeakMetersPerSecond, null);
  assert.match(impactBefore.driverControl.interpretation, /without GPS speed context/);
  assert.equal(roughBefore.metrics.speedResponse, "unknown");

  // A GPS sample without speed enriches nothing.
  await recorder.recordGpsSample(gpsSample(T0 + 1_000, null));
  assert.equal(recorder.snapshot().comfortEvents[0].metrics.speedAtPeakMetersPerSecond, null);

  await recorder.recordGpsSample(gpsSample(T0 + 1_000, 13.9));
  await recorder.recordGpsSample(gpsSample(T0 + 5_500, 12.5));

  let [impactAfter, roughAfter] = recorder.snapshot().comfortEvents;

  assert.equal(impactAfter.metrics.speedAtPeakMetersPerSecond, 13.9);
  assert.match(impactAfter.driverControl.interpretation, /about 50 km\/h/);
  // Only the start is near a GPS fix, so the response stays unknown.
  assert.equal(roughAfter.metrics.speedAtStartMetersPerSecond, 12.5);
  assert.equal(roughAfter.metrics.speedAtEndMetersPerSecond, null);
  assert.equal(roughAfter.metrics.speedResponse, "unknown");
  assert.equal(roughAfter.driverControl.speedResponse, "unknown");

  await recorder.recordGpsSample(gpsSample(T0 + 11_000, 9.1));
  [impactAfter, roughAfter] = recorder.snapshot().comfortEvents;

  assert.equal(roughAfter.metrics.speedAtStartMetersPerSecond, 12.5);
  assert.equal(roughAfter.metrics.speedAtEndMetersPerSecond, 9.1);
  assert.equal(roughAfter.metrics.speedResponse, "reduced");
  assert.equal(roughAfter.driverControl.speedResponse, "reduced");
  assert.match(roughAfter.driverControl.interpretation, /speed was reduced/);

  for (const [before, after] of [[impactBefore, impactAfter], [roughBefore, roughAfter]]) {
    assert.equal(after.eventId, before.eventId);
    assert.equal(after.type, before.type);
    assert.equal(after.startedAtMs, before.startedAtMs);
    assert.equal(after.endedAtMs, before.endedAtMs);
    assert.deepEqual(after.motionDetail, before.motionDetail);

    for (const key of [
      "axis",
      "peakMetersPerSecondSquared",
      "peakAbsMetersPerSecondSquared",
      "peakJerkMetersPerSecondCubed",
      "peakAbsJerkMetersPerSecondCubed",
      "sampleCount",
    ]) {
      assert.equal(after.metrics[key], before.metrics[key], key);
    }
  }

  // Existing speed context is never overwritten by later GPS.
  await recorder.recordGpsSample(gpsSample(T0 + 50, 2));
  assert.equal(recorder.snapshot().comfortEvents[0].metrics.speedAtPeakMetersPerSecond, 13.9);
});

test("speed context only comes from GPS samples within the maximum gap", async () => {
  assert.equal(MAX_SPEED_CONTEXT_GAP_MS, 2000);

  // Rough road with GPS only 10 s before: no speeds, response unknown.
  const roughMotion = [...quietMotion(T0 + 9_000, 20), ...roughRoadMotion(T0 + 10_000, 20), ...quietMotion(T0 + 11_000, 20)];
  const [rough] = detectComfortEvents({ streams: { motion: roughMotion, gps: [gpsSample(T0, 14)] } });

  assert.equal(rough.type, "rough-road-segment");
  assert.equal(rough.metrics.speedAtStartMetersPerSecond, null);
  assert.equal(rough.metrics.speedAtEndMetersPerSecond, null);
  assert.equal(rough.metrics.speedResponse, "unknown");
  assert.equal(rough.driverControl.speedResponse, "unknown");
  assert.match(rough.driverControl.interpretation, /could not be estimated/);

  // Vertical impact with GPS 5 s away: no speed context.
  const [impact] = detectComfortEvents({
    streams: { motion: verticalImpactMotion(T0 + 10_000), gps: [gpsSample(T0 + 15_000, 12)] },
  });

  assert.equal(impact.type, "vertical-impact");
  assert.equal(impact.metrics.speedAtPeakMetersPerSecond, null);
  assert.match(impact.driverControl.interpretation, /without GPS speed context/);

  // While recording, a 5 s rough road with GPS only near its start finalizes
  // with an unknown response; a later GPS sample within 2 s of the end fills
  // the end speed and the response becomes known.
  const store = createMemoryTripStore();
  const recorder = createTripRecorder({ store, createTripId: () => "trip-gap", deviceId: "d" });
  const longRough = [...quietMotion(T0 + 9_000, 20), ...roughRoadMotion(T0 + 10_000, 100), ...quietMotion(T0 + 15_000, 20)];

  await recorder.startTrip({ mountingMode: "fixed-mount" });
  await recorder.recordGpsSample(gpsSample(T0 + 9_500, 14));
  await recordAll(recorder, longRough);

  let [recorded] = recorder.snapshot().comfortEvents;
  assert.equal(recorded.type, "rough-road-segment");
  assert.equal(recorded.metrics.speedAtStartMetersPerSecond, 14);
  assert.equal(recorded.metrics.speedAtEndMetersPerSecond, null);
  assert.equal(recorded.metrics.speedResponse, "unknown");
  assert.equal(recorded.driverControl.speedResponse, "unknown");

  await recorder.recordGpsSample(gpsSample(recorded.endedAtMs + 1_500, 8));
  [recorded] = recorder.snapshot().comfortEvents;
  assert.equal(recorded.metrics.speedAtStartMetersPerSecond, 14);
  assert.equal(recorded.metrics.speedAtEndMetersPerSecond, 8);
  assert.equal(recorded.metrics.speedResponse, "reduced");
  assert.equal(recorded.driverControl.speedResponse, "reduced");
});

test("no GPS enrichment happens after a Trip is finished", async () => {
  const store = createMemoryTripStore();
  const recorder = createTripRecorder({ store, createTripId: () => "trip-final", deviceId: "d" });

  await recorder.startTrip({ mountingMode: "fixed-mount" });
  await recordAll(recorder, [...verticalImpactMotion(T0), ...quietMotion(T0 + 1_000, 20)]);
  const finished = await recorder.finishTrip();

  assert.equal(finished.comfortEvents[0].metrics.speedAtPeakMetersPerSecond, null);
  await assert.rejects(recorder.recordGpsSample(gpsSample(T0 + 100, 12)), /Start a Trip/);
  assert.deepEqual(await store.loadTrip("trip-final"), finished);
  assert.deepEqual(createComfortReport(await store.loadTrip("trip-final")), createComfortReport(finished));
});

test("Event Motion Detail keeps full normalized pre, during, and post readings", () => {
  const motion = brakingMotion(T0);
  const [event] = detectComfortEvents(motion);
  const detail = event.motionDetail;
  // Contributing readings are those whose filtered value was past the
  // threshold: every reading from the event's start to its end.
  const contributing = motion.filter(
    (sample) => sample.timestamp >= event.startedAtMs && sample.timestamp <= event.endedAtMs,
  );
  const firstTs = contributing[0].timestamp;
  const lastTs = contributing.at(-1).timestamp;

  assert.equal(event.type, "hard-braking");
  assert.ok(contributing.length >= 20, `${contributing.length} contributing readings`);
  assert.equal(event.metrics.sampleCount, contributing.length);
  assert.equal(detail.sampleCount, contributing.length);
  assert.deepEqual(detail.windowMs, { pre: 500, post: 500 });
  assert.deepEqual(detail.during, contributing);
  assert.deepEqual(
    detail.pre,
    motion.filter((sample) => sample.timestamp < firstTs && sample.timestamp >= firstTs - 500),
  );
  assert.deepEqual(
    detail.post,
    motion.filter((sample) => sample.timestamp > lastTs && sample.timestamp <= lastTs + 500),
  );
  assert.deepEqual(detail.counts, {
    pre: detail.pre.length,
    during: detail.during.length,
    post: detail.post.length,
  });
  assert.equal(detail.counts.pre, 10);
  assert.equal(detail.counts.post, 10);
  assert.deepEqual(detail.reductionReasons, []);
  assert.deepEqual(detail.notes, []);
  // Full normalized readings, not just the detection axis.
  assert.deepEqual(Object.keys(detail.during[0]).sort(), [
    "acceleration",
    "accelerationIncludingGravity",
    "intervalMs",
    "rotationRate",
    "timestamp",
  ]);
  assert.notEqual(detail.during[0], contributing[0], "retained readings are copies");
});

test("long events keep representative bounded detail: start, end, peak acceleration, peak jerk, evenly spaced", () => {
  // A 100 Hz turn (offsets in ms from its start): a gentle 1 s entry ramp, a
  // 600 ms 4.0 m/s² plateau whose last reading is the filtered peak, a
  // 2.25 -> 3.95 m/s² step whose windowed jerk peaks 150 ms after it, and a
  // gentle 1 s exit ramp. The plateau and step last long enough to survive
  // the low-pass filter (comfort-v2), unlike single-reading spikes.
  const lateralAt = (offset) => {
    if (offset < 1_000) {
      return 0.05 + (2.45 * offset) / 1_000;
    }
    if (offset >= 5_000) {
      return Math.max(0.05, 2.5 - (2.45 * (offset - 5_000)) / 1_000);
    }
    if (offset >= 2_000 && offset < 2_600) {
      return 4.0;
    }
    if (offset >= 3_500 && offset < 3_800) {
      return 2.25;
    }
    if (offset >= 3_800 && offset < 4_000) {
      return 3.95;
    }
    return 2.5 + ((offset / 10) % 7) * 0.01;
  };
  const turn = Array.from({ length: 700 }, (_, index) =>
    motionSample(T0 + 1_000 + index * 10, { x: lateralAt(index * 10) }, 10),
  );
  const motion = [...quietMotion(T0, 20), ...turn, ...quietMotion(T0 + 8_000, 20)];
  const [event] = detectComfortEvents(motion);
  const during = event.motionDetail.during;
  const timestamps = during.map((sample) => sample.timestamp);
  const contributing = turn.filter(
    (sample) => sample.timestamp >= event.startedAtMs && sample.timestamp <= event.endedAtMs,
  );
  const atOffset = (offset) => T0 + 1_000 + offset;

  assert.equal(event.type, "uncomfortable-turn");
  assert.ok(contributing.length > 400, `${contributing.length} contributing readings`);
  assert.equal(event.metrics.sampleCount, contributing.length);
  // Filtered peak: 2.5 + 1.5 * (1 - e^-2) at the end of the plateau.
  assert.equal(event.metrics.peakMetersPerSecondSquared, 3.8);
  // Windowed jerk of the filtered step: about 1.6 m/s² (the filter has not
  // fully settled at 2.25) * (1 - e^-0.5) / 0.15 s.
  assert.equal(event.metrics.peakJerkMetersPerSecondCubed, 4.1);
  assert.equal(event.motionDetail.sampleCount, contributing.length);
  assert.equal(during.length, EVENT_MOTION_DETAIL_LIMITS.duringSampleCap);
  assert.equal(event.motionDetail.counts.during, during.length);
  assert.deepEqual(event.motionDetail.reductionReasons, [SAMPLE_CAP_REDUCTION]);
  assert.ok(timestamps.includes(contributing[0].timestamp), "start");
  assert.ok(timestamps.includes(contributing.at(-1).timestamp), "end");
  assert.ok(timestamps.includes(atOffset(2_590)), "peak acceleration");
  assert.ok(timestamps.includes(atOffset(3_940)), "peak jerk");
  assert.deepEqual(timestamps, [...timestamps].sort((a, b) => a - b));

  // Evenly spaced: no gap between retained readings is wildly larger than average.
  const gaps = timestamps.slice(1).map((value, index) => value - timestamps[index]);
  const averageGap = (contributing.at(-1).timestamp - contributing[0].timestamp) / (during.length - 1);
  assert.ok(Math.max(...gaps) <= averageGap * 2.5, `max gap ${Math.max(...gaps)}`);
});

test("long rough-road segments keep complete metrics while retained detail stays capped", () => {
  const rough = roughRoadMotion(T0 + 1_000, 60 * 10, 1000 / 60); // 10 s at 60 Hz
  const motion = [...quietMotion(T0, 20), ...rough, ...quietMotion(T0 + 12_000, 20)];
  const detector = createComfortEventDetector();
  let maxBuffered = 0;
  const events = [];

  for (const sample of motion) {
    events.push(...detector.push(sample));
    maxBuffered = Math.max(maxBuffered, detector.bufferedSampleCount);
  }

  events.push(...detector.finish());
  const [event] = events;

  assert.equal(events.length, 1);
  assert.equal(event.type, "rough-road-segment");
  // The filtered vibration crosses zero between peaks, so only the readings
  // past the rough-road threshold contribute; one segment still spans the
  // whole stretch because the quiet crossings are bridged.
  assert.ok(event.metrics.sampleCount > rough.length * 0.6, `${event.metrics.sampleCount} contributing`);
  assert.ok(event.metrics.sampleCount < rough.length);
  assert.ok(event.startedAtMs - rough[0].timestamp <= 100);
  assert.ok(rough.at(-1).timestamp - event.endedAtMs <= 250);
  assert.equal(event.metrics.peakAbsMetersPerSecondSquared, 2.2);
  assert.equal(event.motionDetail.sampleCount, event.metrics.sampleCount);
  assert.ok(event.motionDetail.counts.during <= EVENT_MOTION_DETAIL_LIMITS.duringSampleCap);
  assert.ok(
    event.motionDetail.counts.pre + event.motionDetail.counts.during + event.motionDetail.counts.post <=
      MAX_RETAINED_PER_EVENT,
  );
  assert.ok(event.motionDetail.reductionReasons.includes(SAMPLE_CAP_REDUCTION));
  // Memory while the segment is open is bounded too, not proportional to its length.
  const bufferBound =
    EVENT_MOTION_DETAIL_LIMITS.preSampleCap * 2 + 1 + EVENT_MOTION_DETAIL_LIMITS.duringSampleCap * 2 + 5;
  assert.ok(maxBuffered <= bufferBound, `buffered ${maxBuffered}`);
  assert.ok(maxBuffered < rough.length / 2);
});

test("finishing force-finalizes pending events and notes post-window-incomplete on the event only", async () => {
  const store = createMemoryTripStore();
  const recorder = createTripRecorder({ store, createTripId: () => "trip-cut", deviceId: "d" });

  // Calibrated flat on a console, matching the fixture's device axes, so no
  // vehicle-frame-estimated Confidence Marker is added.
  await recorder.startTrip({
    mountingMode: "horizontal-console",
    calibration: { placement: { gravity: { x: 0, y: 0, z: 9.81 } } },
  });
  // Braking into a turn: the braking has ended but its post window has not
  // elapsed, and the turn is still open when the Trip finishes. Both last
  // longer than their minimum durations.
  const motion = [
    ...quietMotion(T0, 10),
    ...heldMotion(T0 + 500, 4, { y: -3.5 }),
    ...heldMotion(T0 + 700, 4, { x: 1.0, y: -3.5 }),
    ...heldMotion(T0 + 900, 4, { x: 2.0, y: -3.5 }),
    ...heldMotion(T0 + 1_100, 12, { x: 2.9, y: -3.5 }),
    ...heldMotion(T0 + 1_700, 6, { x: 2.9, y: -0.1 }),
  ];
  await recordAll(recorder, motion);

  assert.deepEqual(recorder.snapshot().comfortEvents, []);

  const finished = await recorder.finishTrip();
  const [braking, turn] = finished.comfortEvents;

  assert.deepEqual(finished.comfortEvents.map((event) => event.type), ["hard-braking", "uncomfortable-turn"]);
  assert.deepEqual(finished.comfortEvents.map((event) => event.eventId), ["trip-cut-ce-1", "trip-cut-ce-2"]);
  assert.deepEqual(braking.motionDetail.notes, [POST_WINDOW_INCOMPLETE_NOTE]);
  assert.equal(
    braking.motionDetail.counts.post,
    motion.filter((sample) => sample.timestamp > braking.endedAtMs).length,
  );
  assert.ok(braking.motionDetail.counts.post > 0 && braking.motionDetail.counts.post < 10);
  assert.deepEqual(turn.motionDetail.notes, [POST_WINDOW_INCOMPLETE_NOTE]);
  assert.equal(turn.motionDetail.counts.post, 0);
  assert.equal(turn.endedAtMs, motion.at(-1).timestamp);
  assert.equal(turn.metrics.sampleCount, motion.filter((sample) => sample.timestamp >= turn.startedAtMs).length);
  assert.deepEqual(finished.confidenceMarkers, []);
  assert.deepEqual((await store.loadTrip("trip-cut")).comfortEvents, finished.comfortEvents);
});

test("a long no-event Trip holds only the pre-event ring buffer and retains nothing", async () => {
  const detector = createComfortEventDetector();
  const store = createMemoryTripStore();
  const recorder = createTripRecorder({ store, createTripId: () => "trip-quiet", deviceId: "d" });
  let maxBuffered = 0;

  await recorder.startTrip({ mountingMode: "fixed-mount" });

  // One event early on, then a long quiet stretch.
  const motion = [...brakingMotion(T0), ...quietMotion(T0 + 5_000, 20_000, 16)];

  for (const sample of motion) {
    detector.push(sample);
    await recorder.recordMotionSample(sample);
    maxBuffered = Math.max(maxBuffered, detector.bufferedSampleCount);
  }

  assert.ok(maxBuffered <= MAX_RETAINED_PER_EVENT + EVENT_MOTION_DETAIL_LIMITS.preSampleCap + 1);
  assert.equal(detector.bufferedSampleCount, EVENT_MOTION_DETAIL_LIMITS.preSampleCap + 1);
  assert.equal(detector.pendingEventCount, 0);

  const trip = await recorder.finishTrip();

  assert.equal(trip.comfortEvents.length, 1);
  assert.equal(trip.motionSummary.observedCount, motion.length);
  // Full 500 ms pre and post windows (10 readings each) plus the readings
  // during the braking event.
  assert.equal(
    trip.motionSummary.retainedEventSampleCount,
    10 + trip.comfortEvents[0].motionDetail.counts.during + 10,
  );
  assert.equal(trip.comfortEvents[0].motionDetail.counts.during, trip.comfortEvents[0].metrics.sampleCount);
});

test("Event Motion Detail stays out of the Comfort Report UI but is included in the export", async () => {
  const store = createMemoryTripStore();
  const recorder = createTripRecorder({
    store,
    createTripId: () => "trip-export",
    deviceId: "d",
    now: (() => {
      const times = ["2026-05-19T10:00:00.000Z", "2026-05-19T10:05:00.000Z"];
      let index = 0;
      return () => times[Math.min(index++, times.length - 1)];
    })(),
  });

  await recorder.startTrip({ mountingMode: "fixed-mount" });
  await recordAll(recorder, brakingMotion(T0));
  const trip = await recorder.finishTrip();
  const report = createComfortReport(trip);
  const exported = createTripDatasetExport(trip);

  assert.ok(trip.comfortEvents[0].motionDetail);
  assert.equal(report.comfortEvents[0].motionDetail, undefined);
  assert.equal(report.rawView.comfortEvents[0].motionDetail, undefined);
  assert.equal(report.trustedView.comfortEvents[0].motionDetail, undefined);
  assert.equal(report.comfortEvents[0].eventId, "trip-export-ce-1");
  assert.deepEqual(exported.comfortEvents, trip.comfortEvents);
  assert.equal(exported.comfortReport.comfortEvents[0].motionDetail, undefined);

  const html = renderAppShell(createAppShell("comfort-report"), null, { activeTrip: trip });
  assert.match(html, /Hard braking/i);
  assert.doesNotMatch(html, /motionDetail|accelerationIncludingGravity|Event Motion Detail/);
});

async function recordAll(recorder, samples) {
  for (const sample of samples) {
    await recorder.recordMotionSample(sample);
  }
}

function motionSample(timestamp, acceleration, intervalMs = STEP_MS) {
  const x = acceleration.x ?? 0.05;
  const y = acceleration.y ?? -0.05;
  const z = acceleration.z ?? 0.05;

  return {
    timestamp,
    acceleration: { x, y, z },
    accelerationIncludingGravity: { x, y, z: z + 9.81 },
    rotationRate: { alpha: 0.1, beta: 0.2, gamma: 0.3 },
    intervalMs,
  };
}

function quietMotion(start, count, step = STEP_MS) {
  return Array.from({ length: count }, (_, index) => motionSample(start + index * step, {}, step));
}

// comfort-v2 detection runs on low-pass filtered signals with minimum
// durations, so fixture events are held long enough (1.5 s of braking,
// acceleration, and turning; a 150 ms impact; a 2 Hz rough-road vibration)
// rather than relying on one or two readings past a threshold.
function brakingMotion(start) {
  return [
    ...quietMotion(start, 20),
    ...heldMotion(start + 1_000, 30, { y: -3.4 }),
    ...quietMotion(start + 2_500, 20),
  ];
}

function heldMotion(start, count, acceleration) {
  return Array.from({ length: count }, (_, index) => motionSample(start + index * STEP_MS, acceleration));
}

function verticalImpactMotion(start) {
  return [...quietMotion(start - 1_000, 20), ...heldMotion(start, 3, { z: 3.9 }), ...quietMotion(start + 150, 20)];
}

// A square-wave vertical vibration (250 ms half periods, ±2.2 m/s²).
function roughRoadMotion(start, count, step = STEP_MS) {
  return Array.from({ length: count }, (_, index) =>
    motionSample(start + index * step, { z: Math.floor((index * step) / 250) % 2 === 0 ? 2.2 : -2.2 }, step),
  );
}

// A turn entered and left in steps (no abrupt lateral variation).
function turnMotion(start) {
  return [
    ...heldMotion(start, 4, { x: 1.0 }),
    ...heldMotion(start + 200, 4, { x: 2.0 }),
    ...heldMotion(start + 400, 30, { x: 2.8 }),
    ...heldMotion(start + 1_900, 4, { x: 1.3 }),
  ];
}

function mixedEventMotion() {
  return [
    ...brakingMotion(T0), // T0 .. T0 + 3.45 s
    ...heldMotion(T0 + 4_000, 30, { y: 3.1 }),
    ...quietMotion(T0 + 5_500, 20),
    ...turnMotion(T0 + 7_000),
    ...quietMotion(T0 + 9_100, 20),
    ...heldMotion(T0 + 10_500, 10, { x: 1.4 }),
    ...heldMotion(T0 + 11_000, 10, { x: -1.5 }),
    ...quietMotion(T0 + 11_500, 20),
    ...verticalImpactMotion(T0 + 14_000), // T0 + 13 s .. T0 + 15.1 s
    ...roughRoadMotion(T0 + 16_000, 30),
    ...quietMotion(T0 + 17_500, 20),
  ];
}

function gpsSample(timestamp, speedMetersPerSecond) {
  return { timestamp, latitude: 0, longitude: 0, speedMetersPerSecond, accuracyMeters: 8 };
}

// GPS near the vertical impact (T0 + 14 s) and both ends of the rough road
// (T0 + 16 s .. T0 + 17.45 s); the far-away fix at T0 gives them no context.
function mixedEventGps() {
  return [gpsSample(T0, 12), gpsSample(T0 + 14_000, 13), gpsSample(T0 + 16_000, 11), gpsSample(T0 + 17_500, 9)];
}

function storedEvent(eventId) {
  return {
    eventId,
    type: "hard-braking",
    startedAtMs: T0,
    endedAtMs: T0 + 100,
    explanation: "Hard braking was detected from sustained longitudinal deceleration.",
    metrics: { axis: "longitudinal", sampleCount: 2 },
  };
}

function interruptedTripWith({ comfortEvents, nextComfortEventSequence }) {
  const trip = {
    schemaVersion: "2",
    tripId: "trip-recovered",
    deviceId: "d",
    mountingMode: "fixed-mount",
    status: "recording",
    timestamps: { startedAt: "2026-05-19T10:00:00.000Z", finishedAt: null },
    streams: { gps: [] },
    motionSummary: createMotionSummary(),
    comfortEvents,
    confidenceMarkers: [],
  };

  if (nextComfortEventSequence !== undefined) {
    trip.nextComfortEventSequence = nextComfortEventSequence;
  }

  return trip;
}
