// Ocarina (program 79) in a realistic mix: short notes plus one long
// note (85, 2.52s) on a high-send channel (CC91=91, CC93=64), with
// drums and two accompaniment channels at low sends as controls.
// Compares none/note/segment/chunk/worklet against a fluidsynth
// reference per phrase window (pitch, RMS, 700Hz high-pass RMS, ZCR)
// and in end-relative tail windows (reverb tail after the dry ends).
//
// Regression coverage: in realtime chunk/segment the 5s lookahead
// processes the long note's noteOff before its async setup finishes.
// A scheduled note-off must not discard the note; the realtime chunk
// steps below assert the long note keeps sounding to its end.
import { buildScenarioMidi } from "./gen-midi-scenarios.ts";
import {
  assertNonEmptyFile,
  ensureFsBin,
  ensureOutDir,
  estimatePitchHz,
  HARNESS_DIR,
  midiNoteToHz,
  OUT_DIR,
  readWav,
  renderMidyMode,
  renderScenarioReference,
  SAMPLE_RATE,
  SF2_PATH,
  toMono,
  windowRmsDb,
} from "./compare-common.ts";
import type { CacheMode } from "./compare-common.ts";
import { renderMidyWorklet } from "./render-midy-worklet-headless.ts";

const NOTES = [56, 61, 56, 61, 59, 56, 61, 56, 61, 59, 56];
const STEP = 0.18;
const MODES: CacheMode[] = ["none", "note", "segment", "chunk"];
// Target-channel note sounding in phrase window i (for pitch checks).
const TARGET_NOTES = [92, 97, 85, 85, 85, 85, 85, 85, 85, 85, 85];

function zcr(mono: Float32Array, sr: number, t: number): number {
  let c = 0;
  const a = Math.floor(t * sr), b = Math.floor((t + STEP) * sr);
  for (let i = a + 1; i < b && i < mono.length; i++) {
    if ((mono[i - 1] < 0) !== (mono[i] < 0)) c++;
  }
  return c;
}
function pitchAt(mono: Float32Array, sr: number, note: number, t: number) {
  const base = midiNoteToHz(note);
  return estimatePitchHz(
    mono,
    sr,
    Math.floor((t + 0.03) * sr),
    Math.floor((t + 0.16) * sr),
    base * 0.8,
    base * 1.25,
  );
}

// First-order 700Hz high-pass: keeps the target band so wet-level
// differences are not masked by other channels in the mix RMS.
function highpass(x: Float32Array, sr: number, fc = 700): Float32Array {
  const rc = 1 / (2 * Math.PI * fc);
  const a = rc / (rc + 1 / sr);
  const y = new Float32Array(x.length);
  let prevX = 0, prevY = 0;
  for (let i = 0; i < x.length; i++) {
    prevY = a * (prevY + x[i] - prevX);
    prevX = x[i];
    y[i] = prevY;
  }
  return y;
}

// End-relative tail windows: measure only the reverb tail after the
// dry signal ends, at the same end-relative offset on both sides
// (shifted by the detected onset for realtime captures).
function tailLines(
  mode: string,
  mono: Float32Array,
  sr: number,
  shift: number,
  ref: Float32Array,
  refRate: number,
): void {
  const hp = highpass(mono, sr);
  const refHp = highpass(ref, refRate);
  const refEnd = ref.length / refRate;
  const wins: [string, number, number][] = [
    ["early", refEnd - 1.8, refEnd - 1.0],
    ["late", refEnd - 0.9, refEnd - 0.1],
  ];
  for (const [win, t0, t1] of wins) {
    const rmsDiff = windowRmsDb(mono, sr, t0 + shift, t1 + shift) -
      windowRmsDb(ref, refRate, t0, t1);
    const hpDiff = windowRmsDb(hp, sr, t0 + shift, t1 + shift) -
      windowRmsDb(refHp, refRate, t0, t1);
    console.log(
      `tail(${mode}) win=${win} rms=${
        windowRmsDb(mono, sr, t0 + shift, t1 + shift).toFixed(1)
      } hp=${windowRmsDb(hp, sr, t0 + shift, t1 + shift).toFixed(1)} refRms=${
        windowRmsDb(ref, refRate, t0, t1).toFixed(1)
      } refHp=${windowRmsDb(refHp, refRate, t0, t1).toFixed(1)} rmsDiff=${
        rmsDiff.toFixed(1)
      } hpDiff=${hpDiff.toFixed(1)}`,
    );
  }
}

