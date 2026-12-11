// fluidsynth ↔ midy: vibrato (vib LFO) on the TypedArray path (item 6).
//
// The realtime/OAC path runs a sine OscillatorNode at centToHz(freqVibLFO),
// started after delayVibLFO, into bufferSource.detune. The TA path had no
// LFO, so vibrato was silently dropped and simple notes sounded flat. This
// test renders a sustained strings note with CC1 held (vibrato on) and a
// control note with CC1=0 (vibrato off) and measures the pitch in short
// windows across each note: the vibrato note's pitch must wobble
// (spread well above the control's), and the wobble depth must match
// fluidsynth's.
//
// Scenario (see buildVibratoMidi): String Ensemble 1 (program 48),
// CC1=127 held from t=0, note 60 at 0.1–3.1s; CC1=0 at 3.6s, control note
// at 3.7–6.7s. CC1 changes are placed before their note (never in-interval),
// so both notes stay simple. GeneralUser GS gives ~50 cents depth at
// CC1=127 (default modulator amount 50), delay ~0.001s, freq ~4.9 Hz, and
// 0 cents at CC1=0.
//
// The pitch spread is measured with 60ms autocorrelation windows (narrow
// band around the expected fundamental). A 60ms window covers ~0.3 of the
// ~200ms vibrato period, so the measured max/min are ~86% of the true
// ±50 cents — the spread should be ~85 cents, not 100. The thresholds
// below (25 / 15 / 30) leave a wide margin around that and around the
// few-cents estimator noise on a steady note. (A 60ms window was chosen
// over 40ms because it gives a perfectly flat 0.0-cent control spread on
// synthetic tones, while 40ms showed up to 9.5 cents of lag-quantization
// flip on a pure sine.)
//
// Only note/chunk modes are covered (the suite's quick subset): the fix
// lives in the shared simple-note bake path, note is the direct path and
// chunk additionally covers tile mixing. Audio is excluded because it
// peak-normalizes, which would mask level but not pitch — it is excluded
// for consistency with the other sound-difference tests.
//
// The compareMono residual is logged as a diagnostic only, not asserted:
// vibrato phase drift between the two engines makes the waveform residual
// phase-sensitive, while the pitch spread is the direct vibrato signal.
//
// Usage:
//   deno test -A tools/compare-vibrato_test.ts
//
import { buildVibratoMidi } from "./gen-midi-scenarios.ts";
import {
  assertNonEmptyFile,
  compareMono,
  ensureFsBin,
  ensureOutDir,
  formatCompareResult,
  HARNESS_DIR,
  midiNoteToHz,
  OUT_DIR,
  pitchInWindow,
  readWav,
  renderMidyMode,
  renderScenarioReference,
  SAMPLE_RATE,
  SF2_PATH,
  toMono,
} from "./compare-common.ts";
import type { CacheMode } from "./compare-common.ts";

// Scenario timing (must match buildVibratoMidi defaults).
const VIB_NOTE_START = 0.1;
const VIB_NOTE_DURATION = 3.0;
const CONTROL_NOTE_START = 3.7;
const CONTROL_NOTE_DURATION = 3.0;
const NOTE_NUMBER = 60;

// Pitch measurement: 60ms windows, avoiding the attack (first 0.2s) and
// the release (after note-off).
const WINDOW_SEC = 0.06;
const MEASURE_START_OFFSET = 0.2;
const MEASURE_END_MARGIN = 0.1;

// Modes where simple-note bakes dominate the render (see header).
const VIB_MODES: CacheMode[] = ["note", "chunk"];

// Vibrato must be clearly present in the vibrato note (measured spread
// should be ~90 cents; 25 leaves a wide margin above estimator noise).
const VIB_SPREAD_MIN_CENTS = 25;
// The control note (no vibrato) must stay nearly flat (estimator noise
// on a steady strings note is a few cents).
const CONTROL_SPREAD_MAX_CENTS = 15;
// Fluidsynth must also show vibrato (sanity: the reference has it).
const FLUID_VIB_SPREAD_MIN_CENTS = 25;
// Midy and fluidsynth wobble depths must agree (both ~90 cents measured).
const SPREAD_MATCH_TOL_CENTS = 30;
// Mean pitch must stay near the nominal note (suite's pitch tolerance).
const MEAN_PITCH_TOL_CENTS = 50;

