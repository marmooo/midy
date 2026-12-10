// WASM single-note render (sc_render_sample) vs the JS loop it replaces.
// Mirrors renderOneSample in src/bake-worker-pool.ts / renderSampleTypedArray
// in src/player.ts in plain JS, then compares sample-by-sample.
//
// Needs a rebuilt binary: run `deno task build:wasm-core` first
// (bash wasm/build.sh && deno run -A wasm/scripts/embed_wasm.ts).
// If wasm/dist/synth_core.wasm is missing, or the binary predates
// sc_render_sample, the test skips instead of failing — the JS fallback
// is the correct behaviour for an old binary.
//
// Usage:
//   deno test -A tests/render-sample-wasm_test.ts

import { assert } from "@std/assert";

type RenderExports = {
  memory: WebAssembly.Memory;
  sc_render_sample: (
    dest: number,
    destLen: number,
    src: number,
    srcLen: number,
    srcRate: number,
    destRate: number,
    playbackRate: number,
    isLoop: number,
    loopStartSrc: number,
    loopEndSrc: number,
    startOffsetSrc: number,
    gains: number,
    filterFreqs: number,
    filterQ: number,
    rateMultipliers: number,
  ) => void;
};

async function loadWasm(): Promise<RenderExports | null> {
  let bytes: Uint8Array;
  try {
    bytes = await Deno.readFile(
      new URL("../wasm/dist/synth_core.wasm", import.meta.url),
    );
  } catch {
    console.warn(
      "render-sample-wasm: skip (no wasm/dist/synth_core.wasm — run deno task build:wasm-core)",
    );
    return null;
  }
  // NOTE: do not use `WebAssembly.instantiate(bytes, {})` here.
  // With a Uint8Array (Deno.readFile), Deno's overload resolution picks
  // Promise<Instance>, so `const { instance } = ...` fails type-check
  // (TS2339). compile + new Instance is unambiguous.
  // Also, Deno.readFile returns Uint8Array<ArrayBufferLike>, which newer
  // TS does not accept as BufferSource (TS2345): slice() copies it into
  // a fresh Uint8Array<ArrayBuffer> whose .buffer is a plain ArrayBuffer.
  const module = await WebAssembly.compile(bytes.slice().buffer as ArrayBuffer);
  const instance = new WebAssembly.Instance(module, {});
  const exp = instance.exports as unknown as Partial<RenderExports>;
  if (typeof exp.sc_render_sample !== "function" || !exp.memory) {
    console.warn(
      "render-sample-wasm: skip (binary predates sc_render_sample — rebuild it)",
    );
    return null;
  }
  return exp as RenderExports;
}

function biquadLowpassCoeffs(freq: number, q: number, sampleRate: number) {
  const nyquist = sampleRate * 0.5;
  let f = freq;
  if (f < 1) f = 1;
  if (f > nyquist - 1) f = nyquist - 1;
  const w0 = 2 * Math.PI * f / sampleRate;
  const cosw0 = Math.cos(w0);
  const sinw0 = Math.sin(w0);
  const alpha = sinw0 / (2 * Math.max(q, 0.001));
  const b0n = (1 - cosw0) * 0.5;
  const b1n = 1 - cosw0;
  const b2n = (1 - cosw0) * 0.5;
  const a0 = 1 + alpha;
  const invA0 = 1 / a0;
  return {
    b0: b0n * invA0,
    b1: b1n * invA0,
    b2: b2n * invA0,
    a1: (-2 * cosw0) * invA0,
    a2: (1 - alpha) * invA0,
  };
}

