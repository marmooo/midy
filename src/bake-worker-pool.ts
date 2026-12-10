// Worker pool for pure TypedArray bake work:
//
//   1) Tile-level multi-buffer mix (segment / chunk):
//        simpleHits + complexBufs → dest
//      One (or a few parallel) postMessage(s) per tile — the intended path
//      for high-throughput segment/chunk modes.
//
//   2) Note-level simple-note sample render (note / ADS lean):
//        resample + loop + optional lowpass + gains
//      Useful to keep the main thread free during realtime onsets.
//
//   3) Batch simple-note render (segment / chunk tile misses):
//        type:"renderSamplesBatch" — many notes in one postMessage.
//      Preferred for chunk/segment: amortizes queue + postMessage cost
//      vs per-note jobs while still offloading the sample loop from main
//      (keeps residual low so mix onmessage can complete promptly).
//
// Uses structured clone by default; Transferable ArrayBuffers when requested
// to minimise copy cost for large PCM payloads.
//
// SharedArrayBuffer path (cross-origin isolated / COOP+COEP):
//   mixTimeSplit allocates one SAB dest (L/R). Each worker mixes only its
//   non-overlapping time slice *directly into* that SAB via mixIntoShared.
//   Workers post only {id, workerMs} — no large result transfer, no combine.
//   Entry-split still uses private partials + combine (f32 add is not atomic).
//   Requires SharedArrayBuffer (crossOriginIsolated in browsers).
//
// Release note (2026-11, chunk/op1a): SAB dest path is correct (combineMs=0,
// fallbackTiles=0 after copyBack via getChannelData().set). Parallel parts=2/4
// still regress vs parts=1 because each slice structured-clones overlapping
// source PCM. Do not raise maxParallelParts until sources are shared too.
//
// Curve computation (ADSR / filter / pan) stays on the main thread.

import { SYNTH_CORE_WASM_BASE64 } from "./bake-wasm.ts";

export type MixSourceEntry = {
  /** Left (or mono) channel data. */
  left: Float32Array;
  /** Right channel data (optional). */
  right?: Float32Array;
  /** Start offset in destination samples. */
  startSample: number;
  /** Left (or mono) scale. */
  gain: number;
  /**
   * Right scale. When omitted, `gain` is used for both channels.
   * Used by chunk dry-simple path: note buffers are unity-gain; pan/vol
   * are applied here so the same dry buffer can be reused across onsets.
   */
  gainRight?: number;
  /**
   * Optional per-sample gain curve (length >= copyLen). Multiplied with
   * `gain` / `gainRight` at each sample. Used by chunk dry-simple path for
   * mid-note volume/expression (CC7/CC11) so the dry buffer stays shared
   * across different expression trajectories.
   */
  gainCurve?: Float32Array;
};

export type MixResult = {
  left: Float32Array;
  right?: Float32Array;
  /** Wall time spent inside the worker mix loop (ms). Sum when parallel. */
  workerMs?: number;
  /** Time from enqueue until postMessage is called (pool queue wait, ms). */
  queueMs?: number;
  /** Duration of the main-thread postMessage call itself (clone/transfer, ms). */
  postMs?: number;
  /**
   * Main-thread time to sum partial results after mixParallel / time-split
   * (ms). Zero or omitted for single-worker mix.
   */
  combineMs?: number;
  /** Number of parallel parts used (1 = no split). Diagnostic only. */
  parts?: number;
  /** True when mixTimeSplit path was used instead of entry split. */
  timeSplit?: boolean;
  /**
   * True when dest was a SharedArrayBuffer written in-place by workers
   * (no large result transfer, combineMs ≈ 0).
   */
  shared?: boolean;
};

/** One tile mix job for {@link BakeWorkerPool.mixBatch}. */
export type MixBatchJob = {
  entries: MixSourceEntry[];
  destLen: number;
  destChCount: 1 | 2;
};

export type MixBatchResult = {
  /** One result per input job, same order. */
  results: MixResult[];
  /** Time from enqueue until postMessage is called (pool queue wait, ms). */
  queueMs?: number;
  /** Duration of the main-thread postMessage call itself (clone/transfer, ms). */
  postMs?: number;
};

export type RenderSampleParams = {
  /** Source PCM channels (mono or stereo). */
  srcChannels: Float32Array[];
  srcRate: number;
  destRate: number;
  destLen: number;
  destChCount: 1 | 2;
  playbackRate: number;
  isLoop: boolean;
  loopStartSrc: number;
  loopEndSrc: number;
  startOffsetSrc: number;
  gains: Float32Array;
  filterFreqs: Float32Array | null;
  filterQ: number;
  /**
   * Optional per-destination-sample rate multipliers (almost-simple pitch
   * bend). When set, srcPos advances by baseStep * rateMultipliers[i].
   * Same length as destLen; omitted / null → constant playbackRate.
   */
  rateMultipliers?: Float32Array | null;
};

export type RenderSampleResult = {
  /** Destination channels (length = destChCount). */
  channels: Float32Array[];
};

export type RenderSamplesBatchResult = {
  /** One result per input params entry, same order. */
  results: RenderSampleResult[];
};

type AnyResult =
  | MixResult
  | MixBatchResult
  | RenderSampleResult
  | RenderSamplesBatchResult;

type Pending = {
  resolve: (r: AnyResult) => void;
  reject: (e: Error) => void;
  /** performance.now() when the job entered enqueue. */
  enqueuedAt: number;
  /** Set when postMessage is about to run: queue wait so far. */
  queueMs?: number;
  /** Set after postMessage returns: duration of that call. */
  postMs?: number;
};

type QueuedJob = {
  worker?: Worker;
  // deno-lint-ignore no-explicit-any
  request: any;
  transfer: Transferable[];
  pending: Pending;
  /**
   * Lower runs first. Mix/mixBatch are 0 (playback-critical); sample bake
   * (renderSample / renderSamplesBatch) is 1. Prevents long note-bakes from
   * starving tile mix and inflating awaitAvg / residual.
   */
  priority: number;
};

function jobPriority(request: { type?: string }): number {
  const t = request?.type;
  if (t === "mix" || t === "mixBatch" || t === "mixIntoShared") return 0;
  return 1;
}

/**
 * Pool of dedicated workers for TypedArray mix + simple-note sample render.
 *
 * - size 0 → auto (min(4, hardwareConcurrency || 2))
 * - Workers are created lazily on first use.
 * - Transferable path detaches source buffers; callers must not reuse them
 *   after enqueue when useTransferable is true.
 */
export class BakeWorkerPool {
  private workers: Worker[] = [];
  private free: Worker[] = [];
  private queue: QueuedJob[] = [];
  private pendingById = new Map<number, Pending>();
  private nextId = 1;
  private readonly size: number;
  private started = false;
  private workerUrl: string | null = null;
  /** Workers that successfully instantiated the bake WASM core. */
  private wasmReadyCount = 0;
  private wasmFailedCount = 0;
  private wasmReadyWaiters: Array<() => void> = [];
  /**
   * True once every worker has answered initWasm (ok or fail).
   * Mix still runs on JS fallback if WASM failed; we only wait so the
   * first large tile can prefer the SIMD/atomics binary when available.
   */
  private wasmInitSettled = false;

  /** Minimum number of mix entries before offloading to a worker is worth it. */
  /** Aligned with Player.workerMixMinEntries default (1). */
  static readonly MIN_ENTRIES_FOR_WORKER = 1;

  /** Minimum dest length (samples) before simple-note render is offloaded. */
  static readonly MIN_SAMPLES_FOR_RENDER = 2048;

  /**
   * Minimum entries*destLen "work units" before mixParallel splits across
   * workers. Below this, postMessage + combine overhead dominates.
   *
   * Raised from 4*2048 after benches: at ~32k dest the pure mix is only
   * ~1ms while worker round-trip is several ms, so parallel rarely pays
   * off until work is substantially larger.
   */
  static readonly MIN_WORK_FOR_PARALLEL = 16 * 8192;

  /**
   * Target samples per time-split slice. Larger slices reduce the number
   * of worker jobs (and thus postMessage overhead) while still giving
   * useful parallelism on long tiles.
   */
  static readonly TIME_SPLIT_SLICE_SAMPLES = 16384;

  /** Minimum destLen to consider time-split at all. */
  static readonly MIN_DEST_FOR_TIME_SPLIT = 16384;

  /**
   * Above this destLen, always prefer time-split over entry-split when
   * parallelising. Entry-split combine cost scales with destLen and
   * becomes dominant (benches: combine alone ~6–8ms at 65k–262k).
   */
  static readonly PREFER_TIME_SPLIT_DEST = 65536;

