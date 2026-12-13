// Isolated short-note pitch check for program 79: one short note at a
// time (tiled path), after a program change from 12, measured with
// interpolated zero crossings against fluidsynth. Sequential shorts
// overlap through the sampleModes=3 release tail, so pitch must be
// measured on isolated notes.
import { buildScenarioMidi } from "./gen-midi-scenarios.ts";
import {
  ensureFsBin,
  ensureOutDir,
  HARNESS_DIR,
  midiNoteToHz,
  OUT_DIR,
  readWav,
  renderScenarioReference,
  SAMPLE_RATE,
  SF2_PATH,
  toMono,
} from "./compare-common.ts";
import { renderMidyWorklet } from "./render-midy-worklet-headless.ts";

function pitchZcNote(
  mono: Float32Array,
  sr: number,
  t: number,
  dur: number,
  note: number,
): number | null {
  const base = midiNoteToHz(note);
  const a = Math.floor(t * sr);
  const b = Math.min(mono.length, Math.floor((t + dur) * sr));
  const crossings: number[] = [];
  for (let i = a + 1; i < b; i++) {
    if (mono[i - 1] < 0 && mono[i] >= 0) {
      const frac = -mono[i - 1] / (mono[i] - mono[i - 1]);
      crossings.push(i - 1 + frac);
    }
  }
  if (crossings.length < 8) return null;
  const periods = crossings.length - 1;
  const hz = periods * sr / (crossings[periods] - crossings[0]);
  return hz > base * 0.85 && hz < base * 1.18 ? hz : null;
}

Deno.test("Ocarina short-note pitch", async (t) => {
  await ensureOutDir();
  const bin = await ensureFsBin();
  for (const note of [92, 97, 85]) {
    const midiPath = `${OUT_DIR}/ocarina-short-${note}.mid`;
    await t.step(`generate ${note}`, async () => {
      await Deno.writeFile(
        midiPath,
        buildScenarioMidi({
          notes: [
            {
              time: 0,
              channel: 1,
              noteNumber: 60,
              velocity: 100,
              duration: 0.5,
            },
            {
              time: 2.0,
              channel: 1,
              noteNumber: note,
              velocity: 100,
              duration: 0.09,
            },
          ],
          programs: { 1: 12 },
          programChanges: [{ time: 1.0, channel: 1, programNumber: 79 }],
          controllers: [
            { time: 0, channel: 1, controllerType: 91, value: 91 },
            { time: 0, channel: 1, controllerType: 93, value: 64 },
            { time: 0, channel: 1, controllerType: 10, value: 55 },
            { time: 0, channel: 1, controllerType: 7, value: 100 },
          ],
          tailSilence: 1,
        }),
      );
    });
    const { mono: ref, sampleRate: refRate } = await renderScenarioReference(
      t,
      midiPath,
      `${OUT_DIR}/fluidsynth-ocarina-short-${note}.wav`,
      bin,
    );
    const refHz = pitchZcNote(ref, refRate, 2.02, 0.05, note);
    for (const cacheMode of ["chunk", "note", "worklet"] as const) {
      const wav = readWav(
        await renderMidyWorklet({
          midiPath,
          soundFontPath: SF2_PATH,
          sampleRate: SAMPLE_RATE,
          tailSec: 2,
          cacheMode,
          harnessDir: HARNESS_DIR,
        }),
      );
      const mono = toMono(wav);
      let onset = 0;
      while (onset < mono.length && Math.abs(mono[onset]) < 0.01) onset++;
      const off = onset / wav.sampleRate;
      const hz = pitchZcNote(mono, wav.sampleRate, off + 2.02, 0.05, note);
      const cents = hz && refHz ? 1200 * Math.log2(hz / refHz) : NaN;
      console.log(
        `short(${cacheMode}) note=${note} hz=${hz?.toFixed(2)} ref=${
          refHz?.toFixed(2)
        } cents=${cents.toFixed(1)} nominal=${midiNoteToHz(note).toFixed(2)}`,
      );
    }
  }
});
