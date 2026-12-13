// Repeated bass notes: worklet vs note, sends 0 vs 20/10, per-100ms mean/rms.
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

Deno.test("Bass repeat stats", async () => {
  await ensureOutDir();
  let noteRms: number[] = [];
  for (const sends of [0, 20] as const) {
    const midiPath = `${OUT_DIR}/bass-repeat-${sends}.mid`;
    const notes = [];
    for (let i = 0; i < 40; i++) {
      notes.push({
        time: 1.0 + i * 0.18,
        channel: 2,
        noteNumber: 38,
        velocity: 100,
        duration: 0.09,
      });
    }
    await Deno.writeFile(
      midiPath,
      buildScenarioMidi({
        notes,
        programs: { 2: 38 },
        controllers: [
          { time: 0, channel: 2, controllerType: 91, value: sends },
          {
            time: 0,
            channel: 2,
            controllerType: 93,
            value: sends === 0 ? 0 : 10,
          },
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
      const rmsRows: number[] = [];
      for (let w = 0; w < 30; w++) {
        const t0 = off + w * 0.1;
        const a = Math.floor(t0 * wav.sampleRate);
        const b = Math.floor((t0 + 0.1) * wav.sampleRate);
        let sum = 0, sq = 0, n = 0;
        for (let i = a; i < b && i < mono.length; i++) {
          sum += mono[i];
          sq += mono[i] * mono[i];
          n++;
        }
        const mean = sum / Math.max(1, n);
        const rms = Math.sqrt(sq / Math.max(1, n));
        rows.push(`${mean.toFixed(3)}/${rms.toFixed(3)}`);
        rmsRows.push(rms);
      }
      console.log(`bassR(sends=${sends}/${cacheMode}) ${rows.join(" ")}`);
      if (cacheMode === "worklet") {
        const noteRows = noteRms;
        for (let w = 2; w < 30; w++) {
          const ratio = rmsRows[w] / Math.max(1e-6, noteRows[w]);
          if (ratio > 1.2) {
            throw new Error(
              `bassR sends=${sends} window ${w} worklet/note rms ratio ${
                ratio.toFixed(2)
              }`,
            );
          }
        }
      } else {
        noteRms = rmsRows;
      }
    }
  }
});