  /**
   * Entry-split is only worth it when there are enough entries to give
   * each worker real work AND dest is short enough that combine stays
   * cheap. Below this many entries (relative to pool size) we skip
   * entry-split entirely.
   */
  static readonly MIN_ENTRIES_PER_WORKER_FOR_ENTRY_SPLIT = 4;

  /**
   * Max time to wait for at least one worker WASM init before first mix.
   * Keeps preroll from stalling if instantiate is slow / fails.
   */
  static readonly WASM_READY_WAIT_MS = 80;

  /**
   * When false, always use the private-partial + combine/placement path
   * even if SharedArrayBuffer is available. Intended for A/B benches
   * (SAB on vs off under the same COOP/COEP page).
   * Default true. Set from Player.useSharedDestMix via getBakeWorkerPool().
   */
  static preferSharedDest = true;

  /**
   * True when SharedArrayBuffer is usable for shared dest mix.
   * Browsers require cross-origin isolation (COOP+COEP). Deno exposes SAB
   * without COOP/COEP. Platform result is cached; preferSharedDest is
   * consulted on every call so benches can flip it per run.
   */
  private static _canUseSharedDest: boolean | null = null;
  static canUseSharedDest(): boolean {
    if (!BakeWorkerPool.preferSharedDest) return false;
    if (BakeWorkerPool._canUseSharedDest != null) {
      return BakeWorkerPool._canUseSharedDest;
    }
    let ok = false;
    try {
      if (typeof SharedArrayBuffer === "undefined") {
        ok = false;
      } else if (
        typeof crossOriginIsolated === "boolean" && !crossOriginIsolated
      ) {
        // Browser without COOP/COEP: SAB constructor may throw or be neutered.
        ok = false;
      } else {
        const sab = new SharedArrayBuffer(4);
        ok = sab.byteLength === 4;
      }
    } catch {
      ok = false;
    }
    BakeWorkerPool._canUseSharedDest = ok;
    return ok;
  }

  /**
   * Cap on parallel parts for mixParallel / mixTimeSplit.
   * 0 = no extra cap (use pool size). 1 = force single-worker mix (A/B baseline).
   * Set from Player.mixParallelMaxParts via getBakeWorkerPool().
   */
  maxParallelParts = 0;

  constructor(size = 0) {
    const hw = typeof navigator !== "undefined"
      ? (navigator.hardwareConcurrency || 2)
      : 2;
    this.size = size > 0 ? size : Math.max(1, Math.min(4, hw));
  }

  /** Number of worker threads in the pool. */
  get poolSize(): number {
    return this.size;
  }

  /** Effective parallel-parts cap (1..poolSize). */
  private effectiveMaxParts(): number {
    const pool = Math.max(1, this.size);
    if (this.maxParallelParts > 0) {
      return Math.max(1, Math.min(pool, this.maxParallelParts | 0));
    }
    return pool;
  }

  /** How many workers reported successful WASM instantiate. */
  get wasmWorkersReady(): number {
    return this.wasmReadyCount;
  }

  /**
   * Resolve when ≥1 worker has WASM ready, all workers settled, or timeout.
   * Safe to call before ensureStarted (no-op then).
   */
  private waitForWasmReady(
    timeoutMs = BakeWorkerPool.WASM_READY_WAIT_MS,
  ): Promise<void> {
    if (this.wasmReadyCount > 0 || this.wasmInitSettled) {
      return Promise.resolve();
    }
    if (!this.started) return Promise.resolve();
    return new Promise<void>((resolve) => {
      let done = false;
      const finish = () => {
        if (done) return;
        done = true;
        resolve();
      };
      this.wasmReadyWaiters.push(finish);
      setTimeout(finish, timeoutMs);
    });
  }

  private notifyWasmSettled(ok: boolean): void {
    if (ok) this.wasmReadyCount++;
    else this.wasmFailedCount++;
    if (this.wasmReadyCount + this.wasmFailedCount >= this.size) {
      this.wasmInitSettled = true;
    }
    if (ok || this.wasmInitSettled) {
      const waiters = this.wasmReadyWaiters;
      this.wasmReadyWaiters = [];
      for (let i = 0; i < waiters.length; i++) waiters[i]();
    }
  }

