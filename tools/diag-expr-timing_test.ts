// Diagnostic: when does a mid-note CC11 (expression) step actually
// take effect in each cache mode?
//
// Background: in the full tools run tools-247e16b9.log (112 passed /
// 0 failed) the expr multistep comparison showed the CC11 step
// landing ~0.35 s earlier in the live-gain paths (none/segment)
// than in the baked paths (note/chunk). The tests pass; the cause
// is unprobed. This probe isolates the timing with a single step
// so the per-mode deltas can be read directly.
//
// Method: a generated minimal SF2 (looped harmonic tone, flat
// sustain, no reverb/chorus) plays one held note. CC11 starts at
// 127 and steps once to 32 at a known time 2.0 s after note onset.
// SF2 CC7/CC11 amplitude is (cc/127)^2 (see sf2VolumeAttenCb in
// base-player.ts), so the step is 20*log10((32/127)^2) = -23.9 dB:
// large enough that windowed-RMS timing is unambiguous, small
// enough that the post-step tone stays well above the noise floor.
//
// For each mode (none, segment, note, chunk, worklet) plus a
// FluidSynth reference, the probe measures the windowed-RMS
// trajectory around the step and reports the times at which the
// level crosses 25%, 50% and 75% of the pre-to-post dB change,
// refined by linear interpolation in dB between window centres.
// The 50% crossing is the headline step time; the 25%-75% spread
// distinguishes a shifted step (all three move together) from a
// smeared ramp (spread widens, 50% may stay put).
//
// Timing is anchored per render at the detected note onset
// (windowed-RMS onset, same estimator as the SF2 generator sweep),
// so render lead-in differences cancel. The onset itself is also
// printed, so an onset-detection difference between modes would be
// visible rather than silently absorbed into the delta.
//
// This is a diagnostic, not a regression gate on the known
// residual: assertions only fail when a step is missing, when a
// mode's 50% crossing is more than 0.5 s from the scheduled time,
// or when the inter-mode spread exceeds 0.5 s. The known ~0.35 s
// live-vs-baked difference passes; 0.5 s leaves ~0.15 s of
// headroom over it for onset/window measurement error (window
// 10 ms, hop 5 ms, onset jitter a few ms) while still catching a
// regression materially beyond the known residual.
//
// Usage:
//   deno task build:js && deno test -A tools/diag-expr-timing_test.ts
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

