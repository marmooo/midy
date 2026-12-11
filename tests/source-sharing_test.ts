// Source PCM sharing (item 2) — worker registry + pool registry.
// Run: deno test -A tests/source-sharing_test.ts
import { assertEquals } from "@std/assert";
import { BAKE_WORKER_SOURCE, BakeWorkerPool } from "../src/bake-worker-pool.ts";

function f32(vals: number[]): Float32Array {
  return new Float32Array(vals);
}

// Run the worker script in a mock `self` (no WASM init → JS mix path).
function makeWorkerContext() {
  const posted: unknown[] = [];
  const ctx = {
    performance: { now: () => Date.now() },
    postMessage: (msg: unknown) => posted.push(msg),
  } as unknown as Record<string, unknown>;
  ctx.self = ctx;
  ctx.atob = (s: string) =>
    // deno-lint-ignore no-explicit-any
    (globalThis as any).atob
      ? (globalThis as unknown as { atob: (s: string) => string }).atob(s)
      : "";
  const fn = new Function(
    "self",
    "performance",
    "atob",
    BAKE_WORKER_SOURCE + "\n;return { onmessage: self.onmessage };",
  );
  const ret = fn(ctx, ctx.performance, ctx.atob) as {
    onmessage: (ev: { data: unknown }) => void;
  };
  return { posted, onmessage: ret.onmessage };
}

Deno.test("worker: reference mix equals inline mix", () => {
  const { posted, onmessage } = makeWorkerContext();
  const left = f32([1, 2, 3, 4, 5, 6, 7, 8]);
  const right = f32([8, 7, 6, 5, 4, 3, 2, 1]);
  onmessage({
    data: {
      type: "mix",
      id: 1,
      destLen: 8,
      destChCount: 2,
      entries: [{ left, right, startSample: 0, gain: 1 }],
    },
  });
  // deno-lint-ignore no-explicit-any
  const base = posted[posted.length - 1] as any;
  assertEquals([...(base.left as Float32Array)], [1, 2, 3, 4, 5, 6, 7, 8]);

  // Register id=7, then mix by reference only.
  onmessage({
    data: {
      type: "mix",
      id: 2,
      destLen: 8,
      destChCount: 2,
      entries: [{
        srcId: 7,
        left,
        right,
        srcOffset: 0,
        srcLen: 8,
        startSample: 0,
        gain: 1,
      }],
    },
  });
  onmessage({
    data: {
      type: "mix",
      id: 3,
      destLen: 8,
      destChCount: 2,
      entries: [{ srcId: 7, srcOffset: 0, srcLen: 8, startSample: 0, gain: 1 }],
    },
  });
  // deno-lint-ignore no-explicit-any
  const ref = posted[posted.length - 1] as any;
  assertEquals([...(ref.left as Float32Array)], [1, 2, 3, 4, 5, 6, 7, 8]);

  // Time-slice offset.
  onmessage({
    data: {
      type: "mix",
      id: 4,
      destLen: 4,
      destChCount: 2,
      entries: [{ srcId: 7, srcOffset: 4, srcLen: 4, startSample: 0, gain: 1 }],
    },
  });
  // deno-lint-ignore no-explicit-any
  const slice = posted[posted.length - 1] as any;
  assertEquals([...(slice.left as Float32Array)], [5, 6, 7, 8]);

  // Unknown id → error (caller falls back to main-thread mix).
  onmessage({
    data: {
      type: "mix",
      id: 5,
      destLen: 8,
      destChCount: 2,
      entries: [{
        srcId: 999,
        srcOffset: 0,
        srcLen: 8,
        startSample: 0,
        gain: 1,
      }],
    },
  });
  // deno-lint-ignore no-explicit-any
  const err = posted[posted.length - 1] as any;
  assertEquals(err.type, "error");
  assertEquals(/unknown mix source id 999/.test(err.message), true);

  // releaseSources → reference fails again.
  onmessage({ data: { type: "releaseSources", ids: [7] } });
  onmessage({
    data: {
      type: "mix",
      id: 6,
      destLen: 8,
      destChCount: 2,
      entries: [{ srcId: 7, srcOffset: 0, srcLen: 8, startSample: 0, gain: 1 }],
    },
  });
  // deno-lint-ignore no-explicit-any
  const err2 = posted[posted.length - 1] as any;
  assertEquals(err2.type, "error");
});