  private ensureStarted(): void {
    if (this.started) return;
    this.started = true;

    // Inline worker via Blob (no separate network fetch). Handles:
    //   - type:"mix"          → multi-buffer additive mix
    //   - type:"renderSample" → resample + loop + optional biquad + gains
    const workerSource = `

// --- WASM bake mix (optional; falls back to JS) ---
var __wasmExports = null;
var __wasmMemory = null;
var __wasmReady = false;
var __wasmRenderReady = false; // sc_render_sample present (old binaries lack it)
var __wasmFailed = false;
var __wasmHeap = 65536; // bump cursor in bytes (leave low memory for tables)

function b64ToU8(b64) {
  var bin = atob(b64);
  var u8 = new Uint8Array(bin.length);
  for (var i = 0; i < bin.length; i++) u8[i] = bin.charCodeAt(i);
  return u8;
}

function ensureWasm(b64) {
  if (__wasmReady || __wasmFailed) return Promise.resolve(__wasmReady);
  if (!b64) { __wasmFailed = true; return Promise.resolve(false); }
  var bytes = b64ToU8(b64);
  // Scalar / simd / atomics builds all export their own memory (no
  // --shared-memory in wasm/build.sh). Instantiate with empty imports.
  // Atomics opcodes on non-shared memory still work single-threaded;
  // multi-core bake parallelism comes from multiple Worker instances,
  // each with its own WASM module (JS worker pool = "threads").
  return WebAssembly.instantiate(bytes, {}).then(function(r) {
    var exp = r.instance.exports;
    if (typeof exp.sc_mix_clear !== "function" || typeof exp.sc_mix_add !== "function") {
      throw new Error("bake WASM missing sc_mix_clear/sc_mix_add");
    }
    __wasmExports = exp;
    __wasmMemory = exp.memory;
    __wasmReady = true;
    // Old embedded binaries (before sc_render_sample) still accelerate
    // mix; only the render path falls back to JS in that case.
    __wasmRenderReady = typeof exp.sc_render_sample === "function";
    return true;
  }).catch(function(err) {
    console.error("[midy bake-wasm]", err && err.message ? err.message : err);
    __wasmFailed = true;
    return false;
  });
}

function wasmGrowFor(bytesNeeded) {
  var pagesNeeded = ((bytesNeeded + 65535) / 65536) | 0;
  var curPages = __wasmMemory.buffer.byteLength / 65536;
  if (pagesNeeded > curPages) {
    __wasmMemory.grow(pagesNeeded - curPages);
  }
}

function wasmMix(destLen, destChCount, entries) {
  if (!__wasmReady) return null;
  var e = __wasmExports;
  // Layout: destL, destR?, then unique source/curve copies.
  // Same Float32Array appearing in multiple entries is interned once
  // (common when a tile reuses the same simple-note buffer).
  var f32Bytes = 4;
  var cursor = 65536; // leave low region alone
  var destLPtr = cursor;
  cursor += destLen * f32Bytes;
  var destRPtr = 0;
  if (destChCount > 1) {
    destRPtr = cursor;
    cursor += destLen * f32Bytes;
  }
  // Estimate unique source/curve footprint (object identity).
  var seen = new Set();
  var need = cursor;
  for (var i = 0; i < entries.length; i++) {
    var en = entries[i];
    if (!seen.has(en.left)) {
      seen.add(en.left);
      need += en.left.length * f32Bytes;
    }
    if (en.right && !seen.has(en.right)) {
      seen.add(en.right);
      need += en.right.length * f32Bytes;
    }
    if (en.gainCurve && !seen.has(en.gainCurve)) {
      seen.add(en.gainCurve);
      need += en.gainCurve.length * f32Bytes;
    }
  }
  wasmGrowFor(need + 65536);
  // Grow may detach old buffer views — only create views after grow.
  e.sc_mix_clear(destLPtr, destRPtr || 0, destLen);
  // Float32Array -> byte offset in WASM linear memory
  var ptrMap = new Map();
  function intern(arr) {
    var p = ptrMap.get(arr);
    if (p !== undefined) return p;
    p = cursor;
    new Float32Array(__wasmMemory.buffer, p, arr.length).set(arr);
    cursor += arr.length * f32Bytes;
    ptrMap.set(arr, p);
    return p;
  }
  for (var ei = 0; ei < entries.length; ei++) {
    var ent = entries[ei];
    var srcL = ent.left;
    var srcLen = srcL.length;
    var srcLPtr = intern(srcL);
    var srcRPtr = ent.right ? intern(ent.right) : 0;
    var curvePtr = ent.gainCurve ? intern(ent.gainCurve) : 0;
    var gL = ent.gain;
    var gR = ent.gainRight != null ? ent.gainRight : ent.gain;
    e.sc_mix_add(
      destLPtr,
      destRPtr,
      destLen,
      srcLPtr,
      srcRPtr,
      ent.startSample | 0,
      srcLen,
      gL,
      gR,
      curvePtr
    );
  }
  // Copy-out once into standalone buffers that can be postMessage-transferred.
  // WebAssembly.Memory.buffer is non-detachable, so a real zero-copy transfer
  // of the dest region is not possible without SharedArrayBuffer.
  var destLeft = new Float32Array(destLen);
  destLeft.set(new Float32Array(__wasmMemory.buffer, destLPtr, destLen));
  var destRight = null;
  if (destChCount > 1) {
    destRight = new Float32Array(destLen);
    destRight.set(new Float32Array(__wasmMemory.buffer, destRPtr, destLen));
  }
  return { left: destLeft, right: destRight };
}

// WASM single-note render (sc_render_sample, one call per dest channel).
// Same per-channel semantics as renderOneSample below: linear-interp
// resample + loop wrap + optional lowpass + per-sample gains, with the
// phase in double inside the C function. Gains / filterFreqs /
// rateMultipliers are shared across channels and are copied once.
// Returns null when WASM render is unavailable (old binary) or throws,
// so the caller falls back to the JS loop.
function wasmRenderSample(p) {
  if (!__wasmReady || !__wasmRenderReady) return null;
  var e = __wasmExports;
  var destLen = p.destLen | 0;
  var destChCount = p.destChCount | 0;
  var srcChCount = p.srcChannels.length;
  var f32Bytes = 4;
  var cursor = 65536; // leave low region alone (same as wasmMix)
  var destPtrs = [];
  var srcPtrs = [];
  var c, i;
  for (c = 0; c < destChCount; c++) { destPtrs.push(cursor); cursor += destLen * f32Bytes; }
  for (c = 0; c < srcChCount; c++) { srcPtrs.push(cursor); cursor += p.srcChannels[c].length * f32Bytes; }
  var gainsPtr = cursor; cursor += p.gains.length * f32Bytes;
  var filterPtr = 0;
  if (p.filterFreqs) { filterPtr = cursor; cursor += p.filterFreqs.length * f32Bytes; }
  var ratePtr = 0;
  if (p.rateMultipliers) { ratePtr = cursor; cursor += p.rateMultipliers.length * f32Bytes; }
  wasmGrowFor(cursor + 65536);
  // Grow may detach old buffer views — only create views after grow.
  for (c = 0; c < srcChCount; c++) {
    new Float32Array(__wasmMemory.buffer, srcPtrs[c], p.srcChannels[c].length).set(p.srcChannels[c]);
  }
  new Float32Array(__wasmMemory.buffer, gainsPtr, p.gains.length).set(p.gains);
  if (p.filterFreqs) {
    new Float32Array(__wasmMemory.buffer, filterPtr, p.filterFreqs.length).set(p.filterFreqs);
  }
  if (p.rateMultipliers) {
    new Float32Array(__wasmMemory.buffer, ratePtr, p.rateMultipliers.length).set(p.rateMultipliers);
  }
  for (c = 0; c < destChCount; c++) {
    var sc = Math.min(c, srcChCount - 1);
    e.sc_render_sample(
      destPtrs[c], destLen,
      srcPtrs[sc], p.srcChannels[sc].length,
      p.srcRate, p.destRate, p.playbackRate,
      p.isLoop ? 1 : 0, p.loopStartSrc, p.loopEndSrc, p.startOffsetSrc,
      gainsPtr, filterPtr, p.filterQ, ratePtr
    );
  }
  var out = [];
  var transfer = [];
  for (i = 0; i < destChCount; i++) {
    var dst = new Float32Array(destLen);
    dst.set(new Float32Array(__wasmMemory.buffer, destPtrs[i], destLen));
    out.push(dst);
    transfer.push(dst.buffer);
  }
  return { channels: out, transfer: transfer };
}


function biquadLowpassCoeffs(freq, q, sampleRate) {
  var nyquist = sampleRate * 0.5;
  var f = freq;
  if (f < 10) f = 10;
  if (f > nyquist - 1) f = nyquist - 1;
  var w0 = 2 * Math.PI * f / sampleRate;
  var cosw0 = Math.cos(w0);
  var sinw0 = Math.sin(w0);
  var alpha = sinw0 / (2 * Math.max(q, 0.001));
  var b0n = (1 - cosw0) * 0.5;
  var b1n = 1 - cosw0;
  var b2n = (1 - cosw0) * 0.5;
  var a0 = 1 + alpha;
  var a1n = -2 * cosw0;
  var a2n = 1 - alpha;
  var invA0 = 1 / a0;
  return {
    b0: b0n * invA0,
    b1: b1n * invA0,
    b2: b2n * invA0,
    a1: a1n * invA0,
    a2: a2n * invA0
  };
}

function mixEntriesInto(destLeft, destRight, destLen, entries) {
  for (var ei = 0; ei < entries.length; ei++) {
    var e = entries[ei];
    var start = e.startSample | 0;
    if (start >= destLen) continue;
    var srcLeft = e.left;
    var srcLen = srcLeft.length;
    var copyLen = Math.min(srcLen, destLen - start);
    if (copyLen <= 0) continue;
    var curve = e.gainCurve;
    var gL = e.gain;
    var gR = e.gainRight != null ? e.gainRight : e.gain;
    var i = 0;
    var di = start;
    if (destRight === null) {
      // Equal-power mono: center pan (0.707,0.707) → gain 1, not -3 dB.
      var gMono = (e.gainRight != null) ? Math.sqrt(gL * gL + gR * gR) : gL;
      if (curve) {
        if (gMono === 1) {
          while (i < copyLen) {
            destLeft[di] += srcLeft[i] * curve[i];
            i++; di++;
          }
        } else {
          while (i < copyLen) {
            destLeft[di] += srcLeft[i] * gMono * curve[i];
            i++; di++;
          }
        }
      } else if (gMono === 1) {
        // Hot: mono unity gain — no mul, running dest index
        var n = copyLen - 3;
        while (i < n) {
          destLeft[di] += srcLeft[i];
          destLeft[di + 1] += srcLeft[i + 1];
          destLeft[di + 2] += srcLeft[i + 2];
          destLeft[di + 3] += srcLeft[i + 3];
          i += 4; di += 4;
        }
        while (i < copyLen) {
          destLeft[di] += srcLeft[i];
          i++; di++;
        }
      } else {
        var n2 = copyLen - 3;
        while (i < n2) {
          destLeft[di] += srcLeft[i] * gMono;
          destLeft[di + 1] += srcLeft[i + 1] * gMono;
          destLeft[di + 2] += srcLeft[i + 2] * gMono;
          destLeft[di + 3] += srcLeft[i + 3] * gMono;
          i += 4; di += 4;
        }
        while (i < copyLen) {
          destLeft[di] += srcLeft[i] * gMono;
          i++; di++;
        }
      }
    } else {
      var srcRight = e.right || srcLeft;
      if (curve) {
        if (gL === 1 && gR === 1) {
          while (i < copyLen) {
            var cg0 = curve[i];
            destLeft[di] += srcLeft[i] * cg0;
            destRight[di] += srcRight[i] * cg0;
            i++; di++;
          }
        } else {
          while (i < copyLen) {
            var cg = curve[i];
            destLeft[di] += srcLeft[i] * gL * cg;
            destRight[di] += srcRight[i] * gR * cg;
            i++; di++;
          }
        }
      } else if (gL === 1 && gR === 1) {
        // Hottest path: stereo, no curve, unity gain
        var n3 = copyLen - 3;
        while (i < n3) {
          destLeft[di] += srcLeft[i];
          destRight[di] += srcRight[i];
          destLeft[di + 1] += srcLeft[i + 1];
          destRight[di + 1] += srcRight[i + 1];
          destLeft[di + 2] += srcLeft[i + 2];
          destRight[di + 2] += srcRight[i + 2];
          destLeft[di + 3] += srcLeft[i + 3];
          destRight[di + 3] += srcRight[i + 3];
          i += 4; di += 4;
        }
        while (i < copyLen) {
          destLeft[di] += srcLeft[i];
          destRight[di] += srcRight[i];
          i++; di++;
        }
      } else if (gL === gR) {
        // Common: same gain both channels (no pan split)
        var g = gL;
        var n4 = copyLen - 3;
        while (i < n4) {
          destLeft[di] += srcLeft[i] * g;
          destRight[di] += srcRight[i] * g;
          destLeft[di + 1] += srcLeft[i + 1] * g;
          destRight[di + 1] += srcRight[i + 1] * g;
          destLeft[di + 2] += srcLeft[i + 2] * g;
          destRight[di + 2] += srcRight[i + 2] * g;
          destLeft[di + 3] += srcLeft[i + 3] * g;
          destRight[di + 3] += srcRight[i + 3] * g;
          i += 4; di += 4;
        }
        while (i < copyLen) {
          destLeft[di] += srcLeft[i] * g;
          destRight[di] += srcRight[i] * g;
          i++; di++;
        }
      } else {
        // Stereo pan: different L/R gains
        var n5 = copyLen - 3;
        while (i < n5) {
          destLeft[di] += srcLeft[i] * gL;
          destRight[di] += srcRight[i] * gR;
          destLeft[di + 1] += srcLeft[i + 1] * gL;
          destRight[di + 1] += srcRight[i + 1] * gR;
          destLeft[di + 2] += srcLeft[i + 2] * gL;
          destRight[di + 2] += srcRight[i + 2] * gR;
          destLeft[di + 3] += srcLeft[i + 3] * gL;
          destRight[di + 3] += srcRight[i + 3] * gR;
          i += 4; di += 4;
        }
        while (i < copyLen) {
          destLeft[di] += srcLeft[i] * gL;
          destRight[di] += srcRight[i] * gR;
          i++; di++;
        }
      }
    }
  }
}

function handleMix(msg) {
  var t0 = performance.now();
  var destLen = msg.destLen;
  var destChCount = msg.destChCount;
  var destLeft, destRight;
  var usedWasm = false;
  // Prefer WASM for larger tiles (copy overhead otherwise dominates).
  if (__wasmReady && destLen >= 2048 && msg.entries && msg.entries.length > 0) {
    var mixed = wasmMix(destLen, destChCount, msg.entries);
    if (mixed) {
      destLeft = mixed.left;
      destRight = mixed.right;
      usedWasm = true;
    }
  }
  if (!usedWasm) {
    destLeft = new Float32Array(destLen);
    destRight = destChCount > 1 ? new Float32Array(destLen) : null;
    mixEntriesInto(destLeft, destRight, destLen, msg.entries);
  }
  var workerMs = performance.now() - t0;
  var transfer = [destLeft.buffer];
  if (destRight) transfer.push(destRight.buffer);
  self.postMessage(
    { type: "mix-result", id: msg.id, left: destLeft, right: destRight || undefined, workerMs: workerMs },
    transfer
  );
}

// Mix directly into a SharedArrayBuffer-backed Float32Array view (time-slice).
// destLeft/destRight are views of length destLen already positioned at the
// slice; main thread zeroed the full SAB once. No result payload — only timing.
function handleMixIntoShared(msg) {
  var t0 = performance.now();
  var destLen = msg.destLen | 0;
  var destChCount = msg.destChCount | 0;
  var destLeft = msg.destLeft;
  var destRight = destChCount > 1 ? (msg.destRight || null) : null;
  var usedWasm = false;
  if (__wasmReady && destLen >= 2048 && msg.entries && msg.entries.length > 0) {
    var mixed = wasmMix(destLen, destChCount, msg.entries);
    if (mixed) {
      destLeft.set(mixed.left);
      if (destRight && mixed.right) destRight.set(mixed.right);
      usedWasm = true;
    }
  }
  if (!usedWasm) {
    // mixEntriesInto does += ; dest was zeroed on main for the whole SAB.
    mixEntriesInto(destLeft, destRight, destLen, msg.entries);
  }
  var workerMs = performance.now() - t0;
  // Intentionally no transfer list and no audio buffers in the reply.
  self.postMessage({ type: "mix-shared-result", id: msg.id, workerMs: workerMs });
}

function handleMixBatch(msg) {
  var t0 = performance.now();
  var jobs = msg.jobs;
  var results = [];
  var transfer = [];
  for (var j = 0; j < jobs.length; j++) {
    var job = jobs[j];
    var destLen = job.destLen;
    var destChCount = job.destChCount;
    var destLeft, destRight;
    var usedWasm = false;
    if (__wasmReady && destLen >= 2048 && job.entries && job.entries.length > 0) {
      var mixed = wasmMix(destLen, destChCount, job.entries);
      if (mixed) {
        destLeft = mixed.left;
        destRight = mixed.right;
        usedWasm = true;
      }
    }
    if (!usedWasm) {
      destLeft = new Float32Array(destLen);
      destRight = destChCount > 1 ? new Float32Array(destLen) : null;
      mixEntriesInto(destLeft, destRight, destLen, job.entries);
    }
    transfer.push(destLeft.buffer);
    if (destRight) transfer.push(destRight.buffer);
    results.push({ left: destLeft, right: destRight || undefined });
  }
  var workerMs = performance.now() - t0;
  // Attribute total worker time evenly so per-tile residual math stays sane.
  var per = jobs.length > 0 ? workerMs / jobs.length : 0;
  for (var r = 0; r < results.length; r++) {
    results[r].workerMs = per;
  }
  self.postMessage(
    { type: "mix-batch-result", id: msg.id, results: results, workerMs: workerMs },
    transfer
  );
}

function renderOneSample(p) {
  // Prefer WASM for longer notes (copy-in/out overhead otherwise dominates,
  // same 2048 threshold as wasmMix). Any failure falls back to the JS loop.
  if (__wasmReady && __wasmRenderReady && (p.destLen | 0) >= 2048) {
    try {
      var rendered = wasmRenderSample(p);
      if (rendered) return rendered;
    } catch (err) {
      // Fall through to JS below.
    }
  }
  var srcChannels = p.srcChannels;
  var srcRate = p.srcRate;
  var destRate = p.destRate;
  var destLen = p.destLen | 0;
  var destChCount = p.destChCount | 0;
  var playbackRate = p.playbackRate;
  var isLoop = !!p.isLoop;
  var loopStartSrc = p.loopStartSrc;
  var loopEndSrc = p.loopEndSrc;
  var startOffsetSrc = p.startOffsetSrc;
  var gains = p.gains;
  var filterFreqs = p.filterFreqs;
  var filterQ = p.filterQ;
  var rateMultipliers = p.rateMultipliers || null;
  var srcChCount = srcChannels.length;
  var srcLen = srcChannels[0].length;
  var loopStartSample = loopStartSrc * srcRate;
  var loopEndSample = loopEndSrc * srcRate;
  var loopLenSample = loopEndSample - loopStartSample;
  var startSample = startOffsetSrc * srcRate;
  var baseStep = playbackRate * (srcRate / destRate);
  var useRateCurve = rateMultipliers != null && rateMultipliers.length >= destLen;
  var useFilter = filterFreqs != null;
  var out = [];
  var transfer = [];
  for (var c = 0; c < destChCount; c++) {
    var dst = new Float32Array(destLen);
    var srcData = srcChannels[Math.min(c, srcChCount - 1)];
    var srcPos = startSample;
    var z1 = 0, z2 = 0;
    var b0 = 1, b1 = 0, b2 = 0, a1 = 0, a2 = 0;
    var lastFreq = -1;
    for (var i = 0; i < destLen; i++) {
      var pos = srcPos;
      if (isLoop && loopLenSample > 0 && pos >= loopEndSample) {
        var over = pos - loopStartSample;
        pos = loopStartSample + (over % loopLenSample);
        if (pos < loopStartSample) pos += loopLenSample;
      }
      var x = 0;
      if (pos >= 0 && pos < srcLen - 1) {
        var i0 = Math.floor(pos);
        var frac = pos - i0;
        x = srcData[i0] + (srcData[i0 + 1] - srcData[i0]) * frac;
      } else if (pos >= 0 && pos < srcLen) {
        x = srcData[Math.floor(pos)];
      }
      if (useFilter) {
        var freq = filterFreqs[i];
        if (lastFreq < 0 || Math.abs(freq - lastFreq) > lastFreq * 0.01) {
          var coef = biquadLowpassCoeffs(freq, filterQ, destRate);
          b0 = coef.b0; b1 = coef.b1; b2 = coef.b2;
          a1 = coef.a1; a2 = coef.a2;
          lastFreq = freq;
        }
        var y = b0 * x + z1;
        z1 = b1 * x - a1 * y + z2;
        z2 = b2 * x - a2 * y;
        dst[i] = y * gains[i];
      } else {
        dst[i] = x * gains[i];
      }
      var step = useRateCurve ? baseStep * rateMultipliers[i] : baseStep;
      srcPos += step;
    }
    out.push(dst);
    transfer.push(dst.buffer);
  }
  return { channels: out, transfer: transfer };
}

function handleRenderSample(msg) {
  var r = renderOneSample(msg);
  self.postMessage({ type: "render-result", id: msg.id, channels: r.channels }, r.transfer);
}

function handleRenderSamplesBatch(msg) {
  var items = msg.items;
  var results = [];
  var transfer = [];
  for (var n = 0; n < items.length; n++) {
    var r = renderOneSample(items[n]);
    results.push({ channels: r.channels });
    for (var t = 0; t < r.transfer.length; t++) {
      transfer.push(r.transfer[t]);
    }
  }
  self.postMessage({ type: "render-batch-result", id: msg.id, results: results }, transfer);
}

self.onmessage = function(ev) {
  var msg = ev.data;
  if (!msg || !msg.type) return;
  try {
    if (msg.type === "initWasm") {
      ensureWasm(msg.wasmB64).then(function(ok) {
        self.postMessage({ type: "wasm-ready", ok: !!ok });
      });
      return;
    }
    if (msg.type === "mix") {
      handleMix(msg);
    } else if (msg.type === "mixIntoShared") {
      handleMixIntoShared(msg);
    } else if (msg.type === "mixBatch") {
      handleMixBatch(msg);
    } else if (msg.type === "renderSample") {
      handleRenderSample(msg);
    } else if (msg.type === "renderSamplesBatch") {
      handleRenderSamplesBatch(msg);
    }
  } catch (err) {
    self.postMessage({
      type: "error",
      id: msg.id,
      message: err && err.message ? err.message : String(err),
    });
  }
};
`;
    // Deno rejects classic Workers ("Classic workers are not supported").
    // Module workers accept the same onmessage script from a blob URL.
    // Browsers keep the classic Worker path (no type option).
    const isDeno =
      typeof (globalThis as { Deno?: unknown }).Deno !== "undefined";
    const blobSource = isDeno
      ? `${workerSource}
;export {};
`
      : workerSource;
    const blob = new Blob([blobSource], { type: "application/javascript" });
    this.workerUrl = URL.createObjectURL(blob);

    for (let i = 0; i < this.size; i++) {
      const w = isDeno
        ? new Worker(this.workerUrl, { type: "module" })
        : new Worker(this.workerUrl);
      w.onmessage = (ev: MessageEvent) => this.onWorkerMessage(w, ev);
      w.onerror = (err) => {
        console.error("[midy bake-worker]", err.message);
      };
      this.workers.push(w);
      this.free.push(w);
      // Fire-and-forget WASM init for bake mix acceleration.
      if (
        SYNTH_CORE_WASM_BASE64 &&
        !SYNTH_CORE_WASM_BASE64.startsWith("PLACEHOLDER")
      ) {
        w.postMessage({ type: "initWasm", wasmB64: SYNTH_CORE_WASM_BASE64 });
      }
    }
  }

