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

const NOTES = [56, 61, 56, 61, 59, 56, 61, 56, 61, 59, 56];
const STEP = 0.18;
const MODES: CacheMode[] = ["none", "note", "segment", "chunk"];

function zcr(mono: Float32Array, sr: number, t: number): number {
  let c = 0;
  const a = Math.floor(t * sr), b = Math.floor((t + STEP) * sr);
  for (let i = a + 1; i < b && i < mono.length; i++) {
    if ((mono[i - 1] < 0) !== (mono[i] < 0)) c++;
  }
  return c;
}
function pitchAt(mono: Float32Array, sr: number, note: number, t: number) {
  const base = midiNoteToHz(note);
  return estimatePitchHz(
    mono,
    sr,
    Math.floor((t + 0.03) * sr),
    Math.floor((t + 0.16) * sr),
    base * 0.8,
    base * 1.25,
  );
}

Deno.test("battle05a 7-9s mix", async (t) => {
  await ensureOutDir();
  const midiPath = `${OUT_DIR}/battle-mix.mid`;
  await t.step("generate", async () => {
    const bytes = buildScenarioMidi({
      notes: [
        ...NOTES.map((_noteNumber, i) => ({
          time: i * STEP,
          channel: 9,
          noteNumber: [33, 80, 81][i % 3],
          velocity: 100,
          duration: 0.09,
        })),
        ...NOTES.map((_noteNumber, i) => ({
          time: i * STEP,
          channel: 5,
          noteNumber: 56 + (i % 3),
          velocity: 100,
          duration: 0.09,
        })),
        ...NOTES.map((_noteNumber, i) => ({
          time: i * STEP,
          channel: 2,
          noteNumber: 38,
          velocity: 100,
          duration: 0.09,
        })),
      ],
      programs: { 9: 48, 5: 57, 2: 38 },
      controllers: [
        { time: 0, channel: 1, controllerType: 91, value: 0 },
        { time: 0, channel: 1, controllerType: 93, value: 0 },
        { time: 0, channel: 1, controllerType: 10, value: 55 },
        { time: 0, channel: 1, controllerType: 7, value: 100 },
      ],
      tailSilence: 2,
    });
    await Deno.writeFile(midiPath, bytes);
    await assertNonEmptyFile(midiPath);
  });
  const bin = await ensureFsBin();
  const { mono: ref, sampleRate: refRate } = await renderScenarioReference(
    t,
    midiPath,
    `${OUT_DIR}/fluidsynth-battle-mix.wav`,
    bin,
  );
  NOTES.forEach((note, i) => {
    const hz = pitchAt(ref, refRate, note, i * STEP);
    console.log(
      `fluid note=${note} pitch=${hz?.toFixed(1)} rms=${
        windowRmsDb(ref, refRate, i * STEP, i * STEP + STEP).toFixed(1)
      }`,
    );
  });
  for (const cacheMode of MODES) {
    const wavPath = `${OUT_DIR}/midy-battle-mix-${cacheMode}.wav`;
    await t.step(`render ${cacheMode}`, async () => {
      const wavBytes = await renderMidyMode({
        harnessDir: HARNESS_DIR,
        midiPath,
        soundFontPath: SF2_PATH,
        cacheMode,
        sampleRate: SAMPLE_RATE,
      });
      await Deno.writeFile(wavPath, wavBytes);
    });
    const wav = readWav(await Deno.readFile(wavPath));
    const mono = toMono(wav);
    console.log(
      `lr(${cacheMode}) L=${
        windowRmsDb(wav.channelData[0], wav.sampleRate, 0, STEP).toFixed(1)
      } R=${
        windowRmsDb(
          wav.channelData[1] ?? wav.channelData[0],
          wav.sampleRate,
          0,
          STEP,
        ).toFixed(1)
      }`,
    );
    NOTES.forEach((note, i) => {
      const hz = pitchAt(mono, wav.sampleRate, note, i * STEP);
      const refHz = pitchAt(ref, refRate, note, i * STEP);
      const cents = hz && refHz ? 1200 * Math.log2(hz / refHz) : NaN;
      console.log(
        `phrase(${cacheMode}) note=${note} pitch=${
          hz?.toFixed(1)
        } centsVsFluid=${cents.toFixed(0)} rmsDiff=${
          (windowRmsDb(mono, wav.sampleRate, i * STEP, i * STEP + STEP) -
            windowRmsDb(ref, refRate, i * STEP, i * STEP + STEP)).toFixed(1)
        } zcr=${zcr(mono, wav.sampleRate, i * STEP)} refZcr=${
          zcr(ref, refRate, i * STEP)
        }`,
      );
    });
  }
});
