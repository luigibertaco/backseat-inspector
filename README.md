# Backseat Inspector

Backseat Inspector is an experimental web app for reviewing how smooth and comfortable a Trip felt for passengers.

The project is designed as a static, browser-based MVP that can be hosted on GitHub Pages and used from iPhone Safari. During a Trip, it observes motion, orientation, and gyroscope readings when available, and keeps full GPS samples, captured motion summaries, calibration state, and Trip metadata. Ordinary motion readings are used live and then discarded; only Event Motion Detail around Comfort Events is retained. After the Trip, it generates a local Comfort Report that highlights Comfort Events such as hard braking, strong acceleration, uncomfortable turns, vertical impacts, rough-road segments, and periods with Confidence Markers.

The goal is not to judge driving safety. Backseat Inspector focuses on Passenger Comfort and smoothness, with a transparent Comfort Index that can be tuned over time from exported Trip data and Trip Reviews.

## Project Status

The MVP is under active development as a small, static web app with modular browser-side code and deterministic local exports. Trips are stored locally using the compact schema version "2" described in [ADR 0004](docs/adr/0004-keep-compact-trips-and-discard-no-event-motion.md).

MVP flow:

1. Open the app in iPhone Safari over HTTPS.
2. Choose the phone mounting mode. Optionally turn on the live Comfort Signal (off by default; for a passenger holding the phone or for testing).
3. Tap Start Trip to grant motion and location permissions from that explicit user action.
4. Calibrate while the car is stopped (about 2.5 s). If calibration warns, calibrate again or start anyway; a lower-confidence start adds its Confidence Markers to the Trip.
5. Record the Trip on a minimal Trip screen showing operational status; with the live Comfort Signal on, a thin, low-contrast bar along the top edge also shows its tone.
6. Finish the Trip and review the generated Comfort Report.
7. Add Event Labels and export the full local dataset as JSON.

## Core Principles

- Local-first: Trip data stays in the browser unless manually exported.
- Static hosting: the MVP should work on GitHub Pages without a backend.
- Privacy-aware: exported files may contain precise location history and should be treated as sensitive.
- Passenger Comfort only: avoid safety, danger, fuel economy, and efficiency claims.
- Experimental Comfort Index: every index should be versioned, explainable, and open to correction.
- Data preservation: low-confidence data receives Confidence Markers; it is not deleted. Ordinary no-event motion readings are transient capture input, not preserved Trip data.
- Testable algorithms: calibration, analysis, Comfort Index calculation, persistence, and export should be modular and covered by tests.

## What The App Measures

Backseat Inspector consumes timestamped motion and GPS readings separately because browser sensors report at different frequencies. Full GPS samples are kept with the Trip; motion readings are summarized and only retained as Event Motion Detail around Comfort Events.

The first version should analyze:

- Longitudinal comfort: hard braking, strong acceleration, abrupt speed changes.
- Lateral comfort: uncomfortable turns and abrupt lateral variation.
- Vertical comfort: impacts, harsh road irregularities, and sustained rough-road segments.
- Confidence: calibration quality, sensor availability, GPS accuracy, phone movement, and mounting stability.

The Comfort Report should separate Passenger Comfort from Driver Control. For example, a rough road can make a passenger uncomfortable even when the driver is behaving reasonably; the app should preserve that distinction.

## MVP Features