  private onWorkerMessage(worker: Worker, ev: MessageEvent): void {
    const data = ev.data as {
      type: string;
      id: number;
      left?: Float32Array;
      right?: Float32Array;
      channels?: Float32Array[];
      results?: {
        channels?: Float32Array[];
        left?: Float32Array;
        right?: Float32Array;
        workerMs?: number;
      }[];
      workerMs?: number;
      message?: string;
      ok?: boolean;
    };
    if (data && data.type === "wasm-ready") {
      // Mix falls back to JS until ready; no pending job to resolve.
      this.notifyWasmSettled(!!data.ok);
      return;
    }
    const pending = this.pendingById.get(data.id);
    if (!pending) {
      this.releaseWorker(worker);
      return;
    }
    this.pendingById.delete(data.id);

    if (data.type === "error") {
      pending.reject(new Error(data.message ?? "worker error"));
    } else if (data.type === "mix-result") {
      pending.resolve({
        left: data.left!,
        right: data.right,
        workerMs: data.workerMs,
        queueMs: pending.queueMs,
        postMs: pending.postMs,
      });
    } else if (data.type === "mix-shared-result") {
      // Dest was written in-place on a SharedArrayBuffer; no buffers returned.
      pending.resolve({
        left: new Float32Array(0), // placeholder; caller ignores
        workerMs: data.workerMs,
        queueMs: pending.queueMs,
        postMs: pending.postMs,
        shared: true,
      });
    } else if (data.type === "mix-batch-result") {
      const batchResults = (data.results ?? []).map((r) => ({
        left: r.left!,
        right: r.right,
        workerMs: r.workerMs,
        queueMs: pending.queueMs,
        postMs: pending.postMs,
      }));
      pending.resolve({
        results: batchResults,
        queueMs: pending.queueMs,
        postMs: pending.postMs,
      });
    } else if (data.type === "render-result") {
      pending.resolve({ channels: data.channels! });
    } else if (data.type === "render-batch-result") {
      const renderResults: RenderSampleResult[] = (data.results ?? []).map(
        (r) => ({ channels: r.channels! }),
      );
      pending.resolve({ results: renderResults });
    } else {
      pending.reject(new Error(`unknown worker response: ${data.type}`));
    }
    this.releaseWorker(worker);
  }

