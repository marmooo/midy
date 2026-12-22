// Curve recurrence vs direct formula.
//
// The bake curve builders (ADSR gains, filter Fc, modLFO factors,
// vibrato rate) fill exponential ramps by geometric recurrence — one
// multiply per sample — instead of Math.pow / Math.exp per sample.
// These tests recompute the same curves with the direct per-sample
// formulas and require agreement to Float32 storage precision, over
// lengths long enough for accumulation drift to show if it existed.
//
// Usage:
//   deno test -A tools/curve-recurrence_test.ts

import { assertEquals, makeDefaultVoiceParams } from "../tests/mock-shared.ts";
import { Player } from "../src/player.ts";
import {
  cbToRatio,
  envelopeCurve,
  type VoiceParams,
} from "../src/base-player.ts";

const SR = 48000;

class TestPlayer extends Player {
  adsr(vp: VoiceParams, noteOff: number, len: number): Float32Array {
    return this.computeAdsrVolumeGains(vp, noteOff, len, SR, 1);
  }
  filter(
    vp: VoiceParams,
    len: number,
    noteOff: number | null,
  ): Float32Array | null {
    return this.computeFilterFreqCurve(vp, len, SR, noteOff);
  }
  vibrato(
    rates: Float32Array | null,
    vp: VoiceParams,
    len: number,
  ): Float32Array | null {
    return this.applyVibratoRate(rates, vp, undefined, len, SR);
  }
}

function vpWith(overrides: Partial<VoiceParams>): VoiceParams {
  return { ...makeDefaultVoiceParams(), ...overrides } as VoiceParams;
}

function triWave(phase: number): number {
  const p = phase - Math.floor(phase);
  return p < 0.25 ? 4 * p : p < 0.75 ? 2 - 4 * p : 4 * p - 4;
}

function hzToCent(hz: number): number {
  return 1200 * Math.log2(hz / 8.176);
}

// Relative agreement, with an absolute floor for near-zero values.
function assertCurveClose(
  actual: Float32Array,
  expected: Float64Array,
  label: string,
): void {
  assertEquals(actual.length, expected.length, label);
  let worst = 0;
  let worstI = -1;
  for (let i = 0; i < actual.length; i++) {
    const err = Math.abs(actual[i] - expected[i]) /
      Math.max(Math.abs(expected[i]), 1e-6);
    if (err > worst) {
      worst = err;
      worstI = i;
    }
  }
  // Float32 storage alone is ~6e-8 relative; recurrence drift over
  // these lengths stays well under 1e-6.
  if (worst > 1e-6) {
    throw new Error(
      `${label}: worst relative error ${worst} at i=${worstI} ` +
        `(actual=${actual[worstI]} expected=${expected[worstI]})`,
    );
  }
}

Deno.test("curve recurrence: ADSR decay/release/modLFO volume", () => {
  const player = new TestPlayer(new AudioContext());
  const vp = vpWith({
    initialAttenuation: 100,
    delayVolEnv: 0.05,
    attackVolEnv: 0.1,
    holdVolEnv: 0.05,
    decayVolEnv: 2.0,
    sustainVolEnv: 0.4,
    releaseVolEnv: 1.5,
    modLfoToVolume: 60,
    freqModLFO: hzToCent(5.3),
    delayModLFO: 0.21,
  });
  const noteOff = 1.2;
  const len = 3 * SR;
  const actual = player.adsr(vp, noteOff, len);

  const attackVolume = cbToRatio(-vp.initialAttenuation);
  const sustainVolume = attackVolume * cbToRatio(-960 * vp.sustainVolEnv);
  const delay = vp.delayVolEnv;
  const attackEnd = delay + vp.attackVolEnv;
  const holdEnd = attackEnd + vp.holdVolEnv;
  const decayDur = vp.decayVolEnv * vp.sustainVolEnv;
  const decayEnd = holdEnd + decayDur;
  const gainAt = (t: number): number => {
    if (t <= delay) return 0;
    if (t <= attackEnd) return attackVolume * (t - delay) / vp.attackVolEnv;
    if (t <= holdEnd) return attackVolume;
    if (t <= decayEnd) {
      return attackVolume *
        Math.pow(sustainVolume / attackVolume, (t - holdEnd) / decayDur);
    }
    return sustainVolume;
  };
  const gainAtNoteOff = gainAt(noteOff);
  const tau = vp.releaseVolEnv * envelopeCurve;
  const expected = new Float64Array(len);
  for (let i = 0; i < len; i++) {
    const t = i / SR;
    let g = t < noteOff
      ? gainAt(t)
      : gainAtNoteOff * Math.exp(-(t - noteOff) / tau);
    if (t >= vp.delayModLFO) {
      const cb = vp.modLfoToVolume *
        triWave(5.3 * (t - vp.delayModLFO));
      g *= Math.pow(10, -cb / 200);
    }
    expected[i] = g;
  }
  assertCurveClose(actual, expected, "adsr");
});