interface PitchSpread {
  spreadCents: number;
  meanCents: number;
  minHz: number;
  maxHz: number;
  count: number;
  total: number;
}

/**
 * Measure pitch in short windows across [startSec, endSec) and return the
 * max-min spread in cents plus the mean pitch error in cents. Windows with
 * no detectable pitch are skipped; too few detections is an error.
 */
function measurePitchSpread(
  mono: Float32Array,
  sr: number,
  startSec: number,
  endSec: number,
  expectedHz: number,
): PitchSpread {
  const minHz = expectedHz * 0.9;
  const maxHz = expectedHz * 1.1;
  const pitches: number[] = [];
  let total = 0;
  for (let a = startSec; a + WINDOW_SEC <= endSec + 1e-9; a += WINDOW_SEC) {
    total++;
    const hz = pitchInWindow(mono, sr, a, a + WINDOW_SEC, minHz, maxHz);
    if (hz !== null && Number.isFinite(hz)) pitches.push(hz);
  }
  if (pitches.length < total / 2) {
    throw new Error(
      `pitch undetectable in most windows: ${pitches.length}/${total} ` +
        `(${startSec}–${endSec}s)`,
    );
  }
  let min = Infinity;
  let max = -Infinity;
  let sum = 0;
  for (const hz of pitches) {
    if (hz < min) min = hz;
    if (hz > max) max = hz;
    sum += hz;
  }
  const mean = sum / pitches.length;
  return {
    spreadCents: 1200 * Math.log2(max / min),
    meanCents: 1200 * Math.log2(mean / expectedHz),
    minHz: min,
    maxHz: max,
    count: pitches.length,
    total,
  };
}

