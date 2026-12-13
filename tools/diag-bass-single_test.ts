// Single bass note waveform stats: worklet vs note, per-50ms rms/mean.
import { buildScenarioMidi } from "./gen-midi-scenarios.ts";
import {
  ensureOutDir,
  HARNESS_DIR,
  OUT_DIR,
  readWav,
  SAMPLE_RATE,
  SF2_PATH,
  toMono,
} from "./compare-common.ts";
import { renderMidyWorklet } from "./render-midy-worklet-headless.ts";

Deno.test("Bass single note stats", async () => {
  await ensureOutDir();
  const midiPath = `${OUT_DIR}/bass-single.mid`;
  await Deno.writeFile(
    midiPath,
    buildScenarioMidi({
      notes: [{
        time: 1.0,
        channel: 2,
        noteNumber: 38,
        velocity: 100,
        duration: 0.5,
      }],
      programs: { 2: 38 },
      controllers: [
        { time: 0, channel: 2, controllerType: 91, value: 0 },
        { time: 0, channel: 2, controllerType: 93, value: 0 },
        { time: 0, channel: 2, controllerType: 7, value: 100 },
      ],
      tailSilence: 2,
    }),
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
    const rows: string[] = [];
    for (let w = 0; w < 20; w++) {
      const t0 = off + w * 0.05;
      const a = Math.floor(t0 * wav.sampleRate);
      const b = Math.floor((t0 + 0.05) * wav.sampleRate);
      let sum = 0, sq = 0, n = 0;
      for (let i = a; i < b && i < mono.length; i++) {
        sum += mono[i];
        sq += mono[i] * mono[i];
        n++;
      }
      const mean = sum / Math.max(1, n);
      const rms = Math.sqrt(sq / Math.max(1, n));
      rows.push(`${mean.toFixed(3)}/${rms.toFixed(3)}`);
    }
    console.log(`bass1(${cacheMode}) mean/rms: ${rows.join(" ")}`);
  }
});
