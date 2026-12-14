// Unit tests for item 6: vibrato (vib LFO) on the TypedArray path.
//
// The realtime/OAC path runs a sine OscillatorNode at centToHz(freqVibLFO),
// started after delayVibLFO, into bufferSource.detune (cents). The TA path
// had no LFO, so vibrato was silently dropped. These tests cover the TA
// replacement: the effective vibrato depth (resolved vibLfoToPitch, with a
// CC1 * 50 fallback matching setVibLfoToPitch), the per-sample sine rate
// curve folded into the rate multipliers (same machinery as pitch bend),
// and the cache-key fingerprint that keeps different vibrato bakes from
// colliding (while non-vibrato notes keep their existing keys).
//
// Usage:
//   deno test -A tests/vibrato-rate_test.ts

import {
  assertAlmostEquals,
  assertEquals,
  assertNotEquals,
  makeDefaultVoiceParams,
} from "./mock-shared.ts";
import { Player } from "../src/player.ts";
import type { VoiceParams } from "../src/base-player.ts";

const SR = 48000;

function makePlayer(): TestPlayer {
  return new TestPlayer(new AudioContext());
}

class TestPlayer extends Player {
  depth(
    vp: VoiceParams,
    state?: Float32Array,
  ): number {
    return this.vibratoDepthCents(vp, state);
  }
  vibrato(
    rates: Float32Array | null,
    vp: VoiceParams,
    state: Float32Array | undefined,
    length: number,
    sampleRate: number,
    out?: Float32Array,
  ): Float32Array | null {
    return this.applyVibratoRate(
      rates,
      vp,
      state,
      length,
      sampleRate,
      out,
    );
  }
  key(
    n: {
      audioBufferId?: number;
      noteNumber: number;
      velocity: number;
      noteDuration: number;
      noteEvent?: undefined;
      channelDetune: number;
      channelStateArray: Float32Array;
      programNumber: number;
      isDrum: boolean;
      voiceParams: VoiceParams;
    },
    bakeChannelMix: boolean,
  ): string {
    return this.makeSimpleNoteKey(n, bakeChannelMix);
  }
}

function vpWith(
  overrides: Partial<VoiceParams>,
): VoiceParams {
  return { ...makeDefaultVoiceParams(), ...overrides } as VoiceParams;
}

function stateWith(cc1: number): Float32Array {
  const s = new Float32Array(256);
  s[128 + 1] = cc1; // CC1 (modulationDepthMSB)
  s[128 + 7] = 100 / 127;
  s[128 + 10] = 64 / 127;
  s[128 + 11] = 100 / 127;
  s[16] = 2 / 128;
  return s;
}

function makeEntry(
  vp: VoiceParams,
  cc1 = 0,
): {
  audioBufferId: number;
  noteNumber: number;
  velocity: number;
  noteDuration: number;
  noteEvent: undefined;
  channelDetune: number;
  channelStateArray: Float32Array;
  programNumber: number;
  isDrum: boolean;
  voiceParams: VoiceParams;
} {
  return {
    audioBufferId: 1,
    noteNumber: 60,
    velocity: 80,
    noteDuration: 1.0,
    noteEvent: undefined,
    channelDetune: 0,
    channelStateArray: stateWith(cc1),
    programNumber: 48,
    isDrum: false,
    voiceParams: vp,
  };
}

// freqVibLFO in cents for ~5 Hz (centToHz(-851.8) ≈ 5.0).
const FREQ_5HZ_CENTS = -851.8;

Deno.test("vibrato depth: resolved vibLfoToPitch wins, else CC1 * 50", () => {
  const p = makePlayer();
  assertEquals(p.depth(vpWith({ vibLfoToPitch: 50 }), stateWith(0)), 50);
  assertEquals(p.depth(vpWith({ vibLfoToPitch: 0 }), stateWith(0)), 0);
  // Bank without the CC1→vibLfoToPitch modulator: realtime falls back to
  // CC1 * modulationDepthRange (default 50 cents).
  assertEquals(p.depth(vpWith({ vibLfoToPitch: 0 }), stateWith(1)), 50);
  assertEquals(p.depth(vpWith({ vibLfoToPitch: 0 }), stateWith(0.5)), 25);
  // Generator wins over the fallback when non-zero.
  assertEquals(p.depth(vpWith({ vibLfoToPitch: 14 }), stateWith(1)), 14);
  assertEquals(p.depth(vpWith({ vibLfoToPitch: 0 }), undefined), 0);
});