  /** Post a job to a free worker and record queue/post timings on pending. */
  private postToWorker(
    worker: Worker,
    // deno-lint-ignore no-explicit-any
    request: any,
    transfer: Transferable[],
    pending: Pending,
  ): void {
    const t0 = performance.now();
    pending.queueMs = t0 - pending.enqueuedAt;
    worker.postMessage(request, transfer);
    pending.postMs = performance.now() - t0;
  }

  /**
   * Dequeue the oldest highest-priority job (mix before bake).
   * Linear scan is fine: queue depth is typically single-digit.
   */
  private dequeueNext(): QueuedJob | undefined {
    const q = this.queue;
    if (q.length === 0) return undefined;
    let best = 0;
    let bestPri = q[0].priority;
    for (let i = 1; i < q.length; i++) {
      if (q[i].priority < bestPri) {
        best = i;
        bestPri = q[i].priority;
        if (bestPri === 0) break; // cannot beat mix priority
      }
    }
    return q.splice(best, 1)[0];
  }

  private releaseWorker(worker: Worker): void {
    const next = this.dequeueNext();
    if (next) {
      next.worker = worker;
      this.postToWorker(worker, next.request, next.transfer, next.pending);
    } else {
      this.free.push(worker);
    }
  }

  // deno-lint-ignore no-explicit-any
  private enqueue(request: any, transfer: Transferable[]): Promise<AnyResult> {
    this.ensureStarted();
    const id = request.id as number;
    return new Promise<AnyResult>((resolve, reject) => {
      const pending: Pending = {
        resolve,
        reject,
        enqueuedAt: performance.now(),
      };
      this.pendingById.set(id, pending);
      const free = this.free.pop();
      if (free) {
        this.postToWorker(free, request, transfer, pending);
      } else {
        this.queue.push({
          request,
          transfer,
          pending,
          priority: jobPriority(request),
        });
      }
    });
  }

  /**
   * Collect ArrayBuffers that appear exactly once among mix entries so they
   * can be transferred. Buffers referenced 2+ times (in-tile shared slices)
   * must stay on the structured-clone path — transferring the first ref would
   * detach the rest in the same postMessage payload.
   */
  private static collectUniqueTransferables(
    entries: MixSourceEntry[],
  ): Transferable[] {
    // Float32Array.buffer is ArrayBufferLike (ArrayBuffer | SharedArrayBuffer).
    // Only plain ArrayBuffers are transferable; skip SharedArrayBuffer.
    const counts = new Map<ArrayBuffer, number>();
    const bump = (buf: ArrayBufferLike | undefined) => {
      if (!buf || buf.byteLength === 0) return;
      if (!(buf instanceof ArrayBuffer)) return;
      counts.set(buf, (counts.get(buf) ?? 0) + 1);
    };
    for (let i = 0; i < entries.length; i++) {
      const e = entries[i];
      bump(e.left.buffer);
      if (e.right) bump(e.right.buffer);
      if (e.gainCurve) bump(e.gainCurve.buffer);
    }
    const transfer: Transferable[] = [];
    for (const [buf, n] of counts) {
      if (n === 1) transfer.push(buf);
    }
    return transfer;
  }

  /**
   * Mix source PCM entries into a new destination of length destLen.
   *
   * When useTransferable is true, only ArrayBuffers that appear once in the
   * entry list are transferred (zero-copy). Shared in-tile slices (same
   * buffer on multiple entries) are structured-cloned so multi-ref payloads
   * stay valid.
   */
  async mix(
    entries: MixSourceEntry[],
    destLen: number,
    destChCount: 1 | 2,
    useTransferable = false,
  ): Promise<MixResult> {
    this.ensureStarted();
    // Give WASM (simd / atomics) a short window so the first tile after
    // pool start does not fall back to pure JS mix.
    if (destLen >= 2048 && this.wasmReadyCount === 0 && !this.wasmInitSettled) {
      await this.waitForWasmReady();
    }

    const id = this.nextId++;
    // deno-lint-ignore no-explicit-any
    const msgEntries: any[] = new Array(entries.length);

    for (let i = 0; i < entries.length; i++) {
      const e = entries[i];
      msgEntries[i] = {
        left: e.left,
        right: e.right,
        startSample: e.startSample,
        gain: e.gain,
        gainRight: e.gainRight,
        gainCurve: e.gainCurve,
      };
    }

    const transfer = useTransferable
      ? BakeWorkerPool.collectUniqueTransferables(entries)
      : [];

    const result = await this.enqueue(
      {
        type: "mix",
        id,
        destLen,
        destChCount,
        entries: msgEntries,
      },
      transfer,
    );
    return result as MixResult;
  }

