// Diagnostic: does a mid-note CC1 (modulation wheel) step reach
// worklet voices, and when?
//
// Background: the worklet CC fix (CC7/CC11/pan/pitchbend/sends)
// left one gap — vibrato depth. CC1 drives vibLfoToPitch through
// updateModulation -> setVibLfoToPitch, which only touched
// bufferSource notes; worklet voices kept the depth from noteOn,
// so a wheel move during a held note did nothing in worklet mode.
// This probe isolates the step the same way
// tools/diag-expr-timing_test.ts isolates CC11.
//
// Method: a generated minimal SF2 (looped harmonic tone at
// 440 Hz, flat sustain) plays one held note. CC1 starts at 0 and
// steps once to 127 at a known time 2.0 s after note onset. The
// SF2 default modulator CC1 -> vibLfoToPitch (amount 50 cents)
// then gives a +-50 cent vibrato at the default vibLFO rate
// (freqVibLFO 0 timecents = 8.176 Hz), i.e. a ~100 cent
// peak-to-peak pitch swing after the step and ~0 before it.
//
// For each mode (none, segment, note, chunk, worklet) plus a
// FluidSynth reference, the probe tracks pitch with
// estimatePitchHz (40 ms windows, 10 ms hop; a 40 ms window
// spans ~18 cycles of 440 Hz and ~0.33 vibrato periods, so the
// estimate follows the vibrato with modest averaging — offline
// simulation of this measurement on synthetic 50-cent vibrato
// gives a 68 cent (triangle) to 84 cent (sine) measured spread)
// and reports:
//   preSpread  p95-p5 of cents (rel. 440 Hz) over onset+0.3..1.8
//   postSpread p95-p5 over onset+2.6..3.8
//   onset50    centre of the first 0.3 s rolling window whose
//              spread reaches 50% of postSpread (simulation
//              shows a ~90 ms early bias, inside the guard)
// The spread windows sit 0.2 s clear of the step on the pre side
// and 0.6 s clear on the post side, so a step shifted by up to
// ~0.5 s still leaves both windows on the correct side.
//
// Assertions fail only when the post-step vibrato is missing
// (postSpread < 45 cents; simulation: 68-84 cents for a real
// 50 cent depth, 34 cents for half depth, ~0 for none), when
// the pre-step pitch already wobbles (preSpread > 25 cents;
// simulation: ~0.3 cents), or when the vibrato onset lands
// more than 0.5 s from the scheduled step (0.5 s is ~4 vibrato
// periods, far above the 10 ms hop and the ~90 ms bias).
//
// Usage:
//   deno task build:js && deno test -A tools/diag-cc1-timing_test.ts
import { buildScenarioMidi } from "./gen-midi-scenarios.ts";
import {
  ensureFsBin,
  ensureOutDir,
  HARNESS_DIR,
  OUT_DIR,
  readWav,
  SAMPLE_RATE,
  toMono,
} from "./compare-common.ts";
import { renderMidyWorklet } from "./render-midy-worklet-headless.ts";
import { renderWithFluidsynth } from "./render-fluidsynth.ts";
import { estimatePitchHz } from "./audio-metrics.ts";

// ---------------------------------------------------------------------------
// Generated SF2: same builder shape as tools/diag-expr-timing_test.ts
// (preset 79, looped harmonic tone at 440 Hz, instant attack, flat
// sustain, no extra generators). SF2 defaults give freqVibLFO
// 0 timecents (8.176 Hz) and delayVibLFO -12000 (~0 s), and the
// default modulator set maps CC1 to vibLfoToPitch at 50 cents, so
// the only pitch movement in the render is the CC1 step.
// ---------------------------------------------------------------------------

const GEN = {
  attackVolEnv: 34,
  releaseVolEnv: 38,
  instrument: 41,
  sampleID: 53,
  sampleModes: 54,
  overridingRootKey: 58,
} as const;
type GenName = keyof typeof GEN;

function chunk(id: string, body: Uint8Array): Uint8Array {
  // FluidSynth 2.6 rejects chunks whose size field is odd, so pad
  // the body itself to an even length (same as the sweep test).
  const b = body.length & 1 ? new Uint8Array([...body, 0]) : body;
  const out = new Uint8Array(8 + b.length);
  out.set(new TextEncoder().encode(id), 0);
  new DataView(out.buffer).setUint32(4, b.length, true);
  out.set(b, 8);
  return out;
}

