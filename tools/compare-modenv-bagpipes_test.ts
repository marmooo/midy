// fluidsynth ↔ midy: modulation envelope (Bagpipes, program 109).
//
// GeneralUser GS "Bagpipes" has an extreme modulation envelope:
// sustainModEnv=0 (envelope stays at 100% while the note sounds),
// modEnvToPitch=+264 cents, modEnvToFilterFc=+3600 cents, attack ~0.06s,
// hold/decay ~0. So pitch and filter stay lifted for the whole note,
// then fall back over the ~0.34s mod-env release after note-off.
//
// This catches paths that drop or reshape the mod envelope:
// - chunk TA bake currently drops modEnvToPitch (no pitch env in the
//   rate curve), so the note sounds ~264 cents flat vs fluidsynth.
// - realtime/worklet apply it, but attack/release shape may differ.
//
// Scenario is generated in code (no .mid file): one note 63, velocity 60,
// 2s, program 109 — the long note at 1:12 in the reported song.
//
// Usage:
//   deno test -A tools/compare-modenv-bagpipes_test.ts
import { buildScenarioMidi } from "./gen-midi-scenarios.ts";
import {
  assertNonEmptyFile,
  ensureFsBin,
  ensureOutDir,
  estimatePitchHz,
  HARNESS_DIR,
  midiNoteToHz,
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

const NOTE = 63;
const VELOCITY = 60;
const DURATION = 2.0;
// "worklet" is not testable via render(): OfflineAudioContext cannot use
// AudioWorklet, so it silently falls back to the residual graph.
const MODES: CacheMode[] = ["none", "note", "chunk"];

// Pitch must track fluidsynth within this in sustain. Dropping the
// +264-cent modEnvToPitch fails by a wide margin.
const PITCH_TOL_CENTS = 60;
// Sustain level vs fluidsynth (filter lift changes level too).
const LEVEL_TOL_DB = 6;

const WINDOWS = [
  { name: "attack", start: 0.02, end: 0.12 },
  { name: "sustain", start: 0.5, end: 1.5 },
  { name: "release", start: 2.05, end: 2.35 },
] as const;

function centsDiff(hz: number, refHz: number): number {
  return 1200 * Math.log2(hz / refHz);
}

function pitchIn(
  mono: Float32Array,
  sr: number,
  start: number,
  end: number,
): number | null {
  const base = midiNoteToHz(NOTE);
  // Search around the nominal pitch, wide enough for +264 cents.
  return estimatePitchHz(
    mono,
    sr,
    Math.floor(start * sr),
    Math.floor(end * sr),
    base * 0.7,
    base * 1.6,
  );
}

Deno.test("modulation envelope (Bagpipes program 109)", async (t) => {
  await ensureOutDir();
  const midiPath = `${OUT_DIR}/modenv-bagpipes.mid`;
  await t.step("generate scenario MIDI in code", async () => {
    const bytes = buildScenarioMidi({
      notes: [{
        time: 0,
        channel: 0,
        noteNumber: NOTE,
        velocity: VELOCITY,
        duration: DURATION,
      }],
      programs: { 0: 109 },
      tailSilence: 2,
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
    `${OUT_DIR}/fluidsynth-modenv-bagpipes.wav`,
    fluidsynthBin,
  );

  const refPitch = new Map<string, number | null>();
  for (const w of WINDOWS) {
    const hz = pitchIn(refMono, refRate, w.start, w.end);
    refPitch.set(w.name, hz);
    console.log(
      `fluidsynth ${w.name}: pitch=${
        hz ? hz.toFixed(1) + "Hz" : "n/a"
      } centsVsNominal=${
        hz ? centsDiff(hz, midiNoteToHz(NOTE)).toFixed(0) : "n/a"
      } rmsDb=${windowRmsDb(refMono, refRate, w.start, w.end).toFixed(1)}`,
    );
  }

  for (const cacheMode of MODES) {
    const wavPath = `${OUT_DIR}/midy-modenv-bagpipes-${cacheMode}.wav`;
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
      await Deno.writeFile(wavPath, wavBytes);
    });

    await t.step(`check midy (${cacheMode}) mod envelope`, async () => {
      const wav = readWav(await Deno.readFile(wavPath));
      if (wav.sampleRate !== refRate) {
        throw new Error(
          `sample rate mismatch: midy=${wav.sampleRate} ref=${refRate}`,
        );
      }
      const mono = toMono(wav);
      const sr = wav.sampleRate;
      for (const w of WINDOWS) {
        const hz = pitchIn(mono, sr, w.start, w.end);
        const refHz = refPitch.get(w.name);
        const levelDb = windowRmsDb(mono, sr, w.start, w.end) -
          windowRmsDb(refMono, refRate, w.start, w.end);
        console.log(
          `midy(${cacheMode}) ${w.name}: pitch=${
            hz ? hz.toFixed(1) + "Hz" : "n/a"
          } centsVsFluid=${
            hz && refHz ? centsDiff(hz, refHz).toFixed(0) : "n/a"
          } levelVsFluidDb=${levelDb.toFixed(1)}`,
        );
        if (w.name === "sustain") {
          if (!hz || !refHz) {
            throw new Error(
              `midy(${cacheMode}): no pitch estimate in sustain ` +
                `(midy=${hz}, fluidsynth=${refHz})`,
            );
          }
          const cents = Math.abs(centsDiff(hz, refHz));
          if (cents > PITCH_TOL_CENTS) {
            throw new Error(
              `midy(${cacheMode}): sustain pitch ${cents.toFixed(0)} cents ` +
                `from fluidsynth (tol ${PITCH_TOL_CENTS}); ` +
                `modEnvToPitch is +264 cents — dropped or reshaped?`,
            );
          }
          if (Math.abs(levelDb) > LEVEL_TOL_DB) {
            throw new Error(
              `midy(${cacheMode}): sustain level ${levelDb.toFixed(1)}dB ` +
                `from fluidsynth (tol ${LEVEL_TOL_DB}); ` +
                `modEnvToFilterFc is +3600 cents — filter lift differs?`,
            );
          }
        }
      }
    });
  }
});
