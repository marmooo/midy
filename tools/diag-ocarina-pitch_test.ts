// Pitch-trajectory diagnostic for program 79 long notes in realtime
// chunk: measures instantaneous pitch (per 50ms) against a fluidsynth
// reference to expose detune or modLFO-rate/depth differences that a
// window-averaged pitch would hide. Scenario mirrors a mid-song
// program change into 79, then out to 8.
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
  windowRmsDb,
} from "./compare-common.ts";
import { renderMidyWorklet } from "./render-midy-worklet-headless.ts";

const NOTE = 85;
const LONG_T0 = 9.16;
const LONG_DUR = 2.52;

// Precise pitch from interpolated rising zero crossings. The target
// tone is near-sinusoidal and this scenario has a single channel, so
// the mean period over a 50ms window resolves well under a cent; a
// coarse autocorrelation estimate quantizes to identical bins and
// hides small detune/modLFO differences.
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

function pitchZc(
  mono: Float32Array,
  sr: number,
  t: number,
  dur: number,
): number | null {
  return pitchZcNote(mono, sr, t, dur, NOTE);
}

function pitchSeries(
  mono: Float32Array,
  sr: number,
  t0: number,
  t1: number,
): (number | null)[] {
  const out: (number | null)[] = [];
  for (let t = t0; t + 0.05 <= t1; t += 0.05) {
    out.push(pitchZc(mono, sr, t, 0.05));
  }
  return out;
}

Deno.test("Ocarina pitch trajectory", async (t) => {
  await ensureOutDir();
  const midiPath = `${OUT_DIR}/ocarina-pitch.mid`;
  await t.step("generate", async () => {
    const bytes = buildScenarioMidi({
      notes: [
        // Prelude on program 12 so the 79 notes follow a program change.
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
      programs: { 1: 12 },
      programChanges: [
        { time: 8.08, channel: 1, programNumber: 79 },
        { time: 13.11, channel: 1, programNumber: 8 },
      ],
      controllers: [
        { time: 0, channel: 1, controllerType: 91, value: 91 },
        { time: 0, channel: 1, controllerType: 93, value: 64 },
        { time: 0, channel: 1, controllerType: 10, value: 55 },
        { time: 0, channel: 1, controllerType: 7, value: 100 },
      ],
      tailSilence: 2,
    });
    await Deno.writeFile(midiPath, bytes);
  });
  const bin = await ensureFsBin();
  const { mono: ref, sampleRate: refRate } = await renderScenarioReference(
    t,
    midiPath,
    `${OUT_DIR}/fluidsynth-ocarina-pitch.wav`,
    bin,
  );
  const refSeries = pitchSeries(
    ref,
    refRate,
    LONG_T0 + 0.1,
    LONG_T0 + LONG_DUR - 0.1,
  );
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
    const series = pitchSeries(
      mono,
      wav.sampleRate,
      off + LONG_T0 + 0.1,
      off + LONG_T0 + LONG_DUR - 0.1,
    );
    let sum = 0, n = 0, min = Infinity, max = -Infinity;
    const centsList: string[] = [];
    for (let i = 0; i < series.length; i++) {
      const hz = series[i];
      const refHz = refSeries[i];
      if (!hz || !refHz) {
        centsList.push("  .  ");
        continue;
      }
      const c = 1200 * Math.log2(hz / refHz);
      centsList.push(c.toFixed(0).padStart(5));
      sum += c;
      n++;
      if (c < min) min = c;
      if (c > max) max = c;
    }
    console.log(
      `pitch(${cacheMode}) onset=${off.toFixed(3)} meanCents=${
        (sum / n).toFixed(1)
      } min=${min.toFixed(0)} max=${max.toFixed(0)} rms=${
        windowRmsDb(
          mono,
          wav.sampleRate,
          off + LONG_T0 + 0.2,
          off + LONG_T0 + 1,
        ).toFixed(1)
      }`,
    );
    console.log(`cents(${cacheMode}) ${centsList.join(" ")}`);
    // Short notes after the program change: measure each one's pitch
    // over its middle 40ms (tiled notes take the tile bake path,
    // unlike the long noteBake note above).
    const shorts = [92, 97, 92, 97, 92];
    const parts: string[] = [];
    shorts.forEach((n, i) => {
      const t0 = 8.71 + i * 0.09 + 0.02;
      const hz = pitchZcNote(mono, wav.sampleRate, off + t0, 0.05, n);
      const refHz = pitchZcNote(ref, refRate, t0, 0.05, n);
      const c = hz && refHz ? 1200 * Math.log2(hz / refHz) : NaN;
      parts.push(
        `n${n}:${hz?.toFixed(1)}/${refHz?.toFixed(1)}=${c.toFixed(1)}c`,
      );
    });
    console.log(`shorts(${cacheMode}) ${parts.join(" ")}`);
  }
});
