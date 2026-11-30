import { detectComfortEvents } from "../../src/comfort-events.js";
import { createMotionSummary, observeMotionSample } from "../../src/motion-summary.js";

/**
 * Turns a test fixture written with a motion array into the schema "2" Trip
 * shape the app stores: Comfort Events detected up front by the batch
 * detector, a captured motion summary, and full GPS samples. The motion array
 * itself is dropped, as it is in production.
 */
export function compactTripFromMotionFixture(fixture) {
  const motion = Array.isArray(fixture.streams?.motion) ? fixture.streams.motion : [];
  const gps = Array.isArray(fixture.streams?.gps) ? fixture.streams.gps : [];
  const comfortEvents = detectComfortEvents({ streams: { motion, gps } }).map((event, index) => ({
    ...event,
    eventId: `${event.type}-${event.startedAtMs}-${event.endedAtMs}-${index}`,
  }));
  const motionSummary = motion.reduce(
    (summary, sample) => observeMotionSample(summary, sample),
    createMotionSummary(),
  );

  return {
    schemaVersion: "2",
    ...fixture,
    streams: { gps },
    motionSummary,
    comfortEvents,
  };
}