// Plain-JS reference: the renderOneSample loop, one channel.
function jsRenderOneChannel(opts: {
  src: Float32Array;
  destLen: number;
  srcRate: number;
  destRate: number;
  playbackRate: number;
  isLoop: boolean;
  loopStartSrc: number;
  loopEndSrc: number;
  startOffsetSrc: number;
  gains: Float32Array;
  filterFreqs: Float32Array | null;
  filterQ: number;
  rateMultipliers: Float32Array | null;
}): Float32Array {
  const {
    src,
    destLen,
    srcRate,
    destRate,
    playbackRate,
    isLoop,
    loopStartSrc,
    loopEndSrc,
    startOffsetSrc,
    gains,
    filterFreqs,
    filterQ,
    rateMultipliers,
  } = opts;
  const srcLen = src.length;
  const loopStartSample = loopStartSrc * srcRate;
  const loopEndSample = loopEndSrc * srcRate;
  const loopLenSample = loopEndSample - loopStartSample;
  const startSample = startOffsetSrc * srcRate;
  const baseStep = playbackRate * (srcRate / destRate);
  const useRateCurve = rateMultipliers != null &&
    rateMultipliers.length >= destLen;
  const useFilter = filterFreqs != null;
  const dst = new Float32Array(destLen);
  let srcPos = startSample;
  let z1 = 0, z2 = 0;
  let b0 = 1, b1 = 0, b2 = 0, a1 = 0, a2 = 0;
  let lastFreq = -1;
  for (let i = 0; i < destLen; i++) {
    let pos = srcPos;
    if (isLoop && loopLenSample > 0 && pos >= loopEndSample) {
      const over = pos - loopStartSample;
      pos = loopStartSample + (over % loopLenSample);
      if (pos < loopStartSample) pos += loopLenSample;
    }
    let x = 0;
    if (pos >= 0 && pos < srcLen - 1) {
      const i0 = Math.floor(pos);
      const frac = pos - i0;
      x = src[i0] + (src[i0 + 1] - src[i0]) * frac;
    } else if (pos >= 0 && pos < srcLen) {
      x = src[Math.floor(pos)];
    }
    if (useFilter) {
      const freq = filterFreqs![i];
      if (lastFreq < 0 || Math.abs(freq - lastFreq) > lastFreq * 0.01) {
        const coef = biquadLowpassCoeffs(freq, filterQ, destRate);
        b0 = coef.b0;
        b1 = coef.b1;
        b2 = coef.b2;
        a1 = coef.a1;
        a2 = coef.a2;
        lastFreq = freq;
      }
      const y = b0 * x + z1;
      z1 = b1 * x - a1 * y + z2;
      z2 = b2 * x - a2 * y;
      dst[i] = y * gains[i];
    } else {
      dst[i] = x * gains[i];
    }
    const step = useRateCurve ? baseStep * rateMultipliers![i] : baseStep;
    srcPos += step;
  }
  return dst;
}

function maxAbsDiff(a: Float32Array, b: Float32Array): number {
  let m = 0;
  for (let i = 0; i < a.length; i++) {
    const d = Math.abs(a[i] - b[i]);
    if (d > m) m = d;
  }
  return m;
}

function runWasmRender(
  exp: RenderExports,
  opts: {
    src: Float32Array;
    destLen: number;
    srcRate: number;
    destRate: number;
    playbackRate: number;
    isLoop: boolean;
    loopStartSrc: number;
    loopEndSrc: number;
    startOffsetSrc: number;
    gains: Float32Array;
    filterFreqs: Float32Array | null;
    filterQ: number;
    rateMultipliers: Float32Array | null;
  },
): Float32Array {
  const memory = exp.memory;
  let cursor = 65536;
  const destPtr = cursor;
  cursor += opts.destLen * 4;
  const srcPtr = cursor;
  cursor += opts.src.length * 4;
  const gainsPtr = cursor;
  cursor += opts.gains.length * 4;
  let filterPtr = 0;
  if (opts.filterFreqs) {
    filterPtr = cursor;
    cursor += opts.filterFreqs.length * 4;
  }
  let ratePtr = 0;
  if (opts.rateMultipliers) {
    ratePtr = cursor;
    cursor += opts.rateMultipliers.length * 4;
  }
  const pagesNeeded = Math.ceil((cursor + 65536) / 65536);
  const curPages = memory.buffer.byteLength / 65536;
  if (pagesNeeded > curPages) memory.grow(pagesNeeded - curPages);
  new Float32Array(memory.buffer, srcPtr, opts.src.length).set(opts.src);
  new Float32Array(memory.buffer, gainsPtr, opts.gains.length).set(opts.gains);
  if (opts.filterFreqs) {
    new Float32Array(memory.buffer, filterPtr, opts.filterFreqs.length)
      .set(opts.filterFreqs);
  }
  if (opts.rateMultipliers) {
    new Float32Array(memory.buffer, ratePtr, opts.rateMultipliers.length)
      .set(opts.rateMultipliers);
  }
  exp.sc_render_sample(
    destPtr,
    opts.destLen,
    srcPtr,
    opts.src.length,
    opts.srcRate,
    opts.destRate,
    opts.playbackRate,
    opts.isLoop ? 1 : 0,
    opts.loopStartSrc,
    opts.loopEndSrc,
    opts.startOffsetSrc,
    gainsPtr,
    filterPtr,
    opts.filterQ,
    ratePtr,
  );
  const out = new Float32Array(opts.destLen);
  out.set(new Float32Array(memory.buffer, destPtr, opts.destLen));
  return out;
}

