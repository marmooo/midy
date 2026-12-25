# tools

---

# bench-main-load — realtime main-thread load batch runner

Runs midy in **realtime playback** under headless Chromium and saves the full
browser console output to files.

Uses `player.start()` instead of offline `render()`, so the same code paths as a
local browser run are exercised (`preferWorkerMixDuringLive`,
`updateChunkPipeline`, etc.).

## Requirements

- Deno
- Chromium (downloaded by Puppeteer, or specify with `--executable-path`)
- Built `dist/midy.js` (must be visible from the repo root)

```bash
# Example: use a build that includes preferWorker* flags
cp /path/to/midy.js dist/midy.js
```

## Usage

### Single song × inline settings

```bash
deno run -A tools/bench-main-load.ts \
  --midi ./songs/foo.mid \
  --sf3 ./tools/GeneralUser_GS_v1.472.sf3 \
  --set cacheMode=chunk \
  --set debug=true \
  --set useWorkerTypedArrayMix=true \
  --set workerMixMinEntries=1 \
  --set preferWorkerMixDuringLive=false \
  --set preferWorkerBakeDuringLive=false \
  --out-dir ./bench-logs
```

### Main-thread minimisation (games / shared main)

```bash
deno run -A tools/bench-main-load.ts \
  --midi ./tools/bar.mid \
  --sf3 ./tools/GeneralUser_GS_v1.472.sf3 \
  --set cacheMode=chunk \
  --set prerollSec=20 \
  --set debug=true \
  --set useWorkerTypedArrayMix=true \
  --set workerMixMinEntries=1 \
  --set preferWorkerMixDuringLive=true \
  --set preferWorkerBakeDuringLive=true \
  --max-play-sec 200 \
  --out-dir ./bench-logs
```

### Multiple configs × multiple songs

```bash
deno run -A tools/bench-main-load.ts \
  --midi-dir ./songs \
  --sf3 ./tools/GeneralUser_GS_v1.472.sf3 \
  --configs ./tools/bench-configs.example.json \
  --out-dir ./bench-logs
```

### Arbitrary Midy properties

`--set key=value` assigns values directly to the Midy / Player instance.

- Supports `true` / `false` / numbers / strings
- JSON is also allowed: `--set 'foo={"a":1}'`

Unknown keys emit a warning but the assignment is still attempted.

## Output

```
bench-logs/
  songA__baseline.log      # full browser console
  songA__worker-mix.log
  ...
  manifest.json            # run metadata
```

Log contents match the format of the local browser DevTools console.

### Metrics to compare (main-thread load)

After a run finishes (`debug=true`), grep:

```bash
grep -h 'main-thread \|offload \|chunk-mix-parts\|chunk-pipeline\|chunk-bake-parts' bench-logs/*.log
```

Key lines:

| Line                                                                | What it means                                                                      |
| ------------------------------------------------------------------- | ---------------------------------------------------------------------------------- |
| `[midy] main-thread \| mixMainMs=… mixWorkerMs=… mixMainRatio=…%`   | **Primary target.** Lower `mixMainMs` / `mixMainRatio` = less main-thread mix work |
| `[midy] offload \| mixMainTiles=… mixWorkerTiles=… mixMainRatio=…%` | Same split, easy to grep                                                           |
| `[midy] chunk-mix-parts \| … mainSum=… workerSum=…`                 | Detailed mix-phase timing                                                          |
| `[midy] chunk-pipeline \| … late=… dropped=…`                       | Playback health (should stay `late=0 dropped=0`)                                   |
| `[midy] chunk-bake-parts \| simpleSum=… mixSum=…`                   | Bake vs mix wall inside tiles                                                      |

Example A/B:

```text
# baseline (live mix on main)
main-thread | mixMainMs=5093 mixWorkerMs=1298 mixMainRatio=88.3% liveMix=main

# preferWorkerMixDuringLive=true
main-thread | mixMainMs=…   mixWorkerMs=…   mixMainRatio=…%  liveMix=worker
```

Trade-off: lower main occupancy may raise per-tile latency / residual. Watch
`late` and `dropped` on `chunk-pipeline`.

