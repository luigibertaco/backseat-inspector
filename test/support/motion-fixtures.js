/**
 * Motion readings holding one acceleration from `start` (inclusive) to `end`
 * (exclusive) every `stepMs`. comfort-v2 detection low-pass filters motion and
 * requires minimum durations, so fixtures hold an event long enough instead
 * of relying on a single reading past a threshold.
 */
export function heldMotion(start, end, acceleration, stepMs = 50) {
  const samples = [];

  for (let timestamp = start; timestamp < end; timestamp += stepMs) {
    samples.push({
      timestamp,
      acceleration: { x: acceleration.x ?? 0, y: acceleration.y ?? 0, z: acceleration.z ?? 0 },
    });
  }

  return samples;
}
