const NOT_REQUESTED = "not-requested";

export function createBrowserPermissionFlow(browser = globalThis) {
  return createPermissionFlow({
    motion: createEventSensorCapability(browser.DeviceMotionEvent),
    orientation: createEventSensorCapability(browser.DeviceOrientationEvent),
    gyroscope: {
      isAvailable: typeof browser.Gyroscope === "function",
    },
    location: createLocationCapability(browser.navigator?.geolocation),
  });
}

export function createPermissionFlow(capabilities = {}) {
  const state = {
    motion: createSensorState(capabilities.motion),
    orientation: createSensorState(capabilities.orientation),
    gyroscope: createAvailabilityState(capabilities.gyroscope),
    gps: {
      availability: capabilities.location?.isAvailable ? "available" : "unavailable",
      permission: capabilities.location?.isAvailable ? NOT_REQUESTED : "unavailable",
      active: false,
      accuracyMeters: null,
    },
  };

  return {
    snapshot() {
      return structuredClone(state);
    },
    canRecordMotion() {
      return canRecordMotion(state);
    },
    // Must be called directly from a user gesture handler. iOS only honours
    // DeviceMotionEvent/DeviceOrientationEvent.requestPermission() while the
    // gesture is still active, so both are started synchronously, before any
    // await, motion first. This never rejects: failures are recorded per sensor.
    async requestFromUserAction() {
      const motionRequest = startSensorPermissionRequest(capabilities.motion);
      const orientationRequest = startSensorPermissionRequest(capabilities.orientation);

      applySensorResult(state.motion, await motionRequest);
      applySensorResult(state.orientation, await orientationRequest);
      await requestLocationPermission(state.gps, capabilities.location);
      return this.snapshot();
    },
  };
}

export function canRecordMotion(diagnostics) {
  return diagnostics?.motion?.permission === "granted";
}

export function describeMotionBlock(diagnostics) {
  const motion = diagnostics?.motion;

  if (canRecordMotion(diagnostics)) {
    return null;
  }

  switch (motion?.permission) {
    case "denied":
      return "Motion access was not allowed, so the Trip was not started. Allow motion and orientation access for this site in your browser settings, then try again.";
    case "error":
      return `Motion access could not be requested, so the Trip was not started (${motion.message ?? "unknown error"}). Try again.`;
    case "not-requested":
      return "Motion access has not been requested yet. Press Start Trip to allow it.";
    default:
      return "This browser does not provide motion sensors, so a Trip cannot be recorded on this device.";
  }
}

function createEventSensorCapability(eventConstructor) {
  const isAvailable = typeof eventConstructor === "function" || Boolean(eventConstructor);

  return {
    isAvailable,
    requestPermission:
      typeof eventConstructor?.requestPermission === "function"
        ? () => eventConstructor.requestPermission()
        : null,
  };
}

function createLocationCapability(geolocation) {
  return {
    isAvailable: Boolean(geolocation),
    requestCurrentPosition: () =>
      new Promise((resolve, reject) => {
        geolocation.getCurrentPosition(resolve, reject, {
          enableHighAccuracy: true,
          maximumAge: 0,
          timeout: 10000,
        });
      }),
  };
}

function createSensorState(capability) {
  const availability = capability?.isAvailable ? "available" : "unavailable";

  return {
    availability,
    permission: availability === "available" ? NOT_REQUESTED : "unavailable",
  };
}

function createAvailabilityState(capability) {
  const availability = capability?.isAvailable ? "available" : "unavailable";

  return {
    availability,
    permission: availability,
  };
}

// Calls requestPermission() synchronously and always resolves with a result.
function startSensorPermissionRequest(capability) {
  if (!capability?.isAvailable) {
    return Promise.resolve({ permission: "unavailable" });
  }

  if (!capability.requestPermission) {
    return Promise.resolve({ permission: "granted" });
  }

  try {
    return Promise.resolve(capability.requestPermission()).then(
      (permission) => ({ permission: permission === "granted" ? "granted" : "denied" }),
      (error) => ({ permission: "error", message: describeError(error) }),
    );
  } catch (error) {
    return Promise.resolve({ permission: "error", message: describeError(error) });
  }
}

function applySensorResult(sensorState, result) {
  sensorState.permission = result.permission;

  if (result.message) {
    sensorState.message = result.message;
  } else {
    delete sensorState.message;
  }
}

function describeError(error) {
  const message = error?.message || error?.name || (typeof error === "string" ? error : "");
  return message ? String(message).slice(0, 160) : "Permission request failed";
}

async function requestLocationPermission(gpsState, capability) {
  if (!capability?.isAvailable) {
    gpsState.permission = "unavailable";
    gpsState.active = false;
    return;
  }

  try {
    const position = await capability.requestCurrentPosition();
    gpsState.permission = "granted";
    gpsState.active = true;
    gpsState.accuracyMeters = position?.coords?.accuracy ?? null;
    delete gpsState.message;
  } catch (error) {
    gpsState.permission = error?.code === 1 || !error?.code ? "denied" : "error";
    gpsState.message = describeError(error);
    gpsState.active = false;
    gpsState.accuracyMeters = null;
  }
}