## Notes

- Times out after song length + a few seconds (override with `--max-play-sec`)
- Launches Chrome with `--mute-audio` (no sound)
- `debug=true` is recommended (forced on by the harness if not set)
- Puppeteer `protocolTimeout` defaults to 10 minutes so long songs can finish
  inside one `page.evaluate`

## Related sweeps

- Parameter hitch tune: [`BENCH-TUNE.md`](./BENCH-TUNE.md) +
  `bench-configs.tune.json`
- lookAhead / maxTiled / maxNoteBake:
  [`BENCH-LOOKAHEAD-LONG.md`](./BENCH-LOOKAHEAD-LONG.md) +
  `bench-configs.lookAhead-long.json`

---

# simple / almost-simple bake path tune (chunk)

Investigate the knobs that most affect **simple / almost-simple** (noteBake +
tiled) cost and hitching on the **chunk** path.

Worklet polyphony (`workletVoiceLimit`) is **out of scope** here — use
[`BENCH-WORKLET-VOICE.md`](./BENCH-WORKLET-VOICE.md) instead.

Uses the existing headless harness:

- `tools/bench-main-load.ts` — play + full console log
- `tools/bench-summarize.ts` — table / CSV from logs
- `tools/bench-configs.simple-bake.json` — this sweep (chunk only)

## Why these three

| Knob                   | Role                                                                                                                                                                                                                  |
| ---------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `lookAhead`            | How far ahead notes are scheduled (default **1s**). JIT budget for noteBake is roughly this window (tile discovery uses `lookAhead + maxTiled`). Smaller = less lag/memory; larger = more headroom for long noteBake. |
| `maxTiledNoteDuration` | Notes with duration+release ≤ this go into **tiles**. Upper bound is mostly **memory** (tile buffer sized to longest note in the window).                                                                             |
| `maxNoteBakeDuration`  | Notes with `maxTiled < sum ≤ maxNoteBake` use **single-note bake** (simple / almost-simple). Longer notes fall to worklet fallback. `0` = uncapped (legacy). Must be ≥ `maxTiledNoteDuration`.                        |

There is no single analytic optimum: it depends on the song (long pads vs short
drums). Sweep both a **pad-heavy** and a **drum-heavy / dense** MIDI if you can.

## Quick pass (first ~60s) — expected `timedOut=true`

`--max-play-sec 60` on a ~3 min song **always** ends with `timedOut=true`. That
is normal. It means the harness stopped at the cap, not that the run failed.

```bash
deno run -A tools/bench-main-load.ts \
  --midi ./tools/shk_mid_215.mid \
  --sf3 ./tools/GeneralUser_GS_v1.472.sf3 \
  --configs ./tools/bench-configs.simple-bake.json \
  --max-play-sec 60 \
  --out-dir ./bench-logs-simple-bake60

deno run -A tools/bench-summarize.ts ./bench-logs-simple-bake60 --sort bakeMax
```

## Full song (expect `timedOut=false`)

```bash
deno run -A tools/bench-main-load.ts \
  --midi ./tools/shk_mid_215.mid \
  --sf3 ./tools/GeneralUser_GS_v1.472.sf3 \
  --configs ./tools/bench-configs.simple-bake.json \
  --max-play-sec 200 \
  --out-dir ./bench-logs-simple-bake

deno run -A tools/bench-summarize.ts ./bench-logs-simple-bake --sort bakeMax
deno run -A tools/bench-summarize.ts ./bench-logs-simple-bake --csv > simple-bake.csv
```

## Config map

| Prefix / name | Focus                                                |
| ------------- | ---------------------------------------------------- |
| `00-baseline` | Current defaults (L=1, T=8, B=12)                    |
| `L-*`         | lookAhead 2 / 4 / 6                                  |
| `T-*`         | maxTiledNoteDuration 4 / 6 / 12                      |
| `B-*`         | maxNoteBakeDuration 8 / 16 / 24 / 0 (uncapped)       |
| `C-*`         | coupled candidates (L×T×B), including tight variants |

All configs use `cacheMode=chunk` and prefer worker mix/bake.

