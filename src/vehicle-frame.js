/**
 * Vehicle frame: turns device-frame motion vectors into vehicle axes.
 *
 * Device frame (W3C DeviceMotion): +x to the right of the screen, +y toward
 * the top of the screen, +z out of the screen toward the viewer. Gravity in
 * `accelerationIncludingGravity` points "up" (a phone lying face up reads
 * about (0, 0, +9.81)).
 *
 * Vehicle axes (all unit vectors expressed in the device frame):
 * - vertical: normalized gravity, so positive vertical is up.
 * - longitudinal (forward): the mounting mode's forward hint, projected onto
 *   the plane perpendicular to vertical (Gram-Schmidt). Positive
 *   longitudinal is speeding up, negative is braking.
 * - lateral: forward x vertical, so positive lateral is to the vehicle's
 *   right; (right, forward, up) is a right-handed frame (right x forward =
 *   up), like device (x, y, z).
 *
 * Forward hints:
 * - `horizontal-console`: the phone lies roughly flat with its top (device
 *   +y) pointing forward.
 * - `fixed-mount`: the screen faces the occupants, so forward is out of the
 *   back of the phone (device -z).
 * When the hint is (nearly) parallel to gravity, e.g. a "console" phone
 * standing upright or a "fixed mount" phone lying flat, the other device axis
 * is used instead and `usedFallbackForward` is true.
 *
 * With these conventions a phone flat on a console (gravity (0, 0, +g)) maps
 * device (x, y, z) to (lateral, longitudinal, vertical) exactly, which is the
 * axis convention the Comfort Event detector used before vehicle frames.
 */

export const MOUNTING_MODE_FIXED = "fixed-mount";
export const MOUNTING_MODE_HORIZONTAL_CONSOLE = "horizontal-console";

// A forward hint whose component perpendicular to vertical is shorter than
// this (hint within about 11.5 degrees of gravity) cannot define forward.
const MIN_FORWARD_PROJECTION = 0.2;
// A gravity vector shorter than this carries no usable "up" direction.
const MIN_GRAVITY_MAGNITUDE = 1;
// Coefficients smaller than this are treated as exactly zero, so a missing
// device component that does not contribute to an axis does not null it.
const ZERO_COEFFICIENT = 1e-9;

const DEVICE_PLUS_Y = Object.freeze({ x: 0, y: 1, z: 0 });
const DEVICE_MINUS_Z = Object.freeze({ x: 0, y: 0, z: -1 });

/**
 * Gravity ("up", device frame) assumed for a mounting mode when no
 * calibration or reading provides one: flat face up for a horizontal console,
 * portrait upright for a fixed mount. Unknown modes are treated as a
 * horizontal console.
 */
export function defaultGravityForMountingMode(mountingMode) {
  return mountingMode === MOUNTING_MODE_FIXED ? { x: 0, y: 9.81, z: 0 } : { x: 0, y: 0, z: 9.81 };
}

/** True when `gravity` is a finite vector long enough to define "up". */
export function isUsableGravity(gravity) {
  return isFiniteVector(gravity) && magnitude(gravity) >= MIN_GRAVITY_MAGNITUDE;
}

/**
 * Builds the vehicle frame for one Trip from its gravity estimate (device
 * frame, any magnitude; unusable or missing gravity falls back to the
 * mounting mode's default) and mounting mode.
 *
 * Returns `{ vertical, longitudinal, lateral, gravitySource,
 * usedFallbackForward, toVehicle }`, where `toVehicle(vector)` returns
 * `{ longitudinal, lateral, vertical }` (null for an axis that needs a
 * missing device component).
 */
export function createVehicleFrame({ gravity = null, mountingMode = null } = {}) {
  const gravitySource = isUsableGravity(gravity) ? "provided" : "default";
  const vertical = normalize(gravitySource === "provided" ? gravity : defaultGravityForMountingMode(mountingMode));
  const primaryHint = mountingMode === MOUNTING_MODE_FIXED ? DEVICE_MINUS_Z : DEVICE_PLUS_Y;
  const fallbackHint = primaryHint === DEVICE_MINUS_Z ? DEVICE_PLUS_Y : DEVICE_MINUS_Z;
  let forward = projectPerpendicular(primaryHint, vertical);
  let usedFallbackForward = false;

  if (magnitude(forward) < MIN_FORWARD_PROJECTION) {
    forward = projectPerpendicular(fallbackHint, vertical);
    usedFallbackForward = true;
  }

  const longitudinal = normalize(forward);
  const lateral = cross(longitudinal, vertical);

  return {
    vertical,
    longitudinal,
    lateral,
    gravitySource,
    usedFallbackForward,
    toVehicle(vector) {
      return {
        longitudinal: project(vector, longitudinal),
        lateral: project(vector, lateral),
        vertical: project(vector, vertical),
      };
    },
  };
}