Deno.test("Ocarina long-note mix", async (t) => {
  await ensureOutDir();
  const midiPath = `${OUT_DIR}/ocarina-mix.mid`;
  await t.step("generate", async () => {
    const bytes = buildScenarioMidi({
      notes: [
        ...NOTES.map((_noteNumber, i) => ({
          time: i * STEP,
          channel: 9,
          noteNumber: [33, 80, 81][i % 3],
          velocity: 100,
          duration: 0.09,
        })),
        ...[92, 97, 92, 97, 92].map((noteNumber, i) => ({
          time: i * 0.09,
          channel: 1,
          noteNumber,
          velocity: 100,
          duration: 0.09,
        })),
        {
          time: 0.45,
          channel: 1,
          noteNumber: 85,
          velocity: 100,
          duration: 2.52,
        },
        ...NOTES.map((_noteNumber, i) => ({
          time: i * STEP,
          channel: 5,
          noteNumber: 56 + (i % 3),
          velocity: 100,
          duration: 0.09,
        })),
        ...NOTES.map((_noteNumber, i) => ({
          time: i * STEP,
          channel: 2,
          noteNumber: 38,
          velocity: 100,
          duration: 0.09,
        })),
      ],
      programs: { 1: 79, 9: 48, 5: 57, 2: 38 },
      controllers: [
        // Target channel: high reverb/chorus sends.
        { time: 0, channel: 1, controllerType: 91, value: 91 },
        { time: 0, channel: 1, controllerType: 93, value: 64 },
        { time: 0, channel: 1, controllerType: 10, value: 55 },
        { time: 0, channel: 1, controllerType: 7, value: 100 },
        // Controls: low sends on the other channels.
        { time: 0, channel: 5, controllerType: 91, value: 20 },
        { time: 0, channel: 5, controllerType: 93, value: 10 },
        { time: 0, channel: 2, controllerType: 91, value: 20 },
        { time: 0, channel: 2, controllerType: 93, value: 10 },
        { time: 0, channel: 9, controllerType: 91, value: 20 },
        { time: 0, channel: 9, controllerType: 93, value: 10 },
      ],
      tailSilence: 2,
    });
    await Deno.writeFile(midiPath, bytes);
    await assertNonEmptyFile(midiPath);
  });
  const bin = await ensureFsBin();
  const { mono: ref, sampleRate: refRate } = await renderScenarioReference(
    t,
    midiPath,
    `${OUT_DIR}/fluidsynth-ocarina-mix.wav`,
    bin,
  );
  NOTES.forEach((_, i) => {
    const note = TARGET_NOTES[i];
    const hz = pitchAt(ref, refRate, note, i * STEP);
    console.log(
      `fluid note=${note} pitch=${hz?.toFixed(1)} rms=${
        windowRmsDb(ref, refRate, i * STEP, i * STEP + STEP).toFixed(1)
      }`,
    );
  });
  for (const cacheMode of MODES) {
    const wavPath = `${OUT_DIR}/midy-ocarina-mix-${cacheMode}.wav`;
    await t.step(`render ${cacheMode}`, async () => {
      const wavBytes = await renderMidyMode({
        harnessDir: HARNESS_DIR,
        midiPath,
        soundFontPath: SF2_PATH,
        cacheMode,
        sampleRate: SAMPLE_RATE,
      });
      await Deno.writeFile(wavPath, wavBytes);
    });
    const wav = readWav(await Deno.readFile(wavPath));
    const mono = toMono(wav);
    console.log(
      `lr(${cacheMode}) L=${
        windowRmsDb(wav.channelData[0], wav.sampleRate, 0, STEP).toFixed(1)
      } R=${
        windowRmsDb(
          wav.channelData[1] ?? wav.channelData[0],
          wav.sampleRate,
          0,
          STEP,
        ).toFixed(1)
      }`,
    );
    const hpMono = highpass(mono, wav.sampleRate);
    const hpRef = highpass(ref, refRate);
    NOTES.forEach((_, i) => {
      const note = TARGET_NOTES[i];
      const hz = pitchAt(mono, wav.sampleRate, note, i * STEP);
      const refHz = pitchAt(ref, refRate, note, i * STEP);
      const cents = hz && refHz ? 1200 * Math.log2(hz / refHz) : NaN;
      console.log(
        `phrase(${cacheMode}) note=${note} pitch=${
          hz?.toFixed(1)
        } centsVsFluid=${cents.toFixed(0)} rmsDiff=${
          (windowRmsDb(mono, wav.sampleRate, i * STEP, i * STEP + STEP) -
            windowRmsDb(ref, refRate, i * STEP, i * STEP + STEP)).toFixed(1)
        } hpDiff=${
          (windowRmsDb(hpMono, wav.sampleRate, i * STEP, i * STEP + STEP) -
            windowRmsDb(hpRef, refRate, i * STEP, i * STEP + STEP)).toFixed(1)
        } zcr=${zcr(mono, wav.sampleRate, i * STEP)} refZcr=${
          zcr(ref, refRate, i * STEP)
        }`,
      );
    });
    tailLines(cacheMode, mono, wav.sampleRate, 0, ref, refRate);
  }
  const workletBytes = await renderMidyWorklet({
    midiPath,
    soundFontPath: SF2_PATH,
    sampleRate: SAMPLE_RATE,
    tailSec: 2,
  });
  const wav = readWav(workletBytes);
  const mono = toMono(wav);
  let onset = 0;
  while (onset < mono.length && Math.abs(mono[onset]) < 0.01) onset++;
  const off = onset / wav.sampleRate;
  console.log(`worklet onset=${off.toFixed(3)}`);
  console.log(
    `lr(worklet) L=${
      windowRmsDb(wav.channelData[0], wav.sampleRate, off, off + STEP).toFixed(
        1,
      )
    } R=${
      windowRmsDb(
        wav.channelData[1] ?? wav.channelData[0],
        wav.sampleRate,
        off,
        off + STEP,
      ).toFixed(1)
    }`,
  );
  const hpMonoW = highpass(mono, wav.sampleRate);
  const hpRefW = highpass(ref, refRate);
  NOTES.forEach((_, i) => {
    const note = TARGET_NOTES[i];
    const t0 = off + i * STEP;
    const hz = pitchAt(mono, wav.sampleRate, note, t0);
    const refHz = pitchAt(ref, refRate, note, i * STEP);
    const cents = hz && refHz ? 1200 * Math.log2(hz / refHz) : NaN;
    console.log(
      `phrase(worklet) note=${note} pitch=${hz?.toFixed(1)} centsVsFluid=${
        cents.toFixed(0)
      } rmsDiff=${
        (windowRmsDb(mono, wav.sampleRate, t0, t0 + STEP) -
          windowRmsDb(ref, refRate, i * STEP, i * STEP + STEP)).toFixed(1)
      } hpDiff=${
        (windowRmsDb(hpMonoW, wav.sampleRate, t0, t0 + STEP) -
          windowRmsDb(hpRefW, refRate, i * STEP, i * STEP + STEP)).toFixed(1)
      } zcr=${zcr(mono, wav.sampleRate, t0)} refZcr=${
        zcr(ref, refRate, i * STEP)
      }`,
    );
  });
  tailLines("worklet", mono, wav.sampleRate, off, ref, refRate);
  {
    const singleMidiPath = `${OUT_DIR}/ocarina-single-long.mid`;
    await Deno.writeFile(
      singleMidiPath,
      buildScenarioMidi({
        notes: [
          {
            time: 0.45,
            channel: 1,
            noteNumber: 85,
            velocity: 100,
            duration: 2.52,
          },
        ],
        programs: { 1: 79 },
        controllers: [
          { time: 0, channel: 1, controllerType: 91, value: 91 },
          { time: 0, channel: 1, controllerType: 93, value: 64 },
          { time: 0, channel: 1, controllerType: 10, value: 55 },
          { time: 0, channel: 1, controllerType: 7, value: 100 },
        ],
        tailSilence: 2,
      }),
    );
    const singleRt = readWav(
      await renderMidyWorklet({
        midiPath: singleMidiPath,
        soundFontPath: SF2_PATH,
        sampleRate: SAMPLE_RATE,
        tailSec: 2,
        cacheMode: "chunk",
      }),
    );
    const monoS = toMono(singleRt);
    let onsetS = 0;
    while (onsetS < monoS.length && Math.abs(monoS[onsetS]) < 0.01) onsetS++;
    const offS = onsetS / singleRt.sampleRate;
    for (let i = 0; i < 12; i++) {
      const t0 = offS + i * STEP;
      const rms = windowRmsDb(monoS, singleRt.sampleRate, t0, t0 + STEP);
      const z = zcr(monoS, singleRt.sampleRate, t0);
      console.log(
        `single(chunkrt) win=${i} rms=${rms.toFixed(1)} zcr=${z}`,
      );
      // Regression: realtime chunk dropped long noteBake notes whose
      // noteOff was processed during lookahead before setup finished.
      if (!(rms > -25 && z > 300)) {
        throw new Error(
          `single(chunkrt) win=${i} long note missing (rms=${
            rms.toFixed(1)
          } zcr=${z})`,
        );
      }
    }
  }
  const noteRtBytes = await renderMidyWorklet({
    midiPath,
    soundFontPath: SF2_PATH,
    sampleRate: SAMPLE_RATE,
    tailSec: 4,
    cacheMode: "note",
  });
  const wavN = readWav(noteRtBytes);
  const monoN = toMono(wavN);
  let onsetN = 0;
  while (onsetN < monoN.length && Math.abs(monoN[onsetN]) < 0.01) onsetN++;
  const offN = onsetN / wavN.sampleRate;
  NOTES.forEach((_, i) => {
    const note = TARGET_NOTES[i];
    const t0 = offN + i * STEP;
    console.log(
      `phrase(notert) note=${note} rms=${
        windowRmsDb(monoN, wavN.sampleRate, t0, t0 + STEP).toFixed(1)
      } zcr=${zcr(monoN, wavN.sampleRate, t0)}`,
    );
  });
  const chunkRtBytes = await renderMidyWorklet({
    midiPath,
    soundFontPath: SF2_PATH,
    sampleRate: SAMPLE_RATE,
    tailSec: 2,
    cacheMode: "chunk",
  });
  await Deno.writeFile(`${OUT_DIR}/ocarina-chunkrt.wav`, chunkRtBytes);
  const wavC = readWav(chunkRtBytes);
  const monoC = toMono(wavC);
  let onsetC = 0;
  while (onsetC < monoC.length && Math.abs(monoC[onsetC]) < 0.01) onsetC++;
  const offC = onsetC / wavC.sampleRate;
  console.log(`chunkrt onset=${offC.toFixed(3)}`);
  NOTES.forEach((_, i) => {
    const note = TARGET_NOTES[i];
    const t0 = offC + i * STEP;
    const hz = pitchAt(monoC, wavC.sampleRate, note, t0);
    const refHz = pitchAt(ref, refRate, note, i * STEP);
    const cents = hz && refHz ? 1200 * Math.log2(hz / refHz) : NaN;
    const rmsDiff = windowRmsDb(monoC, wavC.sampleRate, t0, t0 + STEP) -
      windowRmsDb(ref, refRate, i * STEP, i * STEP + STEP);
    const z = zcr(monoC, wavC.sampleRate, t0);
    console.log(
      `phrase(chunkrt) note=${note} pitch=${hz?.toFixed(1)} centsVsFluid=${
        cents.toFixed(0)
      } rmsDiff=${rmsDiff.toFixed(1)} rms=${
        windowRmsDb(monoC, wavC.sampleRate, t0, t0 + STEP).toFixed(1)
      } zcr=${z}`,
    );
    // Regression: long note 85 (windows i>=3) must keep sounding in
    // realtime chunk, not just its first window.
    if (i >= 3 && !(rmsDiff > -1.5 && z > 300)) {
      throw new Error(
        `phrase(chunkrt) win=${i} long note missing (rmsDiff=${
          rmsDiff.toFixed(1)
        } zcr=${z})`,
      );
    }
  });
});
