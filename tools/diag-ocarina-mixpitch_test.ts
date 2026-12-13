// Pitch check for program 79 inside a dense mix with a mid-song
// program change (12 -> 79 -> 8). The long note is measured through
// a bandpass around its fundamental so other channels do not
// contaminate the zero-crossing pitch estimate.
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

const NOTE = 85;
const LONG_T0 = 9.16;
const LONG_DUR = 2.52;
const STEP = 0.18;

function bandpass(
  x: Float32Array,
  sr: number,
  fc: number,
  q: number,
): Float32Array {
  const w0 = 2 * Math.PI * fc / sr;
  const alpha = Math.sin(w0) / (2 * q);
  const cos = Math.cos(w0);
  const b0 = alpha, b1 = 0, b2 = -alpha;
  const a0 = 1 + alpha, a1 = -2 * cos, a2 = 1 - alpha;
  const y = new Float32Array(x.length);
  let x1 = 0, x2 = 0, y1 = 0, y2 = 0;
  for (let i = 0; i < x.length; i++) {
    const v = (b0 * x[i] + b1 * x1 + b2 * x2 - a1 * y1 - a2 * y2) / a0;
    x2 = x1;
    x1 = x[i];
    y2 = y1;
    y1 = v;
    y[i] = v;
  }
  return y;
}

function pitchZc(
  mono: Float32Array,
  sr: number,
  t: number,
  dur: number,
): number | null {
  const base = midiNoteToHz(NOTE);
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

Deno.test("Ocarina pitch in dense mix", async (t) => {
  await ensureOutDir();
  const midiPath = `${OUT_DIR}/ocarina-mixpitch.mid`;
  await t.step("generate", async () => {
    const steps: number[] = [];
    for (let i = 0; i < 70; i++) steps.push(i * STEP);
    await Deno.writeFile(
      midiPath,
      buildScenarioMidi({
        notes: [
          ...steps.map((time, i) => ({
            time,
            channel: 9,
            noteNumber: [33, 80, 81][i % 3],
            velocity: 100,
            duration: 0.09,
          })),
          ...steps.map((time, i) => ({
            time,
            channel: 5,
            noteNumber: 56 + (i % 3),
            velocity: 100,
            duration: 0.09,
          })),
          ...steps.map((time) => ({
            time,
            channel: 2,
            noteNumber: 38,
            velocity: 100,
            duration: 0.09,
          })),
          ...[60, 64, 67, 64].map((noteNumber, i) => ({
            time: i * 2,
            channel: 1,
            noteNumber,
            velocity: 100,
            duration: 0.5,
          })),
          ...[92, 97, 92, 97, 92].map((noteNumber, i) => ({
            time: 8.71 + i * 0.09,
            channel: 1,
            noteNumber,
            velocity: 100,
            duration: 0.09,
          })),
          {
            time: LONG_T0,
            channel: 1,
            noteNumber: NOTE,
            velocity: 100,
            duration: LONG_DUR,
          },
          ...[85, 87, 88].map((noteNumber, i) => ({
            time: 13.6 + i * 0.18,
            channel: 1,
            noteNumber,
            velocity: 100,
            duration: 0.09,
          })),
        ],
        programs: { 1: 12, 9: 48, 5: 57, 2: 38 },
        programChanges: [
          { time: 8.08, channel: 1, programNumber: 79 },
          { time: 13.11, channel: 1, programNumber: 8 },
        ],
        controllers: [
          { time: 0, channel: 1, controllerType: 91, value: 91 },
          { time: 0, channel: 1, controllerType: 93, value: 64 },
          { time: 0, channel: 1, controllerType: 10, value: 55 },
          { time: 0, channel: 1, controllerType: 7, value: 100 },
          { time: 0, channel: 5, controllerType: 91, value: 20 },
          { time: 0, channel: 5, controllerType: 93, value: 10 },
          { time: 0, channel: 2, controllerType: 91, value: 20 },
          { time: 0, channel: 2, controllerType: 93, value: 10 },
          { time: 0, channel: 9, controllerType: 91, value: 20 },
          { time: 0, channel: 9, controllerType: 93, value: 10 },
        ],
        tailSilence: 2,
      }),
    );
  });
  const bin = await ensureFsBin();
  const { mono: ref, sampleRate: refRate } = await renderScenarioReference(
    t,
    midiPath,
    `${OUT_DIR}/fluidsynth-ocarina-mixpitch.wav`,
    bin,
  );
  const refBp = bandpass(ref, refRate, midiNoteToHz(NOTE), 8);
  for (const cacheMode of ["chunk", "note", "worklet"] as const) {
    const wav = readWav(
      await renderMidyWorklet({
        midiPath,
        soundFontPath: SF2_PATH,
        sampleRate: SAMPLE_RATE,
        tailSec: 3,
        cacheMode,
        harnessDir: HARNESS_DIR,
      }),
    );
    const mono = toMono(wav);
    let onset = 0;
    while (onset < mono.length && Math.abs(mono[onset]) < 0.01) onset++;
    const off = onset / wav.sampleRate;
    const bp = bandpass(mono, wav.sampleRate, midiNoteToHz(NOTE), 8);
    const parts: string[] = [];
    let sum = 0, n = 0;
    for (let i = 0; i < 12; i++) {
      const t0 = LONG_T0 + 0.1 + i * 0.18;
      const hz = pitchZc(bp, wav.sampleRate, off + t0, 0.12);
      const refHz = pitchZc(refBp, refRate, t0, 0.12);
      const c = hz && refHz ? 1200 * Math.log2(hz / refHz) : NaN;
      if (Number.isFinite(c)) {
        sum += c;
        n++;
      }
      parts.push(`${hz?.toFixed(1)}/${refHz?.toFixed(1)}=${c.toFixed(1)}c`);
    }
    console.log(
      `mixpitch(${cacheMode}) onset=${off.toFixed(3)} meanCents=${
        (sum / n).toFixed(1)
      }`,
    );
    console.log(`mixpitch(${cacheMode}) ${parts.join(" ")}`);
  }
});
