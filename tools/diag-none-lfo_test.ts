// Regression test: the realtime (none-mode) LFOs must be triangle
// waves starting at 0 rising, like the TA bake (triWave in
// player.ts), the worklet (triWavePhase) and FluidSynth/EMU8000.
// The realtime path used to run plain sine OscillatorNodes, so
// vibrato/tremolo shape differed by mode; the SF2 generator sweep
// only renders chunk/worklet, so it could not see this.
//
// Method: build minimal SF2s in code (no soundfont file needed)
// with a 2 Hz pitch LFO of 300 cents depth (vibLFO and modLFO
// cases), render a held note, measure the pitch trajectory in
// 40 ms zero-crossing windows, and fit triangle vs sine templates
// (phase, amplitude and offset free). A triangle LFO fits the
// triangle template far better than sine; with a sine LFO the
// result inverts (synthetic check: triangle truth fits at ~2 cents
// RMS vs ~19 for sine, sine truth at ~1 vs ~24). Chunk mode is
// rendered as a control: its TA bake is known-triangle, so the
// estimator must call it triangle too.
import { buildScenarioMidi } from "./gen-midi-scenarios.ts";
import {
  ensureOutDir,
  HARNESS_DIR,
  OUT_DIR,
  readWav,
  SAMPLE_RATE,
  toMono,
} from "./compare-common.ts";
import { renderMidyWorklet } from "./render-midy-worklet-headless.ts";