## How to read the summary table

### Hard constraints (discard row if violated)

| Column     | Meaning                  | Good                                                          |
| ---------- | ------------------------ | ------------------------------------------------------------- |
| `late`     | Pipeline late tiles      | **must be 0**                                                 |
| `dropped`  | Dropped tiles            | **must be 0**                                                 |
| `timedOut` | Hit `--max-play-sec` cap | `true` is **OK on 60s quick pass**; want `false` on full song |

### Primary metrics (lower is better, with hard constraints held)

| Column                | Meaning                                      |
| --------------------- | -------------------------------------------- |
| `bakeMax` / `bakeP95` | Hitch size from noteBake / tile spikes       |
| `simpleSum`           | Note-body bake cost (simple / almost-simple) |
| `gateWaitAvg`         | Bake gate congestion                         |
| `mixMainRatio`        | Main-thread mix share (0 = fully offloaded)  |

### Secondary

| Column / log                                  | Meaning                                                                                                    |
| --------------------------------------------- | ---------------------------------------------------------------------------------------------------------- |
| `residualSum`                                 | Worker await tax (watch when mix is on worker)                                                             |
| `cacheHit`                                    | Simple-note cache hit rate (%)                                                                             |
| `clsTiled` / `clsNoteBake` / `clsAdsFallback` | From `[midy] segment-classify` — may show `-` if that log line is absent or format changed. Check raw log. |

### Common confusion

| Symptom                                       | Cause                                  | Action                                                |
| --------------------------------------------- | -------------------------------------- | ----------------------------------------------------- |
| All rows `timedOut=true` on 60s run           | Expected with `--max-play-sec 60`      | Use 200 for full song, or ignore timedOut for ranking |
| `clsTiled` etc. all `-`                       | classify log missing or regex mismatch | `grep segment-classify bench-logs-*/\*.log`           |
| worklet-like zeros in this table              | You ran a worklet config here          | Use `BENCH-WORKLET-VOICE.md` instead                  |
| `pathNoteBake=0` in raw log with low maxTiled | Most notes fit in tiles                | Normal when maxTiled is small                         |

### Selection heuristic

1. Filter `late=0` and `dropped=0`
2. Prefer low `bakeMax` and low `simpleSum`
3. Prefer smaller `lookAhead` if metrics are equal
4. Prefer smaller `maxTiled` if bakeMax stays low (less memory)
5. Re-test the winner alone on full song (`timedOut=false`) and in the
   browser/game

## What the raw log should look like (healthy chunk run)

Near the end you should see lines like:

```
[midy] chunk-pipeline | tiles=… bakeAvg=… bakeMax=… late=0 dropped=0 …
[midy] chunk-bake-parts | simpleSum=… mixSum=…
[midy] main-thread | mixMainMs=… mixMainRatio=0.0% …
[midy] noteBake-summary | pathNoteBake=… maxTiled=… maxNoteBake=…
[bench] play finished elapsedMs=… timedOut=true|false totalTime=…
```

If `chunk-pipeline` is missing and everything is zero, you are probably on
`cacheMode=worklet` — wrong file for this sweep.

## Notes

- With `lookAhead=1`, noteBake of 8–16s is **not** JIT-justified; it relies on
  prewarm/cache. The B-axis still matters as a **starve/OOM cap**.
- `maxNoteBakeDuration=0` is the old “everything long is noteBake” behaviour —
  expect pad songs to degrade or OOM.
- Requires built `dist/midy.js` visible from the repo root (see
  `BENCH-MAIN-LOAD.md`).

## Related

- Worklet polyphony: [`BENCH-WORKLET-VOICE.md`](./BENCH-WORKLET-VOICE.md)
- General hitch tune: [`BENCH-TUNE.md`](./BENCH-TUNE.md) +
  `bench-configs.tune.json`
- Older lookAhead sweep: [`BENCH-LOOKAHEAD-LONG.md`](./BENCH-LOOKAHEAD-LONG.md)
  (superseded for simple-path work by this file)

---

# Parameter tune sweep (headless)