Deno.test("pool: registry assigns stable ids, per-worker has-set", () => {
  const pool = new BakeWorkerPool(2) as unknown as {
    useSharedSourceMix: boolean;
    resolveEntriesForWorker: (
      entries: {
        left: Float32Array;
        right?: Float32Array;
        srcOffset?: number;
        srcLen?: number;
        startSample: number;
        gain: number;
      }[],
      workerIdx: number,
    ) => {
      srcId?: number;
      left?: Float32Array;
      srcOffset?: number;
      srcLen?: number;
    }[];
    dispose: () => void;
  };
  pool.useSharedSourceMix = true;
  const bufA = new Float32Array([1, 2, 3, 4]);
  const bufB = new Float32Array([9, 9, 9, 9]);
  const w0a = pool.resolveEntriesForWorker([
    { left: bufA, startSample: 0, gain: 1 },
    { left: bufB, startSample: 0, gain: 1 },
  ], 0);
  assertEquals(w0a[0].srcId != null, true);
  assertEquals(w0a[1].srcId != null, true);
  assertEquals(w0a[0].srcId !== w0a[1].srcId, true);
  const idA = w0a[0].srcId;
  // Second sight on worker 0: reference only.
  const w0b = pool.resolveEntriesForWorker([
    { left: bufA, srcOffset: 2, srcLen: 2, startSample: 4, gain: 0.5 },
  ], 0);
  assertEquals(w0b[0].srcId, idA);
  assertEquals(w0b[0].left, undefined);
  assertEquals(w0b[0].srcOffset, 2);
  assertEquals(w0b[0].srcLen, 2);
  // Worker 1 first sight: includes PCM again.
  const w1a = pool.resolveEntriesForWorker(
    [{ left: bufA, startSample: 0, gain: 1 }],
    1,
  );
  assertEquals(w1a[0].srcId, idA);
  assertEquals(w1a[0].left != null, true);
  // Registry off: always inline.
  pool.useSharedSourceMix = false;
  const w0e = pool.resolveEntriesForWorker(
    [{ left: bufA, startSample: 0, gain: 1 }],
    0,
  );
  assertEquals(w0e[0].srcId, undefined);
  assertEquals(w0e[0].left != null, true);
  pool.dispose();
});

Deno.test("pool: parallel cap is separate for SAB and non-SAB dest", () => {
  const pool = new BakeWorkerPool(4) as unknown as {
    maxParallelParts: number;
    maxParallelPartsNoSharedDest: number;
    effectiveMaxParts: () => number;
    dispose: () => void;
  };
  pool.maxParallelParts = 2;
  pool.maxParallelPartsNoSharedDest = 1;
  const prevPrefer = BakeWorkerPool.preferSharedDest;
  try {
    BakeWorkerPool.preferSharedDest = false;
    assertEquals(pool.effectiveMaxParts(), 1);
    pool.maxParallelPartsNoSharedDest = 3;
    assertEquals(pool.effectiveMaxParts(), 3);
    BakeWorkerPool.preferSharedDest = true;
    // Deno/Bun expose SAB; if a future runtime does not, this expectation
    // should follow canUseSharedDest() rather than assume SAB.
    assertEquals(
      pool.effectiveMaxParts(),
      BakeWorkerPool.canUseSharedDest() ? 2 : 3,
    );
  } finally {
    BakeWorkerPool.preferSharedDest = prevPrefer;
    pool.dispose();
  }
});
