// Merged tile playback: dry and wet buffers concatenate, the first
// tile carries the one source, and pipeline compaction must not stop it.
//
// Usage:
//   deno test -A tests/merge-tiles_test.ts

import { assertEquals } from "./mock-shared.ts";
import { Player } from "../src/player.ts";
import type { PendingChunk } from "../src/cache-strategy.ts";

function buf(ctx: AudioContext, value: number): AudioBuffer {
  const b = ctx.createBuffer(2, 4, 48000);
  b.getChannelData(0).fill(value);
  b.getChannelData(1).fill(value);
  return b;
}

function tile(
  ctx: AudioContext,
  chunkStart: number,
  dry: number,
  extra: Partial<PendingChunk> = {},
): PendingChunk {
  return {
    chunkStart,
    buffer: buf(ctx, dry),
    bufferReady: true,
    bufferPromise: Promise.resolve(null),
    source: null,
    done: false,
    generation: 0,
    ...extra,
  };
}

Deno.test("merge tiles: dry/wet concatenate, compaction keeps source", async () => {
  const ctx = new AudioContext();
  const player = new Player(ctx);
  // Tile 1: exact wet. Tile 2: no wet, gain-send fallback fxReverb.
  // Tile 3: chorus wet only, so its reverb send is silence.
  const group = [
    tile(ctx, 10, 1, { revBuffer: buf(ctx, 0.1) }),
    tile(ctx, 10 + 4 / 48000, 2, { fxReverb: 0.5 }),
    tile(ctx, 10 + 8 / 48000, 3, { choBuffer: buf(ctx, 0.3), fxReverb: 0.9 }),
  ];
  // deno-lint-ignore no-explicit-any
  (player as any).chunkChannelStates = [{ openChunk: null, pending: group }];
  // deno-lint-ignore no-explicit-any
  await (player as any).startMergedPendingChunks(group);

  const first = group[0];
  assertEquals(first.done, false);
  assertEquals(first.source != null, true);
  assertEquals(first.buffer?.length, 12);
  assertEquals([...first.buffer!.getChannelData(0)], [
    1,
    1,
    1,
    1,
    2,
    2,
    2,
    2,
    3,
    3,
    3,
    3,
  ]);
  // Reverb: tile1 wet, tile2 dry*0.5, tile3 silence.
  const rev = [...first.revBuffer!.getChannelData(0)];
  assertEquals(rev.slice(0, 4).every((v) => Math.abs(v - 0.1) < 1e-6), true);
  assertEquals(rev.slice(4, 8), [1, 1, 1, 1]);
  assertEquals(rev.slice(8), [0, 0, 0, 0]);
  // Chorus: only tile3.
  const cho = [...first.choBuffer!.getChannelData(0)];
  assertEquals(cho.slice(0, 8), [0, 0, 0, 0, 0, 0, 0, 0]);
  assertEquals(cho.slice(8).every((v) => Math.abs(v - 0.3) < 1e-6), true);
  assertEquals(first.delBuffer, null);

  for (const p of group.slice(1)) {
    assertEquals(p.done, true);
    assertEquals(p.source, null);
    assertEquals(p.buffer, null);
  }

  // Next pipeline tick compacts done tiles; it must not neuter the
  // merged source (the v1 bug: done tiles shared that source).
  const source = first.source;
  // deno-lint-ignore no-explicit-any
  (player as any).updateChunkPipeline(0);
  assertEquals(first.source, source);
  assertEquals(first.done, false);
});
