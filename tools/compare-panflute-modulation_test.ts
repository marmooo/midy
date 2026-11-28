// fluidsynth ↔ midy: Pan Flute (program 75) + CC1 modulation (+ reverb send).
//
// Reproduces the "Pan Flute sounds wrong ~12s" class without the original MIDI.
// The existing piano-based CC1 test does not exercise Pan Flute's SF2
// vibLFO/modLFO modulators or high CC91 interaction.
//
// Known failure mode this test targets (from measured runs):
//   fluidsynth: quiet→active Δ ≈ +1.6 dB  (mod does not kill level)
//   midy:       quiet→active Δ ≈ −6.6 dB  (mod causes clear level drop)
// Absolute RMS differs a lot between engines; the *delta* is the signal.
//
// Usage (from repo root):
//   deno test -A tools/compare-panflute-modulation_test.ts
//
import {
  buildScenarioMidi,
  type TimedController,
} from "./gen-midi-scenarios.ts";
import {
  assertNonEmptyFile,
  ensureFsBin,
  ensureOutDir,
  forEachCacheModeRender,
  OUT_DIR,
  renderScenarioReference,
  windowRmsDb,
} from "./compare-common.ts";

// ---------------------------------------------------------------------------
// Local scenario builders (self-contained; no edit to gen-midi-scenarios.ts).
// ---------------------------------------------------------------------------

/**
 * Pan Flute (GM program 75) + CC1 step + optional reverb send.
 *
 * Timeline (defaults):
 *   0.0  program=75, CC7=100, CC10=64, CC91=reverbSend, CC1=0, note on
 *   0.6  CC1 → modDepth
 *   2.0  note off
 */
function buildPanFluteModulationMidi(options?: {
  noteNumber?: number;
  velocity?: number;
  channel?: number;
  modDepth?: number;
  reverbSend?: number;
  modOnTime?: number;
  noteOffTime?: number;
  tailSilence?: number;
}): Uint8Array {
  const channel = options?.channel ?? 0;
  const noteNumber = options?.noteNumber ?? 77;
  const velocity = options?.velocity ?? 100;
  const modDepth = options?.modDepth ?? 64;
  const reverbSend = options?.reverbSend ?? 80;
  const modOnTime = options?.modOnTime ?? 0.6;
  const noteOffTime = options?.noteOffTime ?? 2.0;
  return buildScenarioMidi({
    notes: [
      {
        time: 0,
        channel,
        noteNumber,
        velocity,
        duration: noteOffTime,
      },
    ],
    controllers: [
      { time: 0, channel, controllerType: 7, value: 100 },
      { time: 0, channel, controllerType: 10, value: 64 },
      { time: 0, channel, controllerType: 91, value: reverbSend },
      { time: 0, channel, controllerType: 1, value: 0 },
      { time: modOnTime, channel, controllerType: 1, value: modDepth },
    ],
    programs: { [channel]: 75 },
    tailSilence: options?.tailSilence ?? 2,
  });
}

/**
 * Slow CC1 ramp on Pan Flute (closer to the song's gradual climb after ~14s).
 */
function buildPanFluteModulationRampMidi(options?: {
  noteNumber?: number;
  velocity?: number;
  channel?: number;
  reverbSend?: number;
  modDepthEnd?: number;
  noteOffTime?: number;
  tailSilence?: number;
}): Uint8Array {
  const channel = options?.channel ?? 0;
  const noteNumber = options?.noteNumber ?? 77;
  const velocity = options?.velocity ?? 100;
  const reverbSend = options?.reverbSend ?? 80;
  const modDepthEnd = options?.modDepthEnd ?? 40;
  const noteOffTime = options?.noteOffTime ?? 3.0;

  const controllers: TimedController[] = [
    { time: 0, channel, controllerType: 7, value: 100 },
    { time: 0, channel, controllerType: 10, value: 64 },
    { time: 0, channel, controllerType: 91, value: reverbSend },
    { time: 0, channel, controllerType: 1, value: 0 },
  ];
  const steps = 12;
  for (let i = 1; i <= steps; i++) {
    const t = 0.8 + (i / steps) * 1.7;
    const v = Math.round((i / steps) * modDepthEnd);
    controllers.push({ time: t, channel, controllerType: 1, value: v });
  }

  return buildScenarioMidi({
    notes: [
      {
        time: 0,
        channel,
        noteNumber,
        velocity,
        duration: noteOffTime,
      },
    ],
    controllers,
    programs: { [channel]: 75 },
    tailSilence: options?.tailSilence ?? 2,
  });
}

// ---------------------------------------------------------------------------
// Step-mod: quiet (CC1=0) → active (CC1=64)
// ---------------------------------------------------------------------------
const STEP_QUIET_START = 0.15;
const STEP_QUIET_END = 0.5;
const STEP_ACTIVE_START = 0.9;
const STEP_ACTIVE_END = 1.6;
// Envelope shape is secondary; the level-delta vs fluidsynth is the primary signal.
const STEP_ENV_CORR_MIN = 0.50;
// |midyΔ − fluidsynthΔ| must stay under this (measured divergence was ~8 dB).
const STEP_DELTA_ERR_MAX_DB = 4;

