// Worklet-mode audio quality checks (tools/).
//
// Usage (repo root, dist/midy.js built, Chrome available):
//   deno test -A tools/compare-worklet_test.ts
//   MIDY_SKIP_WORKLET=1  → skip

import { buildSingleNoteMidi } from "./gen-single-note-midi.ts";
import {
  assertNonEmptyFile,
  checkSingleNoteWav,
  ensureFsBin,
  ensureOutDir,
  HARNESS_DIR,
  NOTE_DURATION,
  NOTE_NUMBER,
  NOTE_VELOCITY,
  OUT_DIR,
  readWav,
  renderWithFluidsynth,
  SAMPLE_RATE,
  SF2_PATH,
  toMono,
} from "./compare-common.ts";
import { renderMidyWorklet } from "./render-midy-worklet-headless.ts";
import { compareMono, formatCompareResult } from "./audio-compare.ts";

function envTruthy(name: string): boolean {
  const v = Deno.env.get(name);
  return v === "1" || v === "true" || v === "yes";
}

const SKIP = envTruthy("MIDY_SKIP_WORKLET");
const WORKLET_RESIDUAL_DB_MAX = 4.0;
const WORKLET_ENV_CORR_MIN = 0.40;
const WORKLET_PITCH_CENTS = 80;

async function distMidyExists(): Promise<boolean> {
  try {
    await Deno.stat("dist/midy.js");
    return true;
  } catch {
    return false;
  }
}

Deno.test({
  name: "worklet single-note quality vs fluidsynth",
  ignore: SKIP,
  sanitizeResources: false,
  sanitizeOps: false,
  fn: async (t) => {
    if (!(await distMidyExists())) {
      console.warn(
        "[compare-worklet] dist/midy.js missing — skip (run deno task build)",
      );
      return;
    }

    await ensureOutDir();
    const midiPath = `${OUT_DIR}/worklet-single-note.mid`;

    await t.step("generate single-note MIDI", async () => {
      const bytes = buildSingleNoteMidi({
        noteNumber: NOTE_NUMBER,
        velocity: NOTE_VELOCITY,
        duration: NOTE_DURATION,
      });
      await Deno.writeFile(midiPath, bytes);
      await assertNonEmptyFile(midiPath);
    });

    let fluidsynthBin = "";
    await t.step("ensure fluidsynth", async () => {
      fluidsynthBin = await ensureFsBin();
    });

    const refWavPath = `${OUT_DIR}/fluidsynth-worklet-ref.wav`;
    await t.step("render fluidsynth reference", async () => {
      await renderWithFluidsynth({
        fluidsynthBin,
        sf2Path: SF2_PATH,
        midiPath,
        wavPath: refWavPath,
        sampleRate: SAMPLE_RATE,
      });
      await assertNonEmptyFile(refWavPath);
      const bytes = await Deno.readFile(refWavPath);
      const check = checkSingleNoteWav("fluidsynth", bytes);
      console.log(
        `  fluidsynth: onset=${check.onsetTime.toFixed(3)}s ` +
          `sustain=${check.sustainDb.toFixed(1)}dB pitch=${
            check.pitchHz?.toFixed(1)
          }Hz`,
      );
    });

    const workletWavPath = `${OUT_DIR}/midy-worklet-single.wav`;
    let workletBytes: Uint8Array | null = null;

    await t.step("render midy worklet (realtime capture)", async () => {
      workletBytes = await renderMidyWorklet({
        harnessDir: HARNESS_DIR,
        midiPath,
        soundFontPath: SF2_PATH,
        sampleRate: SAMPLE_RATE,
        tailSec: 0.5,
      });
      await Deno.writeFile(workletWavPath, workletBytes);
      await assertNonEmptyFile(workletWavPath);
      console.log(
        `  wrote ${workletWavPath} (${workletBytes.byteLength} bytes)`,
      );
    });

    await t.step("sanity: non-silent + pitch in range", () => {
      if (!workletBytes) throw new Error("no worklet bytes");
      const check = checkSingleNoteWav("worklet", workletBytes);
      console.log(
        `  worklet: onset=${check.onsetTime.toFixed(3)}s ` +
          `sustain=${check.sustainDb.toFixed(1)}dB pitch=${
            check.pitchHz?.toFixed(1)
          }Hz (${check.pitchCentsError?.toFixed(1)} cents)`,
      );
      if (check.sustainDb < -60) {
        throw new Error(
          `worklet output too quiet: sustain ${check.sustainDb.toFixed(1)} dB`,
        );
      }
      if (
        check.pitchCentsError != null &&
        Math.abs(check.pitchCentsError) > WORKLET_PITCH_CENTS
      ) {
        throw new Error(
          `worklet pitch error ${check.pitchCentsError.toFixed(1)} cents ` +
            `exceeds ±${WORKLET_PITCH_CENTS}`,
        );
      }
    });

    await t.step("compare residual / envelope vs fluidsynth", async () => {
      if (!workletBytes) throw new Error("no worklet bytes");
      const refBytes = await Deno.readFile(refWavPath);
      const refWav = readWav(refBytes);
      const candWav = readWav(workletBytes);
      const refMono = toMono(refWav);
      const candMono = toMono(candWav);

      const cmp = compareMono(refMono, candMono, SAMPLE_RATE, {
        maxLagMs: 120,
      });
      console.log(formatCompareResult("worklet", cmp));

      if (cmp.residualDb > WORKLET_RESIDUAL_DB_MAX) {
        throw new Error(
          `worklet residual ${cmp.residualDb.toFixed(2)} dB > ` +
            `${WORKLET_RESIDUAL_DB_MAX} dB (too unlike fluidsynth)`,
        );
      }
      if (cmp.envelopeCorrelation < WORKLET_ENV_CORR_MIN) {
        throw new Error(
          `worklet env correlation ${cmp.envelopeCorrelation.toFixed(3)} < ` +
            `${WORKLET_ENV_CORR_MIN}`,
        );
      }
    });
  },
});