function list(type: string, parts: Uint8Array[]): Uint8Array {
  const total = 4 + parts.reduce((a, p) => a + p.length, 0);
  const body = new Uint8Array(total);
  body.set(new TextEncoder().encode(type), 0);
  let off = 4;
  for (const p of parts) {
    body.set(p, off);
    off += p.length;
  }
  return chunk("LIST", body);
}

function recs(rows: (number | string)[][], sizes: number[]): Uint8Array {
  const recSize = sizes.reduce((a, b) => a + b, 0);
  const out = new Uint8Array(recSize * rows.length);
  const dv = new DataView(out.buffer);
  rows.forEach((row, r) => {
    let off = r * recSize;
    row.forEach((v, i) => {
      const n = sizes[i];
      if (typeof v === "string") {
        out.set(new TextEncoder().encode(v).subarray(0, n), off);
      } else if (n === 1) dv.setInt8(off, v);
      else if (n === 2) dv.setInt16(off, v, true);
      else if (n === 4) dv.setInt32(off, v, true);
      off += n;
    });
  });
  return out;
}

function buildSf2(): Uint8Array {
  const sr = 22050;
  const loopLen = 1024;
  const total = 8192;
  const smpl = new Int16Array(total);
  for (let i = 0; i < total; i++) {
    let v = 0;
    for (let h = 1; h <= 16; h++) {
      v += Math.sin(2 * Math.PI * 440 * h * i / sr) / h;
    }
    smpl[i] = Math.round(3000 * v);
  }
  const info = list("INFO", [
    chunk("ifil", new Uint8Array([2, 0, 1, 0])),
    chunk("isng", new TextEncoder().encode("EMU8000\0")),
    chunk("INAM", new TextEncoder().encode("cc1-test\0\0")),
  ]);
  const sdta = list("sdta", [chunk("smpl", new Uint8Array(smpl.buffer))]);
  const igenRows: number[][] = [
    [GEN.attackVolEnv, -11959],
    [GEN.releaseVolEnv, -4373],
  ];
  const zoneRows: number[][] = [
    [GEN.sampleModes, 1],
    [GEN.overridingRootKey, 69],
    [GEN.sampleID, 0],
  ];
  const zoneStart = igenRows.length;
  igenRows.push(...zoneRows);
  const ibagRows = [[0, 0], [zoneStart, 0], [igenRows.length, 1]];
  const pdta = list("pdta", [
    chunk(
      "phdr",
      recs([["Cc179", 79, 0, 0, 0, 0, 0], ["EOP", 0, 0, 1, 0, 0, 0]], [
        20,
        2,
        2,
        2,
        4,
        4,
        4,
      ]),
    ),
    chunk("pbag", recs([[0, 0], [1, 0]], [2, 2])),
    chunk("pmod", recs([[0, 0, 0, 0, 0]], [2, 2, 2, 2, 2])),
    chunk("pgen", recs([[GEN.instrument, 0]], [2, 2])),
    chunk(
      "inst",
      recs([["Cc1Inst", 0], ["EOI", ibagRows.length - 1]], [20, 2]),
    ),
    chunk("ibag", recs(ibagRows, [2, 2])),
    chunk("imod", recs([[0, 0, 0, 0, 0]], [2, 2, 2, 2, 2])),
    chunk("igen", recs(igenRows, [2, 2])),
    chunk(
      "shdr",
      recs([
        ["harm440", 0, total, total - loopLen, total, sr, 69, 0, 0, 1],
        ["EOS", 0, 0, 0, 0, 0, 0, 0, 0, 0, 0],
      ], [20, 4, 4, 4, 4, 4, 1, 1, 2, 2]),
    ),
  ]);
  const bodyLen = 4 + info.length + sdta.length + pdta.length;
  const out = new Uint8Array(8 + bodyLen);
  out.set(new TextEncoder().encode("RIFF"), 0);
  new DataView(out.buffer).setUint32(4, bodyLen, true);
  out.set(new TextEncoder().encode("sfbk"), 8);
  let off = 12;
  for (const part of [info, sdta, pdta]) {
    out.set(part, off);
    off += part.length;
  }
  return out;
}

// ---------------------------------------------------------------------------
// Measurement helpers
// ---------------------------------------------------------------------------