Deno.test("Pan Flute CC1 step modulation vs fluidsynth", async (t) => {
  await ensureOutDir();
  const midiPath = `${OUT_DIR}/panflute-mod-step.mid`;

  await t.step("generate Pan Flute step-mod MIDI", async () => {
    const bytes = buildPanFluteModulationMidi({});
    await Deno.writeFile(midiPath, bytes);
    await assertNonEmptyFile(midiPath);
  });

  let fluidsynthBin = "";
  await t.step("build/ensure fluidsynth binary", async () => {
    fluidsynthBin = await ensureFsBin();
  });

  const { mono: refMono, sampleRate: refRate } = await renderScenarioReference(
    t,
    midiPath,
    `${OUT_DIR}/fluidsynth-panflute-mod-step.wav`,
    fluidsynthBin,
  );

  let refQuiet = 0;
  let refActive = 0;
  let refDelta = 0;

  await t.step("sanity-check fluidsynth Pan Flute energy", () => {
    refQuiet = windowRmsDb(refMono, refRate, STEP_QUIET_START, STEP_QUIET_END);
    refActive = windowRmsDb(
      refMono,
      refRate,
      STEP_ACTIVE_START,
      STEP_ACTIVE_END,
    );
    refDelta = refActive - refQuiet;
    console.log(
      `  fluidsynth panflute-mod: quiet=${refQuiet.toFixed(1)}dB active=${
        refActive.toFixed(1)
      }dB Δ=${refDelta.toFixed(1)}dB`,
    );
    if (!Number.isFinite(refQuiet) || refQuiet < -55) {
      throw new Error(`fluidsynth Pan Flute quiet window silent`);
    }
    if (!Number.isFinite(refActive) || refActive < -55) {
      throw new Error(`fluidsynth Pan Flute active window silent`);
    }
  });

  await forEachCacheModeRender(
    t,
    midiPath,
    "midy-panflute-mod-step",
    (label, candMono, sr) => {
      const quiet = windowRmsDb(candMono, sr, STEP_QUIET_START, STEP_QUIET_END);
      const active = windowRmsDb(
        candMono,
        sr,
        STEP_ACTIVE_START,
        STEP_ACTIVE_END,
      );
      const delta = active - quiet;
      const deltaErr = Math.abs(delta - refDelta);
      console.log(
        `  ${label}: quiet=${quiet.toFixed(1)}dB active=${
          active.toFixed(1)
        }dB ` +
          `Δ=${delta.toFixed(1)}dB (ref Δ=${refDelta.toFixed(1)} err=${
            deltaErr.toFixed(1)
          })`,
      );
      if (!Number.isFinite(quiet) || quiet < -55) {
        throw new Error(`${label}: quiet window silent — note missing`);
      }
      if (!Number.isFinite(active) || active < -55) {
        throw new Error(`${label}: active window silent after CC1`);
      }
      // Absolute collapse (pathological).
      if (active < quiet - 12) {
        throw new Error(
          `${label}: modulation caused >12dB level collapse ` +
            `(quiet=${quiet.toFixed(1)} → active=${active.toFixed(1)})`,
        );
      }
      // Relative to fluidsynth: this is what catches the real bug.
      // Measured: fluidsynth Δ≈+1.6, midy Δ≈−6.6 → err≈8 > 4.
      if (deltaErr > STEP_DELTA_ERR_MAX_DB) {
        throw new Error(
          `${label}: quiet→active Δ diverges from fluidsynth by ${
            deltaErr.toFixed(1)
          }dB ` +
            `(midy Δ=${delta.toFixed(1)}, fluidsynth Δ=${
              refDelta.toFixed(1)
            }). ` +
            `CC1/mod-LFO level path likely wrong on Pan Flute.`,
        );
      }
    },
    refMono,
    refRate,
    { minEnvelopeCorrelation: STEP_ENV_CORR_MIN },
  );
});

// ---------------------------------------------------------------------------
// Ramp: early (CC1≈0) → late (CC1 climbed)
// ---------------------------------------------------------------------------
const RAMP_EARLY_START = 0.2;
const RAMP_EARLY_END = 0.7;
const RAMP_LATE_START = 2.0;
const RAMP_LATE_END = 2.7;
const RAMP_ENV_CORR_MIN = 0.45;
const RAMP_DELTA_ERR_MAX_DB = 4;

