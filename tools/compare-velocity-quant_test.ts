// fluidsynth ↔ midy: velocity quantization (item 5A) sound difference.
//
// Renders the same velocity scenario twice — quantization off (step 0) and
// on (step 4) — and asserts the sound difference stays bounded and the
// step-boundary controls stay ~identical.
//
// The per-velocity level check is a BOUND, not an exact prediction: the
// gain part is exactly 20*log10(vq/v) dB, but the filter part depends on
// the bank's effective velocity-modulator amounts and on where the cutoff
// sits relative to the note's harmonics, so it cannot be predicted from
// the step size alone. For GeneralUser GS "Stereo Grand" the effective
// amounts are 1800 / -6200 (SF2 defaults 960 / -2400 plus preset
// 840 / -3800), and the filter skirt is steep at low velocities, so the
// measured true v=18→20 change is +2.87 dB while the gain-only figure
// is +0.92 dB — the filter adds ~+1.95 dB there. The bound therefore
// allows up to +2.5 dB of filter contribution above the gain prediction
// (and 0.5 dB below, for render noise). The tight control check
// (vq === v must be ~identical) is what catches a broken sharing or a
// wrong step size; the bound catches a grossly wrong bake.
//
// Also asserts quantization does not degrade the fluidsynth conformance:
// the step-4 render's residual vs fluidsynth must be no worse than the
// step-0 render's by more than 3 dB.
//
// Only note/chunk modes are covered (the suite's quick subset): the flag
// affects the shared simple-note bake path, note is the direct path and
// chunk additionally covers tile mixing. Audio is excluded because it
// peak-normalizes, which would mask the level check.
//
// Usage:
//   deno test -A tools/compare-velocity-quant_test.ts
//
import { buildVelocityQuantMidi } from "./gen-midi-scenarios.ts";
import {
  assertNonEmptyFile,
  compareMono,
  ensureFsBin,
  ensureOutDir,
  formatCompareResult,
  HARNESS_DIR,
  OUT_DIR,
  readWav,
  renderMidyMode,
  renderScenarioReference,
  SAMPLE_RATE,
  SF2_PATH,
  toMono,
  windowRmsDb,
} from "./compare-common.ts";
import type { CacheMode } from "./compare-common.ts";

// Velocities in the scenario (quiet-first), in scenario order.
const QUANT_VELOCITIES = [18, 20, 34, 66, 102, 100];
const NOTE_SPACING_SEC = 1.0;
// RMS window inside each note, after the attack, before note-off.
const WINDOW_START_OFFSET = 0.15;
const WINDOW_END_OFFSET = 0.65;

// Modes where simple-note bakes dominate the render (see header).
const QUANT_MODES: CacheMode[] = ["note", "chunk"];

// Level bound for quantized notes: the gain part (20*log10(vq/v)) plus a
// filter allowance. The filter contribution is bank/note-dependent (see
// header): +2.5 dB above the gain prediction covers GeneralUser GS here
// (measured +1.95 dB at v=18); 0.5 dB below covers render float noise.
const LEVEL_BELOW_DB = 0.5;
const LEVEL_FILTER_ALLOW_DB = 2.5;
// Controls (vq === v) must be ~identical; this also catches a step-size
// change (under step 8, v=20 would move to 24, +1.58 dB).
const CONTROL_MAX_DB = 0.2;
// Structural guard: the two renders must stay close after align+gain.
// -6 dB is the suite's single-note conformance bar — here it only guards
// against gross breakage; the measured value should be far below it.
const QUANT_RESIDUAL_DB_MAX = -6;
const QUANT_ENV_CORR_MIN = 0.9;
const QUANT_MAX_LAG_MS = 30;
// Quantization must not degrade fluidsynth conformance by more than this.
const FLUID_RESIDUAL_WORSEN_DB = 3;

/** Step-4 quantized velocity (mirrors Player.quantizedVelocity, MIDI 1.0). */
function quantizeStep4(v: number): number {
  return Math.min(127, Math.max(1, Math.round(v / 4) * 4));
}

/** Predicted level change in dB from quantizing velocity v (step 4). */
function expectedGainDb(v: number): number {
  return 20 * Math.log10(quantizeStep4(v) / v);
}

