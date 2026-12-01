export const RECORDING_GAP_MARKER = "recording-gap";

/**
 * Last moment the Trip is known to have been recording, in epoch ms: the
 * latest of the motion summary's last reading, the latest GPS sample, and the
 * end of an earlier recording gap (when continuing wrote its marker). Falls
 * back to the Trip start when nothing was recorded yet. Returns null when no
 * time is known at all.
 */
export function findLastRecordedTimeMs(trip) {
  const known = recordedTimeCandidates(trip).filter(Number.isFinite);

  if (known.length > 0) {
    return Math.max(...known);
  }

  const startedAtMs = Date.parse(trip?.timestamps?.startedAt ?? "");
  return Number.isFinite(startedAtMs) ? startedAtMs : null;
}

function recordedTimeCandidates(trip) {
  const candidates = [trip?.motionSummary?.lastTimestamp];

  for (const sample of Array.isArray(trip?.streams?.gps) ? trip.streams.gps : []) {
    candidates.push(sample?.timestamp);
  }

  for (const marker of Array.isArray(trip?.confidenceMarkers) ? trip.confidenceMarkers : []) {
    if (marker?.type === RECORDING_GAP_MARKER) {
      candidates.push(marker.endedAtMs);
    }
  }

  return candidates;
}

/**
 * `recording-gap`: the Trip was interrupted (page closed, reloaded, or
 * suspended) and later continued, so nothing was recorded between
 * `startedAtMs` and `endedAtMs`.
 *
 * Trusted View rule: `affectsEventInfluence: false`. A gap means there is no
 * data for that time range, not that data recorded before or after it is less
 * trustworthy, so Comfort Events keep full influence. Time-scoped Trusted
 * View weighting (#42) keeps this: even with its time range, a gap has no data
 * inside it to weight. Instead the Comfort Index leaves gap time out of the
 * recorded minutes it normalises event impact by. Severity is medium because
 * Comfort Events during the gap were missed.
 */
export function createRecordingGapMarker({ startedAtMs = null, endedAtMs }) {
  const durationMs =
    Number.isFinite(startedAtMs) && Number.isFinite(endedAtMs) ? Math.max(0, endedAtMs - startedAtMs) : null;
  const duration = durationMs === null ? "for a while" : `for ${formatGapDuration(durationMs)}`;

  return {
    type: RECORDING_GAP_MARKER,
    severity: "medium",
    affectsEventInfluence: false,
    reason: `Recording paused ${duration} before this Trip was continued. Nothing was recorded during that gap, so any bumps or turns then are not in this Comfort Report. What was recorded before and after it is unchanged.`,
    startedAtMs: Number.isFinite(startedAtMs) ? startedAtMs : null,
    endedAtMs,
  };
}

export function formatGapDuration(durationMs) {
  const totalMinutes = Math.round(durationMs / 60_000);

  if (totalMinutes < 1) {
    return "under a minute";
  }

  if (totalMinutes < 60) {
    return `about ${totalMinutes} min`;
  }

  const hours = Math.floor(totalMinutes / 60);
  const minutes = totalMinutes % 60;
  return minutes === 0 ? `about ${hours} h` : `about ${hours} h ${minutes} min`;
}
