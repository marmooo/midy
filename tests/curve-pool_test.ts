// Unit tests for item 4: curve block-rate fill + scratch-pool reuse.
//
// The five curve builders (ADSR gains, filter freqs, pitch-bend rates,
// gain-only, pan) were rewritten from per-sample assignment to segment
// .fill() + ramp-only loops, and the three bake paths now fill pooled
// scratch buffers instead of allocating Float32Array(destLen) per note.
// These tests compare the rewritten builders against a direct
// transcription of the old per-sample loops, and check the pool rules
// (same slot reuses one buffer, slots are independent, a worker-detached
// buffer is replaced, never handed out detached).
//
// Usage:
//   deno test -A tests/curve-pool_test.ts

import {
  assertAlmostEquals,
  assertEquals,
  makeDefaultVoiceParams,
} from "./mock-shared.ts";
import { Player } from "../src/player.ts";
import {
  cbToRatio,
  DEFAULT_SF2_VOLUME_EXPR_GAIN,
  envelopeCurve,
  sf2VolumeExprGain,
} from "../src/base-player.ts";
import type { NoteOnEventEntry } from "../src/cache-strategy.ts";
import type { TimelineEvent, VoiceParams } from "../src/base-player.ts";

type CurveKind = "gains" | "freqs" | "rates";

