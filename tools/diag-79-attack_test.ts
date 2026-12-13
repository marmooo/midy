// Program 79 attack/chorus diagnostic: solo long note, attack slices
// (0-5ms, 5-20ms, 20-60ms) HF band ratios per mode vs fluidsynth,
// plus chorus-only phrase stereo correlation and wet level.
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

function bandDb(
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

function stereoCorr(
  wav: { channelData: Float32Array[]; sampleRate: number },
  t0: number,
  t1: number,
): number {
  if (wav.channelData.length < 2) return 1;
  const a = Math.floor(t0 * wav.sampleRate);
  const b = Math.floor(t1 * wav.sampleRate);
  let sl = 0, sr = 0, slr = 0;
  for (let i = a; i < b && i < wav.channelData[0].length; i++) {
    const l = wav.channelData[0][i], r = wav.channelData[1][i];
    sl += l * l;
    sr += r * r;
    slr += l * r;
  }
  return slr / Math.sqrt(Math.max(1e-12, sl * sr));
}

function findOnset(mono: Float32Array): number {
  let i = 0;
  while (i < mono.length && Math.abs(mono[i]) < 0.01) i++;
  return i;
}

Deno.test("Ocarina attack slices and chorus width", async (t) => {
  await ensureOutDir();
  const bin = await ensureFsBin();
  // Solo dry long note for attack slices
  const dryPath = `${OUT_DIR}/atk79.mid`;
  await Deno.writeFile(
    dryPath,
    buildScenarioMidi({
      notes: [{
        time: 0.5,
        channel: 1,
        noteNumber: 85,
        velocity: 100,
        duration: 2.0,
      }],
      programs: { 1: 79 },
      controllers: [
        { time: 0, channel: 1, controllerType: 91, value: 0 },
        { time: 0, channel: 1, controllerType: 93, value: 0 },
        { time: 0, channel: 1, controllerType: 10, value: 64 },
        { time: 0, channel: 1, controllerType: 7, value: 100 },
      ],
      tailSilence: 1,
    }),
  );
  const { mono: refMono, sampleRate: refRate } = await renderScenarioReference(
    t,
    dryPath,
    `${OUT_DIR}/fluidsynth-atk79.wav`,
    bin,
  );
  const refOn = findOnset(refMono) / refRate;
  const slices: [number, number][] = [[0, 0.005], [0.005, 0.02], [0.02, 0.06], [
    0.06,
    0.2,
  ]];
  const hf = (mono: Float32Array, sr: number, on: number) =>
    slices.map(([a, b]) =>
      (bandDb(mono, sr, on + a, on + b, 3000, 12000) -
        bandDb(mono, sr, on + a, on + b, 0, 3000)).toFixed(1)
    ).join("/");
  console.log(`atk(ref) hf=${hf(refMono, refRate, refOn)}`);
  for (const cacheMode of ["chunk", "note", "worklet"] as const) {
    const wav = readWav(
      await renderMidyWorklet({
        midiPath: dryPath,
        soundFontPath: SF2_PATH,
        sampleRate: SAMPLE_RATE,
        tailSec: 2,
        cacheMode,
        harnessDir: HARNESS_DIR,
      }),
    );
    const mono = toMono(wav);
    const on = findOnset(mono) / wav.sampleRate;
    console.log(`atk(${cacheMode}) hf=${hf(mono, wav.sampleRate, on)}`);
  }
  // Chorus-only phrase: correlation + level during sustain
  const choPath = `${OUT_DIR}/cho79.mid`;
  await Deno.writeFile(
    choPath,
    buildScenarioMidi({
      notes: [{
        time: 0.5,
        channel: 1,
        noteNumber: 85,
        velocity: 100,
        duration: 2.5,
      }],
      programs: { 1: 79 },
      controllers: [
        { time: 0, channel: 1, controllerType: 91, value: 0 },
        { time: 0, channel: 1, controllerType: 93, value: 64 },
        { time: 0, channel: 1, controllerType: 10, value: 55 },
        { time: 0, channel: 1, controllerType: 7, value: 100 },
      ],
      tailSilence: 1,
    }),
  );
  for (const cacheMode of ["chunk", "note", "worklet"] as const) {
    const wav = readWav(
      await renderMidyWorklet({
        midiPath: choPath,
        soundFontPath: SF2_PATH,
        sampleRate: SAMPLE_RATE,
        tailSec: 2,
        cacheMode,
        harnessDir: HARNESS_DIR,
      }),
    );
    const mono = toMono(wav);
    const on = findOnset(mono) / wav.sampleRate;
    const corr = stereoCorr(wav, on + 0.5, on + 2.0);
    const rms = windowRmsDb(mono, wav.sampleRate, on + 0.5, on + 2.0);
    console.log(
      `cho(${cacheMode}) corr=${corr.toFixed(3)} rms=${rms.toFixed(1)}`,
    );
  }
});