  /**
   * Soft cap on tiles per single mixBatch postMessage. Matches
   * MAX_NOTES_PER_BATCH spirit: amortize postMessage without monopolising
   * one worker for too long.
   * 6 is a compromise: 4 under-amortizes postMessage; 8 can hold a worker
   * long enough to inflate awaitAvg when bake jobs also queue (priority
   * helps, but shorter batches still reduce tail latency).
   */
  static readonly MAX_TILES_PER_MIX_BATCH = 4;

  /**
   * Mix several tiles.
   *
   * When the pool has 2+ workers and there are 2+ jobs, fan out **one mix
   * per worker** so wasm-threads / wasm-threaded-simd actually use multiple
   * cores (each worker owns its own WASM instance with sc_mix_*). Packing
   * every tile into a single mixBatch message serialised them on one thread
   * and made the threads binary look identical to single-thread.
   *
   * Fallback: if only one worker is free / size===1, keep the original
   * single-postMessage mixBatch amortisation.
   *
   * Single-tile callers should keep using {@link mix}.
   */
  async mixBatch(
    jobs: MixBatchJob[],
    useTransferable = false,
  ): Promise<MixBatchResult> {
    if (jobs.length === 0) {
      return { results: [] };
    }
    if (jobs.length === 1) {
      const one = await this.mix(
        jobs[0].entries,
        jobs[0].destLen,
        jobs[0].destChCount,
        useTransferable,
      );
      return { results: [one], queueMs: one.queueMs, postMs: one.postMs };
    }

    this.ensureStarted();
    // Prefer SIMD/atomics mix on the first batch after startup.
    await this.waitForWasmReady();

    // Multi-worker fan-out: true parallelism for wasm-threads* bake path.
    // Heavy tiles go through mixParallel (which itself prefers time-split
    // for long dest / sparse entries, entry-split only for dense short
    // tiles). Light tiles stay on plain mix to avoid postMessage overhead.
    if (this.size > 1) {
      const parts = await Promise.all(
        jobs.map((job) => {
          const work = job.entries.length * job.destLen;
          if (
            job.entries.length >= 4 &&
            work >= BakeWorkerPool.MIN_WORK_FOR_PARALLEL
          ) {
            return this.mixParallel(
              job.entries,
              job.destLen,
              job.destChCount,
              false,
            );
          }
          return this.mix(
            job.entries,
            job.destLen,
            job.destChCount,
            // Never transfer when fanning out: the same source buffer can
            // appear in several tiles (dry-simple reuse). Transfer would
            // detach it after the first job.
            false,
          );
        }),
      );
      let queueMs = 0;
      let postMs = 0;
      for (let i = 0; i < parts.length; i++) {
        queueMs += parts[i].queueMs ?? 0;
        postMs += parts[i].postMs ?? 0;
      }
      return { results: parts, queueMs, postMs };
    }

    // Single-worker path: one mixBatch message amortises postMessage cost.
    const id = this.nextId++;
    // deno-lint-ignore no-explicit-any
    const msgJobs: any[] = new Array(jobs.length);
    const allEntries: MixSourceEntry[] = [];

    for (let j = 0; j < jobs.length; j++) {
      const job = jobs[j];
      const entries = job.entries;
      // deno-lint-ignore no-explicit-any
      const msgEntries: any[] = new Array(entries.length);
      for (let i = 0; i < entries.length; i++) {
        const e = entries[i];
        msgEntries[i] = {
          left: e.left,
          right: e.right,
          startSample: e.startSample,
          gain: e.gain,
          gainRight: e.gainRight,
          gainCurve: e.gainCurve,
        };
        allEntries.push(e);
      }
      msgJobs[j] = {
        destLen: job.destLen,
        destChCount: job.destChCount,
        entries: msgEntries,
      };
    }

    const transfer = useTransferable
      ? BakeWorkerPool.collectUniqueTransferables(allEntries)
      : [];

    const result = await this.enqueue(
      {
        type: "mixBatch",
        id,
        jobs: msgJobs,
      },
      transfer,
    );
    return result as MixBatchResult;
  }

  /**
   * Split work across pool workers, mix partial results, then sum on main.
   *
   * Strategy (in order, based on benches 2026-11):
   * 1. Too little work → single {@link mix}.
   * 2. Prefer {@link mixTimeSplit} whenever dest is long or entries are
   *    not abundant. Time-split has near-zero combine cost (placement
   *    only) and scales more reliably than entry-split.
   * 3. Entry-split only when entries are dense AND dest is short enough
   *    that combining full-size partials stays cheap.
   *
   * Each partial mix uses the per-worker WASM core (SIMD when the bundle is
   * wasm-simd / wasm-threaded-simd). Parallelism = JS worker pool.
   * When SharedArrayBuffer is available, mixTimeSplit writes a single shared
   * dest in-place (true multi-worker sc_mix without large result transfer).
   * Without SAB, same multi-instance model as before (private partials +
   * combine / placement).
   *
   * Performance: dest SAB removes combine/result transfer, but source entries
   * are still cloned per slice. On current chunk tiles that cost dominates, so
   * Player.mixParallelMaxParts defaults to 1. Prefer fixing source sharing
   * before relying on parts > 1 for throughput.
   */
  async mixParallel(
    entries: MixSourceEntry[],
    destLen: number,
    destChCount: 1 | 2,
    useTransferable = false,
  ): Promise<MixResult> {
    if (entries.length === 0) {
      return {
        left: new Float32Array(destLen),
        right: destChCount > 1 ? new Float32Array(destLen) : undefined,
        parts: 0,
      };
    }

    this.ensureStarted();
    await this.waitForWasmReady();

    const work = entries.length * destLen;
    const poolWorkers = this.effectiveMaxParts();

    // Not worth parallelising at all (includes maxParallelParts === 1).
    if (
      poolWorkers <= 1 ||
      entries.length < BakeWorkerPool.MIN_ENTRIES_FOR_WORKER ||
      work < BakeWorkerPool.MIN_WORK_FOR_PARALLEL
    ) {
      const one = await this.mix(
        entries,
        destLen,
        destChCount,
        useTransferable,
      );
      one.parts = 1;
      return one;
    }

    // --- Decide time-split vs entry-split ---------------------------------
    // Time-split wins in almost all measured cases because combine is O(1)
    // placement (or zero with SAB) instead of O(destLen * parts) additive
    // merge. Entry-split only remains useful for dense, short-dest tiles.
    // With SAB, prefer time-split even earlier — no result transfer / combine.
    const sab = BakeWorkerPool.canUseSharedDest();
    const preferTimeSplit = destLen >= BakeWorkerPool.MIN_DEST_FOR_TIME_SPLIT &&
      (sab ||
        destLen >= BakeWorkerPool.PREFER_TIME_SPLIT_DEST ||
        entries.length <
          poolWorkers * BakeWorkerPool.MIN_ENTRIES_PER_WORKER_FOR_ENTRY_SPLIT);

    if (preferTimeSplit) {
      const slices = Math.min(
        poolWorkers,
        Math.max(
          1,
          Math.ceil(destLen / BakeWorkerPool.TIME_SPLIT_SLICE_SAMPLES),
        ),
      );
      return this.mixTimeSplit(entries, destLen, destChCount, slices);
    }

    // Entry-split path: only reached for dense + short-dest tiles.
    const workers = Math.min(
      poolWorkers,
      Math.max(1, Math.ceil(entries.length / 2)),
    );
    if (workers <= 1) {
      const one = await this.mix(
        entries,
        destLen,
        destChCount,
        useTransferable,
      );
      one.parts = 1;
      return one;
    }

    const chunkSize = Math.ceil(entries.length / workers);
    const tasks: Promise<MixResult>[] = [];
    for (let w = 0; w < workers; w++) {
      const start = w * chunkSize;
      if (start >= entries.length) break;
      const slice = entries.slice(start, start + chunkSize);
      // Never transfer when fanning out: same buffer can appear in several
      // entry groups after a naive slice; safer and matches mixBatch policy.
      tasks.push(this.mix(slice, destLen, destChCount, false));
    }

    const partials = await Promise.all(tasks);
    return BakeWorkerPool.combineMixPartials(partials, destLen, destChCount);
  }

