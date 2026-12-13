// Unit tests for item 5 (parts B/C): tile mix cache.
//
// - Gain-curve tiles are keyable when the caller supplies gainCurveKey
//   (fingerprint of the CC7/CC11 trajectory + onset vol/expr + length);
//   a gainCurve entry without a fingerprint still skips the tile.
// - Keys are shift-relative: the same note pattern at a different offset
//   inside the tile collides (stored buffer is the mix relative to the
//   earliest onset), which is what lets loop songs reuse tiles even when
//   the loop period is not a multiple of tileDuration.
//
// Usage:
//   deno test -A tests/tile-mix-cache_test.ts

import { assertEquals, assertNotEquals } from "./mock-shared.ts";
import { assertStrictEquals } from "@std/assert";
import { TileMixCache } from "../src/tile-mix-cache.ts";

const SR = 48000;

function entry(
  noteKey: string,
  offset: number,
  gainL = 1,
  gainR = 1,
  extra: { gainCurve?: boolean; gainCurveKey?: string } = {},
) {
  return { noteKey, offset, gainL, gainR, ...extra };
}

function makeBuffer(samples: number): AudioBuffer {
  return new AudioContext().createBuffer(2, samples, SR);
}

Deno.test("makeKey: same composition collides, different parts split", () => {
  const cache = new TileMixCache();
  const a = cache.makeKey(
    [entry("k1", 0.0), entry("k2", 0.25)],
    48000,
    SR,
  )!;
  const same = cache.makeKey(
    [entry("k2", 0.25), entry("k1", 0.0)],
    48000,
    SR,
  )!;
  assertEquals(a.key, same.key);
  assertEquals(a.shiftSamples, 0);
  assertEquals(a.relSamples, 48000);

  const diffNote = cache.makeKey(
    [entry("k1", 0.0), entry("k3", 0.25)],
    48000,
    SR,
  )!;
  assertNotEquals(a.key, diffNote.key);
  const diffOff = cache.makeKey(
    [entry("k1", 0.0), entry("k2", 0.3)],
    48000,
    SR,
  )!;
  assertNotEquals(a.key, diffOff.key);
  const diffGain = cache.makeKey(
    [entry("k1", 0.0), entry("k2", 0.25, 0.5, 1)],
    48000,
    SR,
  )!;
  assertNotEquals(a.key, diffGain.key);
});

Deno.test("makeKey: same pattern at a different shift collides", () => {
  const cache = new TileMixCache();
  const a = cache.makeKey(
    [entry("k1", 0.1), entry("k2", 0.3)],
    48000,
    SR,
  )!;
  const b = cache.makeKey(
    [entry("k1", 0.2), entry("k2", 0.4)],
    52800,
    SR,
  )!;
  // Same relative pattern (0 / 0.2s) and same relative length (0.9s).
  assertEquals(a.key, b.key);
  assertEquals(a.relSamples, b.relSamples);
  assertEquals(a.relSamples, 43200);
  assertEquals(a.shiftSamples, 4800);
  assertEquals(b.shiftSamples, 9600);
});

Deno.test("makeKey: gainCurve needs a fingerprint, then it keys", () => {
  const cache = new TileMixCache();
  const noKey = cache.makeKey(
    [entry("k1", 0.0, 1, 1, { gainCurve: true })],
    48000,
    SR,
  );
  assertEquals(noKey, null);
  assertEquals(cache.skipped, 1);

  const withKey = cache.makeKey(
    [entry("k1", 0.0, 1, 1, { gainCurve: true, gainCurveKey: "g:0:7:100|5" })],
    48000,
    SR,
  )!;
  const sameCurve = cache.makeKey(
    [entry("k1", 0.0, 1, 1, { gainCurve: true, gainCurveKey: "g:0:7:100|5" })],
    48000,
    SR,
  )!;
  assertEquals(withKey.key, sameCurve.key);
  const diffCurve = cache.makeKey(
    [entry("k1", 0.0, 1, 1, { gainCurve: true, gainCurveKey: "g:0:7:90|5" })],
    48000,
    SR,
  )!;
  assertNotEquals(withKey.key, diffCurve.key);
  // A gainCurve entry keys differently from the same note without a curve.
  const noCurve = cache.makeKey([entry("k1", 0.0)], 48000, SR)!;
  assertNotEquals(withKey.key, noCurve.key);
});

Deno.test("makeKey: empty / degenerate tiles return null", () => {
  const cache = new TileMixCache();
  assertEquals(cache.makeKey([], 48000, SR), null);
  assertEquals(cache.makeKey([entry("k1", 0.0)], 0, SR), null);
  assertEquals(cache.makeKey([entry("", 0.0)], 48000, SR), null);
  assertEquals(cache.skipped, 1);
});

Deno.test("set/get round-trips a relative buffer; FIFO evicts oldest", () => {
  const cache = new TileMixCache(2);
  const bufA = makeBuffer(100);
  bufA.getChannelData(0).fill(0.5);
  cache.set("a", { dry: bufA });
  cache.set("b", { dry: makeBuffer(200) });
  assertStrictEquals(cache.get("a")?.dry, bufA);
  assertEquals(cache.size, 2);
  assertEquals(cache.get("missing"), undefined);
  cache.set("c", { dry: makeBuffer(300) });
  assertEquals(cache.size, 2);
  assertEquals(cache.get("a"), undefined); // evicted (FIFO)
  assertNotEquals(cache.get("b"), undefined);
  assertNotEquals(cache.get("c"), undefined);
});

Deno.test("hits/misses and rateString", () => {
  const cache = new TileMixCache();
  assertEquals(cache.rateString(), "n/a");
  cache.set("x", { dry: makeBuffer(10) });
  cache.get("x");
  cache.get("y");
  assertEquals(cache.hits, 1);
  assertEquals(cache.misses, 1);
  assertEquals(cache.rateString(), "50.0");
});
