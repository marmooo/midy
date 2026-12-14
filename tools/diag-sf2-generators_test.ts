// Systematic SF2 generator coverage: builds minimal SF2 files in code
// (no soundfont file needed), one generator/modulator feature per
// case, and compares TA-baked chunk mode and worklet mode against
// fluidsynth. Catches generators the bake silently drops (the class
// of bug behind the program 79 modEnvToPitch miss).
//
// Every case is measured on an axis that actually moves when its
// generator is dropped: LFO pitch by sub-window pitch spread (mean
// pitch does not move), pan by L/R balance (mono RMS barely moves),
// sampleModes=3 by the post-note tail, envelope timing by an early
// window, reverb send by tail presence (reverb algorithms differ,
// so exact tail level is not compared).
import { buildScenarioMidi } from "./gen-midi-scenarios.ts";
import {
  ensureFsBin,
  ensureOutDir,
  HARNESS_DIR,
  OUT_DIR,
  readWav,
  SAMPLE_RATE,
  toMono,
  windowRmsDb,
} from "./compare-common.ts";
import { renderMidyWorklet } from "./render-midy-worklet-headless.ts";
import { renderWithFluidsynth } from "./render-fluidsynth.ts";

const GEN = {
  startAddrsOffset: 0,
  endAddrsOffset: 1,
  startloopAddrsOffset: 2,
  endloopAddrsOffset: 3,
  startAddrsCoarseOffset: 4,
  modLfoToPitch: 5,
  vibLfoToPitch: 6,
  modEnvToPitch: 7,
  initialFilterFc: 8,
  initialFilterQ: 9,
  modLfoToFilterFc: 10,
  modEnvToFilterFc: 11,
  endAddrsCoarseOffset: 12,
  modLfoToVolume: 13,
  chorusEffectsSend: 15,
  reverbEffectsSend: 16,
  pan: 17,
  delayModLFO: 21,
  freqModLFO: 22,
  delayVibLFO: 23,
  freqVibLFO: 24,
  delayModEnv: 25,
  attackModEnv: 26,
  holdModEnv: 27,
  decayModEnv: 28,
  sustainModEnv: 29,
  releaseModEnv: 30,
  keynumToModEnvHold: 31,
  keynumToModEnvDecay: 32,
  delayVolEnv: 33,
  attackVolEnv: 34,
  holdVolEnv: 35,
  decayVolEnv: 36,
  sustainVolEnv: 37,
  releaseVolEnv: 38,
  keynumToVolEnvHold: 39,
  keynumToVolEnvDecay: 40,
  instrument: 41,
  keyRange: 43,
  velRange: 44,
  startloopAddrsCoarseOffset: 45,
  keynum: 46,
  velocity: 47,
  initialAttenuation: 48,
  endloopAddrsCoarseOffset: 50,
  coarseTune: 51,
  fineTune: 52,
  sampleID: 53,
  sampleModes: 54,
  scaleTuning: 56,
  exclusiveClass: 57,
  overridingRootKey: 58,
} as const;
type GenName = keyof typeof GEN;

