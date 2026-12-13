// Regression test: a mid-song program change must survive an external
// setProgramChange that lands between the scheduler applying the PC
// (lookahead) and the tiled append of the notes after it. The timidy
// visualizer once overwrote prog 8 with stale prog 79 this way, so
// Celesta notes were baked with the Ocarina sample in chunk mode.
// Tiled appends now use the cache-walk program snapshot.
import { buildScenarioMidi } from "./gen-midi-scenarios.ts";
import {
  assertNonEmptyFile,
  ensureOutDir,
  HARNESS_DIR,
  OUT_DIR,
  readWav,
  renderMidyMode,
  SAMPLE_RATE,
  SF2_PATH,
  toMono,
} from "./compare-common.ts";
import { renderMidyWorklet } from "./render-midy-worklet-headless.ts";

const STEP = 0.18;
const CELESTA_START = 9.0;
const TARGET_NOTES = [85, 87, 88, 90, 88, 87];

function bandDb3k(x: Float32Array, sr: number, t0: number, t1: number): number {
  // 3-6kHz band energy via one-pole highpass at 3k minus 6k (approx).
  const a = Math.max(0, Math.floor(t0 * sr));
  const b = Math.min(x.length, Math.floor(t1 * sr));
  const hp = (fc: number) => {
    const rc = 1 / (2 * Math.PI * fc);
    const dt = 1 / sr;
    const alpha = rc / (rc + dt);
    let y = 0, prev = 0, sum = 0;
    for (let i = a; i < b; i++) {
      y = alpha * (y + x[i] - prev);
      prev = x[i];
      sum += y * y;
    }
    return sum;
  };
  const e = Math.max(1e-12, hp(3000) - hp(6000));
  return 10 * Math.log10(e / Math.max(1, b - a));
}

function onsetSec(mono: Float32Array, sr: number): number {
  let i = 0;
  while (i < mono.length && Math.abs(mono[i]) < 0.01) i++;
  return i / sr;
}

Deno.test("program change snapshot survives external overwrite (chunk realtime)", async (t) => {
  await ensureOutDir();
  const midiPath = `${OUT_DIR}/pc-snapshot.mid`;
  await t.step("generate", async () => {
    const bytes = buildScenarioMidi({
      notes: [
        // Ocarina (prog 79) sparse notes before the change.
        ...[0, 2, 4, 6].map((time) => ({
          time,
          channel: 1,
          noteNumber: 85,
          velocity: 100,
          duration: 0.18,
        })),
        // Celesta phrase after PC 8 at 8.1s.
        ...TARGET_NOTES.map((noteNumber, i) => ({
          time: CELESTA_START + i * STEP,
          channel: 1,
          noteNumber,
          velocity: 100,
          duration: 0.18,
        })),
      ],
      programs: { 1: 79 },
      programChanges: [{ time: 8.1, channel: 1, programNumber: 8 }],
      tailSilence: 2,
    });
    await Deno.writeFile(midiPath, bytes);
    await assertNonEmptyFile(midiPath);
  });

  let offBands: number[] = [];
  await t.step("offline chunk reference", async () => {
    const wav = readWav(
      await renderMidyMode({
        harnessDir: HARNESS_DIR,
        midiPath,
        soundFontPath: SF2_PATH,
        sampleRate: SAMPLE_RATE,
        cacheMode: "chunk",
      }),
    );
    const mono = toMono(wav);
    const off = onsetSec(mono, wav.sampleRate);
    offBands = TARGET_NOTES.map((_, i) =>
      bandDb3k(
        mono,
        wav.sampleRate,
        off + CELESTA_START + i * STEP,
        off + CELESTA_START + (i + 1) * STEP,
      )
    );
    console.log(
      `offline chunk 3k bands=${offBands.map((v) => v.toFixed(1)).join(" ")}`,
    );
  });

  await t.step("realtime chunk with external overwrite", async () => {
    const wav = readWav(
      await renderMidyWorklet({
        midiPath,
        soundFontPath: SF2_PATH,
        sampleRate: SAMPLE_RATE,
        tailSec: 2,
        cacheMode: "chunk",
        // Simulate the timidy visualizer race: stale prog 79 written back
        // after the scheduler applied PC 8 but before Celesta appends.
        overwriteProgram: { channel: 1, programNumber: 79, atMs: 3500 },
      }),
    );
    const mono = toMono(wav);
    const off = onsetSec(mono, wav.sampleRate);
    const rtBands = TARGET_NOTES.map((_, i) =>
      bandDb3k(
        mono,
        wav.sampleRate,
        off + CELESTA_START + i * STEP,
        off + CELESTA_START + (i + 1) * STEP,
      )
    );
    console.log(
      `realtime chunk 3k bands=${rtBands.map((v) => v.toFixed(1)).join(" ")}`,
    );
    for (let i = 0; i < TARGET_NOTES.length; i++) {
      const diff = Math.abs(rtBands[i] - offBands[i]);
      console.log(`note=${TARGET_NOTES[i]} diff3k=${diff.toFixed(1)}dB`);
      if (diff > 3) {
        throw new Error(
          `Celesta note ${TARGET_NOTES[i]} 3k band differs by ${
            diff.toFixed(1)
          }dB ` +
            `from offline chunk (rt=${rtBands[i].toFixed(1)} off=${
              offBands[i].toFixed(1)
            }); ` +
            `program snapshot not applied?`,
        );
      }
    }
  });
});