Deno.test("velocity quantization (step 4) sound difference", async (t) => {
  await ensureOutDir();
  const midiPath = `${OUT_DIR}/velocity-quant.mid`;

  await t.step("generate velocity-quant MIDI", async () => {
    const bytes = buildVelocityQuantMidi({});
    await Deno.writeFile(midiPath, bytes);
    await assertNonEmptyFile(midiPath);
  });

  let fluidsynthBin = "";
  await t.step("build/ensure fluidsynth binary", async () => {
    fluidsynthBin = await ensureFsBin();
  });

  const { mono: refMono, sampleRate: refRate } =
    await renderScenarioReference(
      t,
      midiPath,
      `${OUT_DIR}/fluidsynth-velocity-quant.wav`,
      fluidsynthBin,
    );

  for (const cacheMode of QUANT_MODES) {
    const offPath = `${OUT_DIR}/midy-velocity-quant-${cacheMode}-q0.wav`;
    const onPath = `${OUT_DIR}/midy-velocity-quant-${cacheMode}-q4.wav`;

    await t.step(`render midy (${cacheMode}) step 0`, async () => {
      const wavBytes = await renderMidyMode({
        harnessDir: HARNESS_DIR,
        midiPath,
        soundFontPath: SF2_PATH,
        cacheMode,
        sampleRate: SAMPLE_RATE,
        simpleNoteVelocityQuantStep: 0,
      });
      if (wavBytes.length === 0) {
        throw new Error(`midy (${cacheMode}) step 0 returned empty WAV`);
      }
      await Deno.writeFile(offPath, wavBytes);
    });

    await t.step(`render midy (${cacheMode}) step 4`, async () => {
      const wavBytes = await renderMidyMode({
        harnessDir: HARNESS_DIR,
        midiPath,
        soundFontPath: SF2_PATH,
        cacheMode,
        sampleRate: SAMPLE_RATE,
        simpleNoteVelocityQuantStep: 4,
      });
      if (wavBytes.length === 0) {
        throw new Error(`midy (${cacheMode}) step 4 returned empty WAV`);
      }
      await Deno.writeFile(onPath, wavBytes);
    });

    await t.step(`check midy (${cacheMode}) quantization`, async () => {
      const offWav = readWav(await Deno.readFile(offPath));
      const onWav = readWav(await Deno.readFile(onPath));
      if (offWav.sampleRate !== refRate || onWav.sampleRate !== refRate) {
        throw new Error(
          `sample rate mismatch: step0=${offWav.sampleRate} ` +
            `step4=${onWav.sampleRate} ref=${refRate}`,
        );
      }
      const offMono = toMono(offWav);
      const onMono = toMono(onWav);
      const sr = offWav.sampleRate;

      // 1. Per-velocity level: controls must be ~identical; quantized
      // notes must stay within the bound (gain prediction plus a filter
      // allowance, see header). The bound is deliberately asymmetric:
      // quantizing up (vq > v) can only make a note louder through the
      // gain, and the filter adds on top of that at low velocities.
      for (let i = 0; i < QUANT_VELOCITIES.length; i++) {
        const v = QUANT_VELOCITIES[i];
        const start = i * NOTE_SPACING_SEC + WINDOW_START_OFFSET;
        const end = i * NOTE_SPACING_SEC + WINDOW_END_OFFSET;
        const offDb = windowRmsDb(offMono, sr, start, end);
        const onDb = windowRmsDb(onMono, sr, start, end);
        const diff = onDb - offDb;
        const expected = expectedGainDb(v);
        const isControl = quantizeStep4(v) === v;
        const lo = isControl ? -CONTROL_MAX_DB : expected - LEVEL_BELOW_DB;
        const hi = isControl
          ? CONTROL_MAX_DB
          : expected + LEVEL_FILTER_ALLOW_DB;
        console.log(
          `  ${cacheMode} v=${v} (→${quantizeStep4(v)}): ` +
            `off=${offDb.toFixed(2)}dB on=${onDb.toFixed(2)}dB ` +
            `Δ=${diff.toFixed(2)}dB ` +
            `(gain ${expected.toFixed(2)}, range [${lo.toFixed(2)}, ${
              hi.toFixed(2)
            }])`,
        );
        if (!Number.isFinite(diff) || diff < lo || diff > hi) {
          throw new Error(
            `${cacheMode} v=${v}: level change ${diff.toFixed(2)}dB ` +
              `outside [${lo.toFixed(2)}, ${hi.toFixed(2)}]dB ` +
              `(gain ${expected.toFixed(2)}dB)`,
          );
        }
      }

      // 2. Structural: the two renders must stay close after align+gain.
      const cmp = compareMono(offMono, onMono, sr, {
        maxLagMs: QUANT_MAX_LAG_MS,
      });
      console.log(formatCompareResult(`${cacheMode} q0 vs q4`, cmp));
      const lagMs = (Math.abs(cmp.align.lagFrames) / sr) * 1000;
      if (lagMs > QUANT_MAX_LAG_MS) {
        throw new Error(
          `${cacheMode}: onset lag ${lagMs.toFixed(1)}ms exceeds ` +
            `${QUANT_MAX_LAG_MS}ms`,
        );
      }
      if (cmp.residualDb > QUANT_RESIDUAL_DB_MAX) {
        throw new Error(
          `${cacheMode}: residual ${cmp.residualDb.toFixed(1)}dB above max ` +
            `${QUANT_RESIDUAL_DB_MAX}dB`,
        );
      }
      if (cmp.envelopeCorrelation < QUANT_ENV_CORR_MIN) {
        throw new Error(
          `${cacheMode}: envelope correlation ` +
            `${cmp.envelopeCorrelation.toFixed(3)} below min ` +
            `${QUANT_ENV_CORR_MIN}`,
        );
      }

      // 3. Fluidsynth conformance must not degrade.
      const cmpOff = compareMono(refMono, offMono, refRate, { maxLagMs: 40 });
      const cmpOn = compareMono(refMono, onMono, refRate, { maxLagMs: 40 });
      console.log(formatCompareResult(`${cacheMode} fluid vs q0`, cmpOff));
      console.log(formatCompareResult(`${cacheMode} fluid vs q4`, cmpOn));
      if (
        cmpOn.residualDb > cmpOff.residualDb + FLUID_RESIDUAL_WORSEN_DB
      ) {
        throw new Error(
          `${cacheMode}: fluidsynth residual worsened from ` +
            `${cmpOff.residualDb.toFixed(1)}dB (q0) to ` +
            `${cmpOn.residualDb.toFixed(1)}dB (q4), ` +
            `over +${FLUID_RESIDUAL_WORSEN_DB}dB`,
        );
      }
    });
  }
});