Deno.test("vibrato rate curve: 1.0 before delay, triangle after", () => {
  const p = makePlayer();
  const length = SR; // 1 s
  const delay = 0.5;
  const freqHz = p.centToHz(FREQ_5HZ_CENTS);
  const depth = 50;
  const vp = vpWith({
    vibLfoToPitch: depth,
    delayVibLFO: delay,
    freqVibLFO: FREQ_5HZ_CENTS,
  });
  const curve = p.vibrato(null, vp, stateWith(0), length, SR);
  if (!curve) throw new Error("expected a vibrato curve");
  assertEquals(curve.length, length);
  const period = 1 / freqHz;
  // Reference: the SF2 LFO waveform is a triangle (as in FluidSynth),
  // evaluated at each sample's exact time (the LFO frequency is
  // 4.999 Hz, not exactly 5 Hz, so period points do not land exactly
  // on samples — compare against the reference value at the sample
  // time, not against 1.0).
  const triWave = (x: number): number => {
    const p = x - Math.floor(x);
    return p < 0.25 ? 4 * p : p < 0.75 ? 2 - 4 * p : 4 * p - 4;
  };
  const refRate = (t: number): number => {
    if (t < delay) return 1;
    return Math.pow(2, (depth * triWave(freqHz * (t - delay))) / 1200);
  };
  for (
    const t of [
      0,
      0.25,
      0.499,
      delay,
      delay + period / 4,
      delay + period / 2,
      delay + (3 * period) / 4,
      delay + period,
      0.83,
      0.97,
    ]
  ) {
    const i = Math.round(t * SR);
    assertAlmostEquals(curve[i], refRate(i / SR), 1e-6);
  }
  // Before the delay the LFO has not started: rate exactly 1.
  assertEquals(curve[Math.round(0.25 * SR)], 1);
  // Quarter period after the delay: triangle peak = 1 → max rate
  // (within a sample of the exact quarter point).
  const rate = (cents: number) => Math.pow(2, cents / 1200);
  assertAlmostEquals(
    curve[Math.round((delay + period / 4) * SR)],
    rate(depth),
    1e-4,
  );
});

Deno.test("vibrato rate curve: multiplies into an existing bend curve", () => {
  const p = makePlayer();
  const length = SR;
  const delay = 0.5;
  const freqHz = p.centToHz(FREQ_5HZ_CENTS);
  const depth = 50;
  const vp = vpWith({
    vibLfoToPitch: depth,
    delayVibLFO: delay,
    freqVibLFO: FREQ_5HZ_CENTS,
  });
  const bend = new Float32Array(length).fill(2);
  const out = p.vibrato(bend, vp, stateWith(0), length, SR);
  assertEquals(out, bend); // multiplied in place, same buffer
  const period = 1 / freqHz;
  const triWave = (x: number): number => {
    const p = x - Math.floor(x);
    return p < 0.25 ? 4 * p : p < 0.75 ? 2 - 4 * p : 4 * p - 4;
  };
  const refRate = (t: number): number => {
    if (t < delay) return 1;
    return Math.pow(2, (depth * triWave(freqHz * (t - delay))) / 1200);
  };
  assertEquals(bend[Math.round(0.25 * SR)], 2);
  for (
    const t of [
      delay + period / 4,
      delay + period / 2,
      delay + (3 * period) / 4,
      delay + period,
      0.83,
    ]
  ) {
    const i = Math.round(t * SR);
    assertAlmostEquals(bend[i], 2 * refRate(i / SR), 1e-6);
  }
});