One-song batch of midy knobs that affect hitching / main load. Uses existing
`tools/bench-main-load.ts`.

Configs only override the knobs under test. Everything else uses Player defaults
(`maxConcurrentChunkBakes=2`, `chunkCostBudget=16`, `maxChunkNotes=24`,
`chunkBakeHorizonSec=6`, `maxChunkBakeStartsPerPass=5`, `tileDuration=1`,
`simpleNoteCacheMaxSize=2048`, `maxTiledNoteDuration=4`, …).

## Full song (~3 min × configs)

```bash
deno run -A tools/bench-main-load.ts \
  --midi ./path/to/song.mid \
  --sf3 ./tools/GeneralUser_GS_v1.472.sf3 \
  --configs ./tools/bench-configs.tune.json \
  --max-play-sec 200 \
  --out-dir ./bench-logs-tune

deno run -A tools/bench-summarize.ts ./bench-logs-tune
deno run -A tools/bench-summarize.ts ./bench-logs-tune --sort gateWaitAvg
deno run -A tools/bench-summarize.ts ./bench-logs-tune --csv > tune.csv
```

## Quick pass (first ~60s only)

```bash
deno run -A tools/bench-main-load.ts \
  --midi ./path/to/song.mid \
  --sf3 ./tools/GeneralUser_GS_v1.472.sf3 \
  --configs ./tools/bench-configs.tune.json \
  --max-play-sec 60 \
  --out-dir ./bench-logs-tune60

deno run -A tools/bench-summarize.ts ./bench-logs-tune60 --sort bakeMax
```

## What each config changes

| name                | focus                                                      |
| ------------------- | ---------------------------------------------------------- |
| 00-baseline         | code defaults only (`cacheMode=chunk`, `debug`)            |
| 01-notes40          | `maxChunkNotes`                                            |
| 02/03-budget8/12    | `chunkCostBudget`                                          |
| 04/05-tile0.5/1.5   | `tileDuration`                                             |
| 06/07-horizon4/12   | `chunkBakeHorizonSec`                                      |
| 08/09-starts3/6     | `maxChunkBakeStartsPerPass`                                |
| 10/11-pool2/6       | `workerPoolSize`                                           |
| 12-mixMin4          | `workerMixMinEntries`                                      |
| 13-prewarm8s        | `prewarmSimpleMaxMs`                                       |
| 14-complexWeight2.5 | `chunkComplexCostWeight`                                   |
| 15-cache1024        | `simpleNoteCacheMaxSize`                                   |
| 16-tiled8           | `maxTiledNoteDuration`                                     |
| 17-combo-tight      | tighter + notes + horizon + starts + tile + pool + prewarm |
| 18-combo-wide       | same knobs, wider values                                   |

## How to read the table

- **bakeMax / bakeP95** — hitch size (lower better)
- **gateWaitAvg** — bake gate congestion (lower better)
- **simpleSum** — note-body bake cost
- **mixMainRatio** — main-thread mix share (0% = offloaded)
- **late / dropped** — must stay 0
- **residualSum** — worker await tax (relevant when live worker on)

Pick the best row with `late=0 dropped=false`, then re-test that config alone in
the browser/game.

---

# Compare the four WASM dist builds

Single-thread parity check for step 1 (threads ≈ non-threads when SAB/parallel
is off), plus parallel SAB bake path for `wasm-threads` / `wasm-threaded-simd`
when the page is cross-origin isolated.

## Prerequisites

```bash
deno task build:wasm-core   # if WASM binaries need rebuild
deno task build             # or at least the four wasm* targets
ls dist/midy.wasm.js dist/midy.wasm-simd.js \
   dist/midy.wasm-threads.js dist/midy.wasm-threaded-simd.js
```

`tools/bench-main-load.ts` serves the repo with:

```
Cross-Origin-Opener-Policy: same-origin
Cross-Origin-Embedder-Policy: require-corp
Cross-Origin-Resource-Policy: same-origin
```

so `crossOriginIsolated === true` and `SharedArrayBuffer` is available in
headless Chromium. No extra flags required.

## One-shot: all bundles (serial + parallel threads)

