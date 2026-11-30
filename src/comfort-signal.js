const DEFAULT_HOLD_MS = 700;
const DEFAULT_DECAY_PER_SECOND = 0.62;
const DEFAULT_SMOOTHING = 0.45;
const MAX_COMFORT_ACCELERATION = 3.2;
const GRAVITY_TIME_CONSTANT_MS = 1000;

export function createComfortSignal({
  holdMs = DEFAULT_HOLD_MS,
  decayPerSecond = DEFAULT_DECAY_PER_SECOND,
  smoothing = DEFAULT_SMOOTHING,
} = {}) {
  let level = 0;
  let lastTimestamp = 0;
  let holdUntil = 0;
  const gravityFilter = createGravityFilter();

  return {
    observeMotionSample(sample) {
      const timestamp = sample?.timestamp ?? lastTimestamp;
      const nextLevel = sampleToLevel(sample, timestamp, gravityFilter);

      level = Math.max(level, level + (nextLevel - level) * smoothing);
      lastTimestamp = timestamp;
      holdUntil = timestamp + holdMs;

      return snapshot();
    },
    tick(timestamp = lastTimestamp) {
      if (timestamp > holdUntil) {
        const elapsedSeconds = Math.max(0, timestamp - Math.max(lastTimestamp, holdUntil)) / 1000;
        level = Math.max(0, level - decayPerSecond * elapsedSeconds);
      }

      lastTimestamp = timestamp;

      return snapshot();
    },
    snapshot,
  };

  function snapshot() {
    return {
      level: roundLevel(level),
      tone: toneForLevel(level),
      className: `comfort-signal-${toneForLevel(level)}`,
    };
  }
}

export function toneForLevel(level) {
  if (level >= 0.82) {
    return "strong";
  }

  if (level >= 0.58) {
    return "uncomfortable";
  }

  if (level >= 0.28) {
    return "noticeable";
  }

  return "calm";
}

function sampleToLevel(sample, timestamp, gravityFilter) {
  const magnitude = hasFiniteComponent(sample?.acceleration)
    ? vectorMagnitude(sample.acceleration)
    : gravityFilter.linearMagnitude(sample?.accelerationIncludingGravity, timestamp);

  return Math.min(1, magnitude / MAX_COMFORT_ACCELERATION);
}

// Estimates gravity with a timestamp-based exponential low-pass filter so the
// estimate tracks orientation at the same speed whatever the sample rate.
function createGravityFilter(timeConstantMs = GRAVITY_TIME_CONSTANT_MS) {
  let gravity = null;
  let lastTimestamp = 0;

  return {
    linearMagnitude(vector, timestamp) {
      if (!hasFiniteComponent(vector)) {
        return 0;
      }

      const reading = {
        x: finiteNumber(vector.x),
        y: finiteNumber(vector.y),
        z: finiteNumber(vector.z),
      };

      if (!gravity) {
        gravity = reading;
      } else {
        const elapsedMs = Math.max(0, timestamp - lastTimestamp);
        const alpha = 1 - Math.exp(-elapsedMs / timeConstantMs);

        gravity = {
          x: gravity.x + (reading.x - gravity.x) * alpha,
          y: gravity.y + (reading.y - gravity.y) * alpha,
          z: gravity.z + (reading.z - gravity.z) * alpha,
        };
      }

      lastTimestamp = timestamp;

      return vectorMagnitude({
        x: reading.x - gravity.x,
        y: reading.y - gravity.y,
        z: reading.z - gravity.z,
      });
    },
  };
}

function hasFiniteComponent(vector) {
  return Boolean(vector) && [vector.x, vector.y, vector.z].some(Number.isFinite);
}

function vectorMagnitude(vector) {
  if (!vector) {
    return 0;
  }

  const x = finiteNumber(vector.x);
  const y = finiteNumber(vector.y);
  const z = finiteNumber(vector.z);

  return Math.sqrt(x * x + y * y + z * z);
}

function finiteNumber(value) {
  return Number.isFinite(value) ? value : 0;
}

function roundLevel(value) {
  return Math.round(value * 1000) / 1000;
}