- iPhone/Safari-first permission flow for motion, orientation, and location.
- Mounting mode selection for fixed mount or horizontal console placement.
- Calibration while stopped, including stability and levelness checks.
- Vehicle-frame detection: calibration gravity gives "up" and the mounting mode gives "forward" (fixed mount: out of the back of the phone; horizontal console: toward the top of the phone), so braking, turns, and bumps are read on vehicle axes whatever the phone's orientation. Without calibration the axes are estimated from the first second of readings and the Trip gets a `vehicle-frame-estimated` Confidence Marker.
- Sample-rate independent Comfort Event detection (algorithm version `comfort-v2`): vehicle-frame acceleration is low-pass filtered by timestamp before threshold checks, braking/acceleration/turns need a minimum duration, and jerk is measured across a time window. All thresholds and filter constants live in `COMFORT_EVENT_ALGORITHM` (`src/comfort-events.js`); reported peaks are filtered values, while Event Motion Detail keeps the raw readings.
- Best-effort screen wake lock support with visible status.
- Compact local persistence during recording: full GPS samples, captured motion summaries, and Comfort Events, without a full raw motion stream.
- Interrupted-trip recovery.
- Stored Trips list on the start screen: open a finished Trip's Comfort Report again, or delete it (with an in-app confirmation). A short notice before Start says precise location is recorded and stays on the device unless exported.
- Minimal Trip screen showing operational status only.
- Optional live Comfort Signal, off by default and remembered per device: when turned on from the start screen ("Leave off if the driver can see the screen"), the Trip screen shows a thin, low-contrast bar along its top edge whose tone follows comfort peaks, with no full-screen colour changes, animation, or flashing. See [ADR 0006](docs/adr/0006-comfort-signal-off-by-default-subtle-cue.md).
- Post-trip Comfort Report with Raw View (captured Trip summaries and all detected Comfort Events before confidence weighting) and Trusted View.
- Experimental Comfort Index from 0 to 100 with a human-readable classification.
- Comfort Event list with human-friendly explanations and technical metrics.
- Event Labels: correct, false positive, too mild, too severe.
- Trip Review with whole-trip perception, missed events, and notes.
- Deterministic JSON export including full GPS samples, captured motion summaries, Comfort Events with Event Motion Detail, analysis, Trip Review data, schema version, and algorithm version. The local device ID is never exported.

## Out Of Scope For The MVP

- Native iOS app.
- Android/Chrome as a primary target.
- Background capture while the screen is locked.
- Backend, login, sync, or automatic uploads.
- Route maps in the Comfort Report.
- Fuel economy, energy efficiency, or safety evaluation.
- OBD-II, Bluetooth vehicle telemetry, pedal position, steering angle, audio, or video.
- Reliable distinction between potholes and speed bumps.

## Suggested Architecture

The app should stay framework-free for the first version, while keeping the domain logic out of the UI.

Suggested modules:

- `permissions`: normalizes browser sensor and location permission behavior.
- `wake-lock`: requests, releases, and reacquires screen wake lock when possible.
- `calibration`: derives gravity, noise, initial orientation, confidence, and warnings.
- `recorder`: coordinates trip state and persistence cadence: GPS samples and finalized Comfort Events are written promptly, the motion summary is checkpointed on a slow interval, and no-event motion readings never write by themselves. It also holds the active Trip to a 2 MB budget (`JSON.stringify(trip).length`, shown as "Storage: Tight" from about 1.5 MB) by reducing Event Motion Detail of the oldest Comfort Events first (`event-detail-reduced`); it never deletes Comfort Events or GPS samples for space, and records `storage-persistence-failed` when the Trip cannot be saved. Finishing stops capture, finalizes, trims, attempts the final save, and only then releases the wake lock; a failed save still shows the in-memory Comfort Report.
- `persistence`: isolates IndexedDB or equivalent local storage behavior.
- `analysis`: converts live motion and GPS readings into derived acceleration, jerk, Comfort Events with Event Motion Detail, and Confidence Markers.
- `comfort-index`: turns Comfort Events and Confidence Markers into the Comfort Index and classifications.
- `review`: stores Event Labels and Trip Reviews.
- `export`: produces deterministic JSON exports.
- `ui`: orchestrates screens and user interactions without owning the physics logic; live recording updates go through a render scheduler (at most one render per 250 ms).

## Data And Privacy