Deno.test("vibrato rate curve: no vibrato returns input unchanged", () => {
  const p = makePlayer();
  const length = SR;
  const vp = vpWith({ vibLfoToPitch: 0, delayVibLFO: 0, freqVibLFO: 0 });
  assertEquals(p.vibrato(null, vp, stateWith(0), length, SR), null);
  const bend = new Float32Array(length).fill(1.5);
  assertEquals(p.vibrato(bend, vp, stateWith(0), length, SR), bend);
  assertEquals(bend[0], 1.5);
  // Zero frequency: no oscillation even with a depth.
  const vpZeroFreq = vpWith({
    vibLfoToPitch: 50,
    delayVibLFO: 0,
    freqVibLFO: -12000, // centToHz ≈ 0.008 Hz; still > 0, so it oscillates
  });
  const curve = p.vibrato(null, vpZeroFreq, stateWith(0), length, SR);
  if (!curve) throw new Error("expected a curve for a tiny positive freq");
  assertAlmostEquals(curve[0], 1, 1e-9);
});

Deno.test("vibrato rate curve: uses the provided scratch buffer", () => {
  const p = makePlayer();
  const length = SR;
  const vp = vpWith({
    vibLfoToPitch: 50,
    delayVibLFO: 0,
    freqVibLFO: FREQ_5HZ_CENTS,
  });
  const scratch = new Float32Array(length + 16);
  const curve = p.vibrato(null, vp, stateWith(0), length, SR, scratch);
  if (!curve) throw new Error("expected a vibrato curve");
  assertEquals(curve.length, length);
  assertEquals(curve.buffer, scratch.buffer);
  assertAlmostEquals(curve[0], 1, 1e-9);
});

Deno.test("simple-note key: vibrato splits keys, silence keeps them", () => {
  const p = makePlayer();
  const base = vpWith({
    vibLfoToPitch: 0,
    delayVibLFO: 0,
    freqVibLFO: FREQ_5HZ_CENTS,
  });
  const keyNone = p.key(makeEntry(base, 0), false);
  assertEquals(keyNone.includes("vib"), false);
  const vib = vpWith({
    vibLfoToPitch: 50,
    delayVibLFO: 0.5,
    freqVibLFO: FREQ_5HZ_CENTS,
  });
  const keyVib = p.key(makeEntry(vib, 0), false);
  assertEquals(keyVib.includes("vib"), true);
  assertNotEquals(keyVib, keyNone);
  // Same vibrato params → same key.
  assertEquals(p.key(makeEntry(vib, 0), false), keyVib);
  // Different depth → different key.
  const vibDeep = vpWith({
    vibLfoToPitch: 60,
    delayVibLFO: 0.5,
    freqVibLFO: FREQ_5HZ_CENTS,
  });
  assertNotEquals(p.key(makeEntry(vibDeep, 0), false), keyVib);
  // Different delay → different key.
  const vibLate = vpWith({
    vibLfoToPitch: 50,
    delayVibLFO: 0.25,
    freqVibLFO: FREQ_5HZ_CENTS,
  });
  assertNotEquals(p.key(makeEntry(vibLate, 0), false), keyVib);
  // Different frequency → different key.
  const vibFast = vpWith({
    vibLfoToPitch: 50,
    delayVibLFO: 0.5,
    freqVibLFO: -600,
  });
  assertNotEquals(p.key(makeEntry(vibFast, 0), false), keyVib);
  // CC1-driven depth (fallback) equals the same generator depth: same key.
  const keyCc1 = p.key(makeEntry(base, 1), false);
  assertEquals(keyCc1.includes("vib"), true);
  // base has delay 0 / freq FREQ_5HZ_CENTS; the CC1 fallback depth is 50,
  // so the key must match a generator depth of 50 with the same delay/freq.
  const vibCc1Match = vpWith({
    vibLfoToPitch: 50,
    delayVibLFO: 0,
    freqVibLFO: FREQ_5HZ_CENTS,
  });
  assertEquals(keyCc1, p.key(makeEntry(vibCc1Match, 0), false));
});
