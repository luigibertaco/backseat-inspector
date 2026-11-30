const GRAVITY_METERS_PER_SECOND = 9.81;
const HORIZONTAL_LEVEL_WARNING_DEGREES = 12;
const PLACEMENT_DRIFT_WARNING_DEGREES = 8;
const STABILITY_WARNING_RMS = 0.35;
// Fewer usable readings than this (about 1 s at a slow 10 Hz sensor) cannot
// tell a still phone from a moving one.
export const MIN_CALIBRATION_SAMPLES = 10;
// A stopped phone always reads roughly 9.81 m/s^2 of gravity; far less means
// the readings carry no usable gravity direction.
const MIN_GRAVITY_MAGNITUDE = 1;

export const CALIBRATION_INSUFFICIENT_MARKER = "calibration-insufficient";
export const NO_CALIBRATION_READINGS_WARNING =
  "No motion readings arrived while calibrating. This browser or phone may not provide motion data, so Comfort Events may be missing from this Trip.";
export const TOO_FEW_CALIBRATION_READINGS_WARNING =
  "Too few motion readings arrived while calibrating to check that the phone is still and level.";

/**
 * Checks a stopped phone's placement (levelness, drift) and stability from
 * readings that carry `accelerationIncludingGravity`. Readings without a full
 * gravity vector are ignored. With fewer than MIN_CALIBRATION_SAMPLES usable
 * readings the result is low confidence with a `calibration-insufficient`
 * Confidence Marker, and the measurements are null (never NaN).
 */
export function calibrateStoppedPhone({ mountingMode, samples = [] } = {}) {
  const vectors = (Array.isArray(samples) ? samples : [])
    .map((sample) => sample?.accelerationIncludingGravity)
    .filter(isFiniteVector);
  const sampleCount = vectors.length;
  const gravity = sampleCount > 0 ? averageVector(vectors) : null;

  if (sampleCount < MIN_CALIBRATION_SAMPLES || magnitude(gravity) < MIN_GRAVITY_MAGNITUDE) {
    return createInsufficientCalibration({ mountingMode, sampleCount });
  }

  const levelDegrees = angleBetweenDegrees(gravity, { x: 0, y: 0, z: GRAVITY_METERS_PER_SECOND });
  const driftDegrees = calculateDriftDegrees(vectors);
  const rmsNoise = calculateRmsNoise(vectors, gravity);
  const warnings = [];
  const confidenceMarkers = [];

  if (mountingMode === "horizontal-console" && levelDegrees > HORIZONTAL_LEVEL_WARNING_DEGREES) {
    warnings.push("Phone should be closer to level before starting high-confidence horizontal calibration.");
    confidenceMarkers.push({
      type: "tilted-phone",
      severity: "medium",
      reason: "Stopped-phone calibration detected horizontal placement outside the levelness threshold.",
    });
  }

  if (driftDegrees > PLACEMENT_DRIFT_WARNING_DEGREES) {
    warnings.push("Phone moved or slipped during calibration. Re-seat it before starting a high-confidence Trip.");
    confidenceMarkers.push({
      type: "moved-phone",
      severity: "high",
      reason: "Stopped-phone calibration detected a placement change while parked.",
    });
  }

  if (rmsNoise > STABILITY_WARNING_RMS) {
    warnings.push("Keep the stopped phone stable before starting a high-confidence Trip.");
    confidenceMarkers.push({
      type: "unstable-phone",
      severity: "medium",
      reason: "Stopped-phone calibration detected too much sensor variation while parked.",
    });
  }
  const confidence = confidenceMarkers.length > 0 ? "low" : "high";

  return {
    mountingMode,
    confidence,
    canStartHighConfidence: confidence === "high",
    warnings,
    confidenceMarkers,
    sampleCount,
    placement: {
      levelDegrees,
      driftDegrees,
      gravity,
    },
    stability: {
      rmsNoise,
    },
  };
}

/**
 * The calibration facts kept on a Trip (`trip.calibration`). Its Confidence
 * Markers are stored with the Trip's other markers instead.
 */
export function createTripCalibration(calibration) {
  if (!calibration) {
    return null;
  }

  return structuredClone({
    mountingMode: calibration.mountingMode ?? null,
    confidence: calibration.confidence,
    placement: calibration.placement,
    stability: calibration.stability,
    sampleCount: calibration.sampleCount,
    warnings: calibration.warnings,
  });
}

function createInsufficientCalibration({ mountingMode, sampleCount }) {
  return {
    mountingMode,
    confidence: "low",
    canStartHighConfidence: false,
    warnings: [sampleCount === 0 ? NO_CALIBRATION_READINGS_WARNING : TOO_FEW_CALIBRATION_READINGS_WARNING],
    confidenceMarkers: [
      {
        type: CALIBRATION_INSUFFICIENT_MARKER,
        severity: "medium",
        reason:
          sampleCount === 0
            ? "Stopped-phone calibration received no motion readings, so placement and stability were not checked."
            : "Stopped-phone calibration received too few motion readings to check placement and stability.",
      },
    ],
    sampleCount,
    placement: {
      levelDegrees: null,
      driftDegrees: null,
      gravity: null,
    },
    stability: {
      rmsNoise: null,
    },
  };
}

function isFiniteVector(vector) {
  return Number.isFinite(vector?.x) && Number.isFinite(vector?.y) && Number.isFinite(vector?.z);
}

function calculateDriftDegrees(vectors) {
  const midpoint = Math.floor(vectors.length / 2);
  const firstGravity = averageVector(vectors.slice(0, midpoint));
  const lastGravity = averageVector(vectors.slice(midpoint));

  return angleBetweenDegrees(firstGravity, lastGravity);
}

function averageVector(vectors) {
  const total = vectors.reduce(
    (sum, vector) => ({
      x: sum.x + vector.x,
      y: sum.y + vector.y,
      z: sum.z + vector.z,
    }),
    { x: 0, y: 0, z: 0 },
  );

  return {
    x: total.x / vectors.length,
    y: total.y / vectors.length,
    z: total.z / vectors.length,
  };
}

function calculateRmsNoise(vectors, mean) {
  const squaredNoise = vectors.map((vector) => {
    const dx = vector.x - mean.x;
    const dy = vector.y - mean.y;
    const dz = vector.z - mean.z;

    return dx * dx + dy * dy + dz * dz;
  });
  const meanSquaredNoise =
    squaredNoise.reduce((total, value) => total + value, 0) / squaredNoise.length;

  return Math.sqrt(meanSquaredNoise);
}

function angleBetweenDegrees(first, second) {
  const firstMagnitude = magnitude(first);
  const secondMagnitude = magnitude(second);
  const cosine = dotProduct(first, second) / (firstMagnitude * secondMagnitude);
  const clampedCosine = Math.max(-1, Math.min(1, cosine));

  return (Math.acos(clampedCosine) * 180) / Math.PI;
}

function magnitude(vector) {
  if (!vector) {
    return 0;
  }

  return Math.sqrt(vector.x * vector.x + vector.y * vector.y + vector.z * vector.z);
}

function dotProduct(first, second) {
  return first.x * second.x + first.y * second.y + first.z * second.z;
}