Deno.test("curve recurrence: ADSR release with playReleaseCap kill", () => {
  const player = new TestPlayer(new AudioContext());
  player.playReleaseCap = true;
  player.maxReleaseTailSec = 0.4;
  const vp = vpWith({
    sustainVolEnv: 0,
    decayVolEnv: 0,
    releaseVolEnv: 3.0,
  });
  const noteOff = 0.5;
  const len = 2 * SR;
  const actual = player.adsr(vp, noteOff, len);
  // Past the cap the curve is killed linearly to 0, then stays 0.
  const killEnd = Math.ceil((noteOff + 0.4 + 0.05) * SR);
  for (let i = killEnd; i < len; i++) assertEquals(actual[i], 0);
  // Before the cap it is the plain exponential.
  const tau = vp.releaseVolEnv * envelopeCurve;
  const relStart = Math.ceil(noteOff * SR);
  for (let i = relStart; i < relStart + 1000; i++) {
    const expected = Math.exp(-(i / SR - noteOff) / tau);
    if (Math.abs(actual[i] - expected) > 1e-6) {
      throw new Error(`release cap: i=${i} ${actual[i]} vs ${expected}`);
    }
  }
});

Deno.test("curve recurrence: filter attack/decay/release/modLFO Fc", () => {
  const player = new TestPlayer(new AudioContext());
  const vp = vpWith({
    initialFilterFc: 6000,
    initialFilterQ: 10,
    modEnvToFilterFc: 2400,
    delayModEnv: 0.03,
    attackModEnv: 0.2,
    holdModEnv: 0.1,
    decayModEnv: 1.0,
    sustainModEnv: 0.5,
    releaseModEnv: 0.8,
    modLfoToFilterFc: 300,
    freqModLFO: hzToCent(4.7),
    delayModLFO: 0.13,
  });
  const noteOff = 1.0;
  const len = 3 * SR;
  const actual = player.filter(vp, len, noteOff)!;

  const clamp = (f: number) => Math.max(20, Math.min(f, 20000));
  const centToHz = (c: number) => 8.176 * Math.pow(2, c / 1200);
  const baseFreq = clamp(centToHz(vp.initialFilterFc));
  const peekFreq = clamp(centToHz(vp.initialFilterFc + vp.modEnvToFilterFc));
  const sustainFreq = clamp(
    centToHz(
      vp.initialFilterFc + vp.modEnvToFilterFc * (1 - vp.sustainModEnv),
    ),
  );
  const delay = vp.delayModEnv;
  const attackEnd = delay + vp.attackModEnv;
  const holdEnd = attackEnd + vp.holdModEnv;
  const decayDur = vp.decayModEnv * vp.sustainModEnv;
  const decayEnd = holdEnd + decayDur;
  const freqAt = (t: number): number => {
    if (t < delay) return baseFreq;
    if (t < attackEnd) {
      return baseFreq *
        Math.pow(peekFreq / baseFreq, (t - delay) / vp.attackModEnv);
    }
    if (t < holdEnd) return peekFreq;
    if (t < decayEnd) {
      return peekFreq *
        Math.pow(sustainFreq / peekFreq, (t - holdEnd) / decayDur);
    }
    return sustainFreq;
  };
  const freqAtNoteOff = freqAt(noteOff);
  const expected = new Float64Array(len);
  for (let i = 0; i < len; i++) {
    const t = i / SR;
    let f: number;
    if (t < noteOff) f = freqAt(t);
    else if (t < noteOff + vp.releaseModEnv) {
      f = freqAtNoteOff *
        Math.pow(baseFreq / freqAtNoteOff, (t - noteOff) / vp.releaseModEnv);
    } else f = baseFreq;
    if (t >= vp.delayModLFO) {
      const cents = vp.modLfoToFilterFc *
        triWave(4.7 * (t - vp.delayModLFO));
      f = clamp(f * Math.pow(2, cents / 1200));
    }
    expected[i] = f;
  }
  assertCurveClose(actual, expected, "filter");
});

Deno.test("curve recurrence: vibrato + modLFO rate, 10 s drift", () => {
  const player = new TestPlayer(new AudioContext());
  const vp = vpWith({
    vibLfoToPitch: 50,
    freqVibLFO: hzToCent(5.5),
    delayVibLFO: 0.3,
    modLfoToPitch: 25,
    freqModLFO: hzToCent(3.9),
    delayModLFO: 0.17,
  });
  const len = 10 * SR;
  const actual = player.vibrato(null, vp, len)!;
  const expected = new Float64Array(len);
  for (let i = 0; i < len; i++) {
    const t = i / SR;
    const cents =
      (t >= vp.delayVibLFO ? 50 * triWave(5.5 * (t - vp.delayVibLFO)) : 0) +
      (t >= vp.delayModLFO ? 25 * triWave(3.9 * (t - vp.delayModLFO)) : 0);
    expected[i] = Math.pow(2, cents / 1200);
  }
  assertCurveClose(actual, expected, "vibrato");

  // Multiplying into an existing (pitch-bend) curve.
  const rates = new Float32Array(len).fill(1.5);
  const multiplied = player.vibrato(rates, vp, len)!;
  for (let i = 0; i < len; i++) expected[i] *= 1.5;
  assertCurveClose(multiplied, expected, "vibrato multiply");
});