The MVP intentionally records full GPS coordinates because early development depends on high-quality Trip fixtures. That makes exported files sensitive: they can reveal precise movement history, home and work locations, and driving habits.

Exports omit the persistent local device ID that stored Trips carry, so separately shared exports are not linked to one phone by an identifier ([ADR 0005](docs/adr/0005-exclude-device-id-from-trip-exports.md)).

Before sharing any exported data, review it carefully. Future public sample fixtures should be anonymized, synthetic, coarse, or explicitly consented to.

The app should make this clear in the UI whenever location recording or export is involved.

## Comfort Index Model

The Comfort Index is experimental and versioned (`comfort-index-v2`, in `COMFORT_INDEX_MODEL` in `src/comfort-report.js`). Report views carry the version in `passengerComfort.comfortIndex.version`, and Trip exports carry it as `comfortIndexVersion`.

- Each Comfort Event's impact is its type's base weight × severity × influence. Severity is the event's peak divided by its detection threshold, clamped to 1–2×. Influence is 1 in the Raw View and the event's `trustedInfluence` in the Trusted View.
- Impact is normalised by recorded time: Trip duration minus recording gaps, with a 5-minute floor so very short Trips are not over-penalised. `rate` is impact per 10 recorded minutes.
- Comfort Index = `round(100 × exp(−0.01 × rate))`, so the same event rate gives a similar index on a short or a long Trip. Classification bands: Smooth ≥ 90, Mostly comfortable ≥ 75, Mixed comfort ≥ 55, otherwise Uncomfortable.
- Trusted View: a Confidence Marker with both `startedAtMs` and `endedAtMs` reduces only the Comfort Events that overlap that range; a marker without `endedAtMs` applies to the whole Trip. Each event takes the lowest multiplier of the markers that apply to it (low 0.9, medium 0.7, high 0.45). Markers with `affectsEventInfluence: false` (lost GPS, storage, recording gaps) never reduce influence.

## Testing Strategy

The first implementation should establish tests around externally visible behavior rather than private implementation details.

Recommended coverage:

- Calibration with stable, tilted, unstable, and differently oriented samples.
- Analysis using synthetic acceleration series for braking, acceleration, turns, vertical impacts, and rough roads.
- Comfort Index calculation with known Comfort Events and Confidence Markers.
- Export shape and determinism.
- Persistence contracts for write cadence, interruption recovery, and finalization.
- Render throttling with fake time, separate from persistence cadence.
- Wake lock support, unavailability, release, and visibility recovery.
- Comfort Signal smoothing and decay.
- Core UI flow: permissions, calibration, recording, finishing, reviewing, and exporting.

Real exported Trip fixtures can become regression tests later, but they should be handled carefully because they may contain sensitive route data.

## Development

Backseat Inspector is a static, framework-free web app. It can run locally from a small Node static server and can be deployed to GitHub Pages without a build step.

Prerequisite:

- Node.js 22 or newer.

Local commands:

```sh
npm install
npm run dev
npm test
npm run lint
```

`npm install` fetches the only dev dependency, ESLint. `npm run lint` fails when any function in `src/` has a cyclomatic complexity above 15 (ESLint's `complexity` rule; no stylistic rules). The app itself still has no runtime dependencies or build step.

`npm run dev` serves the app at `http://localhost:4173`. Set `PORT` to use a different port:

```sh
PORT=5000 npm run dev
```

The initial test harness uses Node's built-in test runner and focuses on public app-shell behavior.

Future implementation slices should add:

- GitHub Pages deployment steps.
- Browser support and sensor limitations.
- Export schema and versioning rules.

## License

This project is intended to be released as open source under the MIT License.

No license file has been added yet. Before distributing or accepting external contributions, add a `LICENSE` file containing the MIT License text and update this section accordingly.

## Name

Backseat Inspector is a working project name. It reflects the app's purpose: giving the driver a Comfort Report after the Trip, without turning the Trip screen into a distracting dashboard.
