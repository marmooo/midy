// Regression test: SF2 modEnvToPitch must be baked into TA (chunk/note)
// buffers. Builds a minimal SF2 in code (no soundfont file needed):
// one preset (79) whose instrument carries modEnvToPitch=+300 cents
// with a fast attack and full sustain, so a held note sounds a minor
// third sharp. TA bake used to drop the modulation envelope pitch,
// leaving baked modes at the base pitch while worklet/none swept.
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

function chunk(id: string, body: Uint8Array): Uint8Array {
  const out = new Uint8Array(8 + body.length + (body.length & 1));
  out.set(new TextEncoder().encode(id), 0);
  new DataView(out.buffer).setUint32(4, body.length, true);
  out.set(body, 8);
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
        const bytes = new TextEncoder().encode(v);
        out.set(bytes.subarray(0, n), off);
      } else if (n === 1) dv.setInt8(off, v);
      else if (n === 2) dv.setInt16(off, v, true);
      else if (n === 4) dv.setInt32(off, v, true);
      off += n;
    });
  });
  return out;
}

function buildModEnvSf2(): Uint8Array {
  const sr = 22050;
  const loopLen = 512;
  const total = 4096;
  const smpl = new Int16Array(total);
  for (let i = 0; i < total; i++) {
    smpl[i] = Math.round(12000 * Math.sin(2 * Math.PI * 440 * i / sr));
  }
  const smplBytes = new Uint8Array(smpl.buffer);
  const info = list("INFO", [
    chunk("ifil", new Uint8Array([2, 0, 1, 0])),
    chunk("isng", new TextEncoder().encode("EMU8000\0")),
    chunk("INAM", new TextEncoder().encode("modenv-test\0")),
  ]);
  const sdta = list("sdta", [chunk("smpl", smplBytes)]);
  const GEN = {
    modEnvToPitch: 7,
    delayModEnv: 25,
    attackModEnv: 26,
    holdModEnv: 27,
    decayModEnv: 28,
    sustainModEnv: 29,
    releaseModEnv: 30,
    attackVolEnv: 34,
    releaseVolEnv: 38,
    instrument: 41,
    keyRange: 43,
    sampleID: 53,
    sampleModes: 54,
    overridingRootKey: 58,
  };
  const pdta = list("pdta", [
    chunk(
      "phdr",
      recs([
        ["ModEnv79", 79, 0, 0, 0, 0, 0],
        ["EOP", 0, 0, 1, 0, 0, 0],
      ], [20, 2, 2, 2, 4, 4, 4]),
    ),
    chunk("pbag", recs([[0, 0], [1, 0]], [2, 2])),
    chunk("pmod", recs([[0, 0, 0, 0, 0]], [2, 2, 2, 2, 2])),
    chunk("pgen", recs([[GEN.instrument, 0]], [2, 2])),
    chunk(
      "inst",
      recs([
        ["ModEnvInst", 0],
        ["EOI", 2],
      ], [20, 2]),
    ),
    chunk("ibag", recs([[0, 0], [2, 0], [13, 1]], [2, 2])),
    chunk("imod", recs([[0, 0, 0, 0, 0]], [2, 2, 2, 2, 2])),
    chunk(
      "igen",
      recs([
        // global zone
        [GEN.attackVolEnv, -11959],
        [GEN.releaseVolEnv, -4373],
        // sample zone
        [GEN.keyRange, 0x7f00],
        [GEN.modEnvToPitch, 300],
        [GEN.delayModEnv, -12000],
        [GEN.attackModEnv, -11959],
        [GEN.holdModEnv, -12000],
        [GEN.decayModEnv, -3986],
        [GEN.sustainModEnv, 0],
        [GEN.releaseModEnv, -4373],
        [GEN.sampleModes, 1],
        [GEN.overridingRootKey, 69],
        [GEN.sampleID, 0],
      ], [2, 2]),
    ),
    chunk(
      "shdr",
      recs([
        ["sine440", 0, total, total - loopLen, total, sr, 69, 0, 0, 1],
        ["EOS", 0, 0, 0, 0, 0, 0, 0, 0, 0],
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

function findOnset(mono: Float32Array): number {
  let i = 0;
  while (i < mono.length && Math.abs(mono[i]) < 0.01) i++;
  return i;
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
      const frac = -mono[i - 1] / (mono[i] - mono[i - 1]);
      crossings.push(i - 1 + frac);
    }
  }
  if (crossings.length < 3) return 0;
  const period = (crossings[crossings.length - 1] - crossings[0]) /
    (crossings.length - 1);
  return sr / period;
}

Deno.test("modEnvToPitch baked in TA modes", async () => {
  await ensureOutDir();
  const bin = await ensureFsBin();
  const sf2Path = `${OUT_DIR}/modenv-test.sf2`;
  await Deno.writeFile(sf2Path, buildModEnvSf2());
  const path = `${OUT_DIR}/modenv79.mid`;
  await Deno.writeFile(
    path,
    buildScenarioMidi({
      notes: [{
        time: 0.5,
        channel: 1,
        noteNumber: 85,
        velocity: 100,
        duration: 2.0,
      }],
      programs: { 1: 79 },
      controllers: [
        { time: 0, channel: 1, controllerType: 91, value: 0 },
        { time: 0, channel: 1, controllerType: 93, value: 0 },
        { time: 0, channel: 1, controllerType: 10, value: 64 },
        { time: 0, channel: 1, controllerType: 7, value: 100 },
      ],
      tailSilence: 1,
    }),
  );
  const refWavPath = `${OUT_DIR}/fluidsynth-modenv79.wav`;
  await renderWithFluidsynth({
    fluidsynthBin: bin,
    sf2Path,
    midiPath: path,
    wavPath: refWavPath,
    sampleRate: SAMPLE_RATE,
  });
  const refWav = readWav(await Deno.readFile(refWavPath));
  const refMono = toMono(refWav);
  const refOn = findOnset(refMono) / refWav.sampleRate;
  const refP = zcPitch(refMono, refWav.sampleRate, refOn + 0.3, refOn + 1.8);
  console.log(`modenv(ref) pitch=${refP.toFixed(1)}`);
  const cents = (hz: number) =>
    hz > 0 && refP > 0 ? Math.round(1200 * Math.log2(hz / refP)) : 9999;
  for (const cacheMode of ["chunk", "note", "worklet"] as const) {
    const wav = readWav(
      await renderMidyWorklet({
        midiPath: path,
        soundFontPath: sf2Path,
        sampleRate: SAMPLE_RATE,
        tailSec: 2,
        cacheMode,
        harnessDir: HARNESS_DIR,
      }),
    );
    const mono = toMono(wav);
    const on = findOnset(mono) / wav.sampleRate;
    const p = zcPitch(mono, wav.sampleRate, on + 0.3, on + 1.8);
    console.log(`modenv(${cacheMode}) pitch=${p.toFixed(1)} (${cents(p)}c)`);
    if (Math.abs(cents(p)) > 25) {
      throw new Error(`modenv(${cacheMode}) pitch off by ${cents(p)} cents`);
    }
  }
});