Deno.test("vibrato (vib LFO) on the TypedArray path", async (t) => {
  await ensureOutDir();
  const midiPath = `${OUT_DIR}/vibrato.mid`;
  const expectedHz = midiNoteToHz(NOTE_NUMBER);

  await t.step("generate vibrato MIDI", async () => {
    const bytes = buildVibratoMidi({});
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
    `${OUT_DIR}/fluidsynth-vibrato.wav`,
    fluidsynthBin,
  );

  // Fluidsynth sanity: the reference must show vibrato on the vibrato note
  // and (nearly) none on the control note. If this fails, the scenario or
  // the reference engine is wrong — not midy.
  const fluidVib = measurePitchSpread(
    refMono,
    refRate,
    VIB_NOTE_START + MEASURE_START_OFFSET,
    VIB_NOTE_START + VIB_NOTE_DURATION - MEASURE_END_MARGIN,
    expectedHz,
  );
  const fluidControl = measurePitchSpread(
    refMono,
    refRate,
    CONTROL_NOTE_START + MEASURE_START_OFFSET,
    CONTROL_NOTE_START + CONTROL_NOTE_DURATION - MEASURE_END_MARGIN,
    expectedHz,
  );
  console.log(
    `  fluidsynth vibrato: spread=${fluidVib.spreadCents.toFixed(1)} cents ` +
      `(mean ${
        fluidVib.meanCents.toFixed(1)
      }, ${fluidVib.count}/${fluidVib.total} windows)`,
  );
  console.log(
    `  fluidsynth control: spread=${
      fluidControl.spreadCents.toFixed(1)
    } cents ` +
      `(mean ${
        fluidControl.meanCents.toFixed(1)
      }, ${fluidControl.count}/${fluidControl.total} windows)`,
  );
  if (fluidVib.spreadCents < FLUID_VIB_SPREAD_MIN_CENTS) {
    throw new Error(
      `fluidsynth vibrato spread ${fluidVib.spreadCents.toFixed(1)} cents ` +
        `below ${FLUID_VIB_SPREAD_MIN_CENTS} — reference has no vibrato`,
    );
  }
  if (fluidControl.spreadCents > CONTROL_SPREAD_MAX_CENTS) {
    throw new Error(
      `fluidsynth control spread ${
        fluidControl.spreadCents.toFixed(1)
      } cents ` +
        `above ${CONTROL_SPREAD_MAX_CENTS} — control note is not flat`,
    );
  }

  for (const cacheMode of VIB_MODES) {
    const midyPath = `${OUT_DIR}/midy-vibrato-${cacheMode}.wav`;

    await t.step(`render midy (${cacheMode})`, async () => {
      const wavBytes = await renderMidyMode({
        harnessDir: HARNESS_DIR,
        midiPath,
        soundFontPath: SF2_PATH,
        cacheMode,
        sampleRate: SAMPLE_RATE,
      });
      if (wavBytes.length === 0) {
        throw new Error(`midy (${cacheMode}) returned empty WAV`);
      }
      await Deno.writeFile(midyPath, wavBytes);
    });

    await t.step(`check midy (${cacheMode}) vibrato`, async () => {
      const wav = readWav(await Deno.readFile(midyPath));
      if (wav.sampleRate !== refRate) {
        throw new Error(
          `sample rate mismatch: midy=${wav.sampleRate} ref=${refRate}`,
        );
      }
      const mono = toMono(wav);
      const sr = wav.sampleRate;

      const vib = measurePitchSpread(
        mono,
        sr,
        VIB_NOTE_START + MEASURE_START_OFFSET,
        VIB_NOTE_START + VIB_NOTE_DURATION - MEASURE_END_MARGIN,
        expectedHz,
      );
      const control = measurePitchSpread(
        mono,
        sr,
        CONTROL_NOTE_START + MEASURE_START_OFFSET,
        CONTROL_NOTE_START + CONTROL_NOTE_DURATION - MEASURE_END_MARGIN,
        expectedHz,
      );
      console.log(
        `  ${cacheMode} vibrato: spread=${vib.spreadCents.toFixed(1)} cents ` +
          `(mean ${
            vib.meanCents.toFixed(1)
          }, ${vib.count}/${vib.total} windows)`,
      );
      console.log(
        `  ${cacheMode} control: spread=${
          control.spreadCents.toFixed(1)
        } cents ` +
          `(mean ${
            control.meanCents.toFixed(1)
          }, ${control.count}/${control.total} windows)`,
      );

      // 1. Vibrato must be present in midy's TA render. Before the fix
      // the TA path dropped vibrato, so the spread was ~0 (control-like).
      if (vib.spreadCents < VIB_SPREAD_MIN_CENTS) {
        throw new Error(
          `${cacheMode}: vibrato spread ${vib.spreadCents.toFixed(1)} cents ` +
            `below ${VIB_SPREAD_MIN_CENTS} — vibrato missing from TA render`,
        );
      }
      // 2. The control note must stay flat (the measurement can tell
      // vibrato apart from a steady note).
      if (control.spreadCents > CONTROL_SPREAD_MAX_CENTS) {
        throw new Error(
          `${cacheMode}: control spread ${
            control.spreadCents.toFixed(1)
          } cents ` +
            `above ${CONTROL_SPREAD_MAX_CENTS} — control note is not flat`,
        );
      }
      // 3. Wobble depth must match fluidsynth's.
      const spreadDiff = Math.abs(vib.spreadCents - fluidVib.spreadCents);
      if (spreadDiff > SPREAD_MATCH_TOL_CENTS) {
        throw new Error(
          `${cacheMode}: vibrato spread ${vib.spreadCents.toFixed(1)} cents ` +
            `differs from fluidsynth ${
              fluidVib.spreadCents.toFixed(1)
            } cents ` +
            `by ${spreadDiff.toFixed(1)} (over ${SPREAD_MATCH_TOL_CENTS})`,
        );
      }
      // 4. Mean pitch must stay near the nominal note.
      if (Math.abs(vib.meanCents) > MEAN_PITCH_TOL_CENTS) {
        throw new Error(
          `${cacheMode}: vibrato-note mean pitch off by ` +
            `${vib.meanCents.toFixed(1)} cents (over ${MEAN_PITCH_TOL_CENTS})`,
        );
      }

      // Diagnostic only: waveform residual vs fluidsynth. Vibrato phase
      // drift makes this phase-sensitive, so it is logged, not asserted.
      const cmp = compareMono(refMono, mono, refRate, { maxLagMs: 40 });
      console.log(formatCompareResult(`${cacheMode} fluid vs midy`, cmp));
    });
  }
});
