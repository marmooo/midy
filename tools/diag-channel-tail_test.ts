// Per-channel tail/band diagnostic: renders each accompaniment
// channel alone (bass ch2, trumpet ch5, drums ch9) in worklet vs
// note vs fluidsynth to localize mix tail excess.
import { buildScenarioMidi } from "./gen-midi-scenarios.ts";
import {
  ensureFsBin,
  ensureOutDir,
  HARNESS_DIR,
  OUT_DIR,
  readWav,
  renderScenarioReference,
  SAMPLE_RATE,
  SF2_PATH,
  toMono,
  windowRmsDb,
} from "./compare-common.ts";
import { renderMidyWorklet } from "./render-midy-worklet-headless.ts";

const STEP = 0.18;

function bandEnergyDb(
  mono: Float32Array,
  sr: number,
  t0: number,
  t1: number,
  lo: number,
  hi: number,
): number {
  const lp = (fc: number) => {
    const a = 1 - Math.exp(-2 * Math.PI * fc / sr);
    const y = new Float32Array(mono.length);
    let v = 0;
    for (let i = 0; i < mono.length; i++) {
      v += a * (mono[i] - v);
      y[i] = v;
    }
    return y;
  };
  const loSig = lp(lo);
  const hiSig = lp(hi);
  let sum = 0, n = 0;
  const a = Math.floor(t0 * sr), b = Math.floor(t1 * sr);
  for (let i = a; i < b && i < mono.length; i++) {
    const d = hiSig[i] - loSig[i];
    sum += d * d;
    n++;
  }
  return 10 * Math.log10(sum / Math.max(1, n) + 1e-12);
}

function dcDb(mono: Float32Array, sr: number, t0: number, t1: number): number {
  const a = Math.floor(t0 * sr), b = Math.floor(t1 * sr);
  let sum = 0, n = 0;
  for (let i = a; i < b && i < mono.length; i++) {
    sum += mono[i];
    n++;
  }
  return 20 * Math.log10(Math.abs(sum / Math.max(1, n)) + 1e-12);
}

Deno.test("Channel tail localization", async (t) => {
  await ensureOutDir();
  const bin = await ensureFsBin();
  const steps: number[] = [];
  for (let i = 0; i < 40; i++) steps.push(i * STEP);
  const channels: [string, number, number, (i: number) => number][] = [
    ["bass", 2, 38, () => 38],
    ["trumpet", 5, 57, (i) => 56 + (i % 3)],
    ["drums", 9, 48, (i) => [33, 80, 81][i % 3]],
  ];
  for (const [name, ch, prog, noteFn] of channels) {
    const midiPath = `${OUT_DIR}/chan-${name}.mid`;
    await Deno.writeFile(
      midiPath,
      buildScenarioMidi({
        notes: steps.map((time, i) => ({
          time,
          channel: ch,
          noteNumber: noteFn(i),
          velocity: 100,
          duration: 0.09,
        })),
        programs: { [ch]: prog },
        controllers: [
          { time: 0, channel: ch, controllerType: 91, value: 20 },
          { time: 0, channel: ch, controllerType: 93, value: 10 },
          { time: 0, channel: ch, controllerType: 7, value: 100 },
        ],
        tailSilence: 2,
      }),
    );
    const { mono: ref, sampleRate: refRate } = await renderScenarioReference(
      t,
      midiPath,
      `${OUT_DIR}/fluidsynth-chan-${name}.wav`,
      bin,
    );
    for (const cacheMode of ["note", "worklet"] as const) {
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
      const lo =
        (bandEnergyDb(mono, wav.sampleRate, off + 2, off + 5, 0, 1000) -
          bandEnergyDb(ref, refRate, 2, 5, 0, 1000)).toFixed(1);
      const tail = windowRmsDb(mono, wav.sampleRate, off + 7.5, off + 8.5)
        .toFixed(1);
      const refTail = windowRmsDb(ref, refRate, 7.5, 8.5).toFixed(1);
      console.log(
        `chan(${name}/${cacheMode}) loBand=${lo} tail=${tail} refTail=${refTail} dc=${
          dcDb(mono, wav.sampleRate, off + 2, off + 5).toFixed(1)
        }`,
      );
    }
  }
});