class TestPlayer extends Player {
  acquire(kind: CurveKind, slot: number, length: number): Float32Array {
    return this.acquireCurveBuffer(kind, slot, length);
  }
  adsr(
    vp: VoiceParams,
    noteOff: number,
    len: number,
    sr: number,
    scale = 1,
    out?: Float32Array,
  ): Float32Array {
    return this.computeAdsrVolumeGains(vp, noteOff, len, sr, scale, out);
  }
  filter(
    vp: VoiceParams,
    len: number,
    sr: number,
    noteOff: number | null,
    out?: Float32Array,
  ): Float32Array | null {
    return this.computeFilterFreqCurve(vp, len, sr, noteOff, out);
  }
  bend(
    ne: NoteOnEventEntry,
    onsetNorm: number,
    sens: number,
    len: number,
    sr: number,
    tMax: number,
    out?: Float32Array,
  ): Float32Array {
    return this.computePitchBendRateCurve(
      ne,
      onsetNorm,
      sens,
      len,
      sr,
      tMax,
      out,
    );
  }
  gainCurve(
    ne: NoteOnEventEntry,
    vol0: number,
    expr0: number,
    len: number,
    sr: number,
    tMax: number,
  ): Float32Array {
    return this.computeGainOnlyChannelCurve(ne, vol0, expr0, len, sr, tMax);
  }
  panCurve(
    ne: NoteOnEventEntry,
    pan0: number,
    len: number,
    sr: number,
    tMax: number,
  ): { left: Float32Array; right: Float32Array } {
    return this.computePanCurve(ne, pan0, len, sr, tMax);
  }
  normBend(value: number): number {
    return this.normalizePitchBendValue(value);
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

function maxAbsDiff(a: Float32Array, b: Float32Array): number {
  let m = 0;
  for (let i = 0; i < a.length; i++) {
    const d = Math.abs(a[i] - b[i]);
    if (d > m) m = d;
  }
  return m;
}

function noteEvent(
  events: TimelineEvent[],
  duration = 1,
): NoteOnEventEntry {
  return {
    duration,
    durationTicks: Math.round(duration * 480),
    startTime: 0,
    startTicks: 0,
    events,
  } as unknown as NoteOnEventEntry;
}

// --- Reference: the old per-sample ADSR loop (pre-item-4 transcription) ---
function refAdsr(
  player: TestPlayer,
  voiceParams: VoiceParams,
  noteOffTime: number,
  length: number,
  sampleRate: number,
  attenuationScale = 1,
): Float32Array {
  const gains = new Float32Array(length);
  const attackVolume = cbToRatio(-voiceParams.initialAttenuation) *
    attenuationScale;
  const sustainVolume = attackVolume *
    cbToRatio(-960 * voiceParams.sustainVolEnv);
  const delay = voiceParams.delayVolEnv;
  const attackEnd = delay + voiceParams.attackVolEnv;
  const holdEnd = attackEnd + voiceParams.holdVolEnv;
  // SF2: decayVolEnv is the time for a 96 dB fall (EMU 960cB); reaching the
  // sustain level (sustainVolEnv * 96 dB down) takes
  // decayVolEnv * sustainVolEnv.
  const decayDur = voiceParams.decayVolEnv * voiceParams.sustainVolEnv;
  const decayEnd = holdEnd + decayDur;
  const attackDur = voiceParams.attackVolEnv;
  const releaseDur = voiceParams.releaseVolEnv;
  const invSr = 1 / sampleRate;
  let gainAtNoteOff: number;
  if (noteOffTime <= delay) {
    gainAtNoteOff = 0;
  } else if (noteOffTime <= attackEnd) {
    const frac = attackDur > 0 ? (noteOffTime - delay) / attackDur : 1;
    gainAtNoteOff = attackVolume * frac;
  } else if (noteOffTime <= holdEnd) {
    gainAtNoteOff = attackVolume;
  } else if (noteOffTime <= decayEnd) {
    const frac = decayDur > 0 ? (noteOffTime - holdEnd) / decayDur : 1;
    gainAtNoteOff = attackVolume *
      Math.pow(sustainVolume / attackVolume, frac);
  } else {
    gainAtNoteOff = sustainVolume;
  }
  const timeConstant = releaseDur * envelopeCurve;
  const capPlay = player.playReleaseCap && player.maxReleaseTailSec > 0;
  const killSec = Math.max(0, player.releaseKillMs) / 1000;
  const floorRatio = Math.pow(10, player.releaseFloorDb / 20);
  const floorGain = Math.max(1e-7, floorRatio);
  let capEnd = noteOffTime + player.maxReleaseTailSec;
  if (capPlay && timeConstant > 0 && gainAtNoteOff > 0) {
    const tFloor = noteOffTime +
      timeConstant * Math.log(Math.max(gainAtNoteOff, 1e-12) / floorGain);
    if (tFloor < capEnd) capEnd = tFloor;
  }
  const killStart = capPlay ? Math.max(noteOffTime, capEnd) : Infinity;
  const killEnd = killStart + killSec;
  for (let i = 0; i < length; i++) {
    const t = i * invSr;
    if (t < noteOffTime) {
      if (t < delay) {
        gains[i] = 0;
      } else if (t < attackEnd) {
        const frac = attackDur > 0 ? (t - delay) / attackDur : 1;
        gains[i] = attackVolume * frac;
      } else if (t < holdEnd) {
        gains[i] = attackVolume;
      } else if (t < decayEnd) {
        const frac = decayDur > 0 ? (t - holdEnd) / decayDur : 1;
        gains[i] = attackVolume *
          Math.pow(sustainVolume / attackVolume, frac);
      } else {
        gains[i] = sustainVolume;
      }
    } else if (capPlay && t >= killStart) {
      if (t >= killEnd || killSec <= 0) {
        gains[i] = 0;
      } else {
        const g0 = (timeConstant <= 0 || gainAtNoteOff === 0)
          ? 0
          : gainAtNoteOff *
            Math.exp(-(killStart - noteOffTime) / timeConstant);
        gains[i] = g0 * (1 - (t - killStart) / killSec);
      }
    } else {
      if (timeConstant <= 0 || gainAtNoteOff === 0) {
        gains[i] = 0;
      } else {
        gains[i] = gainAtNoteOff *
          Math.exp(-(t - noteOffTime) / timeConstant);
      }
    }
  }
  return gains;
}

Deno.test("ADSR gains match the per-sample reference (cap off)", () => {
  const player = makePlayer();
  const v = vp({
    initialAttenuation: 0,
    delayVolEnv: 0.05,
    attackVolEnv: 0.02,
    holdVolEnv: 0.03,
    decayVolEnv: 0.1,
    sustainVolEnv: 0.5,
    releaseVolEnv: 0.3,
  });
  const len = 44100;
  const got = player.adsr(v, 0.5, len, 44100);
  const ref = refAdsr(player, v, 0.5, len, 44100);
  assertAlmostEquals(maxAbsDiff(got, ref), 0, 1e-6);
  // Spot checks on the constant stretches.
  assertEquals(got[0], 0); // delay
  // Sustain is NOT 0.5: sustainVolEnv is interpreted as
  // cbToRatio(-960 * sustainVolEnv), i.e. cbToRatio(-480) here.
  const sustain = cbToRatio(-960 * 0.5);
  assertAlmostEquals(got[Math.floor(0.4 * 44100)], sustain, 1e-6);
});

Deno.test("ADSR gains match the per-sample reference (cap on)", () => {
  const player = makePlayer();
  player.playReleaseCap = true;
  player.maxReleaseTailSec = 0.2;
  player.releaseKillMs = 10;
  player.releaseFloorDb = -70;
  const v = vp({
    initialAttenuation: 0,
    delayVolEnv: 0,
    attackVolEnv: 0.01,
    holdVolEnv: 0.01,
    decayVolEnv: 0.1,
    sustainVolEnv: 0.5,
    releaseVolEnv: 0.5,
  });
  const len = 44100;
  const got = player.adsr(v, 0.3, len, 44100);
  const ref = refAdsr(player, v, 0.3, len, 44100);
  assertAlmostEquals(maxAbsDiff(got, ref), 0, 1e-6);
  // Killed tail reaches 0.
  assertEquals(got[len - 1], 0);
});

Deno.test("ADSR gains: pooled out matches fresh allocation", () => {
  const player = makePlayer();
  const v = vp({ releaseVolEnv: 0.3 });
  const len = 22050;
  const out = player.acquire("gains", 0, len);
  const pooled = player.adsr(v, 0.4, len, 44100, 1, out);
  const fresh = player.adsr(v, 0.4, len, 44100, 1);
  assertEquals(pooled.buffer, out.buffer);
  assertAlmostEquals(maxAbsDiff(pooled, fresh), 0, 0);
});

Deno.test("ADSR gains: out shorter than length allocates fresh", () => {
  const player = makePlayer();
  const v = vp({ releaseVolEnv: 0.3 });
  const small = new Float32Array(10);
  const got = player.adsr(v, 0.4, 100, 44100, 1, small);
  assertEquals(got.length, 100);
  assertEquals(got.buffer === small.buffer, false);
});

// --- Reference: the old per-sample filter-freq loop ---
function refFilterFreqs(
  player: TestPlayer,
  voiceParams: VoiceParams,
  length: number,
  sampleRate: number,
  noteOffTime: number | null,
): Float32Array {
  const freqs = new Float32Array(length);
  const baseFreq = player.clampCutoffFrequency(
    player.centToHz(voiceParams.initialFilterFc),
  );
  const peekFreq = player.clampCutoffFrequency(
    player.centToHz(
      voiceParams.initialFilterFc + voiceParams.modEnvToFilterFc,
    ),
  );
  const sustainFreq = player.clampCutoffFrequency(
    player.centToHz(
      voiceParams.initialFilterFc +
        voiceParams.modEnvToFilterFc * (1 - voiceParams.sustainModEnv),
    ),
  );
  const delay = voiceParams.delayModEnv;
  const attackEnd = delay + voiceParams.attackModEnv;
  const holdEnd = attackEnd + voiceParams.holdModEnv;
  // SF2: decayModEnv is the time for a full-range fall; reaching the
  // sustain level takes decayModEnv * (1 - sustainModEnv).
  const decayDur = voiceParams.decayModEnv *
    (1 - voiceParams.sustainModEnv);
  const decayEnd = holdEnd + decayDur;
  const attackDur = voiceParams.attackModEnv;
  const releaseDur = voiceParams.releaseModEnv;
  const invSr = 1 / sampleRate;
  const freqAt = (t: number): number => {
    if (t < delay) return baseFreq;
    if (t < attackEnd) {
      const frac = attackDur > 0 ? (t - delay) / attackDur : 1;
      if (baseFreq <= 0) return peekFreq;
      return baseFreq * Math.pow(peekFreq / baseFreq, frac);
    }
    if (t < holdEnd) return peekFreq;
    if (t < decayEnd) {
      const frac = decayDur > 0 ? (t - holdEnd) / decayDur : 1;
      if (peekFreq <= 0) return sustainFreq;
      return peekFreq * Math.pow(sustainFreq / peekFreq, frac);
    }
    return sustainFreq;
  };
  const freqAtNoteOff = noteOffTime != null ? freqAt(noteOffTime) : 0;
  for (let i = 0; i < length; i++) {
    const t = i * invSr;
    if (noteOffTime != null && t >= noteOffTime) {
      if (releaseDur <= 0) {
        freqs[i] = baseFreq;
      } else {
        const frac = Math.min(1, (t - noteOffTime) / releaseDur);
        freqs[i] = freqAtNoteOff <= 0
          ? baseFreq
          : freqAtNoteOff * Math.pow(baseFreq / freqAtNoteOff, frac);
      }
    } else {
      freqs[i] = freqAt(t);
    }
  }
  return freqs;
}

Deno.test("filter freq curve matches the per-sample reference", () => {
  const player = makePlayer();
  const v = vp({
    initialFilterFc: 1000,
    initialFilterQ: 1,
    modEnvToFilterFc: 1200,
    sustainModEnv: 0.5,
    delayModEnv: 0.01,
    attackModEnv: 0.02,
    holdModEnv: 0.01,
    decayModEnv: 0.1,
    releaseModEnv: 0.2,
  });
  const len = 44100;
  const got = player.filter(v, len, 44100, 0.5);
  const ref = refFilterFreqs(player, v, len, 44100, 0.5);
  assertEquals(got !== null, true);
  assertAlmostEquals(maxAbsDiff(got!, ref), 0, 1e-4);
  // Pooled out gives the same values.
  const out = player.acquire("freqs", 0, len);
  const pooled = player.filter(v, len, 44100, 0.5, out);
  assertAlmostEquals(maxAbsDiff(pooled!, ref), 0, 1e-4);
});

Deno.test("filter freq curve is null when inaudible", () => {
  const player = makePlayer();
  // Fully open (13500 cents) with no mod env and Q 0: not audible.
  const v = vp({
    initialFilterFc: 13500,
    initialFilterQ: 0,
    modEnvToFilterFc: 0,
  });
  assertEquals(player.filter(v, 100, 44100, 0.05), null);
});

// --- Reference: the old per-sample pitch-bend rate loop ---
function refBendRates(
  player: TestPlayer,
  ne: NoteOnEventEntry,
  onsetNorm: number,
  sens: number,
  len: number,
  sr: number,
  tMax: number,
): Float32Array {
  const rates = new Float32Array(len);
  const onsetAbs = Math.max(0, Math.min(16383, Math.round(onsetNorm * 16383)));
  type Step = { t: number; abs: number };
  const steps: Step[] = [{ t: 0, abs: onsetAbs }];
  for (const event of ne.events) {
    if (event.type !== "pitchBend") continue;
    let t = player.relativeTimeInNote(event, ne, ne.startTime);
    if (t < -1e-4 || t > tMax) continue;
    if (t < 0) t = 0;
    steps.push({ t, abs: player.normBend(event.value ?? 8192) });
  }
  steps.sort((a, b) => a.t - b.t);
  const compact: Step[] = [];
  for (const s of steps) {
    if (
      compact.length > 0 &&
      Math.abs(compact[compact.length - 1].t - s.t) < 1e-9
    ) {
      compact[compact.length - 1] = s;
    } else {
      compact.push(s);
    }
  }
  const invSr = 1 / sr;
  const centsPerUnit = sens * 12800;
  const absRate = (abs: number): number => {
    const signed = (abs - 8192) / 8192;
    const clamped = Math.max(-4800, Math.min(4800, signed * centsPerUnit));
    return Math.pow(2, clamped / 1200);
  };
  let si = 0;
  let curAbs = compact[0].abs;
  for (let i = 0; i < len; i++) {
    const t = i * invSr;
    while (si + 1 < compact.length && compact[si + 1].t <= t + 1e-9) {
      si++;
      curAbs = compact[si].abs;
    }
    rates[i] = absRate(curAbs);
  }
  return rates;
}

Deno.test("pitch-bend rate curve matches the per-sample reference", () => {
  const player = makePlayer();
  const ne = noteEvent([
    { type: "pitchBend", ticks: 0, startTime: 0, value: 0 },
    { type: "pitchBend", ticks: 120, startTime: 0.25, value: 4096 },
    { type: "pitchBend", ticks: 240, startTime: 0.5, value: 0 },
    { type: "pitchBend", ticks: 360, startTime: 0.75, value: -4096 },
  ]);
  const len = 44100;
  const got = player.bend(ne, 8192 / 16383, 2 / 128, len, 44100, 1);
  const ref = refBendRates(player, ne, 8192 / 16383, 2 / 128, len, 44100, 1);
  assertAlmostEquals(maxAbsDiff(got, ref), 0, 1e-9);
  // Pooled out gives the same values.
  const out = player.acquire("rates", 0, len);
  const pooled = player.bend(
    ne,
    8192 / 16383,
    2 / 128,
    len,
    44100,
    1,
    out,
  );
  assertAlmostEquals(maxAbsDiff(pooled, ref), 0, 1e-9);
});

Deno.test("gain-only curve matches the per-sample reference", () => {
  const player = makePlayer();
  const ne = noteEvent([
    {
      type: "controller",
      controllerType: 7,
      value: 80,
      ticks: 120,
      startTime: 0.25,
    },
    {
      type: "controller",
      controllerType: 11,
      value: 64,
      ticks: 240,
      startTime: 0.5,
    },
  ]);
  const len = 44100;
  const got = player.gainCurve(ne, 100 / 127, 1, len, 44100, 1);
  // Reference: per-sample loop over the same steps.
  const ref = new Float32Array(len);
  const refGain = DEFAULT_SF2_VOLUME_EXPR_GAIN;
  const steps = [
    { t: 0, vol: 100 / 127, expr: 1 },
    { t: 0.25, vol: 80 / 127, expr: 1 },
    { t: 0.5, vol: 80 / 127, expr: 64 / 127 },
  ];
  let si = 0;
  let cur = sf2VolumeExprGain(steps[0].vol, steps[0].expr) / refGain;
  for (let i = 0; i < len; i++) {
    const t = i / 44100;
    while (si + 1 < steps.length && steps[si + 1].t <= t + 1e-9) {
      si++;
      cur = sf2VolumeExprGain(steps[si].vol, steps[si].expr) / refGain;
    }
    ref[i] = cur;
  }
  assertAlmostEquals(maxAbsDiff(got, ref), 0, 1e-9);
});

Deno.test("pan curve matches the per-sample reference", () => {
  const player = makePlayer();
  const ne = noteEvent([
    {
      type: "controller",
      controllerType: 10,
      value: 32,
      ticks: 120,
      startTime: 0.25,
    },
    {
      type: "controller",
      controllerType: 10,
      value: 96,
      ticks: 240,
      startTime: 0.5,
    },
  ]);
  const len = 44100;
  const got = player.panCurve(ne, 64 / 127, len, 44100, 1);
  const refL = new Float32Array(len);
  const refR = new Float32Array(len);
  const steps = [
    { t: 0, pan: 64 / 127 },
    { t: 0.25, pan: 32 / 127 },
    { t: 0.5, pan: 96 / 127 },
  ];
  let si = 0;
  let cur = player.panToGain(steps[0].pan);
  for (let i = 0; i < len; i++) {
    const t = i / 44100;
    while (si + 1 < steps.length && steps[si + 1].t <= t + 1e-9) {
      si++;
      cur = player.panToGain(steps[si].pan);
    }
    refL[i] = cur.gainLeft;
    refR[i] = cur.gainRight;
  }
  assertAlmostEquals(maxAbsDiff(got.left, refL), 0, 1e-9);
  assertAlmostEquals(maxAbsDiff(got.right, refR), 0, 1e-9);
});

Deno.test("pool: same slot reuses one buffer, slots stay independent", () => {
  const player = makePlayer();
  const a = player.acquire("gains", 0, 100);
  a.fill(1);
  const b = player.acquire("gains", 0, 100);
  assertEquals(a.buffer, b.buffer);
  // Growing keeps the slot usable.
  const big = player.acquire("gains", 0, 1000);
  assertEquals(big.length, 1000);
  big.fill(2);
  assertEquals(big[999], 2);
  // Another slot is a different buffer and keeps its own values.
  const other = player.acquire("gains", 1, 100);
  assertEquals(other.buffer === big.buffer, false);
  other.fill(3);
  assertEquals(big[999], 2);
  assertEquals(other[0], 3);
});

Deno.test("pool: a worker-detached buffer is replaced, never reused detached", () => {
  const player = makePlayer();
  const first = player.acquire("gains", 0, 64);
  first.fill(7);
  // Simulate worker transferable mode taking the buffer.
  const { port1 } = new MessageChannel();
  try {
    port1.postMessage(first.buffer, [first.buffer]);
  } finally {
    port1.close();
  }
  assertEquals(first.byteLength, 0);
  const second = player.acquire("gains", 0, 64);
  assertEquals(second.byteLength > 0, true);
  assertEquals(second.buffer === first.buffer, false);
  second.fill(9);
  assertEquals(second[63], 9);
});