```bash
deno run -A tools/bench-main-load.ts \
  --midi ./path/to/heavy.mid \
  --sf3 ./tools/GeneralUser_GS_v1.472.sf3 \
  --configs ./tools/bench-configs.wasm-bundles.json \
  --max-play-sec 120 \
  --out-dir ./bench-logs/wasm4
```

Configs in `bench-configs.wasm-bundles.json`:

| name                        | bundle             | mixParallelMaxParts | purpose                                |
| --------------------------- | ------------------ | ------------------- | -------------------------------------- |
| `wasm`                      | wasm               | 1                   | scalar baseline                        |
| `wasm-simd`                 | wasm-simd          | 1                   | SIMD baseline                          |
| `wasm-threads-serial`       | wasm-threads       | 1                   | atomics binary, single worker (parity) |
| `wasm-threaded-simd-serial` | wasm-threaded-simd | 1                   | SIMD+atomics, single worker (parity)   |
| `wasm-threads`              | wasm-threads       | 4                   | SAB time-split parallel bake           |
| `wasm-threaded-simd`        | wasm-threaded-simd | 4                   | SAB + SIMD parallel bake               |

## One bundle

```bash
deno run -A tools/bench-main-load.ts \
  --midi ./path/to/heavy.mid \
  --sf3 ./tools/GeneralUser_GS_v1.472.sf3 \
  --bundle wasm-threaded-simd \
  --set cacheMode=segment \
  --set mixParallelMaxParts=4 \
  --set workerPoolSize=4 \
  --set debug=true \
  --max-play-sec 120 \
  --out-dir ./bench-logs/threaded-simd
```

## Summarize

```bash
deno run -A tools/bench-summarize.ts ./bench-logs/wasm4
```

## What to look for

**Isolation (every run):**

```
[bench-host] isolation crossOriginIsolated=true SharedArrayBuffer=true
[browser:log] [bench] isolation crossOriginIsolated=true SharedArrayBuffer=true
```

If either is `false`, the SAB bake path will not activate.

**Single-thread parity (serial configs):**

| pair                                      | expect                                                   |
| ----------------------------------------- | -------------------------------------------------------- |
| `wasm` ≈ `wasm-threads-serial`            | atomics alone should not change single-thread speed much |
| `wasm-simd` ≈ `wasm-threaded-simd-serial` | same for SIMD + atomics                                  |

**Parallel SAB path (parts=4):**

| pair                                                    | expect                                           |
| ------------------------------------------------------- | ------------------------------------------------ |
| `wasm-threads` wall < `wasm-threads-serial`             | more workers → lower wall on heavy segment tiles |
| `wasm-threaded-simd` wall < `wasm-threaded-simd-serial` | same, with SIMD mix                              |

Useful log lines: `play-load`, `worklet-hybrid`, `preroll done`,
`[bench] bundle=`, `shared=true` / `combineMs` on mix diagnostics when
`debug=true`.

## Notes

- Parallel speed-up needs long segment/chunk tiles (enough mix work). Short MIDI
  or tiny tiles stay postMessage-bound.
- `mixParallelMaxParts` defaults to `1` on the player; the threads configs set
  it to `4` explicitly.
- Apply the SAB bake patch (`src/bake-worker-pool.ts`) so workers write the
  shared dest in place; without it, isolation alone does not remove residual
  result transfer.

---

# workletVoiceLimit tune

Sweep **worklet polyphony policy** only. This is separate from the chunk
simple/almost-simple bake sweep
([`BENCH-SIMPLE-BAKE.md`](./BENCH-SIMPLE-BAKE.md)).

Uses:

- `tools/bench-main-load.ts`
- `tools/bench-configs.worklet-voice.json`

## What the knob does

| `workletVoiceLimit`   | Effect                                                                                                        |
| --------------------- | ------------------------------------------------------------------------------------------------------------- |
| `"unlimited"`         | Default. Only the processor hard ceiling (`WORKLET_MAX_VOICES`, typically 1024). Long sustains keep sounding. |
| `"match"`             | Same `maxVoices` / `maxPedalVoices` rules as non-worklet modes (enforce before noteOn).                       |
| number (e.g. 64, 128) | Explicit main-thread cap for worklet only (still bounded by the processor hard max).                          |