  /**
   * Split destination along the time axis. Each worker mixes only the
   * entries that overlap its [offset, offset+len) window, with startSample
   * rewritten relative to the slice.
   *
   * When SharedArrayBuffer is available (cross-origin isolated), workers
   * write *directly* into one shared dest — no large result transfer and
   * no combine copy. Otherwise falls back to private partials + placement.
   */
  async mixTimeSplit(
    entries: MixSourceEntry[],
    destLen: number,
    destChCount: 1 | 2,
    slices = 0,
  ): Promise<MixResult> {
    const n = slices > 0 ? slices : Math.min(
      this.size,
      Math.max(
        1,
        Math.ceil(destLen / BakeWorkerPool.TIME_SPLIT_SLICE_SAMPLES),
      ),
    );
    if (n <= 1 || destLen < BakeWorkerPool.MIN_DEST_FOR_TIME_SPLIT) {
      const one = await this.mix(entries, destLen, destChCount, false);
      one.parts = 1;
      one.timeSplit = false;
      return one;
    }

    this.ensureStarted();
    await this.waitForWasmReady();

    if (BakeWorkerPool.canUseSharedDest()) {
      return this.mixTimeSplitShared(entries, destLen, destChCount, n);
    }
    return this.mixTimeSplitCopy(entries, destLen, destChCount, n);
  }

  /**
   * SAB path: one shared dest, each worker mixes its non-overlapping slice
   * in-place. No large result transfer; combineMs = 0.
   *
   * Callers must copy result channels with getChannelData().set (or equivalent).
   * AudioBuffer.copyToChannel rejects SharedArrayBuffer-backed views in Chromium
   * and used to force main-thread fallback (sharedTiles ≫ workerTiles).
   */
  private async mixTimeSplitShared(
    entries: MixSourceEntry[],
    destLen: number,
    destChCount: 1 | 2,
    n: number,
  ): Promise<MixResult> {
    const sabL = new SharedArrayBuffer(destLen * 4);
    const left = new Float32Array(sabL);
    // Explicit zero (SAB contents are zeroed by the platform, but keep
    // the contract obvious and safe under older engines).
    left.fill(0);
    let right: Float32Array | null = null;
    if (destChCount > 1) {
      const sabR = new SharedArrayBuffer(destLen * 4);
      right = new Float32Array(sabR);
      right.fill(0);
    }

    const sliceLen = Math.ceil(destLen / n);
    const tasks: Promise<MixResult>[] = [];
    let queueMs = 0;
    let postMs = 0;

    for (let s = 0; s < n; s++) {
      const offset = s * sliceLen;
      const len = Math.min(sliceLen, destLen - offset);
      if (len <= 0) break;

      const local = BakeWorkerPool.buildTimeSliceEntries(
        entries,
        offset,
        len,
      );
      if (local.length === 0) {
        tasks.push(Promise.resolve({
          left: new Float32Array(0),
          workerMs: 0,
          shared: true,
        }));
        continue;
      }

      const destLeftView = left.subarray(offset, offset + len);
      const destRightView = right
        ? right.subarray(offset, offset + len)
        : undefined;

      const id = this.nextId++;
      // deno-lint-ignore no-explicit-any
      const msgEntries: any[] = new Array(local.length);
      for (let i = 0; i < local.length; i++) {
        const e = local[i];
        msgEntries[i] = {
          left: e.left,
          right: e.right,
          startSample: e.startSample,
          gain: e.gain,
          gainRight: e.gainRight,
          gainCurve: e.gainCurve,
        };
      }

      tasks.push(
        this.enqueue(
          {
            type: "mixIntoShared",
            id,
            destLen: len,
            destChCount,
            destLeft: destLeftView,
            destRight: destRightView,
            entries: msgEntries,
          },
          [], // SAB views are shared via structured clone; never transfer
        ).then((r) => r as MixResult),
      );
    }

    const parts = await Promise.all(tasks);
    let workerMs = 0;
    for (let p = 0; p < parts.length; p++) {
      if (typeof parts[p].workerMs === "number") workerMs += parts[p].workerMs!;
      if (typeof parts[p].queueMs === "number") queueMs += parts[p].queueMs!;
      if (typeof parts[p].postMs === "number") postMs += parts[p].postMs!;
    }

    return {
      left,
      right: right ?? undefined,
      workerMs,
      queueMs: queueMs || undefined,
      postMs: postMs || undefined,
      combineMs: 0,
      parts: parts.length,
      timeSplit: true,
      shared: true,
    };
  }

  /**
   * Non-SAB time-split: private partials + placement into a new dest
   * (original path; combine is O(dest) copy, not additive).
   */
  private async mixTimeSplitCopy(
    entries: MixSourceEntry[],
    destLen: number,
    destChCount: 1 | 2,
    n: number,
  ): Promise<MixResult> {
    const sliceLen = Math.ceil(destLen / n);
    const tasks: Promise<{ offset: number; result: MixResult }>[] = [];

    for (let s = 0; s < n; s++) {
      const offset = s * sliceLen;
      const len = Math.min(sliceLen, destLen - offset);
      if (len <= 0) break;

      const local = BakeWorkerPool.buildTimeSliceEntries(
        entries,
        offset,
        len,
      );

      if (local.length === 0) {
        tasks.push(Promise.resolve({
          offset,
          result: {
            left: new Float32Array(len),
            right: destChCount > 1 ? new Float32Array(len) : undefined,
            workerMs: 0,
            parts: 1,
          },
        }));
        continue;
      }

      tasks.push(
        this.mix(local, len, destChCount, false).then((result) => ({
          offset,
          result,
        })),
      );
    }

    const parts = await Promise.all(tasks);
    const left = new Float32Array(destLen);
    const right = destChCount > 1 ? new Float32Array(destLen) : null;
    let workerMs = 0;
    const t0 = performance.now();

    for (let p = 0; p < parts.length; p++) {
      const { offset, result } = parts[p];
      if (typeof result.workerMs === "number") workerMs += result.workerMs;
      left.set(result.left, offset);
      if (right && result.right) right.set(result.right, offset);
    }

    const combineMs = performance.now() - t0;
    return {
      left,
      right: right ?? undefined,
      workerMs,
      combineMs,
      parts: parts.length,
      timeSplit: true,
      shared: false,
    };
  }

  /** Build local MixSourceEntry[] overlapping [offset, offset+len). */
  private static buildTimeSliceEntries(
    entries: MixSourceEntry[],
    offset: number,
    len: number,
  ): MixSourceEntry[] {
    const local: MixSourceEntry[] = [];
    for (let ei = 0; ei < entries.length; ei++) {
      const e = entries[ei];
      const srcLen = e.left.length;
      const absStart = e.startSample | 0;
      const absEnd = absStart + srcLen;
      if (absEnd <= offset || absStart >= offset + len) continue;

      const dst0 = Math.max(absStart, offset);
      const dst1 = Math.min(absEnd, offset + len);
      const src0 = dst0 - absStart;
      const copyLen = dst1 - dst0;
      if (copyLen <= 0) continue;

      const left = e.left.subarray(src0, src0 + copyLen);
      const right = e.right
        ? e.right.subarray(src0, src0 + copyLen)
        : undefined;
      let gainCurve: Float32Array | undefined;
      if (e.gainCurve) {
        gainCurve = e.gainCurve.subarray(src0, src0 + copyLen);
      }
      local.push({
        left,
        right,
        startSample: dst0 - offset,
        gain: e.gain,
        gainRight: e.gainRight,
        gainCurve,
      });
    }
    return local;
  }

  /**
   * Sum partial full-dest mixes from entry-split parallel jobs.
   */
  private static combineMixPartials(
    partials: MixResult[],
    destLen: number,
    destChCount: 1 | 2,
  ): MixResult {
    const left = new Float32Array(destLen);
    const right = destChCount > 1 ? new Float32Array(destLen) : null;
    let workerMs = 0;
    let queueMs = 0;
    let postMs = 0;
    const t0 = performance.now();

    for (let p = 0; p < partials.length; p++) {
      const pl = partials[p].left;
      const pr = partials[p].right;
      if (typeof partials[p].workerMs === "number") {
        workerMs += partials[p].workerMs!;
      }
      if (typeof partials[p].queueMs === "number") {
        queueMs += partials[p].queueMs!;
      }
      if (typeof partials[p].postMs === "number") {
        postMs += partials[p].postMs!;
      }
      let i = 0;
      const n = destLen;
      const n4 = n - 3;
      for (; i < n4; i += 4) {
        left[i] += pl[i];
        left[i + 1] += pl[i + 1];
        left[i + 2] += pl[i + 2];
        left[i + 3] += pl[i + 3];
      }
      for (; i < n; i++) left[i] += pl[i];
      if (right && pr) {
        i = 0;
        for (; i < n4; i += 4) {
          right[i] += pr[i];
          right[i + 1] += pr[i + 1];
          right[i + 2] += pr[i + 2];
          right[i + 3] += pr[i + 3];
        }
        for (; i < n; i++) right[i] += pr[i];
      }
    }

    const combineMs = performance.now() - t0;
    return {
      left,
      right: right ?? undefined,
      workerMs,
      queueMs: queueMs || undefined,
      postMs: postMs || undefined,
      combineMs,
      parts: partials.length,
      timeSplit: false,
    };
  }

