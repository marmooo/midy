// Regression test: SF2 p.59 filter gain (1/sqrt(q)) must apply even
// when the lowpass is bypassed as fully open (Fc=13500c, Q=0).
// EMU/FluidSynth keep the gain in the filter coefficients at any Fc,
// so skipping it on the bypass path dropped fully-open notes by
// ~1.5 dB (the SF2 sweep velModAttenuation case measured -1.6 dB).
//
// Two SF2s identical except initialFilterFc (13500c fully open vs
// 8000c audible), same velocity-attenuation modulator, velocity 40.
// The midy-vs-fluidsynth RMS delta must not step between the cases:
// the fully-open case used to sit ~1.5 dB below the audible case.
//
// Usage:
//   deno test -A tools/diag-filter-dcgain_test.ts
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

// Modulator sources: velocity decreasing linear = 1 | (1 << 8) = 257.
// CC74 increasing linear = 74 | (1 << 7) = 202.

Deno.test("filter DC gain applies when filter is fully open", async (t) => {
  await ensureOutDir();
  const bin = await ensureFsBin();
  const cases: { name: string; zones: Zone[] }[] = [
    {
      name: "fc8000",
      zones: [{
        gens: { initialFilterFc: 8000 },
        mods: [[1282, GEN.initialAttenuation, 960, 0, 0]],
      }],
    },
    {
      name: "fc13500",
      zones: [{
        gens: { initialFilterFc: 13500 },
        mods: [[1282, GEN.initialAttenuation, 960, 0, 0]],
      }],
    },
  ];
  const deltas: Record<string, Record<string, number>> = {};
  for (const c of cases) {
    await t.step(c.name, async () => {
      const sf2Path = `${OUT_DIR}/dcgain-${c.name}.sf2`;
      await Deno.writeFile(sf2Path, buildSf2(c.zones));
      const midPath = `${OUT_DIR}/dcgain-${c.name}.mid`;
      await Deno.writeFile(
        midPath,
        buildScenarioMidi({
          notes: [{
            time: 0.5,
            channel: 1,
            noteNumber: 85,
            velocity: 40,
            duration: 2.0,
          }],
          programs: { 1: 79 },
          controllers: [91, 93, 10, 7].map((controllerType) => ({
            time: 0,
            channel: 1,
            controllerType,
            value: controllerType === 10 ? 64 : controllerType === 7 ? 100 : 0,
          })),
          tailSilence: 1,
        }),
      );
      const refWavPath = `${OUT_DIR}/dcgain-${c.name}-ref.wav`;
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
      const refRms = windowRmsDb(
        refMono,
        refWav.sampleRate,
        refOn + 0.3,
        refOn + 1.8,
      );
      deltas[c.name] = {};
      for (const mode of ["chunk", "worklet"] as const) {
        const wav = readWav(
          await renderMidyWorklet({
            midiPath: midPath,
            soundFontPath: sf2Path,
            sampleRate: SAMPLE_RATE,
            tailSec: 2,
            cacheMode: mode,
            harnessDir: HARNESS_DIR,
          }),
        );
        const mono = toMono(wav);
        const on = findOnset(mono, wav.sampleRate) / wav.sampleRate;
        const rms = windowRmsDb(mono, wav.sampleRate, on + 0.3, on + 1.8);
        deltas[c.name][mode] = rms - refRms;
        console.log(
          `dcgain(${c.name}/${mode}) rms=${rms.toFixed(1)} ref=${
            refRms.toFixed(1)
          } delta=${(rms - refRms).toFixed(2)}`,
        );
      }
    });
  }
  for (const mode of ["chunk", "worklet"] as const) {
    const step = deltas["fc13500"][mode] - deltas["fc8000"][mode];
    console.log(`dcgain step(${mode}) = ${step.toFixed(2)} dB`);
    if (Math.abs(step) > 0.4) {
      throw new Error(
        `filter DC gain step ${mode}: fully-open delta ${
          deltas["fc13500"][mode].toFixed(2)
        } dB vs audible delta ${deltas["fc8000"][mode].toFixed(2)} dB (step ${
          step.toFixed(2)
        } dB > 0.4)`,
      );
    }
  }
});
