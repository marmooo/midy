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

const NOTES = [85, 87, 88, 90, 88, 87, 85, 83, 78, 83, 80];
const STEP = 0.18;
const MODES: CacheMode[] = ["none", "note", "chunk"];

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

Deno.test("Celesta program 8 phrase", async (t) => {
  await ensureOutDir();
  const midiPath = `${OUT_DIR}/celesta8-phrase.mid`;
  await t.step("generate", async () => {
    const bytes = buildScenarioMidi({
      notes: NOTES.map((noteNumber, i) => ({
        time: i * STEP,
        channel: 1,
        noteNumber,
        velocity: 100,
        duration: STEP,
      })),
      programs: { 1: 8 },
      controllers: [
        { time: 0, channel: 1, controllerType: 91, value: 91 },
        { time: 0, channel: 1, controllerType: 93, value: 64 },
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
    `${OUT_DIR}/fluidsynth-celesta8-phrase.wav`,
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
    const wavPath = `${OUT_DIR}/midy-celesta8-phrase-${cacheMode}.wav`;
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
        }`,
      );
    });
  }
});