  /**
   * Render one simple note body (resample + loop + optional filter + gains)
   * on a worker thread. Returns destChCount Float32Arrays of length destLen.
   */
  async renderSample(
    params: RenderSampleParams,
    useTransferable = false,
  ): Promise<RenderSampleResult> {
    const id = this.nextId++;
    const transfer: Transferable[] = [];

    // Always clone source/curves when not transferring so the main thread
    // keeps usable AudioBuffer channel views.
    const srcChannels = params.srcChannels.map((ch) => {
      if (useTransferable) {
        if (ch.buffer.byteLength > 0) transfer.push(ch.buffer);
        return ch;
      }
      return ch.slice();
    });
    const gains = useTransferable ? params.gains : params.gains.slice();
    if (useTransferable && params.gains.buffer.byteLength > 0) {
      transfer.push(params.gains.buffer);
    }
    let filterFreqs: Float32Array | null = params.filterFreqs;
    if (filterFreqs) {
      if (useTransferable) {
        if (filterFreqs.buffer.byteLength > 0) {
          transfer.push(filterFreqs.buffer);
        }
      } else {
        filterFreqs = filterFreqs.slice();
      }
    }
    // Rate curves must never ride a shared/detached buffer into the worker.
    // A zero-length (already-transferred) view arrives with length 0 →
    // useRateCurve false → onset-bent notes play at the stripped base rate
    // (wrong pitch in chunk/worker path). Always own a fresh copy first.
    let rateMultipliers: Float32Array | null = params.rateMultipliers ?? null;
    if (rateMultipliers) {
      if (rateMultipliers.buffer.byteLength === 0) {
        rateMultipliers = null;
      } else {
        rateMultipliers = rateMultipliers.slice();
        if (useTransferable && rateMultipliers.buffer.byteLength > 0) {
          transfer.push(rateMultipliers.buffer);
        }
      }
    }

    const result = await this.enqueue(
      {
        type: "renderSample",
        id,
        srcChannels,
        srcRate: params.srcRate,
        destRate: params.destRate,
        destLen: params.destLen,
        destChCount: params.destChCount,
        playbackRate: params.playbackRate,
        isLoop: params.isLoop,
        loopStartSrc: params.loopStartSrc,
        loopEndSrc: params.loopEndSrc,
        startOffsetSrc: params.startOffsetSrc,
        gains,
        filterFreqs,
        filterQ: params.filterQ,
        rateMultipliers,
      },
      transfer,
    );
    return result as RenderSampleResult;
  }

  /**
   * Soft cap on notes per single batch postMessage. Same spirit as mix's
   * ~4 entries/worker split: large batches serialize on one worker and miss
   * the realtime deadline. Parallel split uses this as the target chunk size.
   */
  static readonly MAX_NOTES_PER_BATCH = 8;

  /**
   * Batch-render many simple-note bodies in a single postMessage.
   * Prefer {@link renderSamplesBatchParallel} for tile-sized miss lists so
   * work fans out across the pool (same pattern as mixParallel).
   * Returns results in the same order as paramsList.
   */
  async renderSamplesBatch(
    paramsList: RenderSampleParams[],
    useTransferable = false,
  ): Promise<RenderSamplesBatchResult> {
    if (paramsList.length === 0) {
      return { results: [] };
    }
    if (paramsList.length === 1) {
      const one = await this.renderSample(paramsList[0], useTransferable);
      return { results: [one] };
    }

    const id = this.nextId++;
    const transfer: Transferable[] = [];
    // deno-lint-ignore no-explicit-any
    const items: any[] = new Array(paramsList.length);

    for (let n = 0; n < paramsList.length; n++) {
      const params = paramsList[n];
      const srcChannels = params.srcChannels.map((ch) => {
        if (useTransferable) {
          if (ch.buffer.byteLength > 0) transfer.push(ch.buffer);
          return ch;
        }
        return ch.slice();
      });
      const gains = useTransferable ? params.gains : params.gains.slice();
      if (useTransferable && params.gains.buffer.byteLength > 0) {
        transfer.push(params.gains.buffer);
      }
      let filterFreqs: Float32Array | null = params.filterFreqs;
      if (filterFreqs) {
        if (useTransferable) {
          if (filterFreqs.buffer.byteLength > 0) {
            transfer.push(filterFreqs.buffer);
          }
        } else {
          filterFreqs = filterFreqs.slice();
        }
      }
      // Same ownership rule as renderSample: never post a detached or
      // shared rate curve. Chunk tiles batch many almost-simple bend notes.
      let rateMultipliers: Float32Array | null = params.rateMultipliers ?? null;
      if (rateMultipliers) {
        if (rateMultipliers.buffer.byteLength === 0) {
          rateMultipliers = null;
        } else {
          rateMultipliers = rateMultipliers.slice();
          if (useTransferable && rateMultipliers.buffer.byteLength > 0) {
            transfer.push(rateMultipliers.buffer);
          }
        }
      }
      items[n] = {
        srcChannels,
        srcRate: params.srcRate,
        destRate: params.destRate,
        destLen: params.destLen,
        destChCount: params.destChCount,
        playbackRate: params.playbackRate,
        isLoop: params.isLoop,
        loopStartSrc: params.loopStartSrc,
        loopEndSrc: params.loopEndSrc,
        startOffsetSrc: params.startOffsetSrc,
        gains,
        filterFreqs,
        filterQ: params.filterQ,
        rateMultipliers,
      };
    }

    const result = await this.enqueue(
      {
        type: "renderSamplesBatch",
        id,
        items,
      },
      transfer,
    );
    return result as RenderSamplesBatchResult;
  }

  /**
   * Split a large note list across pool workers (like mixParallel).
   * Target chunk size = MAX_NOTES_PER_BATCH so no single worker holds a
   * huge serial job that misses the chunk bake deadline.
   */
  async renderSamplesBatchParallel(
    paramsList: RenderSampleParams[],
    useTransferable = false,
  ): Promise<RenderSamplesBatchResult> {
    if (paramsList.length === 0) {
      return { results: [] };
    }
    const maxPer = BakeWorkerPool.MAX_NOTES_PER_BATCH;
    const workers = Math.min(
      this.size,
      Math.max(1, Math.ceil(paramsList.length / maxPer)),
    );
    if (workers <= 1 || paramsList.length <= maxPer) {
      return this.renderSamplesBatch(paramsList, useTransferable);
    }

    const chunkSize = Math.ceil(paramsList.length / workers);
    const tasks: Promise<RenderSamplesBatchResult>[] = [];
    for (let w = 0; w < workers; w++) {
      const start = w * chunkSize;
      if (start >= paramsList.length) break;
      const slice = paramsList.slice(start, start + chunkSize);
      // Each note already holds its own sliced PCM/curves, so transferable
      // is safe on every parallel sub-batch.
      tasks.push(this.renderSamplesBatch(slice, useTransferable));
    }

    const parts = await Promise.all(tasks);
    const results: RenderSampleResult[] = [];
    for (let p = 0; p < parts.length; p++) {
      const pr = parts[p].results;
      for (let i = 0; i < pr.length; i++) {
        results.push(pr[i]);
      }
    }
    return { results };
  }

  /** Terminate all workers and revoke the blob URL. */
  dispose(): void {
    for (const w of this.workers) {
      w.terminate();
    }
    this.workers = [];
    this.free = [];
    this.queue = [];
    this.pendingById.clear();
    this.wasmReadyCount = 0;
    this.wasmFailedCount = 0;
    this.wasmInitSettled = false;
    this.wasmReadyWaiters = [];
    if (this.workerUrl) {
      URL.revokeObjectURL(this.workerUrl);
      this.workerUrl = null;
    }
    this.started = false;
  }
}

/** Shared lazy singleton used by Player instances. */
let sharedPool: BakeWorkerPool | null = null;

export function getSharedBakeWorkerPool(size = 0): BakeWorkerPool {
  if (!sharedPool) {
    sharedPool = new BakeWorkerPool(size);
  }
  return sharedPool;
}

export function disposeSharedBakeWorkerPool(): void {
  if (sharedPool) {
    sharedPool.dispose();
    sharedPool = null;
  }
}