/**
 * The detector's default mapping: a phone flat on a console with its top
 * pointing forward, i.e. device (x, y, z) = (lateral, longitudinal,
 * vertical). Same result as createVehicleFrame with gravity (0, 0, +g) and
 * `horizontal-console`.
 */
export function flatConsoleToVehicle(vector) {
  return {
    longitudinal: finiteOrNull(vector?.y),
    lateral: finiteOrNull(vector?.x),
    vertical: finiteOrNull(vector?.z),
  };
}

function project(vector, axis) {
  let total = 0;

  for (const key of ["x", "y", "z"]) {
    if (Math.abs(axis[key]) < ZERO_COEFFICIENT) {
      continue;
    }

    const component = vector?.[key];

    if (!Number.isFinite(component)) {
      return null;
    }

    total += component * axis[key];
  }

  return total;
}

function projectPerpendicular(hint, unitVertical) {
  const along = dot(hint, unitVertical);

  return {
    x: hint.x - along * unitVertical.x,
    y: hint.y - along * unitVertical.y,
    z: hint.z - along * unitVertical.z,
  };
}

function cross(a, b) {
  return {
    x: a.y * b.z - a.z * b.y,
    y: a.z * b.x - a.x * b.z,
    z: a.x * b.y - a.y * b.x,
  };
}

function dot(a, b) {
  return a.x * b.x + a.y * b.y + a.z * b.z;
}

function magnitude(vector) {
  return Math.sqrt(dot(vector, vector));
}

function normalize(vector) {
  const length = magnitude(vector);

  return { x: vector.x / length, y: vector.y / length, z: vector.z / length };
}

function isFiniteVector(vector) {
  return Number.isFinite(vector?.x) && Number.isFinite(vector?.y) && Number.isFinite(vector?.z);
}

function finiteOrNull(value) {
  return Number.isFinite(value) ? value : null;
}

export const VEHICLE_FRAME_ESTIMATED_MARKER = "vehicle-frame-estimated";

/**
 * `vehicle-frame-estimated`: the Trip's vehicle axes (which way is up and
 * forward) were not taken from a usable stopped-phone calibration, or the
 * mounting mode's forward direction did not fit the phone's placement, so
 * braking, turns, and bumps may be attributed to the wrong axis.
 *
 * Trusted View rule: default `affectsEventInfluence` (reduces Comfort Event
 * influence), because every motion Comfort Event depends on these axes.
 *
 * `source` is the vehicle frame source: "estimated" (from the first
 * readings), "default" (assumed placement for the mounting mode), or
 * "calibration" (only marked when the forward fallback was used).
 */
export function createVehicleFrameEstimatedMarker({
  source,
  usedFallbackForward = false,
  startedAtMs = null,
} = {}) {
  const reasons = {
    estimated:
      "Vehicle axes were estimated from the first motion readings of the Trip because no stopped-phone calibration was available.",
    default:
      "Vehicle axes were assumed from the mounting mode because neither stopped-phone calibration nor motion readings gave the phone's orientation.",
  };
  const fallbackReason =
    "The phone's placement did not match the chosen mounting mode, so the forward direction was guessed from another phone axis.";
  const reason = [reasons[source], usedFallbackForward ? fallbackReason : null].filter(Boolean).join(" ");

  return {
    type: VEHICLE_FRAME_ESTIMATED_MARKER,
    severity: "medium",
    reason,
    startedAtMs,
  };
}

/**
 * Whether a resolved vehicle frame (see createTripComfortEventDetector)
 * deserves a `vehicle-frame-estimated` Confidence Marker.
 */
export function isEstimatedVehicleFrame(frameInfo) {
  return Boolean(frameInfo) && (frameInfo.source !== "calibration" || frameInfo.usedFallbackForward === true);
}