Only consulted when `cacheMode === "worklet"`.

## Important: do not use bench-summarize for ranking

`bench-summarize.ts` keys off **chunk-pipeline** lines (`bakeMax`, `simpleSum`,
…). Worklet mode does **not** emit those, so the table will show all zeros even
when the run succeeded.

Read the raw log instead, especially:

```
[midy] worklet-perf | … peakActive=…/1024 avgActive=… overruns=… stealWorklet=… stealMain=… …
[midy] play-load | mode=worklet glitch=… (overruns) …
[bench] play finished elapsedMs=… timedOut=… totalTime=…
```

### Metrics that matter for worklet

| Metric                       | Where                           | Good direction                                         |
| ---------------------------- | ------------------------------- | ------------------------------------------------------ |
| `overruns`                   | worklet-perf / play-load glitch | lower                                                  |
| `peakActive` / `avgActive`   | worklet-perf                    | context (polyphony pressure)                           |
| `stealWorklet` / `stealMain` | worklet-perf                    | lower (unless you intentionally cap)                   |
| `audioBusyPct` / `processMs` | play-load / worklet-perf        | lower                                                  |
| `timedOut`                   | play finished                   | `true` OK on 60s quick pass; want `false` on full song |

## Quick pass (60s — expect timedOut=true)

```bash
deno run -A tools/bench-main-load.ts \
  --midi ./tools/shk_mid_215.mid \
  --sf3 ./tools/GeneralUser_GS_v1.472.sf3 \
  --configs ./tools/bench-configs.worklet-voice.json \
  --max-play-sec 60 \
  --out-dir ./bench-logs-worklet-voice60
```

Compare with:

```bash
grep -h 'worklet-perf' ./bench-logs-worklet-voice60/*.log
grep -h 'play-load' ./bench-logs-worklet-voice60/*.log
```

## Full song

```bash
deno run -A tools/bench-main-load.ts \
  --midi ./tools/shk_mid_215.mid \
  --sf3 ./tools/GeneralUser_GS_v1.472.sf3 \
  --configs ./tools/bench-configs.worklet-voice.json \
  --max-play-sec 200 \
  --out-dir ./bench-logs-worklet-voice

grep -h 'worklet-perf' ./bench-logs-worklet-voice/*.log
```

## Config map

| name           | workletVoiceLimit       |
| -------------- | ----------------------- |
| `00-unlimited` | `"unlimited"` (default) |
| `01-match`     | `"match"`               |
| `02-limit64`   | `64`                    |
| `03-limit128`  | `128`                   |
| `04-limit256`  | `256`                   |

## Healthy run checklist

You should see near the start:

```
[bench] set cacheMode="worklet"
[worklet] ensureWorkletEngine ok …
[worklet] preload done entries=… uploaded=…
```

Near the end:

```
[midy] worklet-perf | wall=… peakActive=… overruns=… …
[bench] play finished elapsedMs=… timedOut=… totalTime=…
```

If `ensureWorkletEngine` fails or there is no `worklet-perf` line, the worklet
path did not run — check headless AudioWorklet support and the built
`dist/midy.js`.

## Related

- Chunk simple bake: [`BENCH-SIMPLE-BAKE.md`](./BENCH-SIMPLE-BAKE.md)
- Main load harness: [`BENCH-MAIN-LOAD.md`](./BENCH-MAIN-LOAD.md)

---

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

---

# useSharedDestMix flag

Force the bake mix dest path for A/B:

| `Player.useSharedDestMix` | Effect                                                                 |
| ------------------------- | ---------------------------------------------------------------------- |
| `true` (default)          | Use SAB dest when `SharedArrayBuffer` is available (COOP/COEP or Deno) |
| `false`                   | Always private partials + combine/placement, even if SAB exists        |

Wired as `BakeWorkerPool.preferSharedDest` inside `getBakeWorkerPool()`.

See `tools/bench-configs.sab-compare.json` for sab-off / sab-on-1 / sab-on-4.
