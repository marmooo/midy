// Timbre/depth diagnostic for program 79 in realtime chunk vs note
// vs worklet. Two scenarios separate the two suspects:
//   A) target channel only: tile send averaging cannot dilute the
//      sends (single-channel tiles), so any remaining difference is
//      filter/bake timbre.
//   B) dense mix with low-send accompaniment: tile-averaged sends
//      dilute the target channel's wet level and raise the others'.
// Metrics per long-note window: band energies vs fluidsynth, stereo
// correlation (depth/width proxy), and end-relative tail wet level.
// A dry (send=0) single-note render isolates the filter shape.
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

const LONG_T0 = 9.16;
const LONG_DUR = 2.52;
const STEP = 0.18;

function bandEnergyDb(
  mono: Float32Array,
  sr: number,
  t0: number,
  t1: number,
  lo: number,
  hi: number,
): number {
  // One-pole lowpass pair difference (crude band energy, comparative).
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
  const L = wav.channelData[0];
  const R = wav.channelData[1] ?? L;
  const a = Math.floor(t0 * wav.sampleRate),
    b = Math.floor(t1 * wav.sampleRate);
  let sl = 0, sr2 = 0, slr = 0;
  for (let i = a; i < b && i < L.length; i++) {
    sl += L[i] * L[i];
    sr2 += R[i] * R[i];
    slr += L[i] * R[i];
  }
  return slr / Math.sqrt(Math.max(1e-12, sl * sr2));
}

function scenarioBytes(withMix: boolean, dry: boolean): Uint8Array {
  const steps: number[] = [];
  for (let i = 0; i < 70; i++) steps.push(i * STEP);
  const notes = [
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
      noteNumber: 85,
      velocity: 100,
      duration: LONG_DUR,
    },
  ];
  if (withMix) {
    notes.push(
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
    );
  }
  const s91 = dry ? 0 : 91, s93 = dry ? 0 : 64;
  return buildScenarioMidi({
    notes,
    programs: { 1: 12, 9: 48, 5: 57, 2: 38 },
    programChanges: [{ time: 8.08, channel: 1, programNumber: 79 }],
    controllers: [
      { time: 0, channel: 1, controllerType: 91, value: s91 },
      { time: 0, channel: 1, controllerType: 93, value: s93 },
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
  });
}

Deno.test("Ocarina timbre and depth", async (t) => {
  await ensureOutDir();
  const bin = await ensureFsBin();
  const bands: [number, number][] = [[0, 1000], [1000, 3000], [3000, 6000], [
    6000,
    12000,
  ], [12000, 24000]];
  for (
    const [name, withMix, dry] of [
      ["solo", false, false],
      ["mix", true, false],
      ["dry", false, true],
    ] as const
  ) {
    const midiPath = `${OUT_DIR}/ocarina-timbre-${name}.mid`;
    await Deno.writeFile(midiPath, scenarioBytes(withMix, dry));
    const { mono: ref, sampleRate: refRate } = await renderScenarioReference(
      t,
      midiPath,
      `${OUT_DIR}/fluidsynth-ocarina-timbre-${name}.wav`,
      bin,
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
      const t0 = off + LONG_T0 + 0.3;
      const t1 = off + LONG_T0 + 1.5;
      const bandDiffs = bands.map(([lo, hi]) =>
        (bandEnergyDb(mono, wav.sampleRate, t0, t1, lo, hi) -
          bandEnergyDb(ref, refRate, LONG_T0 + 0.3, LONG_T0 + 1.5, lo, hi))
          .toFixed(1)
      ).join("/");
      const corr = stereoCorr(wav, t0, t1).toFixed(3);
      const tailRms = windowRmsDb(
        mono,
        wav.sampleRate,
        off + LONG_T0 + LONG_DUR + 0.3,
        off + LONG_T0 + LONG_DUR + 1.1,
      ).toFixed(1);
      const refTail = windowRmsDb(
        ref,
        refRate,
        LONG_T0 + LONG_DUR + 0.3,
        LONG_T0 + LONG_DUR + 1.1,
      ).toFixed(1);
      console.log(
        `timbre(${name}/${cacheMode}) bands=${bandDiffs} corr=${corr} tail=${tailRms} refTail=${refTail}`,
      );
      // Regression: sampleModes=3 voices must leave the loop at
      // note-off in every mode; a dry worklet render has no tail.
      if (name === "dry" && !(Number(tailRms) < -60)) {
        throw new Error(
          `timbre(dry/${cacheMode}) tail not silent: ${tailRms}`,
        );
      }
      // Regression: worklet sends are per-voice; the mix tail must
      // stay near the reference instead of the old max-bus level.
      if (name === "mix" && cacheMode === "worklet") {
        const diff = Math.abs(Number(tailRms) - Number(refTail));
        if (!(diff < 4)) {
          throw new Error(
            `timbre(mix/worklet) tail ${tailRms} vs ref ${refTail}`,
          );
        }
      }
    }
  }
});