Deno.test("Pan Flute CC1 ramp modulation vs fluidsynth", async (t) => {
  await ensureOutDir();
  const midiPath = `${OUT_DIR}/panflute-mod-ramp.mid`;

  await t.step("generate Pan Flute ramp-mod MIDI", async () => {
    const bytes = buildPanFluteModulationRampMidi({});
    await Deno.writeFile(midiPath, bytes);
    await assertNonEmptyFile(midiPath);
  });

  let fluidsynthBin = "";
  await t.step("build/ensure fluidsynth binary", async () => {
    fluidsynthBin = await ensureFsBin();
  });

  const { mono: refMono, sampleRate: refRate } = await renderScenarioReference(
    t,
    midiPath,
    `${OUT_DIR}/fluidsynth-panflute-mod-ramp.wav`,
    fluidsynthBin,
  );

  let refEarly = 0;
  let refLate = 0;
  let refDelta = 0;

  await t.step("sanity-check fluidsynth ramp energy", () => {
    refEarly = windowRmsDb(refMono, refRate, RAMP_EARLY_START, RAMP_EARLY_END);
    refLate = windowRmsDb(refMono, refRate, RAMP_LATE_START, RAMP_LATE_END);
    refDelta = refLate - refEarly;
    console.log(
      `  fluidsynth panflute-ramp: early=${refEarly.toFixed(1)}dB late=${
        refLate.toFixed(1)
      }dB Δ=${refDelta.toFixed(1)}dB`,
    );
    if (!Number.isFinite(refEarly) || refEarly < -55) {
      throw new Error(`fluidsynth Pan Flute early window silent`);
    }
    if (!Number.isFinite(refLate) || refLate < -55) {
      throw new Error(`fluidsynth Pan Flute late window silent`);
    }
  });

  await forEachCacheModeRender(
    t,
    midiPath,
    "midy-panflute-mod-ramp",
    (label, candMono, sr) => {
      const early = windowRmsDb(candMono, sr, RAMP_EARLY_START, RAMP_EARLY_END);
      const late = windowRmsDb(candMono, sr, RAMP_LATE_START, RAMP_LATE_END);
      const delta = late - early;
      const deltaErr = Math.abs(delta - refDelta);
      console.log(
        `  ${label}: early=${early.toFixed(1)}dB late=${late.toFixed(1)}dB ` +
          `Δ=${delta.toFixed(1)}dB (ref Δ=${refDelta.toFixed(1)} err=${
            deltaErr.toFixed(1)
          })`,
      );
      if (!Number.isFinite(early) || early < -55) {
        throw new Error(`${label}: early window silent`);
      }
      if (!Number.isFinite(late) || late < -55) {
        throw new Error(`${label}: late window silent under ramp`);
      }
      if (late < early - 12) {
        throw new Error(
          `${label}: ramp caused >12dB level collapse ` +
            `(early=${early.toFixed(1)} → late=${late.toFixed(1)})`,
        );
      }
      if (deltaErr > RAMP_DELTA_ERR_MAX_DB) {
        throw new Error(
          `${label}: early→late Δ diverges from fluidsynth by ${
            deltaErr.toFixed(1)
          }dB ` +
            `(midy Δ=${delta.toFixed(1)}, fluidsynth Δ=${
              refDelta.toFixed(1)
            }). ` +
            `CC1/mod-LFO level path likely wrong on Pan Flute.`,
        );
      }
    },
    refMono,
    refRate,
    { minEnvelopeCorrelation: RAMP_ENV_CORR_MIN },
  );
});

// ---------------------------------------------------------------------------
// Control: reverb only (CC1 stays 0) — isolate reverb vs modulation
// ---------------------------------------------------------------------------
Deno.test("Pan Flute reverb-only (CC1=0) baseline vs fluidsynth", async (t) => {
  await ensureOutDir();
  const midiPath = `${OUT_DIR}/panflute-reverb-only.mid`;

  await t.step("generate Pan Flute reverb-only MIDI", async () => {
    const bytes = buildPanFluteModulationMidi({
      modDepth: 0,
      noteOffTime: 1.5,
    });
    await Deno.writeFile(midiPath, bytes);
    await assertNonEmptyFile(midiPath);
  });

  let fluidsynthBin = "";
  await t.step("build/ensure fluidsynth binary", async () => {
    fluidsynthBin = await ensureFsBin();
  });

  const { mono: refMono, sampleRate: refRate } = await renderScenarioReference(
    t,
    midiPath,
    `${OUT_DIR}/fluidsynth-panflute-reverb-only.wav`,
    fluidsynthBin,
  );

  await forEachCacheModeRender(
    t,
    midiPath,
    "midy-panflute-reverb-only",
    (label, candMono, sr) => {
      const mid = windowRmsDb(candMono, sr, 0.3, 1.0);
      console.log(`  ${label}: mid=${mid.toFixed(1)}dB`);
      if (!Number.isFinite(mid) || mid < -55) {
        throw new Error(`${label}: silent with reverb-only`);
      }
    },
    refMono,
    refRate,
    { minEnvelopeCorrelation: 0.55 },
  );
});