// Windowed-RMS onset, same estimator as the SF2 generator sweep:
// first 5 ms window whose RMS exceeds 5% of the loudest window's.
function findOnset(mono: Float32Array, sr: number): number {
  const win = Math.max(1, Math.round(sr * 0.005));
  const nWin = Math.floor(mono.length / win);
  if (nWin === 0) return mono.length;
  const rms = new Float64Array(nWin);
  let maxRms = 0;
  for (let w = 0; w < nWin; w++) {
    let sum = 0;
    const base = w * win;
    for (let i = 0; i < win; i++) sum += mono[base + i] * mono[base + i];
    rms[w] = Math.sqrt(sum / win);
    if (rms[w] > maxRms) maxRms = rms[w];
  }
  if (!(maxRms > 0)) return mono.length;
  const threshold = maxRms * 0.05;
  for (let w = 0; w < nWin; w++) {
    if (rms[w] > threshold) return w * win;
  }
  return mono.length;
}

function percentile(sorted: number[], q: number): number {
  if (sorted.length === 0) return 0;
  const idx = Math.min(
    sorted.length - 1,
    Math.max(0, Math.round(q * (sorted.length - 1))),
  );
  return sorted[idx];
}

function spreadCents(cents: number[]): number {
  if (cents.length < 4) return 0;
  const sorted = [...cents].sort((a, b) => a - b);
  return percentile(sorted, 0.95) - percentile(sorted, 0.05);
}

interface Cc1Measurement {
  onsetSec: number;
  preSpread: number;
  postSpread: number;
  // First time (rel. onset) the rolling 0.5 s spread reaches 50%
  // of postSpread; null when it never does.
  onset50: number | null;
}

// Scenario timing (seconds): note at NOTE_TIME, CC1 step
// STEP_OFFSET after onset.
const NOTE_TIME = 0.5;
const NOTE_DURATION = 4.0;
const STEP_OFFSET = 2.0;
const STEP_TIME = NOTE_TIME + STEP_OFFSET; // 2.5
const CC1_BEFORE = 0;
const CC1_AFTER = 127;

// Pitch track: 40 ms windows every 10 ms from onset+0.3 to
// onset+3.8 (the note ends at onset+4.0; the last window centre
// stays inside the sustain).
const TRACK_T0 = 0.3;
const TRACK_T1 = 3.8;
const WIN_SEC = 0.040;
const HOP_SEC = 0.010;
// Spread windows (rel. onset).
const PRE_T0 = 0.3;
const PRE_T1 = 1.8;
const POST_T0 = 2.6;
const POST_T1 = 3.8;
// Rolling spread window for the onset crossing (~2.5 vibrato
// periods: enough for a stable spread, short enough to locate
// the step within ~0.1 s).
const ROLL_SEC = 0.3;

const MIN_POST_SPREAD_CENTS = 45;

function measureCc1(mono: Float32Array, sr: number): Cc1Measurement {
  const onsetSec = findOnset(mono, sr) / sr;
  const times: number[] = [];
  const cents: number[] = [];
  for (let t = TRACK_T0; t + WIN_SEC <= TRACK_T1; t += HOP_SEC) {
    const hz = estimatePitchHz(
      mono,
      sr,
      Math.floor((onsetSec + t) * sr),
      Math.floor((onsetSec + t + WIN_SEC) * sr),
      300,
      600,
    );
    if (hz === null || !(hz > 0)) continue;
    times.push(t + WIN_SEC / 2);
    cents.push(1200 * Math.log2(hz / 440));
  }
  const inWindow = (t0: number, t1: number) =>
    cents.filter((_, i) => times[i] >= t0 && times[i] <= t1);
  const preSpread = spreadCents(inWindow(PRE_T0, PRE_T1));
  const postSpread = spreadCents(inWindow(POST_T0, POST_T1));

  let onset50: number | null = null;
  if (postSpread >= MIN_POST_SPREAD_CENTS) {
    for (let i = 0; i < times.length; i++) {
      const tEnd = times[i];
      if (tEnd < STEP_OFFSET - 0.6) continue;
      const roll = cents.filter(
        (_, j) => times[j] > tEnd - ROLL_SEC && times[j] <= tEnd,
      );
      if (spreadCents(roll) >= 0.5 * postSpread) {
        onset50 = tEnd - ROLL_SEC / 2;
        break;
      }
    }
  }
  return { onsetSec, preSpread, postSpread, onset50 };
}

function fmtMs(sec: number | null): string {
  return sec === null ? "  n/a " : `${(sec * 1000).toFixed(0).padStart(5)}ms`;
}