function chunk(id: string, body: Uint8Array): Uint8Array {
  // FluidSynth 2.6 rejects chunks whose size field is odd, so pad the
  // body itself to an even length instead of relying on the RIFF pad
  // byte (the pad byte is not counted in the size field).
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

interface Zone {
  gens: Partial<Record<GenName, number>>;
  mods?: [number, number, number, number, number][];
}

function buildSf2(
  zones: Zone[],
  presetGens: Partial<Record<GenName, number>> = {},
): Uint8Array {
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
    chunk("INAM", new TextEncoder().encode("gen-test\0\0")),
  ]);
  const sdta = list("sdta", [chunk("smpl", new Uint8Array(smpl.buffer))]);
  const genRows = (gens: Partial<Record<GenName, number>>) =>
    Object.entries(gens).map(([k, v]) => [GEN[k as GenName], v as number]);
  const presetRows = [...genRows(presetGens), [GEN.instrument, 0]];
  const ibagRows: number[][] = [];
  const igenRows: number[][] = [];
  const imodRows: number[][] = [[0, 0, 0, 0, 0]];
  let genIdx = 0, modIdx = 1;
  // global zone
  ibagRows.push([0, 0]);
  igenRows.push([GEN.attackVolEnv, -11959], [GEN.releaseVolEnv, -4373]);
  genIdx = igenRows.length;
  for (const z of zones) {
    ibagRows.push([genIdx, modIdx]);
    // SF2 zone order: range generators first, sampleID last.
    const rows: number[][] = [];
    for (const k of ["keyRange", "velRange"] as const) {
      if (k in z.gens) rows.push([GEN[k], z.gens[k] as number]);
    }
    for (const [k, v] of Object.entries(z.gens)) {
      if (
        k === "keyRange" || k === "velRange" || k === "sampleID" ||
        k === "sampleModes" || k === "overridingRootKey"
      ) continue;
      rows.push([GEN[k as GenName], v as number]);
    }
    rows.push([GEN.sampleModes, z.gens.sampleModes ?? 1]);
    rows.push([GEN.overridingRootKey, z.gens.overridingRootKey ?? 69]);
    rows.push([GEN.sampleID, z.gens.sampleID ?? 0]);
    igenRows.push(...rows);
    genIdx = igenRows.length;
    for (const m of z.mods ?? []) {
      imodRows.push([...m]);
      modIdx++;
    }
  }
  ibagRows.push([genIdx, modIdx]);
  const pdta = list("pdta", [
    chunk(
      "phdr",
      recs([["Gen79", 79, 0, 0, 0, 0, 0], ["EOP", 0, 0, 1, 0, 0, 0]], [
        20,
        2,
        2,
        2,
        4,
        4,
        4,
      ]),
    ),
    chunk("pbag", recs([[0, 0], [presetRows.length, 0]], [2, 2])),
    chunk("pmod", recs([[0, 0, 0, 0, 0]], [2, 2, 2, 2, 2])),
    chunk("pgen", recs(presetRows, [2, 2])),
    chunk(
      "inst",
      recs([["GenInst", 0], ["EOI", ibagRows.length - 1]], [20, 2]),
    ),
    chunk("ibag", recs(ibagRows, [2, 2])),
    chunk("imod", recs(imodRows, [2, 2, 2, 2, 2])),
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

function findOnset(mono: Float32Array, sr: number): number {
  // Windowed-RMS onset: first 5 ms window whose RMS exceeds 5% of
  // the loudest window's RMS. A per-sample peak threshold fails
  // twice over on quiet cases (e.g. velocity 40 through a 960 cB
  // attenuation modulator, peak near 0.01): a fixed threshold is
  // never crossed, and a relative-to-peak threshold can be
  // captured by a single click louder than the sustained note,
  // which lands the onset at the click and empties every
  // measurement window after it.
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

function peakAbs(mono: Float32Array): number {
  let peak = 0;
  for (let i = 0; i < mono.length; i++) {
    const a = Math.abs(mono[i]);
    if (a > peak) peak = a;
  }
  return peak;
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
    ((crossings[crossings.length - 1] - crossings[0]) / (crossings.length - 1));
}

// Peak-to-peak pitch movement in cents across short sub-windows.
// A pitch LFO leaves the mean pitch unchanged, so the mean alone
// cannot tell whether the LFO survived the bake.
function pitchSpreadCents(
  mono: Float32Array,
  sr: number,
  t0: number,
  t1: number,
): number {
  const cents: number[] = [];
  for (let t = t0; t + 0.04 <= t1; t += 0.05) {
    const p = zcPitch(mono, sr, t, t + 0.04);
    if (p > 0) cents.push(1200 * Math.log2(p / 440));
  }
  if (cents.length < 4) return 0;
  return Math.max(...cents) - Math.min(...cents);
}

// Peak-to-peak level movement in dB across short sub-windows
// (tremolo from modLfoToVolume).
function rmsSpreadDb(
  mono: Float32Array,
  sr: number,
  t0: number,
  t1: number,
): number {
  const vals: number[] = [];
  for (let t = t0; t + 0.05 <= t1; t += 0.05) {
    vals.push(windowRmsDb(mono, sr, t, t + 0.05));
  }
  if (vals.length < 4) return 0;
  return Math.max(...vals) - Math.min(...vals);
}

function balanceDb(
  wav: { channelData: Float32Array[]; sampleRate: number },
  t0: number,
  t1: number,
): number {
  if (wav.channelData.length < 2) return 0;
  const l = windowRmsDb(wav.channelData[0], wav.sampleRate, t0, t1);
  const r = windowRmsDb(wav.channelData[1], wav.sampleRate, t0, t1);
  return l - r;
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
  const loSig = lp(lo), hiSig = lp(hi);
  let sum = 0, n = 0;
  const a = Math.floor(t0 * sr), b = Math.floor(t1 * sr);
  for (let i = a; i < b && i < mono.length; i++) {
    const d = hiSig[i] - loSig[i];
    sum += d * d;
    n++;
  }
  return 10 * Math.log10(sum / Math.max(1, n) + 1e-12);
}

interface Case {
  name: string;
  zones: Zone[];
  presetGens?: Partial<Record<GenName, number>>;
  note?: number;
  velocity?: number;
  duration?: number;
  cc?: [number, number][];
  checkPitch?: boolean;
  reportOnlyLevel?: boolean;
  checkPitchSpread?: boolean;
  checkRmsSpread?: boolean;
  checkBalance?: boolean;
  checkEarlyRms?: boolean;
  checkTailSilent?: boolean;
  checkReverbTail?: boolean;
}

// Modulator sources: velocity decreasing linear = 1 | (1 << 8) = 257.
// CC74 increasing linear = 74 | (1 << 7) = 202.
const CASES: Case[] = [
  { name: "plainBaseline", zones: [{ gens: {} }] },
  {
    name: "modEnvToPitch+300",
    zones: [{
      gens: {
        modEnvToPitch: 300,
        attackModEnv: -11959,
        decayModEnv: -3986,
        sustainModEnv: 0,
        releaseModEnv: -4373,
      },
    }],
    checkPitch: true,
  },
  {
    name: "modEnvToPitch-500decay",
    zones: [{
      gens: {
        modEnvToPitch: -500,
        attackModEnv: -11959,
        decayModEnv: -2786,
        sustainModEnv: 500,
        releaseModEnv: -4373,
      },
    }],
    checkPitch: true,
  },
  {
    name: "modEnvToFilterFc",
    velocity: 127,
    zones: [{
      gens: {
        initialFilterFc: 8000,
        modEnvToFilterFc: 3600,
        attackModEnv: -11959,
        decayModEnv: -2786,
        sustainModEnv: 0,
      },
    }],
  },
  {
    name: "modLfoToPitch",
    zones: [{
      gens: { modLfoToPitch: 50, freqModLFO: -851, delayModLFO: -12000 },
    }],
    checkPitch: true,
    checkPitchSpread: true,
  },
  {
    name: "modLfoToVolume",
    zones: [{
      gens: { modLfoToVolume: 60, freqModLFO: -851, delayModLFO: -12000 },
    }],
    checkRmsSpread: true,
  },
  {
    name: "modLfoToFilterFc",
    velocity: 127,
    zones: [{
      gens: {
        initialFilterFc: 9000,
        modLfoToFilterFc: 1200,
        freqModLFO: -851,
        delayModLFO: -12000,
      },
    }],
  },
  {
    name: "vibLfoToPitch+CC1",
    zones: [{
      gens: { vibLfoToPitch: 100, freqVibLFO: -851, delayVibLFO: -12000 },
    }],
    cc: [[1, 127]],
    checkPitch: true,
    checkPitchSpread: true,
  },
  {
    name: "initialFilterFc6000",
    velocity: 127,
    zones: [{ gens: { initialFilterFc: 6000 } }],
  },
  {
    name: "initialFilterQ",
    velocity: 127,
    zones: [{ gens: { initialFilterFc: 9000, initialFilterQ: 200 } }],
  },
  {
    name: "filterQ100peak",
    velocity: 127,
    zones: [{ gens: { initialFilterFc: 8470, initialFilterQ: 100 } }],
  },
  {
    name: "filterQ200peak",
    velocity: 127,
    zones: [{ gens: { initialFilterFc: 8470, initialFilterQ: 200 } }],
  },
  {
    name: "filterQ200dc",
    zones: [{ gens: { initialFilterFc: 8470, initialFilterQ: 200 } }],
    note: 45,
  },
  { name: "pan-500", zones: [{ gens: { pan: -500 } }], checkBalance: true },
  {
    name: "initialAttenuation200",
    zones: [{ gens: { initialAttenuation: 200 } }],
  },
  {
    name: "attackShape02",
    zones: [{
      gens: { attackVolEnv: -2786, decayVolEnv: -12000, sustainVolEnv: 0 },
    }],
    checkEarlyRms: true,
  },
  {
    name: "volEnvShape",
    zones: [{
      gens: {
        attackVolEnv: -7973,
        decayVolEnv: -2786,
        sustainVolEnv: 200,
        releaseVolEnv: -2786,
      },
    }],
    checkEarlyRms: true,
  },
  {
    name: "keynumToVolEnvDecay",
    zones: [{
      gens: {
        decayVolEnv: -2786,
        sustainVolEnv: 300,
        keynumToVolEnvDecay: 100,
      },
    }],
    note: 85,
    checkEarlyRms: true,
  },
  {
    name: "coarseFineTune",
    zones: [{ gens: { coarseTune: 2, fineTune: 50 } }],
    checkPitch: true,
  },
  {
    name: "scaleTuning50",
    zones: [{ gens: { scaleTuning: 50 } }],
    note: 85,
    checkPitch: true,
  },
  {
    name: "sampleModes3",
    zones: [{ gens: { sampleModes: 3, releaseVolEnv: 2786 } }],
    checkTailSilent: true,
  },
  {
    name: "overridingRootKey72",
    zones: [{ gens: { overridingRootKey: 72 } }],
    checkPitch: true,
  },
  {
    name: "velModAttenuation",
    zones: [{ gens: {}, mods: [[1282, GEN.initialAttenuation, 960, 0, 0]] }],
    velocity: 40,
  },
  {
    name: "cc74ModFilter",
    velocity: 127,
    zones: [{
      gens: { initialFilterFc: 8000 },
      mods: [[202, GEN.initialFilterFc, 2400, 0, 0]],
    }],
    cc: [[74, 127]],
  },
  {
    name: "velRangeLayers",
    zones: [
      { gens: { velRange: 0x5000, initialAttenuation: 0 } },
      { gens: { velRange: 0x7f51, initialAttenuation: 200 } },
    ],
    velocity: 100,
  },
  {
    name: "presetPan",
    zones: [{ gens: {} }],
    presetGens: { pan: 400 },
    checkBalance: true,
  },
  {
    name: "reverbSendInstr",
    zones: [{ gens: { reverbEffectsSend: 500 } }],
    cc: [[91, 91]],
    checkReverbTail: true,
  },
];

Deno.test("SF2 generator coverage (TA bake vs worklet/fluidsynth)", async (t) => {
  await ensureOutDir();
  const bin = await ensureFsBin();
  const failures: string[] = [];
  // Systematic level offset vs fluidsynth (gain staging), measured on
  // the plain baseline case and removed from level-based checks.
  let levelOffset = 0;
  for (const c of CASES) {
    await t.step(c.name, async () => {
      const sf2Path = `${OUT_DIR}/gen-${c.name}.sf2`;
      await Deno.writeFile(sf2Path, buildSf2(c.zones, c.presetGens));
      const note = c.note ?? 85;
      const dur = c.duration ?? 2.0;
      const midPath = `${OUT_DIR}/gen-${c.name}.mid`;
      const ccMap = new Map<number, number>([[91, 0], [93, 0], [10, 64], [
        7,
        100,
      ]]);
      for (const [ct, v] of c.cc ?? []) ccMap.set(ct, v);
      await Deno.writeFile(
        midPath,
        buildScenarioMidi({
          notes: [{
            time: 0.5,
            channel: 1,
            noteNumber: note,
            velocity: c.velocity ?? 100,
            duration: dur,
          }],
          programs: { 1: 79 },
          controllers: [...ccMap.entries()].map(([controllerType, value]) => (
            { time: 0, channel: 1, controllerType, value }
          )),
          tailSilence: 1,
        }),
      );
      const refWavPath = `${OUT_DIR}/gen-${c.name}-ref.wav`;
      await renderWithFluidsynth({
        fluidsynthBin: bin,
        sf2Path,
        midiPath: midPath,
        wavPath: refWavPath,
        sampleRate: SAMPLE_RATE,
      });
      const refWav = readWav(await Deno.readFile(refWavPath));
      const refMono = toMono(refWav);
      const refOn = findOnset(refMono, refWav.sampleRate) / refWav.sampleRate;
      const refPeak = peakAbs(refMono);
      const refP = zcPitch(
        refMono,
        refWav.sampleRate,
        refOn + 0.3,
        refOn + dur - 0.2,
      );
      const refBands = [[1000, 3000], [3000, 6000], [6000, 12000]].map((
        [lo, hi],
      ) =>
        bandDb(
          refMono,
          refWav.sampleRate,
          refOn + 0.3,
          refOn + dur - 0.2,
          lo,
          hi,
        )
      );
      const refRms = windowRmsDb(
        refMono,
        refWav.sampleRate,
        refOn + 0.3,
        refOn + dur - 0.2,
      );
      const refTail = windowRmsDb(
        refMono,
        refWav.sampleRate,
        refOn + dur + 0.3,
        refOn + dur + 0.9,
      );
      const refPSpread = pitchSpreadCents(
        refMono,
        refWav.sampleRate,
        refOn + 0.3,
        refOn + dur - 0.2,
      );
      const refRSpread = rmsSpreadDb(
        refMono,
        refWav.sampleRate,
        refOn + 0.3,
        refOn + dur - 0.2,
      );
      const refBal = balanceDb(refWav, refOn + 0.3, refOn + dur - 0.2);
      const refEarly = windowRmsDb(
        refMono,
        refWav.sampleRate,
        refOn + 0.03,
        refOn + 0.15,
      );
      if (!Number.isFinite(refRms)) {
        // An empty reference window would otherwise surface as
        // NaN rms and a spurious bands failure (floored band
        // levels minus levelOffset), which reads like a level
        // mismatch. Name it as a measurement failure instead.
        failures.push(
          `${c.name} ref measurement empty (refOn=${refOn.toFixed(3)} refPeak=${
            refPeak.toFixed(5)
          } refRms=${refRms})`,
        );
        return;
      }
      for (const cacheMode of ["chunk", "worklet"] as const) {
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
        const on = findOnset(mono, wav.sampleRate) / wav.sampleRate;
        const peak = peakAbs(mono);
        const p = zcPitch(mono, wav.sampleRate, on + 0.3, on + dur - 0.2);
        const cents = p > 0 && refP > 0
          ? Math.round(1200 * Math.log2(p / refP))
          : 9999;
        const bands = [[1000, 3000], [3000, 6000], [6000, 12000]].map((
          [lo, hi],
          i,
        ) =>
          bandDb(mono, wav.sampleRate, on + 0.3, on + dur - 0.2, lo, hi) -
          refBands[i]
        );
        const rms =
          windowRmsDb(mono, wav.sampleRate, on + 0.3, on + dur - 0.2) - refRms;
        const tail = windowRmsDb(
          mono,
          wav.sampleRate,
          on + dur + 0.3,
          on + dur + 0.9,
        );
        const pSpread = pitchSpreadCents(
          mono,
          wav.sampleRate,
          on + 0.3,
          on + dur - 0.2,
        );
        const rSpread = rmsSpreadDb(
          mono,
          wav.sampleRate,
          on + 0.3,
          on + dur - 0.2,
        );
        const bal = balanceDb(wav, on + 0.3, on + dur - 0.2);
        const early = windowRmsDb(mono, wav.sampleRate, on + 0.03, on + 0.15) -
          refEarly;
        console.log(
          `gen(${c.name}/${cacheMode}) cents=${cents} pSpread=${
            pSpread.toFixed(0)
          }/${refPSpread.toFixed(0)} rSpread=${rSpread.toFixed(1)}/${
            refRSpread.toFixed(1)
          } bal=${bal.toFixed(1)}/${refBal.toFixed(1)} early=${
            early.toFixed(1)
          } bands=${bands.map((b) => b.toFixed(1)).join("/")} rms=${
            rms.toFixed(1)
          } tail=${tail.toFixed(1)} (ref ${refTail.toFixed(1)}) on=${
            on.toFixed(3)
          }/${refOn.toFixed(3)} peak=${peak.toFixed(5)}/${refPeak.toFixed(5)}`,
        );
        if (!Number.isFinite(rms) || bands.some((b) => !Number.isFinite(b))) {
          failures.push(
            `${c.name}/${cacheMode} measurement empty (on=${
              on.toFixed(3)
            } peak=${peak.toFixed(5)} rms=${rms})`,
          );
          continue;
        }
        if (c.name === "plainBaseline" && cacheMode === "chunk") {
          levelOffset = rms;
          console.log(`levelOffset=${levelOffset.toFixed(1)}`);
        }
        const rmsAdj = rms - levelOffset;
        const bandsAdj = bands.map((b) => b - levelOffset);
        const earlyAdj = early - levelOffset;
        if (c.checkPitch && Math.abs(cents) > 25) {
          failures.push(`${c.name}/${cacheMode} pitch ${cents}c`);
        }
        if (c.checkPitchSpread && Math.abs(pSpread - refPSpread) > 60) {
          failures.push(
            `${c.name}/${cacheMode} pitchSpread ${pSpread.toFixed(0)} vs ref ${
              refPSpread.toFixed(0)
            }`,
          );
        }
        if (c.checkRmsSpread && Math.abs(rSpread - refRSpread) > 2) {
          failures.push(
            `${c.name}/${cacheMode} rmsSpread ${rSpread.toFixed(1)} vs ref ${
              refRSpread.toFixed(1)
            }`,
          );
        }
        if (c.checkBalance && Math.abs(bal - refBal) > 2) {
          failures.push(
            `${c.name}/${cacheMode} balance ${bal.toFixed(1)} vs ref ${
              refBal.toFixed(1)
            }`,
          );
        }
        if (c.checkEarlyRms && Math.abs(earlyAdj) > 2.5) {
          failures.push(
            `${c.name}/${cacheMode} earlyRms ${earlyAdj.toFixed(1)}`,
          );
        }
        if (c.checkTailSilent && tail > refTail + 8) {
          failures.push(
            `${c.name}/${cacheMode} tail ${tail.toFixed(1)} vs ref ${
              refTail.toFixed(1)
            }`,
          );
        }
        if (c.checkReverbTail) {
          const tailEarly = windowRmsDb(
            mono,
            wav.sampleRate,
            on + dur + 0.02,
            on + dur + 0.25,
          );
          console.log(`  reverbTailEarly=${tailEarly.toFixed(1)}`);
          if (!(tailEarly > -90)) {
            failures.push(
              `${c.name}/${cacheMode} reverb tail missing (${
                tailEarly.toFixed(1)
              })`,
            );
          }
        } else {
          if (!c.reportOnlyLevel && bandsAdj.some((b) => Math.abs(b) > 2.5)) {
            failures.push(
              `${c.name}/${cacheMode} bands ${
                bandsAdj.map((b) => b.toFixed(1)).join("/")
              }`,
            );
          }
          if (!c.reportOnlyLevel && Math.abs(rmsAdj) > 2) {
            failures.push(`${c.name}/${cacheMode} rms ${rmsAdj.toFixed(1)}`);
          }
        }
      }
    });
  }
  if (failures.length > 0) {
    throw new Error(`generator coverage failures:\n${failures.join("\n")}`);
  }
});