Deno.test({
  name: "worklet capture produces finite PCM (smoke)",
  ignore: SKIP,
  sanitizeResources: false,
  sanitizeOps: false,
  fn: async () => {
    if (!(await distMidyExists())) {
      console.warn("[compare-worklet] dist/midy.js missing — skip smoke");
      return;
    }
    await ensureOutDir();
    const midiPath = `${OUT_DIR}/worklet-smoke.mid`;
    const bytes = buildSingleNoteMidi({
      noteNumber: 64,
      velocity: 90,
      duration: 0.5,
    });
    await Deno.writeFile(midiPath, bytes);

    const wavBytes = await renderMidyWorklet({
      harnessDir: HARNESS_DIR,
      midiPath,
      soundFontPath: SF2_PATH,
      sampleRate: SAMPLE_RATE,
      tailSec: 0.3,
    });
    const wav = readWav(wavBytes);
    const mono = toMono(wav);
    let peak = 0;
    let finite = true;
    for (let i = 0; i < mono.length; i++) {
      const s = mono[i];
      if (!Number.isFinite(s)) {
        finite = false;
        break;
      }
      const a = Math.abs(s);
      if (a > peak) peak = a;
    }
    if (!finite) throw new Error("worklet PCM contains non-finite samples");
    if (peak < 1e-6) throw new Error("worklet smoke render is silent");
    console.log(`  smoke peak=${peak.toFixed(4)} frames=${mono.length}`);
  },
});

Deno.test({
  name: "worklet envelope decay/release vs fluidsynth (Celesta)",
  ignore: SKIP,
  sanitizeResources: false,
  sanitizeOps: false,
  fn: async () => {
    if (!(await distMidyExists())) return;
    await ensureOutDir();
    const { buildScenarioMidi } = await import("./gen-midi-scenarios.ts");
    const { windowRmsDb } = await import("./compare-common.ts");
    const midiPath = `${OUT_DIR}/worklet-celesta8.mid`;
    await Deno.writeFile(
      midiPath,
      buildScenarioMidi({
        notes: [{
          time: 0,
          channel: 0,
          noteNumber: 85,
          velocity: 100,
          duration: 1,
        }],
        programs: { 0: 8 },
        tailSilence: 3,
      }),
    );
    const bin = await ensureFsBin();
    const refPath = `${OUT_DIR}/fluidsynth-worklet-celesta8.wav`;
    await renderWithFluidsynth({
      fluidsynthBin: bin,
      sf2Path: SF2_PATH,
      midiPath,
      wavPath: refPath,
      sampleRate: SAMPLE_RATE,
    });
    const wavBytes = await renderMidyWorklet({
      harnessDir: HARNESS_DIR,
      midiPath,
      soundFontPath: SF2_PATH,
      sampleRate: SAMPLE_RATE,
      tailSec: 3,
    });
    const ref = toMono(readWav(await Deno.readFile(refPath)));
    const cand = toMono(readWav(wavBytes));
    const onset = (m: Float32Array) => {
      for (let i = 0; i < m.length; i++) {
        if (Math.abs(m[i]) > 0.01) return i / SAMPLE_RATE;
      }
      return 0;
    };
    const ro = onset(ref), co = onset(cand);
    // Slices through decay (0-1s) and release (1-3s). Linear decay/release
    // in the worklet stayed tens of dB too loud here.
    let offset: number | null = null;
    for (const t0 of [0.1, 0.3, 0.6, 0.9, 1.2, 1.6, 2.2]) {
      const r = windowRmsDb(ref, SAMPLE_RATE, ro + t0, ro + t0 + 0.2);
      const c = windowRmsDb(cand, SAMPLE_RATE, co + t0, co + t0 + 0.2);
      if (offset === null) offset = c - r;
      const shape = (c - r) - offset;
      console.log(
        `worklet-env t=${t0}s fluid=${r.toFixed(1)} worklet=${
          c.toFixed(1)
        } diff=${(c - r).toFixed(1)}dB shape=${shape.toFixed(1)}dB`,
      );
      if (r > -70 && Math.abs(shape) > 6) {
        throw new Error(
          `worklet envelope shape at ${t0}s differs ${
            shape.toFixed(1)
          }dB from fluidsynth`,
        );
      }
    }
  },
});