const GEN = {
  modLfoToPitch: 5,
  vibLfoToPitch: 6,
  delayModLFO: 21,
  freqModLFO: 22,
  delayVibLFO: 23,
  freqVibLFO: 24,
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

function buildSf2(gens: Partial<Record<GenName, number>>): Uint8Array {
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
    chunk("INAM", new TextEncoder().encode("lfo-test\0\0")),
  ]);
  const sdta = list("sdta", [chunk("smpl", new Uint8Array(smpl.buffer))]);
  const igenRows: number[][] = [
    [GEN.attackVolEnv, -11959],
    [GEN.releaseVolEnv, -4373],
  ];
  const zoneRows: number[][] = [];
  for (const [k, v] of Object.entries(gens)) {
    zoneRows.push([GEN[k as GenName], v as number]);
  }
  zoneRows.push([GEN.sampleModes, 1]);
  zoneRows.push([GEN.overridingRootKey, 69]);
  zoneRows.push([GEN.sampleID, 0]);
  const zoneStart = igenRows.length;
  igenRows.push(...zoneRows);
  const ibagRows = [[0, 0], [zoneStart, 0], [igenRows.length, 1]];
  const pdta = list("pdta", [
    chunk(
      "phdr",
      recs([["Lfo79", 79, 0, 0, 0, 0, 0], ["EOP", 0, 0, 1, 0, 0, 0]], [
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
      recs([["LfoInst", 0], ["EOI", ibagRows.length - 1]], [20, 2]),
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

// Windowed-RMS onset (same as the SF2 generator sweep).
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

function zcPitch(
  mono: Float32Array,
  sr: number,
  t0: number,
  t1: number,
): number {
  const a = Math.floor(t0 * sr), b = Math.floor(t1 * sr);
  const crossings: number[] = [];
  for (let i = a + 1; i < b && i < mono.length; i++) {
    if (mono[i - 1] < 0 && mono[i] >= 0) {
      crossings.push(i - 1 + (-mono[i - 1] / (mono[i] - mono[i - 1])));
    }
  }
  if (crossings.length < 3) return 0;
  return sr /
    ((crossings[crossings.length - 1] - crossings[0]) /
      (crossings.length - 1));
}

function triWave(phase: number): number {
  const p = phase - Math.floor(phase);
  return p < 0.25 ? 4 * p : p < 0.75 ? 2 - 4 * p : 4 * p - 4;
}

interface Fit {
  rms: number;
  amp: number;
  phase: number;
}

// Least-squares fit of cents(t) ~ amp * template(lfoHz*t + phase) + off,
// searching phase over one cycle.
function fitTemplate(
  ts: number[],
  cents: number[],
  lfoHz: number,
  shape: "tri" | "sin",
): Fit {
  let best: Fit = { rms: Infinity, amp: 0, phase: 0 };
  const mc = cents.reduce((a, b) => a + b, 0) / cents.length;
  for (let pi = 0; pi < 200; pi++) {
    const phase = pi / 200;
    const tpl = ts.map((t) =>
      shape === "tri"
        ? triWave(lfoHz * t + phase)
        : Math.sin(2 * Math.PI * (lfoHz * t + phase))
    );
    const mt = tpl.reduce((a, b) => a + b, 0) / tpl.length;
    let num = 0, den = 0;
    for (let i = 0; i < tpl.length; i++) {
      num += (tpl[i] - mt) * (cents[i] - mc);
      den += (tpl[i] - mt) * (tpl[i] - mt);
    }
    const amp = den > 0 ? num / den : 0;
    const off = mc - amp * mt;
    let ss = 0;
    for (let i = 0; i < tpl.length; i++) {
      const d = cents[i] - (amp * tpl[i] + off);
      ss += d * d;
    }
    const rms = Math.sqrt(ss / tpl.length);
    if (rms < best.rms) best = { rms, amp, phase };
  }
  return best;
}

// 2 Hz in SF2 absolute cents: 1200 * log2(2 / 8.176) = -2438.
const LFO_HZ = 2;
const FREQ_CENTS = -2438;
const DEPTH_CENTS = 300;

const CASES: { name: string; gens: Partial<Record<GenName, number>> }[] = [
  {
    name: "vibLfo",
    gens: {
      vibLfoToPitch: DEPTH_CENTS,
      freqVibLFO: FREQ_CENTS,
      delayVibLFO: -12000,
    },
  },
  {
    name: "modLfo",
    gens: {
      modLfoToPitch: DEPTH_CENTS,
      freqModLFO: FREQ_CENTS,
      delayModLFO: -12000,
    },
  },
];

Deno.test("none-mode LFO waveform is triangle (SF2)", async (t) => {
  await ensureOutDir();
  const failures: string[] = [];
  for (const c of CASES) {
    await t.step(c.name, async () => {
      const sf2Path = `${OUT_DIR}/lfo-${c.name}.sf2`;
      await Deno.writeFile(sf2Path, buildSf2(c.gens));
      const midPath = `${OUT_DIR}/lfo-${c.name}.mid`;
      await Deno.writeFile(
        midPath,
        buildScenarioMidi({
          notes: [{
            time: 0.5,
            channel: 1,
            noteNumber: 85,
            velocity: 100,
            duration: 3.0,
          }],
          programs: { 1: 79 },
          controllers: [[91, 0], [93, 0], [10, 64], [7, 100]].map(
            ([controllerType, value]) => ({
              time: 0,
              channel: 1,
              controllerType,
              value,
            }),
          ),
          tailSilence: 1,
        }),
      );
      for (const cacheMode of ["none", "chunk"] as const) {
        const wav = readWav(
          await renderMidyWorklet({
            midiPath: midPath,
            soundFontPath: sf2Path,
            sampleRate: SAMPLE_RATE,
            tailSec: 2,
            cacheMode,
            harnessDir: HARNESS_DIR,
          }),
        );
        const mono = toMono(wav);
        const sr = wav.sampleRate;
        const on = findOnset(mono, sr) / sr;
        const ts: number[] = [];
        const cents: number[] = [];
        for (let tt = on + 0.5; tt + 0.04 <= on + 2.8; tt += 0.05) {
          const p = zcPitch(mono, sr, tt, tt + 0.04);
          if (p > 0) {
            ts.push(tt + 0.02);
            cents.push(1200 * Math.log2(p / 440));
          }
        }
        if (cents.length < 20) {
          failures.push(
            `${c.name}/${cacheMode} measurement empty (n=${cents.length} on=${
              on.toFixed(3)
            })`,
          );
          continue;
        }
        const tri = fitTemplate(ts, cents, LFO_HZ, "tri");
        const sin = fitTemplate(ts, cents, LFO_HZ, "sin");
        console.log(
          `lfo(${c.name}/${cacheMode}) tri=${tri.rms.toFixed(1)}c sin=${
            sin.rms.toFixed(1)
          }c amp=${tri.amp.toFixed(0)} phase=${
            tri.phase.toFixed(2)
          } n=${cents.length}`,
        );
        if (Math.abs(tri.amp) < 150 || Math.abs(tri.amp) > 500) {
          failures.push(
            `${c.name}/${cacheMode} LFO amplitude ${
              tri.amp.toFixed(0)
            }c (expected ~${DEPTH_CENTS})`,
          );
        }
        if (tri.rms >= sin.rms * 0.5) {
          failures.push(
            `${c.name}/${cacheMode} LFO shape: triangle fit ${
              tri.rms.toFixed(1)
            }c not decisively better than sine ${sin.rms.toFixed(1)}c`,
          );
        }
        if (tri.rms >= 30) {
          failures.push(
            `${c.name}/${cacheMode} triangle fit residual ${
              tri.rms.toFixed(1)
            }c >= 30c`,
          );
        }
      }
    });
  }
  if (failures.length > 0) {
    throw new Error(`none LFO failures:\n${failures.join("\n")}`);
  }
});