function makeFixture(destLen = 4800) {
  const srcLen = 4800;
  const src = new Float32Array(srcLen);
  const gains = new Float32Array(destLen);
  const freqs = new Float32Array(destLen);
  const rates = new Float32Array(destLen);
  for (let i = 0; i < srcLen; i++) {
    src[i] = 0.1 * Math.sin(2 * Math.PI * 440 * i / 48000);
  }
  for (let i = 0; i < destLen; i++) {
    gains[i] = 0.5 + 0.5 * i / destLen;
    freqs[i] = 1000;
    rates[i] = 1 + 0.1 * Math.sin(i * 0.001);
  }
  return { src, gains, freqs, rates };
}

Deno.test("render-sample-wasm: plain resample matches JS", async () => {
  const exp = await loadWasm();
  if (!exp) return;
  const { src, gains } = makeFixture();
  const opts = {
    src,
    destLen: 4800,
    srcRate: 48000,
    destRate: 48000,
    playbackRate: 1.5,
    isLoop: false,
    loopStartSrc: 0,
    loopEndSrc: 0,
    startOffsetSrc: 0,
    gains,
    filterFreqs: null,
    filterQ: 0.7071,
    rateMultipliers: null,
  };
  const diff = maxAbsDiff(runWasmRender(exp, opts), jsRenderOneChannel(opts));
  assert(diff < 2e-5, `plain render maxdiff ${diff}`);
});

Deno.test("render-sample-wasm: loop + filter + rate curve matches JS", async () => {
  const exp = await loadWasm();
  if (!exp) return;
  const { src, gains, freqs, rates } = makeFixture();
  const opts = {
    src,
    destLen: 4800,
    srcRate: 48000,
    destRate: 48000,
    playbackRate: 1.0,
    isLoop: true,
    loopStartSrc: 0,
    loopEndSrc: 0.05,
    startOffsetSrc: 0,
    gains,
    filterFreqs: freqs,
    filterQ: 0.7071,
    rateMultipliers: rates,
  };
  const diff = maxAbsDiff(runWasmRender(exp, opts), jsRenderOneChannel(opts));
  assert(diff < 5e-5, `loop+filter+rate maxdiff ${diff}`);
});

Deno.test("render-sample-wasm: different src/dest rates match JS", async () => {
  const exp = await loadWasm();
  if (!exp) return;
  const { src, gains } = makeFixture();
  const opts = {
    src,
    destLen: 4800,
    srcRate: 22050,
    destRate: 48000,
    playbackRate: 0.8,
    isLoop: false,
    loopStartSrc: 0,
    loopEndSrc: 0,
    startOffsetSrc: 0.01,
    gains,
    filterFreqs: null,
    filterQ: 0.7071,
    rateMultipliers: null,
  };
  const diff = maxAbsDiff(runWasmRender(exp, opts), jsRenderOneChannel(opts));
  assert(diff < 2e-5, `22050->48000 render maxdiff ${diff}`);
});
