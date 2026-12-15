// Program 79 depth diagnostic: all notes end at 3.0s so the tail
// window measures pure reverb/chorus decay (wet level + stereo
// correlation) per mode vs fluidsynth. Also attack-window HF ratio.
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

function stereoCorr(
  wav: { channelData: Float32Array[]; sampleRate: number },
  t0: number,
  t1: number,
): number {
  if (wav.channelData.length < 2) return 1;
  const a = Math.floor(t0 * wav.sampleRate);
  const b = Math.floor(t1 * wav.sampleRate);
  let sl = 0, sr = 0, slr = 0, n = 0;
  for (let i = a; i < b && i < wav.channelData[0].length; i++) {
    const l = wav.channelData[0][i], r = wav.channelData[1][i];
    sl += l * l;
    sr += r * r;
    slr += l * r;
    n++;
  }
  return slr / Math.sqrt(Math.max(1e-12, sl * sr));
}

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

Deno.test("Ocarina depth and wet tail", async (t) => {
  await ensureOutDir();
  const bin = await ensureFsBin();
  const notes = [];
  // Target: shorts then long note ending at 3.0
  const shorts: [number, number][] = [
    [0.0, 92],
    [0.09, 97],
    [0.18, 92],
    [0.27, 97],
    [0.36, 92],
  ];
  for (const [time, noteNumber] of shorts) {
    notes.push({ time, channel: 1, noteNumber, velocity: 100, duration: 0.09 });
  }
  notes.push({
    time: 0.45,
    channel: 1,
    noteNumber: 85,
    velocity: 100,
    duration: 2.55,
  });
  // Accompaniment ending by 3.0
  for (let i = 0; i * 0.18 < 3.0; i++) {
    const time = i * 0.18;
    notes.push({
      time,
      channel: 9,
      noteNumber: [33, 80, 81][i % 3],
      velocity: 100,
      duration: 0.09,
    });
    notes.push({
      time,
      channel: 5,
      noteNumber: 56 + (i % 3),
      velocity: 100,
      duration: 0.09,
    });
    notes.push({
      time,
      channel: 2,
      noteNumber: 38,
      velocity: 100,
      duration: 0.09,
    });
  }
  let noteWet = 0;
  let chunkWet = 0;
  let workletWet = 0;
  for (const [rev, cho] of [[91, 64], [91, 0], [0, 64]] as const) {
    const midiPath = `${OUT_DIR}/depth79-${rev}-${cho}.mid`;
    await Deno.writeFile(
      midiPath,
      buildScenarioMidi({
        notes,
        programs: { 1: 79, 9: 48, 5: 57, 2: 38 },
        controllers: [
          { time: 0, channel: 1, controllerType: 91, value: rev },
          { time: 0, channel: 1, controllerType: 93, value: cho },
          { time: 0, channel: 1, controllerType: 10, value: 55 },
          { time: 0, channel: 1, controllerType: 7, value: 100 },
          {
            time: 0,
            channel: 9,
            controllerType: 91,
            value: rev === 0 ? 0 : 20,
          },
          {
            time: 0,
            channel: 9,
            controllerType: 93,
            value: cho === 0 ? 0 : 10,
          },
          {
            time: 0,
            channel: 5,
            controllerType: 91,
            value: rev === 0 ? 0 : 20,
          },
          {
            time: 0,
            channel: 5,
            controllerType: 93,
            value: cho === 0 ? 0 : 10,
          },
          {
            time: 0,
            channel: 2,
            controllerType: 91,
            value: rev === 0 ? 0 : 20,
          },
          {
            time: 0,
            channel: 2,
            controllerType: 93,
            value: cho === 0 ? 0 : 10,
          },
        ],
        tailSilence: 4,
      }),
    );
    await renderScenarioReference(
      t,
      midiPath,
      `${OUT_DIR}/fluidsynth-depth79-${rev}-${cho}.wav`,
      bin,
    );
    const refWav = readWav(
      await Deno.readFile(`${OUT_DIR}/fluidsynth-depth79-${rev}-${cho}.wav`),
    );
    const refMono = toMono(refWav);
    const refRate = refWav.sampleRate;
    const refWet = windowRmsDb(refMono, refRate, 3.3, 5.5);
    const refWetCorr = stereoCorr(refWav, 3.3, 5.5);
    const refAtkHf = bandDb(refMono, refRate, 0.45, 0.49, 3000, 12000) -
      bandDb(refMono, refRate, 0.45, 0.49, 0, 3000);
    console.log(
      `depth(rev${rev}/cho${cho}/ref) wetTail=${refWet.toFixed(1)} wetCorr=${
        refWetCorr.toFixed(3)
      } atkHf=${refAtkHf.toFixed(1)}`,
    );
    for (const cacheMode of ["chunk", "note", "worklet"] as const) {
      const wav = readWav(
        await renderMidyWorklet({
          midiPath,
          soundFontPath: SF2_PATH,
          sampleRate: SAMPLE_RATE,
          tailSec: 5,
          cacheMode,
          harnessDir: HARNESS_DIR,
        }),
      );
      const mono = toMono(wav);
      let onset = 0;
      while (onset < mono.length && Math.abs(mono[onset]) < 0.01) onset++;
      const off = onset / wav.sampleRate;
      const wet = windowRmsDb(mono, wav.sampleRate, off + 3.3, off + 5.5);
      const wetCorr = stereoCorr(wav, off + 3.3, off + 5.5);
      const atkHf =
        bandDb(mono, wav.sampleRate, off + 0.45, off + 0.49, 3000, 12000) -
        bandDb(mono, wav.sampleRate, off + 0.45, off + 0.49, 0, 3000);
      const phraseCorr = stereoCorr(wav, off + 0.75, off + 2.0);
      console.log(
        `depth(rev${rev}/cho${cho}/${cacheMode}) wetTail=${
          wet.toFixed(1)
        } (ref ${refWet.toFixed(1)}) wetCorr=${wetCorr.toFixed(3)} phraseCorr=${
          phraseCorr.toFixed(3)
        } atkHf=${atkHf.toFixed(1)} (ref ${refAtkHf.toFixed(1)})`,
      );
      if (cacheMode === "note") noteWet = wet;
      if (cacheMode === "chunk" && rev === 91 && cho === 0) {
        chunkWet = wet;
      }
      if (cacheMode === "worklet" && rev === 91 && cho === 0) {
        workletWet = wet;
        // Regression guard for the tile send averaging bug: chunk used to
        // sit ~20dB above the exact-send modes here. The deep tail window
        // (3.3-5.5s, -70..-85dB) is comb-mode sparse, so single-mode tail
        // levels swing by +-10dB between runs when the input spectrum
        // shifts; the worklet tail is run-stable. Guard against the
        // louder of the two exact-send references (note, worklet): the
        // averaging bug put chunk ~14-20dB above both, while observed
        // run-to-run gaps stay below 0dB against this reference.
        const refWet = Math.max(noteWet, workletWet);
        if (chunkWet - refWet > 6) {
          throw new Error(
            `chunk wetTail ${chunkWet.toFixed(1)} vs exact-send ref ${
              refWet.toFixed(1)
            } (note ${noteWet.toFixed(1)}, worklet ${workletWet.toFixed(1)})`,
          );
        }
      }
    }
  }
});
