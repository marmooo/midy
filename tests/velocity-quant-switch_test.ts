// Unit tests: velocity quantization vs the SF2 default
// velocity->filterFc switch (SF2 8.4.2).
//
// The default modulator's amount source is a switch: the
// -2400 * (1 - v/127) darkening applies only at velocity >= 64 and is
// 0 below, so the contribution jumps by ~1190 cents at the threshold.
// Velocity quantization (item 5) must therefore never round a velocity
// across the threshold (62/63 -> 64 would bake a far darker filter),
// and the formula fallback (velocityAdjustedVoiceParams, used only for
// entries without a Voice) must apply the same switch.
//
// Usage:
//   deno test -A tests/velocity-quant-switch_test.ts

import {
  assertAlmostEquals,
  assertEquals,
  makeDefaultVoiceParams,
} from "./mock-shared.ts";
import { Player } from "../src/player.ts";
import type { VoiceParams } from "../src/base-player.ts";

class TestPlayer extends Player {
  quant(velocity: number): number {
    return this.quantizedVelocity(velocity);
  }
  adjusted(vp: VoiceParams, velocity: number): VoiceParams {
    return this.velocityAdjustedVoiceParams(vp, velocity);
  }
}

function makePlayer(): TestPlayer {
  return new TestPlayer(new AudioContext());
}

function vp(overrides: Partial<VoiceParams> = {}): VoiceParams {
  return Object.assign(
    makeDefaultVoiceParams(0),
    overrides,
  ) as unknown as VoiceParams;
}

Deno.test("quantizedVelocity never crosses the filterFc switch threshold", () => {
  const p = makePlayer(); // step 4, velocityMax 127
  // Below the threshold: 62/63 would round to 64 without the clamp.
  assertEquals(p.quant(61), 60);
  assertEquals(p.quant(62), 63);
  assertEquals(p.quant(63), 63);
  // At/above the threshold stays at/above.
  assertEquals(p.quant(64), 64);
  assertEquals(p.quant(65), 64);
  assertEquals(p.quant(66), 68);
  // Away from the threshold, plain step-4 rounding.
  assertEquals(p.quant(40), 40);
  assertEquals(p.quant(41), 40);
  assertEquals(p.quant(100), 100);
  assertEquals(p.quant(127), 127);
  // Every velocity keeps its side of the threshold.
  for (let v = 1; v <= 127; v++) {
    const q = p.quant(v);
    assertEquals(q >= 64, v >= 64, `velocity ${v} -> ${q}`);
  }
});

Deno.test("quantizedVelocity switch clamp scales to 16-bit velocities", () => {
  const p = makePlayer();
  p.velocityMax = 65535;
  const half = 65535 / 2;
  for (const v of [32700, 32767, 32768, 33000, 40000]) {
    const q = p.quant(v);
    assertEquals(q >= half, v >= half, `velocity ${v} -> ${q}`);
  }
});

Deno.test("fallback filter delta is zero below the switch threshold", () => {
  const p = makePlayer();
  const base = vp({ initialFilterFc: 8000, initialAttenuation: 100 });
  // 41 -> 40: both below 64, so the default filter contribution is 0
  // on both sides and the fallback must not shift initialFilterFc.
  const low = p.adjusted(base, 41);
  assertAlmostEquals(low.initialFilterFc, 8000, 1e-9);
  // The attenuation delta still applies (concave curve, no switch).
  assertAlmostEquals(
    low.initialAttenuation,
    100 + (-400 * Math.log10(40 / 127) - -400 * Math.log10(41 / 127)),
    1e-9,
  );
});

Deno.test("fallback filter delta applies above the switch threshold", () => {
  const p = makePlayer();
  const base = vp({ initialFilterFc: 8000, initialAttenuation: 100 });
  // 101 -> 100: both >= 64, delta = -2400 * ((1 - 100/127) - (1 - 101/127)).
  const high = p.adjusted(base, 101);
  assertAlmostEquals(
    high.initialFilterFc,
    8000 - 2400 * (1 / 127),
    1e-9,
  );
});

Deno.test("fallback at the threshold does not jump the filter", () => {
  const p = makePlayer();
  const base = vp({ initialFilterFc: 8000, initialAttenuation: 100 });
  // 63 quantizes to 63 (clamped), so no filter shift at all; without
  // the clamp it would bake at 64 with a ~1190-cent darker filter.
  const edge = p.adjusted(base, 63);
  assertAlmostEquals(edge.initialFilterFc, 8000, 1e-9);
  // 62 -> 63: both below the switch, still no filter shift.
  const edge2 = p.adjusted(base, 62);
  assertAlmostEquals(edge2.initialFilterFc, 8000, 1e-9);
});
