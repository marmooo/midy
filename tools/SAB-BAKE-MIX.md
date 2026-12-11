# SharedArrayBuffer (SAB) bake mix path

## What changed

`BakeWorkerPool.mixTimeSplit` now has two backends:

1. **SAB (preferred)** when `SharedArrayBuffer` is usable
   - One `SharedArrayBuffer` dest (L/R) allocated on the main thread.
   - Each worker receives a `Float32Array` view of its non-overlapping time
     slice.
   - Message type: `mixIntoShared`. Worker runs `wasmMix` (or JS
     `mixEntriesInto`) and writes **in place**.
   - Worker replies with `{ type: "mix-shared-result", id, workerMs }` only —
     **no large PCM transfer**.
   - `combineMs = 0`, `shared: true` on the result. Residual “large result
     transfer” disappears.
   - Main must copy results with `AudioBuffer.getChannelData().set` (not
     `copyToChannel`). Chromium rejects SAB-backed views in `copyToChannel` and
     used to fall back to main-thread mix.

2. **Copy path (fallback)** when SAB is unavailable
   - Same as before: private partial buffers + `left.set(partial, offset)`.

Entry-split is unchanged (private partials + additive combine). Concurrent `f32`
add on the same samples is not atomic, so SAB is only used for time-split.

`Player.useSharedDestMix` (default `true`) maps to
`BakeWorkerPool.preferSharedDest` for A/B benches.

## Release status

Chunk mode / op1a, `wasm-threaded-simd`, SAB copyBack fixed (`fallbackTiles=0`):

| `mixParallelMaxParts` | Result                                                                            |
| --------------------- | --------------------------------------------------------------------------------- |
| 1                     | Best bakeAvg / workerMixMs / preroll in 2026-11, before source sharing.           |
| 2                     | SAB path healthy, but **slower** than parts=1 before source sharing.              |
| 4                     | Same: correct parallel SAB, still **regressed** vs parts=1 before source sharing. |

**Why parallel lost (2026-11):** each time slice still structured-cloned
overlapping source PCM into every worker. Dest SAB removes combine/result
transfer only; source fan-out dominated on current tiles (dest often ~150k
samples).

**Item 2 (2026-12) removes that blocker:** worker-resident source PCM. The pool
registers each source buffer once per worker (by numeric id) and later tiles
send only id + offset/len + gain (`useSharedSourceMix`, default true). Per-tile
source clone is gone; time slices reference the same registered buffer with
adjusted (srcOffset, srcLen), so the source cost that dominated is now
amortised.

**Tasogare bench (2026-12-11, wasm-threaded-simd):** sharing off/parts=1 bakeAvg
49.0, bakeMax 300.3, workerMixMs 68, liveCold 211; sharing on/parts=1 39.2 /
236.3 / 33 / 205, liveColdMiss 375; parts=2 32.3 / 224.2 / 31 / 179,
liveColdMiss 315; parts=4 31.9 / 222.9 / 41 / 181, liveColdMiss 318. Parts=2 and
4 were effectively tied, so `mixParallelMaxParts` defaults to the more
conservative **2** (less per-worker source registration and CPU contention).

**Non-SAB bench (same song):** parts=1 bakeAvg 44.2, bakeMax 255.5, workerMixMs
37, liveCold 210, liveColdMiss 383; parts=2 34.2 / 251.3 / 31 / 179 / 315;
parts=4 44.9 / 280.4 / 59 / 212 / 387. So `mixParallelMaxPartsNoSharedDest` also
defaults to **2**, but stays a separate cap because parts=4 regressed without
SAB. Keep `useSharedDestMix=true`.

Debug summary line:
`[midy] chunk-mix-parallel | … sharedTiles=… fallbackTiles=… partsAvg=…`.

## Why the previous SAB attempt did not help

Typical failure modes:

- Still returning / transferring full partial `Float32Array`s, then combining on
  main → transfer + combine dominated.
- Entry-split into a shared buffer without partitioning → races / wrong audio,
  or locks that killed throughput.
- SAB constructor / sharing blocked because the page was not cross-origin
  isolated.
- `mixParallelMaxParts` left at `1` → no parallel work regardless of SAB.
- `copyToChannel(SAB view)` threw → main fallback (`sharedTiles ≫ workerTiles`).

The SAB path shares the **dest** and partitions on the **time axis**; item 2
additionally keeps source PCM resident in each worker.

## Enabling SAB in the browser

Serve the app with:

```
Cross-Origin-Opener-Policy: same-origin
Cross-Origin-Embedder-Policy: require-corp
```

(or `credentialless` for COEP where supported). Then:

```js
console.log(crossOriginIsolated); // must be true
console.log(typeof SharedArrayBuffer); // "function"
```

Subresources need CORP/CORS as required by COEP. Static demos can use a tiny
middleware or `npx serve` with custom headers.

Deno exposes `SharedArrayBuffer` without COOP/COEP; the same code path is used
automatically.

## How to experiment with parallel

```js
player.mixParallelMaxParts = 2; // SAB default; 4 is more aggressive
player.mixParallelMaxPartsNoSharedDest = 2; // non-SAB default
player.workerPoolSize = 4; // before first mix
player.useSharedDestMix = true;
// After a run (debug=true):
// [midy] chunk-mix-parallel | sharedTiles=… partsAvg=… combineSum=0 fallbackTiles=0
```

With source sharing on, parts=2/4 beat both sharing-off/parts=1 and
sharing-on/parts=1 on tasogare. Re-check on other songs/workloads before raising
the default beyond 2.

## Files

- `src/bake-worker-pool.ts` — SAB mix path + `preferSharedDest`
- `src/player.ts` — `useSharedDestMix`, `mixParallelMaxParts`, copyBack, debug
  aggregates