// ---------------------------------------------------------------------------
// Generated SF2: one preset (79), looped harmonic tone at 440 Hz,
// instant attack, flat sustain. Same builder shape as
// tools/diag-none-lfo_test.ts, with no extra generators: SF2
// defaults give attack -12000 (instant), decay to sustainVolEnv 0
// (full level), so a held note has constant RMS and any level
// change in the render is the CC11 step, not the envelope.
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
    chunk("INAM", new TextEncoder().encode("expr-test\0\0")),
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
      recs([["Expr79", 79, 0, 0, 0, 0, 0], ["EOP", 0, 0, 1, 0, 0, 0]], [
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
      recs([["ExprInst", 0], ["EOI", ibagRows.length - 1]], [20, 2]),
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

// Windowed-RMS onset (same estimator as the SF2 generator sweep
// and tools/diag-none-lfo_test.ts): first 5 ms window whose RMS
// exceeds 5% of the loudest window's RMS. The loudest window is
// pre-step here, so the 5% threshold sits ~26 dB below the
// pre-step level and the instant attack crosses it in the first
// window or two.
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

function windowRms(
  mono: Float32Array,
  sr: number,
  t0: number,
  t1: number,
): number {
  const a = Math.max(0, Math.floor(t0 * sr));
  const b = Math.min(mono.length, Math.floor(t1 * sr));
  if (b <= a) return 0;
  let sum = 0;
  for (let i = a; i < b; i++) sum += mono[i] * mono[i];
  return Math.sqrt(sum / (b - a));
}

function toDb(linear: number): number {
  return linear <= 0 ? -Infinity : 20 * Math.log10(linear);
}

function median(values: number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1
    ? sorted[mid]
    : (sorted[mid - 1] + sorted[mid]) / 2;
}

interface StepMeasurement {
  onsetSec: number;
  preDb: number;
  postDb: number;
  stepDb: number;
  // Crossing times relative to onset, at 25/50/75% of the dB step.
  // Null when the trajectory never crosses that fraction.
  t25: number | null;
  t50: number | null;
  t75: number | null;
}

// Scenario timing (seconds). The note starts at NOTE_TIME and the
// CC11 step is scheduled STEP_OFFSET after onset, so the expected
// crossing time relative to the detected onset is STEP_OFFSET.
const NOTE_TIME = 0.5;
const NOTE_DURATION = 4.0;
const STEP_OFFSET = 2.0;
const STEP_TIME = NOTE_TIME + STEP_OFFSET; // 2.5
const EXPR_BEFORE = 127;
const EXPR_AFTER = 32;

// RMS trajectory resolution: a 10 ms window spans 4.4 cycles of
// the 440 Hz fundamental (10 ms * 440 Hz), enough for a stable
// RMS on a harmonic tone; a 5 ms hop gives 5 ms raw resolution
// before interpolation, far below the ~350 ms effect under study.
const WIN_SEC = 0.010;
const HOP_SEC = 0.005;

// Pre/post level windows sit 0.6 s clear of the scheduled step on
// each side (pre ends at onset+1.4, post starts at onset+2.6,
// step at onset+2.0), so a step shifted by up to ±0.6 s still
// leaves both windows on the correct side of the transition.
const PRE_T0 = 1.0;
const PRE_T1 = 1.4;
const POST_T0 = 2.6;
const POST_T1 = 3.0;
// Trajectory span: starts at the pre window, ends at the post
// window; the note runs to onset+4.0, so this stays inside the
// sustain and clear of the release.
const TRAJ_T0 = PRE_T0;
const TRAJ_T1 = POST_T1;

// Crossing search starts 0.6 s before the scheduled step (same
// guard as the pre window) so an early step is still found, and
// the pre-step plateau cannot trigger a false crossing.
const SEARCH_FROM = STEP_OFFSET - 0.6; // 1.4

function measureStep(
  mono: Float32Array,
  sr: number,
): StepMeasurement {
  const onsetSec = findOnset(mono, sr) / sr;

  // Windowed-RMS trajectory in dB, window centres relative to onset.
  const centres: number[] = [];
  const levelsDb: number[] = [];
  for (let t = TRAJ_T0; t + WIN_SEC <= TRAJ_T1; t += HOP_SEC) {
    centres.push(t + WIN_SEC / 2);
    levelsDb.push(
      toDb(windowRms(mono, sr, onsetSec + t, onsetSec + t + WIN_SEC)),
    );
  }

  const preDb = median(
    levelsDb.filter((_, i) => centres[i] >= PRE_T0 && centres[i] <= PRE_T1),
  );
  const postDb = median(
    levelsDb.filter((_, i) => centres[i] >= POST_T0 && centres[i] <= POST_T1),
  );
  const stepDb = postDb - preDb;

  // First downward crossing of preDb + fraction * stepDb at or
  // after SEARCH_FROM, refined by linear interpolation in dB
  // between the bracketing window centres. Interpolation in dB
  // (not linear amplitude) matches the fractional thresholds,
  // which are defined in dB.
  const crossing = (fraction: number): number | null => {
    const threshold = preDb + fraction * stepDb;
    for (let i = 0; i < centres.length; i++) {
      if (centres[i] < SEARCH_FROM) continue;
      if (levelsDb[i] <= threshold) {
        if (i === 0) return centres[i];
        const tA = centres[i - 1], tB = centres[i];
        const dA = levelsDb[i - 1], dB = levelsDb[i];
        if (dA === dB) return tB;
        const u = (threshold - dA) / (dB - dA);
        return tA + u * (tB - tA);
      }
    }
    return null;
  };

  return {
    onsetSec,
    preDb,
    postDb,
    stepDb,
    t25: crossing(0.25),
    t50: crossing(0.5),
    t75: crossing(0.75),
  };
}

function fmtMs(sec: number | null): string {
  return sec === null ? "  n/a " : `${(sec * 1000).toFixed(0).padStart(5)}ms`;
}

function reportLine(label: string, m: StepMeasurement): string {
  const delta = m.t50 === null ? null : m.t50 - STEP_OFFSET;
  const spread = m.t25 === null || m.t75 === null ? null : m.t75 - m.t25;
  return `expr(${label}) onset=${m.onsetSec.toFixed(3)}s ` +
    `pre=${m.preDb.toFixed(1)}dB post=${m.postDb.toFixed(1)}dB ` +
    `step=${m.stepDb.toFixed(1)}dB ` +
    `t25=${fmtMs(m.t25)} t50=${fmtMs(m.t50)} t75=${fmtMs(m.t75)} ` +
    `delta50=${
      delta === null ? "  n/a " : `${(delta * 1000).toFixed(0).padStart(5)}ms`
    } ` +
    `spread25-75=${fmtMs(spread)}`;
}

// ---------------------------------------------------------------------------
// Probe
// ---------------------------------------------------------------------------

// Guard thresholds. The known residual is ~0.35 s between the
// live-gain and baked paths; these guards pass it and fail only
// on a missing step or a materially larger timing error. 0.5 s
// = 0.35 s known residual + ~0.15 s headroom, which is ~30x the
// 5 ms hop and far above onset jitter (a few ms), so a failure
// here is a real timing regression, not measurement noise.
const MAX_ABS_DELTA_SEC = 0.5;
const MAX_SPREAD_SEC = 0.5;
// Expected step is -23.9 dB (20*log10((32/127)^2)); requiring at
// least 6 dB of drop only guards against "the step never
// happened" (e.g. CC11 ignored), not against level differences
// between modes, which are already covered by the level tests.
const MIN_STEP_DB = 6;

Deno.test("CC11 step timing per cache mode (diagnostic)", async (t) => {
  await ensureOutDir();
  const bin = await ensureFsBin();

  const sf2Path = `${OUT_DIR}/expr-timing.sf2`;
  await Deno.writeFile(sf2Path, buildSf2());
  const midiPath = `${OUT_DIR}/expr-timing.mid`;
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
        { time: 0, channel: 1, controllerType: 11, value: EXPR_BEFORE },
        {
          time: STEP_TIME,
          channel: 1,
          controllerType: 11,
          value: EXPR_AFTER,
        },
      ],
      tailSilence: 1,
    }),
  );

  const results = new Map<string, StepMeasurement>();
  const failures: string[] = [];

  const check = (label: string, m: StepMeasurement) => {
    console.log(reportLine(label, m));
    results.set(label, m);
    if (!(m.stepDb <= -MIN_STEP_DB)) {
      failures.push(
        `${label}: step ${
          m.stepDb.toFixed(1)
        }dB, expected a drop of at least ${MIN_STEP_DB}dB (CC11 step missing?)`,
      );
    }
    if (m.t50 === null) {
      failures.push(`${label}: no 50% crossing found`);
    } else if (Math.abs(m.t50 - STEP_OFFSET) > MAX_ABS_DELTA_SEC) {
      failures.push(
        `${label}: t50 delta ${
          ((m.t50 - STEP_OFFSET) * 1000).toFixed(0)
        }ms exceeds ${MAX_ABS_DELTA_SEC * 1000}ms guard`,
      );
    }
  };

  // FluidSynth reference: ground truth for the scheduled step
  // time. Reported and guarded the same way, but excluded from
  // the inter-mode spread (it is not a midy mode).
  await t.step("fluidsynth reference", async () => {
    const refWavPath = `${OUT_DIR}/expr-timing-ref.wav`;
    await renderWithFluidsynth({
      fluidsynthBin: bin,
      sf2Path,
      midiPath,
      wavPath: refWavPath,
      sampleRate: SAMPLE_RATE,
    });
    const wav = readWav(await Deno.readFile(refWavPath));
    check("ref", measureStep(toMono(wav), wav.sampleRate));
  });

  // Live-gain paths first (none, segment), then baked paths
  // (note, chunk), then worklet: the order the known residual
  // groups them in, so the printed deltas read as two clusters.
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
      check(cacheMode, measureStep(toMono(wav), wav.sampleRate));
    });
  }

  // Summary: per-mode delta vs the scheduled step, and the
  // live-vs-baked grouping the residual was reported in.
  const deltaOf = (label: string): number | null => {
    const m = results.get(label);
    return m === undefined || m.t50 === null ? null : m.t50 - STEP_OFFSET;
  };
  const live = ["none", "segment"].map(deltaOf).filter(
    (d): d is number => d !== null,
  );
  const baked = ["note", "chunk"].map(deltaOf).filter(
    (d): d is number => d !== null,
  );
  const mean = (xs: number[]) => xs.reduce((a, b) => a + b, 0) / xs.length;
  if (live.length > 0 && baked.length > 0) {
    console.log(
      `expr(summary) live(none,segment) mean delta=${
        (mean(live) * 1000).toFixed(0)
      }ms ` +
        `baked(note,chunk) mean delta=${(mean(baked) * 1000).toFixed(0)}ms ` +
        `live-minus-baked=${
          ((mean(live) - mean(baked)) * 1000).toFixed(0)
        }ms ` +
        `ref delta=${
          deltaOf("ref") === null
            ? "n/a"
            : `${(deltaOf("ref")! * 1000).toFixed(0)}ms`
        }`,
    );
  }

  const modeDeltas = ["none", "segment", "note", "chunk", "worklet"]
    .map(deltaOf)
    .filter((d): d is number => d !== null);
  if (modeDeltas.length >= 2) {
    const spread = Math.max(...modeDeltas) - Math.min(...modeDeltas);
    console.log(
      `expr(summary) inter-mode t50 spread=${
        (spread * 1000).toFixed(0)
      }ms (guard ${MAX_SPREAD_SEC * 1000}ms)`,
    );
    if (spread > MAX_SPREAD_SEC) {
      failures.push(
        `inter-mode t50 spread ${(spread * 1000).toFixed(0)}ms exceeds ${
          MAX_SPREAD_SEC * 1000
        }ms guard`,
      );
    }
  }

  if (failures.length > 0) {
    throw new Error(`expr timing failures:\n${failures.join("\n")}`);
  }
});