function reportLine(label: string, m: Cc1Measurement): string {
  const delta = m.onset50 === null ? null : m.onset50 - STEP_OFFSET;
  return `cc1(${label}) onset=${m.onsetSec.toFixed(3)}s ` +
    `preSpread=${m.preSpread.toFixed(0)}c postSpread=${
      m.postSpread.toFixed(0)
    }c ` +
    `onset50=${fmtMs(m.onset50)} delta50=${
      delta === null ? "  n/a " : `${(delta * 1000).toFixed(0).padStart(5)}ms`
    }`;
}

// ---------------------------------------------------------------------------
// Probe
// ---------------------------------------------------------------------------

// Guards (validated by offline simulation of this measurement
// on synthetic renders): a real 50 cent depth measures 68-84
// cents of spread, half depth 34, no depth ~0. 45 cents sits
// between half and full depth. Pre-step pitch is a steady
// 440 Hz tone (~0.3 cents measured), so 25 cents only absorbs
// estimator jitter plus any residual detune wobble. 0.5 s
// onset tolerance is ~4 vibrato periods, against a measured
// ~90 ms early bias.
const MAX_PRE_SPREAD_CENTS = 25;
const MAX_ABS_DELTA_SEC = 0.5;

Deno.test("CC1 step reaches worklet voices (diagnostic)", async (t) => {
  await ensureOutDir();
  const bin = await ensureFsBin();

  const sf2Path = `${OUT_DIR}/cc1-timing.sf2`;
  await Deno.writeFile(sf2Path, buildSf2());
  const midiPath = `${OUT_DIR}/cc1-timing.mid`;
  await Deno.writeFile(
    midiPath,
    buildScenarioMidi({
      notes: [{
        time: NOTE_TIME,
        channel: 1,
        noteNumber: 69,
        velocity: 100,
        duration: NOTE_DURATION,
      }],
      programs: { 1: 79 },
      controllers: [
        { time: 0, channel: 1, controllerType: 91, value: 0 },
        { time: 0, channel: 1, controllerType: 93, value: 0 },
        { time: 0, channel: 1, controllerType: 10, value: 64 },
        { time: 0, channel: 1, controllerType: 7, value: 100 },
        { time: 0, channel: 1, controllerType: 1, value: CC1_BEFORE },
        {
          time: STEP_TIME,
          channel: 1,
          controllerType: 1,
          value: CC1_AFTER,
        },
      ],
      tailSilence: 1,
    }),
  );

  const failures: string[] = [];

  const check = (label: string, m: Cc1Measurement) => {
    console.log(reportLine(label, m));
    if (!(m.postSpread >= MIN_POST_SPREAD_CENTS)) {
      failures.push(
        `${label}: postSpread ${m.postSpread.toFixed(0)}c < ` +
          `${MIN_POST_SPREAD_CENTS}c (CC1 step missing?)`,
      );
    }
    if (!(m.preSpread <= MAX_PRE_SPREAD_CENTS)) {
      failures.push(
        `${label}: preSpread ${m.preSpread.toFixed(0)}c > ` +
          `${MAX_PRE_SPREAD_CENTS}c (vibrato before the step?)`,
      );
    }
    if (m.onset50 === null) {
      failures.push(`${label}: no vibrato onset found`);
    } else if (Math.abs(m.onset50 - STEP_OFFSET) > MAX_ABS_DELTA_SEC) {
      failures.push(
        `${label}: onset50 delta ${
          ((m.onset50 - STEP_OFFSET) * 1000).toFixed(0)
        }ms exceeds ${MAX_ABS_DELTA_SEC * 1000}ms guard`,
      );
    }
  };

  await t.step("fluidsynth reference", async () => {
    const refWavPath = `${OUT_DIR}/cc1-timing-ref.wav`;
    await renderWithFluidsynth({
      fluidsynthBin: bin,
      sf2Path,
      midiPath,
      wavPath: refWavPath,
      sampleRate: SAMPLE_RATE,
    });
    const wav = readWav(await Deno.readFile(refWavPath));
    check("ref", measureCc1(toMono(wav), wav.sampleRate));
  });

  for (
    const cacheMode of ["none", "segment", "note", "chunk", "worklet"] as const
  ) {
    await t.step(cacheMode, async () => {
      const wav = readWav(
        await renderMidyWorklet({
          midiPath,
          soundFontPath: sf2Path,
          sampleRate: SAMPLE_RATE,
          tailSec: 2,
          cacheMode,
          harnessDir: HARNESS_DIR,
        }),
      );
      check(cacheMode, measureCc1(toMono(wav), wav.sampleRate));
    });
  }

  if (failures.length > 0) {
    throw new Error(`CC1 step failures:\n  ${failures.join("\n  ")}`);
  }
});
