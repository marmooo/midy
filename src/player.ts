// Full-featured MIDI player with cache-mode playback strategies.
// Mode types and pure helpers live in {@link ./cache-strategy.ts};
// this module owns scheduling, offline bake, and Web Audio graph logic.
// Inherits real-time core from {@link BasePlayer}.
import { parseMidi } from "midi-file";
import { type Voice } from "@marmooo/soundfont";

import {
  BasePlayer,
  cbToRatio,
  Channel,
  ControllerState,
  DEFAULT_EXPRESSION_MSB,
  DEFAULT_SF2_VOLUME_EXPR_GAIN,
  DEFAULT_VOLUME_MSB,
  envelopeCurve,
  getVoiceParams,
  isFilterAudible,
  Note,
  RenderedBuffer,
  sf2FilterQ,
  sf2VolumeExprGain,
  type TimelineEvent,
  type VoiceParams,
} from "./base-player.ts";

import {
  bakeChannelMixForMode,
  type BakeNoteEntry,
  type CacheMode,
  type ChunkNoteEntry,
  type ChunkState,
  DEFAULT_CACHE_MODE,
  isChunkCacheMode,
  isSegmentCacheMode,
  isTiledCacheMode,
  needsNoteOnDurations,
  type NoteOnEntry,
  type NoteOnEventEntry,
  type OpenChunk,
  type OpenSegment,
  type PendingChunk,
  type PendingOffItem,
  type PendingSegment,
  type SegmentChannelState,
  type SegmentNoteEntry,
  usesSimpleComplexNoteCache,
} from "./cache-strategy.ts";

import {
  BakeWorkerPool,
  getSharedBakeWorkerPool,
  type MixBatchJob,
  type MixResult,
  type MixSourceEntry,
  type RenderSampleParams,
} from "./bake-worker-pool.ts";

import { SYNTH_CORE_WASM_BASE64 } from "./bake-wasm.ts";
import { MixPcmCache } from "./mix-pcm-cache.ts";
import { createSegmentWorkletNode } from "./segment-worklet.ts";

// SF2 LFO waveform: triangle, phase in cycles, starts at 0 rising
// (EMU8000 / FluidSynth LFOs are triangle waves).
function triWave(phase: number): number {
  const p = phase - Math.floor(phase);
  return p < 0.25 ? 4 * p : p < 0.75 ? 2 - 4 * p : 4 * p - 4;
}

// Curve ramps in this file are exponentials of a quantity that moves
// linearly with the sample index (envelope decay/release, filter
// attack/decay/release, triangle-LFO factors, vibrato rate). Such a
// ramp is a geometric progression: value(i + 1) = value(i) * ratio
// with a constant per-sample ratio, so it can be filled with one
// multiply per sample instead of Math.pow / Math.exp per sample. The
// start value and the ratio are computed with the original formula
// once per segment; float64 accumulation drift over a segment is
// ~1e-10 relative even for a 10 s ramp, far below Float32 storage.
function fillGeometricRamp(
  out: Float32Array,
  start: number,
  end: number,
  startValue: number,
  ratioPerSample: number,
): void {
  let v = startValue;
  for (let i = start; i < end; i++) {
    out[i] = v;
    v *= ratioPerSample;
  }
}

// Build a volume-envelope gain curve from its spec. Mirrors the
// worker-side buildGainsFromSpec in bake-worker-pool.ts; used when a
// note with a gainSpec renders on the main thread instead.
function buildGainCurveFromSpec(
  spec: NonNullable<RenderSampleParams["gainSpec"]>,
  length: number,
  sampleRate: number,
): Float32Array {
  const gains = new Float32Array(length);
  const invSr = 1 / sampleRate;
  const idx = (t: number) =>
    Math.max(0, Math.min(length, Math.ceil(t * sampleRate)));
  const relStart = idx(spec.noteOffTime);
  const d1 = Math.min(relStart, idx(spec.delay));
  const a1 = Math.min(relStart, idx(spec.attackEnd));
  const h1 = Math.min(relStart, idx(spec.holdEnd));
  const dec1 = Math.min(relStart, idx(spec.decayEnd));
  if (d1 > 0) gains.fill(0, 0, d1);
  for (let i = d1; i < a1; i++) {
    const frac = spec.attackDur > 0
      ? (i * invSr - spec.delay) / spec.attackDur
      : 1;
    gains[i] = spec.attackVolume * frac;
  }
  if (h1 > a1) gains.fill(spec.attackVolume, a1, h1);
  if (dec1 > h1) {
    const ratio = spec.sustainVolume / spec.attackVolume;
    fillGeometricRamp(
      gains,
      h1,
      dec1,
      spec.attackVolume *
        Math.pow(ratio, (h1 * invSr - spec.holdEnd) / spec.decayDur),
      Math.pow(ratio, invSr / spec.decayDur),
    );
  }
  if (relStart > dec1) gains.fill(spec.sustainVolume, dec1, relStart);
  if (relStart < length) {
    if (spec.timeConstant <= 0 || spec.gainAtNoteOff === 0) {
      gains.fill(0, relStart, length);
    } else {
      fillGeometricRamp(
        gains,
        relStart,
        length,
        spec.gainAtNoteOff *
          Math.exp(-(relStart * invSr - spec.noteOffTime) / spec.timeConstant),
        Math.exp(-invSr / spec.timeConstant),
      );
    }
  }
  return gains;
}

// Build a filter-frequency curve from its spec. Mirrors the
// worker-side buildFilterFreqsFromSpec in bake-worker-pool.ts.
// Build a vibrato/modLFO/modEnv rate curve from its spec (main fallback).
function buildRateCurveFromSpec(
  spec: NonNullable<RenderSampleParams["rateSpec"]>,
  existing: Float32Array | null,
  length: number,
  sampleRate: number,
): Float32Array {
  const rates = existing && existing.length >= length
    ? existing
    : new Float32Array(length).fill(1);
  const invSr = 1 / sampleRate;
  for (let i = 0; i < length; i++) {
    const t = i * invSr;
    let cents = 0;
    if (spec.depth !== 0 && t >= spec.delay) {
      cents += spec.depth * triWave(spec.freqHz * (t - spec.delay));
    }
    if (spec.modDepth !== 0 && t >= spec.modDelay) {
      cents += spec.modDepth * triWave(spec.modFreqHz * (t - spec.modDelay));
    }
    if (spec.envDepth !== 0) {
      const tt = Math.min(t, spec.noteOffTime);
      let lvl: number;
      if (tt < spec.envDelay) lvl = 0;
      else if (tt < spec.envDelay + spec.envAttack) {
        lvl = spec.envDepth * ((tt - spec.envDelay) / spec.envAttack);
      } else if (tt < spec.envHoldEnd) lvl = spec.envDepth;
      else if (tt < spec.envHoldEnd + spec.envDecay) {
        lvl = spec.envDepth + (spec.envSustain - spec.envDepth) *
            ((tt - spec.envHoldEnd) / spec.envDecay);
      } else lvl = spec.envSustain;
      if (t >= spec.noteOffTime) {
        lvl *= Math.exp(-(t - spec.noteOffTime) / spec.envReleaseTau);
      }
      cents += lvl;
    }
    if (cents !== 0) rates[i] *= Math.pow(2, cents / 1200);
  }
  return rates;
}

function buildFilterCurveFromSpec(
  spec: NonNullable<RenderSampleParams["filterSpec"]>,
  length: number,
  sampleRate: number,
): Float32Array {
  const freqs = new Float32Array(length);
  const invSr = 1 / sampleRate;
  const idx = (t: number) =>
    Math.max(0, Math.min(length, Math.ceil(t * sampleRate)));
  const relStart = idx(spec.noteOffTime);
  const d1 = Math.min(relStart, idx(spec.delay));
  const a1 = Math.min(relStart, idx(spec.attackEnd));
  const h1 = Math.min(relStart, idx(spec.holdEnd));
  const dec1 = Math.min(relStart, idx(spec.decayEnd));
  if (d1 > 0) freqs.fill(spec.baseFreq, 0, d1);
  if (a1 > d1) {
    if (spec.baseFreq <= 0) freqs.fill(spec.peekFreq, d1, a1);
    else {
      const ratio = spec.peekFreq / spec.baseFreq;
      fillGeometricRamp(
        freqs,
        d1,
        a1,
        spec.baseFreq *
          Math.pow(ratio, (d1 * invSr - spec.delay) / spec.attackDur),
        Math.pow(ratio, invSr / spec.attackDur),
      );
    }
  }
  if (h1 > a1) freqs.fill(spec.peekFreq, a1, h1);
  if (dec1 > h1) {
    if (spec.peekFreq <= 0) freqs.fill(spec.sustainFreq, h1, dec1);
    else {
      const ratio = spec.sustainFreq / spec.peekFreq;
      fillGeometricRamp(
        freqs,
        h1,
        dec1,
        spec.peekFreq *
          Math.pow(ratio, (h1 * invSr - spec.holdEnd) / spec.decayDur),
        Math.pow(ratio, invSr / spec.decayDur),
      );
    }
  }
  if (relStart > dec1) freqs.fill(spec.sustainFreq, dec1, relStart);
  if (relStart < length) {
    if (spec.releaseDur <= 0 || spec.freqAtNoteOff <= 0) {
      freqs.fill(spec.baseFreq, relStart, length);
    } else {
      const r1 = Math.max(
        relStart,
        Math.min(length, idx(spec.noteOffTime + spec.releaseDur)),
      );
      if (r1 > relStart) {
        const ratio = spec.baseFreq / spec.freqAtNoteOff;
        fillGeometricRamp(
          freqs,
          relStart,
          r1,
          spec.freqAtNoteOff *
            Math.pow(
              ratio,
              (relStart * invSr - spec.noteOffTime) / spec.releaseDur,
            ),
          Math.pow(ratio, invSr / spec.releaseDur),
        );
      }
      if (length > r1) freqs.fill(spec.baseFreq, r1, length);
    }
  }
  return freqs;
}

// Multiply out[start..end) by exp(logPerUnit * depth * triWave(...)),
// the shape of the modLFO -> volume / filterFc factors. The triangle
// is piecewise linear, so the factor is geometric between kinks
// (phase 0.25 + 0.5k); it is resynced with the direct formula at each
// kink. Optional clamp bounds apply after the multiply (filter Fc).
function multiplyTriWaveExpFactor(
  out: Float32Array,
  start: number,
  end: number,
  depth: number,
  freqHz: number,
  delaySec: number,
  sampleRate: number,
  logPerUnit: number,
  clampMin = Number.NEGATIVE_INFINITY,
  clampMax = Number.POSITIVE_INFINITY,
): void {
  const step = 4 * freqHz / sampleRate; // |d(triWave)/di| between kinks
  let i = start;
  while (i < end) {
    const phase = freqHz * (i / sampleRate - delaySec);
    const p = phase - Math.floor(phase);
    const rising = p < 0.25 || p >= 0.75;
    const factor = Math.exp(logPerUnit * depth * triWave(phase));
    const ratio = Math.exp(
      logPerUnit * depth * (rising ? step : -step),
    );
    // Next kink phase strictly after the current phase.
    const kinkPhase = 0.25 + 0.5 * (Math.floor((phase - 0.25) / 0.5) + 1);
    let segEnd = Math.ceil((delaySec + kinkPhase / freqHz) * sampleRate);
    if (segEnd <= i) segEnd = i + 1;
    if (segEnd > end) segEnd = end;
    let v = factor;
    for (; i < segEnd; i++) {
      const x = out[i] * v;
      out[i] = x < clampMin ? clampMin : x > clampMax ? clampMax : x;
      v *= ratio;
    }
  }
}
import { TileMixCache, type TileMixEntryInput } from "./tile-mix-cache.ts";
import { isAudioWorkletUsable, WorkletEngine } from "./worklet-engine.ts";
import { WORKLET_MAX_VOICES } from "./worklet-protocol.ts";

/** Item 4 — curve scratch pool kinds (see the pool comment above the builders). */
type CurveKind = "gains" | "freqs" | "rates";
type CurveScratch = Record<CurveKind, Float32Array[]>;

/**
 * Grow-only scratch for one curve kind at one slot; returns a view of
 * exactly `length`. A detached buffer (worker transferable mode took it)
 * is detected via byteLength 0 and replaced, never handed out detached.
 * The returned view is scratch: the caller must consume it (copy /
 * transfer / render) before the same (kind, slot) is acquired again.
 */
function acquireCurveScratch(
  scratch: CurveScratch,
  kind: CurveKind,
  slot: number,
  length: number,
): Float32Array {
  const slots = scratch[kind];
  let buf = slots[slot];
  if (!buf || buf.byteLength === 0 || buf.length < length) {
    const cap = Math.max(length, (buf?.length ?? 0) * 2);
    buf = new Float32Array(cap);
    slots[slot] = buf;
  }
  return buf.subarray(0, length);
}

/** Per-tile mix phase timings filled by mixEntriesToBuffer (chunk-heavy logs). */
type MixTileDetail = {
  prepareMs: number;
  awaitMs: number;
  queueMs: number;
  postMs: number;
  workerMs: number;
  residualMs: number;
  copyBackMs: number;
  mainMs: number;
  usedWorker: boolean;
  /** Diagnostic: entry count / dest samples / source sample-frames sum. */
  entryCount?: number;
  destSamples?: number;
  srcSamplesSum?: number;
  transferable?: boolean;
  /** Ms from await resolve until copyBack start (should be ~0). */
  afterAwaitMs?: number;
  /** Snapshot of concurrent activity at mix start. */
  chunkBakeActive?: number;
  offlineRenderActive?: number;
  deferredBakes?: number;
  /** Main-thread combine of parallel partials (ms). 0 for single-worker mix. */
  combineMs?: number;
  /** Number of parallel parts used (1 = no split). */
  parts?: number;
  /** True when mixTimeSplit path was used instead of entry-split. */
  timeSplit?: boolean;
  /**
   * True when dest was a SharedArrayBuffer written in-place by workers
   * (MixResult.shared; combineMs ≈ 0, no large result transfer).
   */
  shared?: boolean;
};

// Re-export cache strategy API (backward compatible with previous player.ts exports).
export {
  bakeChannelMixForMode,
  type BakeNoteEntry,
  type CacheEntry,
  type CacheMode,
  type ChunkNoteEntry,
  type ChunkState,
  DEFAULT_CACHE_MODE,
  isChunkCacheMode,
  isMidiFileOnlyCacheMode,
  isRealtimeCacheMode,
  isSegmentCacheMode,
  isTiledCacheMode,
  isWorkletCacheMode,
  needsNoteOnDurations,
  type NoteOnEntry,
  type NoteOnEventEntry,
  type OpenChunk,
  type OpenSegment,
  type PendingChunk,
  type PendingOffItem,
  type PendingSegment,
  type SegmentChannelState,
  type SegmentNoteEntry,
  usesSimpleComplexNoteCache,
} from "./cache-strategy.ts";

/**
 * How worklet mode applies main-thread polyphony limits.
 * - "unlimited": only the processor hard ceiling (WORKLET_MAX_VOICES); long
 *   sustains keep sounding. Default — uses worklet headroom.
 * - "match": same maxVoices / maxPedalVoices rules and timing as other modes
 *   (enforceMaxVoices before noteOn). For A/B vs Web Audio paths.
 * - number: explicit main-thread cap for worklet only (still bounded by the
 *   processor hard ceiling).
 */
export type WorkletVoiceLimit = "unlimited" | "match" | number;

export class Player<
  TNote extends Note = Note,
  TChannel extends Channel<TNote> = Channel<TNote>,
> extends BasePlayer<TNote, TChannel> {
  cacheMode: CacheMode = DEFAULT_CACHE_MODE;
  /**
   * Worklet polyphony policy (see WorkletVoiceLimit).
   * Only consulted when cacheMode === "worklet".
   */
  workletVoiceLimit: WorkletVoiceLimit = "unlimited";
  /** AudioWorklet bridge when cacheMode === "worklet". */
  workletEngine: WorkletEngine | null = null;
  /**
   * Voices reserved between enforceMaxVoices and soundingNotes.add
   * (async sample upload window). Prevents parallel noteOn races from
   * exceeding workletVoiceLimit on the main-thread counter.
   */
  /** In-flight note groups (noteGroupId) between enforce and soundingNotes.add */
  workletPendingGroups: Set<number> = new Set();
  /** Main-thread polyphony diagnostics for worklet-perf log. */
  workletMainSteal = 0;
  workletPeakGroups = 0;
  workletPeakLayers = 0;
  // bigint key: (audioBufferId << 14) | (velocity * 128 + noteNumber)
  // One-level Map (no nesting). bigint avoids Number precision loss when
  // audioBufferId is large after the non-overlapping getVoiceId packing.
  // Simple-note cache (shared by note / segment / chunk / audio modes).
  // Notes with no pitch-bend / CC automation during their interval can be
  // fully baked once and reused (keyed by voice params + duration + channel
  // mix snapshot) instead of re-running the full noteOn path for every
  // identical onset -- including "note" mode playback and offline segment/
  // chunk/audio mixes.
  simpleNoteCache: boolean = true;
  simpleNoteSet: Set<number> = new Set();
  simpleNoteBufferCache: Map<string, AudioBuffer | Promise<AudioBuffer>> =
    new Map();
  /** Pre-sliced PCM for worker tile mix (see MixPcmCache). */
  mixPcmCache: MixPcmCache = new MixPcmCache();
  /**
   * Multi-note tile mix cache (pureTA path). Caches the final mixed
   * AudioBuffer for identical sets of simple notes so dense repeating
   * patterns skip mixEntriesToBuffer. See tile-mix-cache.ts.
   */
  tileMixCache: TileMixCache = new TileMixCache(384);
  /** Master switch for tile-level mix cache. */
  tileMixCacheEnabled: boolean = true;
  /**
   * Cap on simpleNoteBufferCache entries. Dense songs can fill 1000+ full
   * note AudioBuffers; peak RSS then triggers multi-second main-thread GC
   * pauses at the preroll boundary. 0 = unlimited (legacy).
   * 2048: logs showed ~1400 unique simple keys with maxSize=1024 → peak at
   * cap and mid-song eviction of prewarmed entries (miss≈1472). Prefer a
   * size that holds the song working set; eviction remains playhead-aware.
   */
  simpleNoteCacheMaxSize: number = 2048;
  // Pre-playback occurrence counts for simple-note cache keys (same key as
  // makeSimpleNoteKey). Keys that appear more than once are worth a separate
  // OfflineAudioContext bake + cache fill on first miss; unique keys stay on
  // the shared mix OAC path (scheduleSimpleNotesDirect) to avoid an extra
  // startRendering that would never be reused.
  simpleNoteCounts: Map<string, number> = new Map();
  /**
   * Song-time onsets (seconds) per simple-note cache key, ascending.
   * Built with buildSimpleNoteCounts(). Used by evictSimpleNoteCacheIfNeeded
   * to drop keys whose next use is furthest in the future (or never), so the
   * capped cache prefers buffers needed near the playhead.
   */
  simpleNoteOnsets: Map<string, number[]> = new Map();
  /**
   * Onsets keyed by {@link makeSimpleNoteReleaseKey} (stable identity without
   * fine detune / CC7/10/11 that drift between count-walk and live mix).
   * Playhead release uses this so cache entries still free after last use
   * even when the full cache key string does not match buildSimpleNoteCounts.
   */
  simpleNoteReleaseOnsets: Map<string, number[]> = new Map();
  /** Full cache key → release key (filled on insert / hit with note entry). */
  simpleNoteCacheReleaseKey: Map<string, string> = new Map();
  /**
   * Remaining planned uses per simple-note key (copy of simpleNoteCounts at
   * build time). Decremented on each real play/mix hit (not prewarm). When it
   * reaches 0 the buffer is dropped from simpleNoteBufferCache + mixPcmCache
   * so multi-use notes free memory after their last onset instead of only at
   * end-of-play / maxSize eviction.
   */
  simpleNoteRemaining: Map<string, number> = new Map();
  /**
   * Per duration-less simple-note key, the maximum durationTicks observed in
   * the song (capped by maxNoteBakeDuration). Notes that differ only in
   * duration share one cache entry baked to this max; shorter notes are
   * derived by prefix + release re-application.
   * Key = makeSimpleNoteKeyBase (no durTicks).
   */
  simpleNoteMaxDurTicks: Map<string, number> = new Map();
  /**
   * Secondary cache: derived shorter buffers from a max-duration primary bake.
   * Key = primaryKey + "|" + durationMs + "|" + soundOff flag.
   * Avoids re-running deriveShorterSimpleNote for the same (key, duration).
   */
  simpleNoteDerivedCache: Map<string, AudioBuffer> = new Map();
  /** Cap on simpleNoteDerivedCache entries (prefix buffers are smaller than primary). */
  simpleNoteDerivedCacheMax = 1024;
  /**
   * When true, simple-note cache keys use the song-measured max durationTicks
   * for the family instead of the individual note's duration. Default true.
   */
  simpleNoteShareByMaxDuration: boolean = true;
  /**
   * Velocity quantization step for simple-note cache keys (item 5).
   * Velocities are rounded to the nearest multiple of this step in the key,
   * and the bake renders at the quantized velocity (see
   * quantizedBakeVoiceParams), so key and bake always agree. The bake
   * re-resolves the voice at the quantized velocity through the soundfont
   * library, so a bank's own velocity modulators are honoured with their
   * real amounts — no need to set the step to 0/1 for such banks. (The
   * formula fallback velocityAdjustedVoiceParams hardcodes the SF2
   * defaults only and is wrong for them; see its comment.)
   * Set to 0 or 1 to disable (exact velocity).
   *
   * The step is defined in 7-bit units and scaled by velocityMax / 127,
   * so the same setting keeps ~32 bins (and the same relative error) for
   * MIDI 2.0 16-bit velocities too — quantization is defined on normalized
   * velocity, never on the raw 0–127 range. For MIDI 2.0, quantization is
   * not just an optimization but a precondition for caching: with 16-bit
   * velocities the exact-velocity key space (65536) almost never hits.
   *
   * Audibility (why step 4). Velocity drives two modulators, and the
   * quantization error shows up in both. The figures below are for the
   * SF2 *default* amounts (attenuation 960, filterFc -2400); a bank that
   * adds its own velocity modulators scales them — GeneralUser GS
   * "Stereo Grand" has effective amounts 1800 / -6200 (defaults plus
   * preset 840 / -3800), so its gain error is ~1.9x and its filter error
   * ~2.6x the default figures, and the measured true v=18→20 level
   * change there is +2.87 dB (not the +0.92 dB gain-only default figure).
   * - Gain (initialAttenuation): error = 20*log10(v/vq) dB, so it grows
   *   at low velocity — ≤ ~0.3 dB at v≥60, ~0.5 dB at v≈32, ~1 dB at
   *   v≈16 (larger only on near-silent notes).
   * - Filter (initialFilterFc): error = 2400/127 ≈ 18.9 cents per
   *   velocity unit — ≤ ~38 cents (2.2% in frequency) at step 4. The
   *   SF2 default modulator is switch-gated (inactive below velocity
   *   64), so the default error is 0 there; quantization never rounds
   *   across the switch threshold (see quantizedVelocity), which would
   *   otherwise jump the contribution by ~1190 cents. It shifts the
   *   whole filter envelope, not just a static cutoff.
   * Loudness JND is ~0.5–1 dB for isolated tones and ~1–3 dB for one
   * voice in a mix (simultaneous masking within critical bands plus
   * temporal masking); cutoff JND is ~1–3% isolated and ~2–4x higher
   * in polyphony. So step 4 is inaudible in a mix and borderline only
   * on very quiet notes in isolated A/B. The error is per-note random
   * (like tiny humanization), never a systematic level/brightness shift.
   * The filter shift is the real cost of quantization: gain error is in
   * principle mix-compensable (multiply by v/vq at mix time), filter
   * shift is not (it would need a re-bake or a per-note post-filter).
   * Step 2 is inaudible essentially everywhere but halves the key
   * saving; step 8 is defensible in dense mixes only (gain ≤1 dB for
   * v≥37, filter ≤76 cents).
   *
   * Benefit is file-dependent: files whose velocities are already coarse
   * (most game BGMs) gain ~0% at step 4, while files with dense velocity
   * variation gain up to ~64% fewer keys. Enabled at 4 after parts B/C
   * were verified working (2026-12-11 bench: B −37%/−41% bakeAvg on
   * gain-automated songs).
   */
  simpleNoteVelocityQuantStep = 4;
  /**
   * Maximum velocity of the current input: 127 for MIDI 1.0 (default),
   * 65535 for MIDI 2.0. Velocity quantization scales with this range.
   * (Full MIDI 2.0 support also needs parser / zone / controller-state
   * changes elsewhere; this field only keeps the cache quantization
   * range-agnostic.)
   */
  velocityMax = 127;
  /**
   * Seconds after a key's *last onset* (release-key timeline) that the buffer
   * is still considered in use. Default is sounding tail only:
   * `tileDuration + maxReleaseTailSec` (~1+8s). Future onsets are kept via the
   * onset list itself, not by inflating this past margin.
   * - `< 0` (default): auto sounding-tail margin
   * - `0`: free as soon as last onset is past the playhead
   * - `> 0`: explicit retain margin in seconds
   */
  simpleNoteCacheRetainPastSec: number = -1;
  /**
   * When false, {@link releasePastSimpleNoteCaches} is a no-op (chunk1-style
   * retention: only maxSize eviction / end-of-play clear free buffers).
   * Set false to A/B whether playhead release is the hit-rate regression.
   */
  simpleNoteCachePlayheadRelease: boolean = true;
  // Complex-note cache (shared by note / segment / chunk / audio modes).
  // Notes with identical in-interval automation (pitch bend / CC / sysEx
  // relative timeline) + voice / duration / onset channel state share one
  // OfflineAudioContext bake. Only keys that appear more than once are
  // cached (see complexNoteCounts / buildComplexNoteCounts) so one-shot
  // patterns never pay an extra Map + Promise indirection.
  complexNoteCache: boolean = true;
  complexNoteBufferCache: Map<string, AudioBuffer | Promise<AudioBuffer>> =
    new Map();
  complexNoteCounts: Map<string, number> = new Map();
  /** Same remaining-use bookkeeping as simpleNoteRemaining for complex keys. */
  complexNoteRemaining: Map<string, number> = new Map();
  // Runtime hit/miss counters for simpleNoteBufferCache / complexNoteBufferCache.
  // Reset at the start of each start() (before prewarm). Survives map.clear()
  // at end-of-song so post-playback logs still show rates even when
  // simpleCache size is 0. prewarm fills count as misses (first bake);
  // subsequent lookups/gets during play count as hits.
  simpleNoteCacheHits: number = 0;
  simpleNoteCacheMisses: number = 0;
  complexNoteCacheHits: number = 0;
  // Multi-use key, first bake (eligible for cache, not present yet).
  complexNoteCacheMisses: number = 0;
  // count <= 1: intentionally not cached (not a "miss" for hit-rate).
  complexNoteCacheUniqueBakes: number = 0;
  // Peak Map size observed while entries were inserted (post-play size may
  // be 0 after clearPlaybackCaches / resetAllStates).
  simpleNoteCachePeakSize: number = 0;
  complexNoteCachePeakSize: number = 0;
  // True while prewarmSimpleNoteCache is running (stats only).
  private noteCacheStatsInPrewarm: boolean = false;
  simpleNoteCachePrewarmMisses: number = 0;
  // True for offline mix bakers (segment/chunk/audio simple path).
  // setNoteAudioNode uses a leaner node graph (shared envelope gain,
  // no smoothing ramps, skip silent LFO/filter/pitch-env).
  offlineRenderOnly: boolean = false;
  noteOnDurations: number[] = [];
  noteOnEvents: (NoteOnEventEntry | undefined)[] = [];
  renderedAudioBuffer: AudioBuffer | null = null;
  isRendering: boolean = false;
  // audio mode
  audioModeBufferSource: AudioBufferSourceNode | null = null;
  audioWindowDuration: number = 4;
  // tiled modes (segment / chunk): shared window + classification
  tileDuration: number = 0.5;
  /** Merge consecutive ready tiles into one AudioBufferSourceNode. */
  mergeTilePlayback: boolean = true;
  mergeTileMax: number = 16;
  /** One tile for all channels (no per-channel tiles, no merge needed). */
  singleTileAllChannels: boolean = false;
  // Soft budget for chunk-tile bake cost (Σ noteDuration+releaseTail, complex weighted).
  // When a *new onset group* would push cumulative cost over budget, the open
  // chunk is closed and a new tile starts at that onset. Same-timestamp notes
  // (chords) always stay in one tile. Time-based tileDuration remains the hard
  // upper bound (default 1s). 0 disables cost-based split.
  // Typical single-note cost is often ~1–2 (duration + release tail). Dense
  // 1s windows can sum to 50+. Budget ~12–24 splits outliers without
  // one-note tiles. Tune from [midy] chunk-tile-shape costAvg / notesAvg.
  chunkCostBudget: number = 8;
  // Extra weight for complex (automation) notes in the cost estimate.
  chunkComplexCostWeight: number = 1.75;
  maxTiledNoteDuration: number = 4;
  /**
   * Upper bound (seconds, duration+releaseTail) for full-note offline bake.
   * Notes longer than this stay off longNoteBakedSet and play via worklet
   * hybrid (live and OfflineAudioContext) so 40s+ pads do not allocate
   * multi-MB PCM buffers. Must be >= maxTiledNoteDuration. 0 = no cap
   * (all long notes noteBake — memory heavy).
   */
  maxNoteBakeDuration: number = 12;
  /**
   * Ceiling (seconds) for extreme SF2 release tails used in classification
   * (and optionally playback). Units match `releaseVolEnv * envelopeCurve * 5`
   * (the same "releaseTail" used by tile cost / segment-classify).
   * Aligned with maxTiledNoteDuration so short MIDI notes with huge SF2
   * releases land cleanly in noteBake rather than adsFallback.
   * 0 = disable the numeric ceiling (classifyReleaseCap / playReleaseCap
   * become no-ops for the cap itself).
   */
  maxReleaseTailSec: number = 8;
  /**
   * When true, segment/chunk classification and tile cost estimates use
   * min(rawReleaseTail, maxReleaseTailSec). Sound is unchanged.
   * Default true — main lever against adsFallback from long SF2 releases.
   */
  classifyReleaseCap: boolean = true;
  /**
   * When true, offline ADSR buffers and related release curves also cap
   * wall-clock release to maxReleaseTailSec, then apply a short kill fade
   * (releaseKillMs). Can shorten intentionally long pad tails. Default false.
   */
  playReleaseCap: boolean = false;
  /**
   * When playReleaseCap is true, if release level is still above this
   * (dB relative to full scale) at the cap, force a rapid fade. Also used
   * as an early-exit target when the natural curve is already this quiet.
   */
  releaseFloorDb: number = -70;
  /** Duration of the rapid fade when playReleaseCap ends a release (ms). */
  releaseKillMs: number = 10;
  tiledBakedSet: Set<number> = new Set();
  /**
   * Timeline indices played via full-note offline bake (getNoteModeBuffer)
   * instead of realtime ADS / tiles:
   * - non-exclusive notes with
   *     maxTiledNoteDuration < duration+releaseTail <= maxNoteBakeDuration
   * - exclusive-class notes with choke time precomputed from the MIDI
   *   timeline (scheduled playback only; live realtime stays ADS)
   * Notes longer than maxNoteBakeDuration use worklet hybrid (not listed here).
   */
  longNoteBakedSet: Set<number> = new Set();
  /**
   * Optional bake duration override (seconds) per timeline index.
   * Set for exclusive-class notes truncated at the next same-class onset
   * so the offline buffer ends at the choke point.
   */
  noteBakeDurations: (number | undefined)[] = [];
  exclusiveChokeSet: Set<number> = new Set();
  /** Short release used when an exclusive note is truncated by a choke. */
  static readonly EXCLUSIVE_CHOKE_FADE_SEC = 0.008;
  tiledVoiceParams: (VoiceParams | null)[] = [];
  tiledVoices: (Voice | null)[] = [];
  // Program number per timeline noteOn, snapshotted in the cache walk.
  // Live channel program can be overwritten during the lookahead window
  // (e.g. a UI syncing program selectors), so tiled appends and noteOn
  // voice resolution must use this snapshot, not channel.programNumber.
  noteProgramNumbers: number[] = [];
  // segment mode
  segmentChannelStates: (SegmentChannelState | null)[] = [];
  segmentGeneration: number = 0;
  segmentWorkletNode: AudioWorkletNode | null = null;
  segmentWorkletReady: boolean = false;
  segmentStarts: number = 0;
  segmentWorkletTiles: number = 0;
  // Queue baked notes directly to the segment worklet, skipping tile mix.
  // Segment and chunk both bake ahead of playback (preroll / pipeline), so
  // neither mode is redundant yet: chunk flattens peak load, segment keeps
  // channel vol/pan/CC live. Actual segment playback goes through the
  // worklet mixer when this is on; equivalence with segment tiles and
  // chunk is covered by tools/compare-segment-chunk_test.ts.
  segmentNoteWorklet: boolean = true;
  // chunk mode
  // Chunk tiles are per channel (like segment): a tile's averaged FX
  // sends then only mix notes from one channel, so a high-send melody
  // channel no longer raises the reverb/chorus send of accompaniment
  // notes sharing the tile window.
  chunkChannelStates: ChunkState[] = [];

  chunkStateFor(channelNumber: number): ChunkState {
    if (this.singleTileAllChannels) channelNumber = 0;
    let state = this.chunkChannelStates[channelNumber];
    if (!state) {
      state = { openChunk: null, pending: [] };
      this.chunkChannelStates[channelNumber] = state;
    }
    return state;
  }

  allChunkPending(): PendingChunk[] {
    const all: PendingChunk[] = [];
    for (const state of this.chunkChannelStates) {
      if (state) all.push(...state.pending);
    }
    return all;
  }

  chunkPendingCount(): number {
    let n = 0;
    for (const state of this.chunkChannelStates) {
      if (state) n += state.pending.length;
    }
    return n;
  }
  chunkGeneration: number = 0;
  // --- Chunk pipeline A/B stats (reset each start(); realtime only) ---
  chunkBakeCount: number = 0;
  chunkBakeSumMs: number = 0;
  chunkBakeMaxMs: number = 0;
  private chunkBakeSamplesMs: number[] = [];
  private static readonly CHUNK_BAKE_SAMPLE_CAP = 512;
  chunkPureTaTiles: number = 0;
  chunkOacTiles: number = 0;
  /** Tiles that entered OAC because missCount>0 after simple bake attempts. */
  chunkOacFromMiss: number = 0;
  /** Tiles that entered OAC because complex notes used legacy schedule path. */
  chunkOacFromComplexLegacy: number = 0;
  /** Tiles that entered OAC because useTypedArraySimpleMix was off. */
  chunkOacFromNoTa: number = 0;
  chunkStarts: number = 0;
  chunkLateStarts: number = 0;
  chunkLateSumMs: number = 0;
  chunkLateMaxMs: number = 0;
  chunkDroppedLate: number = 0;
  /**
   * Live (post-preroll) tiles that baked with simple cache misses.
   * late/dropped can stay 0 while these still cause thin or silent audio.
   */
  chunkLiveColdTiles: number = 0;
  /** Sum of simpleMissesBaked on live cold tiles. */
  chunkLiveColdMissNotes: number = 0;
  /** Sum of simpleMissBakeMs on live cold tiles. */
  chunkLiveColdMissBakeMs: number = 0;
  /** Max simpleMissesBaked on a single live tile. */
  chunkLiveColdMaxMissNotes: number = 0;
  /** Max miss/(hit+miss+direct) ratio on a single live tile (0..1). */
  chunkLiveColdMaxMissRatio: number = 0;
  /**
   * debug: emit per-tile `live-cold-tile` when missBake >= this, or
   * miss ratio >= liveColdTileLogMinRatio, or missBakeMs >= liveColdTileLogMinMs.
   * Aggregate counters always accumulate when missBake > 0 on live tiles.
   */
  liveColdTileLogMinMisses: number = 4;
  liveColdTileLogMinRatio: number = 0.25;
  liveColdTileLogMinMs: number = 20;
  // Gate wait vs work for realtime chunk bakes (sums over tiles).
  chunkGateWaitSumMs: number = 0;
  chunkGateWaitMaxMs: number = 0;
  chunkWorkSumMs: number = 0;
  // --- diag: gateWait breakdown ---
  chunkGateWaitEnterCount: number = 0;
  chunkGateWaitDepthSum: number = 0;
  chunkGateWaitDepthMax: number = 0;
  chunkGateReasonActiveFull: number = 0;
  chunkGateReasonMixAwaiting: number = 0;
  chunkGateReasonHorizon: number = 0;
  chunkGateReasonPassBudget: number = 0;
  /** Live: deferred bake held because offline was active and tile not urgent. */
  chunkGateReasonLiveOfflineHold: number = 0;
  private chunkGateWaitSamplesMs: number[] = [];
  private static readonly GATE_WAIT_SAMPLE_CAP = 256;
  // --- diag: mix overhead ---
  chunkMixOverheadSumMs: number = 0;
  chunkMixOverheadMaxMs: number = 0;
  chunkMixHighOverheadTiles: number = 0;
  // --- diag: noteBake / drum path ---
  noteBakePathCount: number = 0;
  noteBakeAdsPathCount: number = 0;
  /** segment/chunk adsFallback (and similar) notes routed to worklet. */
  noteBakeWorkletHybridCount: number = 0;
  noteBakeRealtimeExclCount: number = 0;
  noteBakeDrumCount: number = 0;
  noteBakeDrumExclusiveCount: number = 0;
  noteBakeReleaseCappedCount: number = 0;
  noteBakeDrumReleaseCappedCount: number = 0;
  noteBakeEffectiveSum: number = 0;
  noteBakeDrumEffectiveSum: number = 0;
  // Bake-phase breakdown (sums over all tiles; realtime only).
  chunkBakeSimpleSumMs: number = 0;
  chunkBakeComplexSumMs: number = 0;
  chunkBakeMixSumMs: number = 0;
  chunkBakeOacSumMs: number = 0;
  /**
   * Per-note TypedArray simple-bake cost breakdown (sync + async + batch).
   * env: ADSR / filter / rate / channel-gain curves
   * alloc: createEmptyBuffer + src channel slice (memcpy of sample tables)
   * sample: resample+loop+gains(+filter) loop (main or worker wall)
   * pan: stereo pan expand after body render
   * Reset each start with other pipeline stats.
   */
  simpleBakeDetailNotes: number = 0;
  simpleBakeDetailSamples: number = 0;
  simpleBakeEnvSumMs: number = 0;
  simpleBakeAllocSumMs: number = 0;
  simpleBakeSampleSumMs: number = 0;
  simpleBakePanSumMs: number = 0;
  simpleBakeFilterNotes: number = 0;
  /** Sum of worker-side rate-curve build time (diag; excludes queue wait). */
  rateCurveWorkerMsSum: number = 0;
  /**
   * Chunk simple-miss path breakdown (diagnose bakeMax: main sync vs worker
   * batch vs serial getSimpleNoteBuffer). Reset each start via pipeline stats.
   * - sync: tryBakeSimpleNoteSync hit (main, no await). Skipped when
   *   preferWorkerBakeDuringLive so live misses can reach workerBatch.
   * - workerBatch: bakeSimpleNotesBatch used worker pool
   * - serial: sequential getSimpleNoteBuffer (Promise.all map or batch fallback)
   */
  simpleMissPathSyncNotes: number = 0;
  simpleMissPathWorkerBatchNotes: number = 0;
  simpleMissPathWorkerBatchJobs: number = 0;
  simpleMissPathSerialNotes: number = 0;
  simpleMissPathSerialMs: number = 0;
  simpleMissPathWorkerBatchMs: number = 0;
  simpleMissPathSyncMs: number = 0;
  // Mix-phase breakdown inside mixEntriesToBuffer (sums over tiles that used it).
  // prepare: getChannelData + optional slice + MixSourceEntry assembly
  // await:   postMessage round-trip + worker queue wait + structured clone
  // worker:  pure mix loop inside the worker (reported via MixResult.workerMs)
  // copyBack: result → AudioBuffer via copyToChannel
  // main:    main-thread mixSimpleBuffersTypedArray path (no worker)
  chunkMixPrepareSumMs: number = 0;
  chunkMixAwaitSumMs: number = 0;
  chunkMixWorkerSumMs: number = 0;
  /** Main-thread combine of parallel partials (from MixResult.combineMs). */
  chunkMixCombineSumMs: number = 0;
  /** Worker-path tiles that used mixParallel / mixTimeSplit (parts > 1). */
  chunkMixParallelTiles: number = 0;
  /** Worker-path tiles that used the time-split path. */
  chunkMixTimeSplitTiles: number = 0;
  /** Worker-path tiles that used SAB in-place dest (MixResult.shared). */
  chunkMixSharedTiles: number = 0;
  /** Sum of MixResult.parts over worker-path tiles (for partsAvg). */
  chunkMixPartsSum: number = 0;
  /** destSamples sum for worker tiles with parts > 1. */
  chunkMixDestSumParallel: number = 0;
  /** destSamples sum for worker tiles with parts <= 1. */
  chunkMixDestSumSerial: number = 0;
  /** Worker-path tile counts split by parts (serial vs parallel). */
  chunkMixSerialTiles: number = 0;
  /**
   * Worker mix returned a result but copyBack / post-processing threw and
   * the tile fell back to main-thread mix (e.g. SAB view rejected by
   * copyToChannel). debug summary exposes this as fallbackTiles.
   */
  chunkMixWorkerFallbackTiles: number = 0;
  /** Pool queue wait before postMessage (from MixResult.queueMs). */
  chunkMixQueueSumMs: number = 0;
  /** Main-thread postMessage call duration (from MixResult.postMs). */
  chunkMixPostSumMs: number = 0;
  /**
   * await - queue - post - worker. Covers reply transfer, event-loop delay,
   * and any main-thread busy time before the mix promise resolves.
   */
  chunkMixResidualSumMs: number = 0;
  /**
   * Per-tile residual samples (worker-path only). Used for residualP50/P95
   * and correlation summaries even when debugDetail is off.
   */
  chunkMixResidualSamplesMs: number[] = [];
  /** Tiles with residualMs >= residualWarnMs. */
  chunkMixHighResidualTiles: number = 0;
  /** Rate-limit for play-time mix-residual warnings (debug, not debugDetail). */
  private mixResidualWarnCount: number = 0;
  /** Cap play-time residual warnings per play (avoids console flood). */
  mixResidualWarnMax: number = 40;
  /** Threshold (ms) for residual warn + highResidualTiles. */
  residualWarnMs: number = 40;
  /**
   * High-residual tile classification (worker path).
   * path-wait: residual dominates (event-loop / reply lag / pile-up)
   * worker: workerMs is the largest piece
   * prepare: prepareMs dominates among prepare/worker/residual
   * mixed: no single dominant factor
   */
  private mixResClassPathWait = 0;
  private mixResClassWorker = 0;
  private mixResClassPrepare = 0;
  private mixResClassMixed = 0;
  /** Sum/peak of deferredBakes snapshot on high-residual tiles. */
  private mixResHighDeferredSum = 0;
  private mixResHighDeferredPeak = 0;
  /** Sum/peak of chunkBakeActive on high-residual tiles. */
  private mixResHighChunkBakeSum = 0;
  private mixResHighChunkBakePeak = 0;
  /** afterAwait sum (promise resolve → copyBack start). */
  private mixResAfterAwaitSumMs = 0;
  // Running sums for residual correlation (worker tiles only).
  private mixResCorrN: number = 0;
  private mixResCorrSumR: number = 0;
  private mixResCorrSumE: number = 0;
  private mixResCorrSumS: number = 0;
  private mixResCorrSumRE: number = 0;
  private mixResCorrSumRS: number = 0;
  private mixResCorrSumE2: number = 0;
  private mixResCorrSumS2: number = 0;
  private mixResCorrSumR2: number = 0;
  chunkMixCopyBackSumMs: number = 0;
  chunkMixMainSumMs: number = 0;
  /** Ms spent in Float32Array.slice during prepare. */
  chunkMixPrepareSliceSumMs: number = 0;
  /** Ms spent assembling MixSourceEntry objects (excl. slice). */
  chunkMixPrepareAssemblySumMs: number = 0;
  /** Entries that took the slice/trim path. */
  chunkMixPrepareSliceEntries: number = 0;
  /** Entries that reused the live channel view (no slice). */
  chunkMixPrepareViewEntries: number = 0;
  /** Total bytes allocated by slice (left+right+gainCurve). */
  chunkMixPrepareSliceBytes: number = 0;
  /** Sum of copyLen across prepared entries (sample-frames). */
  chunkMixPrepareCopySamples: number = 0;
  /** Sum of full source channel lengths for prepared entries. */
  chunkMixPrepareSrcSamplesFull: number = 0;
  /** Sum over tiles of unique AudioBuffers referenced in prepare. */
  chunkMixPrepareUniqueBufSum: number = 0;
  /** Entries whose AudioBuffer appeared more than once in the same tile. */
  chunkMixPrepareDupEntries: number = 0;
  chunkMixWorkerTiles: number = 0;
  chunkMixMainTiles: number = 0;
  chunkMixEntriesSum: number = 0;
  /** Per-tile mixMs samples (for P50/P95 of mix alone). */
  private chunkMixSamplesMs: number[] = [];
  /** Sum of mix entry counts (for cost model: ms/entry). */
  chunkMixEntryCountSum: number = 0;
  /** Sum of dest sample-frames across mixed tiles. */
  chunkMixDestSamplesSum: number = 0;
  /** Sum of source sample-frames (all entries) across mixed tiles. */
  chunkMixSrcSamplesSum: number = 0;
  /** Max observed mixMs in this play. */
  chunkMixMaxMs: number = 0;
  // Per-tile composition stats (sums over tiles; realtime only).
  chunkBakeNoteCountSum: number = 0;
  chunkBakeComplexCountSum: number = 0;
  chunkBakeSumNoteDuration: number = 0;
  chunkBakeSumCost: number = 0;
  // Cap concurrent OfflineAudioContext work. iOS Safari retains OAC / rendered
  // AudioBuffer memory aggressively; Promise.all over many complex notes in
  // one chunk was creating dozens of OACs at once and crashing the tab.
  // Logic (what gets baked) is unchanged -- only peak concurrency.
  maxConcurrentOfflineRenders: number = 1;
  private offlineRenderActive: number = 0;
  private offlineRenderWaiters: Array<() => void> = [];
  // Cap concurrent realtime chunk tile bakes (pure-TA + OAC). Without this,
  // hundreds of renderChunkBuffer() calls race the worker pool / OAC gate and
  // wall-clock "bake" times become mostly queue-wait → late/dropped starts.
  // 0 = unlimited (legacy). 2 overlaps ~30–70ms pureTA tiles so deferred
  // drains faster than the playhead after dense schedule passes.
  maxConcurrentChunkBakes: number = 2;
  /**
   * During live playback (isPlaying && !preroll), cap concurrent chunk bakes
   * to this value (min'd with maxConcurrentChunkBakes). Keeps mix onmessage
   * residual down when bake completion and offline work would otherwise
   * contend with worker mix replies. Preroll / offline export still use
   * maxConcurrentChunkBakes. 1 = one bake at a time while playing.
   */
  maxConcurrentChunkBakesLive: number = 1;
  /**
   * Live-only: when offlineRenderActive > 0, only promote deferred tiles
   * whose chunkStart is within this many seconds of the playhead. Far
   * horizon bakes wait until offline is idle so mix residual stays low.
   * 0 = do not special-case offline (legacy). Default 2s.
   */
  chunkBakeLiveOfflineUrgencySec: number = 2;
  /**
   * Extra gate waiters allowed beyond maxConcurrentChunkBakes.
   * 0 = never block on the bake gate during live play: only start a bake
   * when an active slot is free; otherwise stay on deferredChunkBakes.
   * This prevents depthAvg 20–60 multi-second gateWait convoys when the
   * pump promotes faster than tiles finish. Preroll/offline still use the
   * gate (awaited) and may queue. Default 0 (bounded).
   */
  maxChunkBakeWaiters: number = 0;
  private chunkBakeActive: number = 0;
  // Waiters woken in chunkStart ascending order (near playhead first).
  private chunkBakeWaiters: Array<{ chunkStart: number; resolve: () => void }> =
    [];
  // Only start baking a closed tile when
  //   chunkStart <= currentTime() + chunkBakeHorizonSec
  // (realtime playback). 0 = bake immediately on close (legacy).
  // Preroll / offline always bake immediately.
  chunkBakeHorizonSec: number = 6;
  // Near-window inside the horizon: bake-now only when
  //   chunkStart <= currentTime() + chunkBakeNearSec
  // Tiles in (near, horizon] stay deferred until the playhead approaches.
  // IMPORTANT: near must be comfortably larger than typical tile bake wall
  // time, or tiles start baking after their scheduled start → late/drop.
  // With bakeAvg often 100–300ms but bakeMax multi-second under miss storms,
  // a small near (e.g. 2s) at preroll boundaries caused worse audible gaps.
  // 0 = disabled (any in-horizon tile is bake-now candidate; rate limit alone
  // controls stampede). Prefer maxChunkBakeStartsPerPass over a tight near.
  chunkBakeNearSec: number = 0;
  // Max bake-now kicks (closeChunk + pumpDeferred promotions) per
  // scheduleTimelineEvents / updateChunkPipeline pass. Prevents a single
  // tight loop from starting dozens of bakes at the preroll boundary.
  // Primary anti-stampede control when near is 0. 0 = unlimited (legacy).
  // 3: one schedule/update tick can promote several deferred tiles (was 1 →
  // deferredN climbed to 60+ while playhead advanced → late/dropped).
  maxChunkBakeStartsPerPass: number = 5;
  // Counter for the current pass; reset by beginChunkBakePass().
  private chunkBakeStartsThisPass: number = 0;
  // Throttle close-chunk console.warn (DevTools stack traces are expensive).
  private closeChunkLogCount: number = 0;
  // Prefer earlier chunkStart when multiple tiles wait on the bake gate.
  chunkBakePriorityByStart: boolean = true;
  // True while prerollTiledPipeline is running (horizon bypass).
  private chunkPrerollActive: boolean = false;
  // Tiles closed beyond the horizon; promoted by pumpDeferredChunkBakes().
  private deferredChunkBakes: Array<{
    chunkStart: number;
    chunk: OpenChunk;
    pending: PendingChunk;
    state: ChunkState;
    resolve: (buffer: AudioBuffer | null) => void;
    reject: (err: unknown) => void;
  }> = [];

  // Debug / experiment: mix cached simple-note AudioBuffers by direct
  // TypedArray addition instead of scheduling AudioBufferSourceNodes into
  // OfflineAudioContext + startRendering. Complex notes and uncached
  // simple misses still go through OAC. Set false to force the legacy OAC
  // mix path for A/B comparison.
  useTypedArraySimpleMix: boolean = true;

  // Switch for simple-note full bake path.
  // true  → TypedArray (no Offline OAC) when simple + modulationDepthMSB === 0
  // false → always use the OfflineAudioContext path
  useTypedArraySimpleNoteBake: boolean = true;

  // Switch for chunk simple-cache-miss handling.
  // true  → bake miss via getSimpleNoteBuffer (TypedArray path when enabled)
  //         and TypedArray-mix into the chunk; avoids scheduleSimpleNotesDirect
  //         OAC for pure-simple chunks.
  // false → legacy: realtime misses / one-shot offline misses go through
  //         scheduleSimpleNotesDirect on a shared OfflineAudioContext.
  useTypedArrayChunkSimpleMiss: boolean = true;

  // Switch for chunk complex-note handling.
  // true  → bake each complex note via getComplexNoteBuffer, then TypedArray-mix
  //         into the chunk (same pattern as segment). Eliminates tile-level
  //         OfflineAudioContext when combined with useTypedArrayChunkSimpleMiss.
  // false → legacy: scheduleComplexNotesDirect on a shared OfflineAudioContext.
  useTypedArrayChunkComplexBake: boolean = true;

  // Almost-simple pan (CC10-only in-interval automation) on the TypedArray
  // simple path. Set false to force pan notes through the legacy complex OAC
  // path.
  useAlmostSimplePan: boolean = true;

  // Almost-simple pitch bend (in-interval pitch-bend only, optionally with
  // gain/pan almost-simple controllers) on the TypedArray simple path.
  // Uses a per-sample playback-rate curve during renderSampleTypedArray so
  // the volume envelope stays in real time (SF2-compatible) while sample
  // position advances with the bend. Set false to force bend notes through
  // the legacy complex OAC path.
  useAlmostSimplePitchBend: boolean = true;

  // Offload tile-level TypedArray mix (simpleHits + complexBufs → dest) to a
  // Web Worker pool. This is the primary worker path for segment / chunk:
  // one (or a few parallel) postMessage(s) per tile, not per note.
  // Restores multi-core utilisation lost when moving from OfflineAudioContext
  // to single-threaded TypedArray loops.
  // false → always mix on the main thread (A/B / debugging).
  useWorkerTypedArrayMix: boolean = true;

  // Worker pool size. 0 = auto (hardwareConcurrency).
  workerPoolSize: number = 0;

  // Prefer Transferable ArrayBuffers when posting mix / sample-render jobs
  // (zero-copy). Default false (structured clone) for safer ownership; set
  // true once call sites no longer need the source Float32Arrays after post.
  useWorkerTransferable: boolean = true;

  // Min number of mix entries before a worker is used (below this the
  // postMessage overhead dominates). Applies to tile-level mix only.
  // 1 = offload almost every pureTA tile mix (entriesAvg ~10–15). Was 4,
  // which still left most short tiles on the main thread (mainTiles ≫ workerTiles).
  workerMixMinEntries: number = 1;
  /**
   * Cap parallel parts for tile mixParallel / mixTimeSplit when the SAB
   * dest path is usable. 0 = auto (up to pool size). 1 = single-worker
   * mix. Default 2. Without SAB, mixParallelMaxPartsNoSharedDest applies.
   *
   * 2026-11 chunk/op1a benches: parts=2/4 regressed vs parts=1 because
   * each slice structured-cloned overlapping source PCM into every worker.
   * Item 2 (source PCM sharing, 2026-12) registers sources once per worker
   * and sends only id + offset/len + gain per tile. Tasogare bench
   * (2026-12-11): sharing off/parts=1 bakeAvg 49.0, liveCold 211;
   * sharing on/parts=1 39.2 / 205, liveColdMiss 375; parts=2 32.3 / 179,
   * liveColdMiss 315; parts=4 31.9 / 181, liveColdMiss 318. Parts=2 and 4
   * were effectively tied, so the default is the more conservative 2
   * (less per-worker source registration and CPU contention).
   * Applied on getBakeWorkerPool().
   */
  mixParallelMaxParts: number = 1;

  /**
   * Cap parallel parts when the SAB dest path is not usable (no
   * cross-origin isolation, or useSharedDestMix=false). Kept separate
   * because the non-SAB path pays partial result transfer +
   * placement/combine. Tasogare bench (2026-12-11): parts=1 bakeAvg 44.2,
   * liveColdMiss 383; parts=2 34.2 / 315; parts=4 44.9 / 387. Default 2;
   * 0 = auto (up to pool size). Applied on getBakeWorkerPool().
   */
  mixParallelMaxPartsNoSharedDest: number = 1;

  /**
   * When true (default), tile time-split mix may write a SharedArrayBuffer
   * dest in-place (no large result transfer / combine) when the page is
   * cross-origin isolated. Set false to force the copy path for A/B benches.
   *
   * Only applies when mixTimeSplit runs with parts > 1. Single-worker
   * pool.mix does not use the shared dest. Keep true in production: no
   * cost when parts=1, and required for any future parallel opt-in.
   * Applied to BakeWorkerPool.preferSharedDest on getBakeWorkerPool().
   */
  useSharedDestMix: boolean = true;

  /**
   * When true (default), tile mix sources are registered once per worker
   * (by id) and later tiles send only id + offset/len + gain (item 2:
   * source PCM sharing). This removes the per-tile structured clone of
   * overlapping source PCM that made mixParallelMaxParts=2/4 slower than 1.
   * Set false to force the old per-tile clone/transfer path for A/B benches.
   * Applied to BakeWorkerPool.useSharedSourceMix on getBakeWorkerPool().
   */
  useSharedSourceMix: boolean = true;
  /**
   * Mix source PCM in SharedArrayBuffer (when cross-origin
   * isolated): workers share one copy instead of per-worker
   * registration clones, so parallel mix parts scale. Set false
   * for A/B benches. Applied to mixPcmCache in getBakeWorkerPool.
   */
  useSharedSourcePcm: boolean = true;
  /**
   * Prefer the worker already holding a tile's source PCM for mix
   * jobs (registration clones once per pool, not per worker).
   * Set false for A/B benches.
   */
  useWorkerMixAffinity: boolean = true;
  /**
   * Max tiles per mixBatch postMessage. Larger batches cut
   * per-tile residual/post overhead but delay the first tile in
   * the batch. Default 16.
   */
  mixBatchMaxTiles: number = 16;
  /**
   * Dispatch mix batches concurrently instead of awaiting each
   * batch before sending the next. Set false for A/B benches.
   */
  mixBatchParallelFlush: boolean = false;
  /**
   * Yield to the macrotask queue after each note prepare so
   * worker mix onmessage can run. A microtask yield does not
   * let message events through. Set false for A/B benches.
   */
  prepareMacrotaskYield: boolean = false;
  /**
   * Send a volume-envelope spec to the bake worker instead of a
   * precomputed gain curve; the worker builds the curve.
   * Set false for A/B benches.
   */
  useWorkerCurveGen: boolean = true;
  /**
   * Send the vibrato/modLFO/modEnv rate spec to the bake worker
   * instead of building the rate curve on main. Independent of
   * useWorkerCurveGen (gain/filter) so benches can isolate it.
   * Set false for A/B benches.
   */
  useWorkerRateCurveGen: boolean = true;
  /** Max concurrent note bakes during prewarm. 0 = pool size. */
  prewarmConcurrency: number = 0;

  /**
   * During live playback, only offload tile mix to the worker when the tile
   * has at least this many entries. Smaller tiles mix on main (sync).
   * 0 = fall back to workerMixMinEntries. Default 12.
   */
  workerMixMinEntriesLive: number = 1;
  /** Diag: live mix path decisions this run. */
  liveMixOnMainCount: number = 0;
  liveMixWorkerCount: number = 0;
  liveMixSkipNotRealtime: number = 0;

  /**
   * When true, allow tile-level TypedArray mix to use the worker pool even
   * during live realtime playback (not only preroll / offline).
   *
   * Default false: live mix stays on the main thread. Worker await residual
   * was measured ~130ms/tile (work ~12ms) and could dominate bakeAvg / late.
   *
   * Set true when minimising main-thread occupancy matters more than
   * per-tile latency (e.g. games sharing the main thread). Pair with
   * useWorkerTypedArrayMix=true and a small workerMixMinEntries.
   */
  preferWorkerMixDuringLive: boolean = true;

  /**
   * When true, allow simple-note TypedArray sample bake to use the worker
   * pool during live realtime (miss bakes / batch). Default false keeps
   * short live note bakes on main to avoid multi-second onmessage residual.
   *
   * Long almost-simple pitch-bend notes already prefer the worker even when
   * this is false (main variable-rate loops can block 1–2s).
   */
  preferWorkerBakeDuringLive: boolean = true;

  /**
   * Chunk mode: bake simple notes dry (no channel vol/pan/expression in the
   * buffer) and apply those at tile mix time. Shared dry keys then hit across
   * different onset volumes/pans/expressions.
   *
   * Mid-note volume/expression (CC7/CC11) curves are also kept dry: the note
   * body is unity-gain and the per-sample gain curve is applied at mix time
   * (`gainCurve` on MixSourceEntry). This avoids gain-fingerprint key splits
   * from CC11 steps/ramps while preserving the trajectory.
   *
   * Mid-note pan (CC10) still bakes with channel mix (almost-simple pan) so
   * stereo balance curves stay inside the buffer.
   */
  useChunkDrySimpleMix: boolean = true;

  // Offload pure TypedArray simple-note sample render (resample + loop +
  // optional lowpass + gains) to the worker pool. Curve computation stays
  // on main. For segment/chunk tile misses, bakeSimpleNotesBatch packs all
  // simple misses into one postMessage (not per-note) so residual stays low
  // without flooding the pool queue.
  useWorkerSimpleNoteBake: boolean = true;

  private bakeWorkerPool: BakeWorkerPool | null = null;

  // Main-thread WASM single-note render (sc_render_sample). Lazily
  // instantiated once (fire-and-forget from preloadSamples); until it is
  // ready, renderSampleTypedArray stays on the JS loop. Old embedded
  // binaries without sc_render_sample are detected and never retried.
  // The worker pool has its own per-worker instance with the same rule.
  private renderWasmExports: {
    sc_render_sample: (...args: number[]) => void;
    memory: WebAssembly.Memory;
  } | null = null;
  private renderWasmReady = false;
  private renderWasmInitStarted = false;
  private renderWasmUnavailable = false;
  /**
   * Pending tile-level mix jobs waiting for mixBatch (up to
   * BakeWorkerPool.MAX_TILES_PER_MIX_BATCH). Single-job path flushes
   * immediately via pool.mix — never setTimeout(0) coalesce.
   */
  private mixBatchQueue: {
    entries: MixSourceEntry[];
    destLen: number;
    destChCount: 1 | 2;
    transferable: boolean;
    resolve: (r: MixResult) => void;
    reject: (e: Error) => void;
  }[] = [];
  private mixBatchFlushing: boolean = false;

  /**
   * In-flight worker tile mixes (awaiting onmessage). While > 0, defer starting
   * new chunk bakes so long main-thread bake work does not starve mix replies
   * (residual = await - queue - post - worker).
   */
  private mixAwaitingCount: number = 0;

  // Simple-note prewarm budget (start() before playNotes / preroll).
  // Pre-start order is intentional: simple keys first, then tiled preroll for
  // the same head window (see start() + playNotes). Tile vs non-tile bake
  // paths stay distinct; only the priority window is shared.
  // Phase 1: keys whose earliest onset falls in the song-head window
  // (prewarmSimpleHeadSec; 0 = auto, see below).
  // Head keys use prewarmSimpleHeadMinCount (default 1 = include one-shots).
  // Phase 2: remaining multi-use keys (prewarmSimpleMinCount) if budget left.
  // Phase 3: remaining one-shot keys, earliest onset first, while budget
  // and cache capacity remain. Songs made mostly of one-shot keys would
  // otherwise leave most of the budget unused and miss live all through.
  // Within each phase: earliest onset first, then frequency desc.
  // Stops when wall time exceeds prewarmSimpleMaxSec (0 = no limit).
  // Wall-clock budget for prewarm (seconds). 0 = bake all candidates.
  // Prefer a value at least around prerollSec (or a bit higher) so the head
  // window is mostly filled before preroll/live; a thin budget leaves first-
  // seen simple keys to be baked during preroll or early playback and raises
  // early lag / bake spikes. Default 8s is intentionally above prerollSec=4.
  prewarmSimpleMaxSec: number = 8;
  // Min appearances for post-head (phase 2) keys. Default: multi-use only.
  prewarmSimpleMinCount: number = 2;
  // Phase 3: after head + multi-use keys, spend leftover budget on
  // one-shot keys (earliest onset first), bounded by cache capacity so
  // they cannot evict head/multi-use entries.
  prewarmSimpleFillSingles: boolean = true;
  // Song-time window (seconds) for phase-1 priority. 0 = auto:
  //   prerollSec > 0  → prerollSec + tileDuration  (align with tiled head)
  //   prerollSec <= 0 → lookAhead + maxTiledNoteDuration (legacy fallback)
  // Explicit > 0 overrides auto (A/B or non-tiled tuning).
  prewarmSimpleHeadSec: number = 0;
  // Min appearances inside the head window (1 = include one-shot keys).
  prewarmSimpleHeadMinCount: number = 1;

  // Song-time window (seconds) to fully bake before arming the playback clock.
  // Only applies to segment/chunk modes. 0 = disable preroll.
  // When > 0, simple prewarm phase-1 auto head uses prerollSec + tileDuration
  // so start-before work shares one time axis (simple keys → tiles).
  // Light songs finish early; heavy songs wait up to prerollMaxMs.
  prerollSec: number = 4;
  // Wall-clock cap for preroll bake (ms). 0 = no cap.
  prerollMaxMs: number = 0;
  // Song time up to which tiled notes were already queued/baked in preroll.
  // scheduleTimelineEvents skips appendTo*Queue for tiled notes with t < this
  // so preroll tiles are not duplicated. Reset on stop / non-tiled play.
  prerollUntilSongTime: number = 0;
  // Peak prerollUntilSongTime this play (survives end-of-song reset for stats).
  prerollUntilPeak: number = 0;
  // Soft cap on notes per chunk tile. When adding a *new onset group* would
  // exceed this, close and start a new tile (same-timestamp chords stay).
  // 0 = disabled. Guards against one huge dense chord/arpeggio tile.
  maxChunkNotes: number = 18;
  // Log a detailed breakdown when a single tile bake exceeds this (ms).
  // Fired under `debug` alone (does not require debugDetail).
  // 0 = disable. Default 40 catches current bakeMax outliers (~45ms); raise
  // to 1500+ only when hunting multi-second miss storms.
  chunkBakeHeavyThresholdMs: number = 40;
  // --- Main-thread lag diagnostics (preroll-boundary / residual hunt) ---
  // Periodic setTimeout(0) probe while playing; logs when the timer fires
  // later than eventLoopLagWarnMs (main thread was busy).
  eventLoopLagProbeMs: number = 50;
  eventLoopLagWarnMs: number = 100;
  private eventLoopLagProbeTimer: number | null = null;
  private eventLoopLagProbeActive: boolean = false;
  /** setTimeout probe samples this play (event-loop health). */
  eventLoopLagSamples: number = 0;
  /** Sum of (observed - interval) ms; excess only (clamped >= 0). */
  eventLoopLagExcessSumMs: number = 0;
  eventLoopLagExcessMaxMs: number = 0;
  /** Count of samples with excess >= eventLoopLagWarnMs. */
  eventLoopLagWarnCount: number = 0;
  /** Main-thread time in scheduleTimelineEvents this play. */
  playMainSchedSumMs: number = 0;
  playMainSchedCount: number = 0;
  playMainSchedMaxMs: number = 0;
  // Song-time window where scheduleTimelineEvents / closeChunk get verbose logs.
  diagSongTimeLo: number = 19;
  diagSongTimeHi: number = 25;
  // [diag] Extra instrumentation (A–F).
  //   debug       = summary / end-of-play / errors (default quiet)
  //   debugDetail = per-note / per-tile / noisy pipeline traces
  // Throttle counters keep DevTools from stalling on dense songs.
  /**
   * Play-time verbose traces (non-tiled noteOn, tile-bake-detail, backlog,
   * play-loop, mix-residual, close-chunk, …).
   * End-of-play summaries stay on `debug` alone.
   */
  debugDetail: boolean = false;
  /** Log every Nth tile-bake-detail (1 = all). Also always logs when workMs>=tileBakeDetailMinMs or complexCount>0. */
  tileBakeDetailEveryN: number = 10;
  /** Always emit tile-bake-detail when work phase exceeds this (ms). */
  tileBakeDetailMinMs: number = 80;
  /**
   * Always emit tile-bake-detail (with mix sub-breakdown) when mixMs exceeds
   * this, even if total workMs is below tileBakeDetailMinMs. Catches
   * mix-dominated tiles that would otherwise only appear in every-Nth samples.
   */
  mixDetailMinMs: number = 15;
  private tileBakeDetailCount: number = 0;
  /** Log every Nth complex-one bake (1 = all). */
  complexOneLogEveryN: number = 5;
  private complexOneLogCount: number = 0;
  /** Min ms between backlog logs during updateChunkPipeline. */
  backlogLogIntervalMs: number = 500;
  private lastBacklogLogMs: number = 0;
  /** Cap simple-cache-evict logs per play (Map can thrash). */
  simpleCacheEvictLogMax: number = 30;
  private simpleCacheEvictLogCount: number = 0;
  /** Cap mix-path logs per play (main path is hot). */
  mixPathLogMax: number = 40;
  private mixPathLogCount: number = 0;

  constructor(
    audioContext: AudioContext | OfflineAudioContext,
    options?: {
      activeChannelNumbers?: Iterable<number>;
      offlineRenderOnly?: boolean;
    },
  ) {
    super(audioContext, options);
    this.cacheMode = DEFAULT_CACHE_MODE;
    this.offlineRenderOnly = options?.offlineRenderOnly ?? false;
  }
  // Serialize OfflineAudioContext work across the whole Player.
  //
  // Always waits for a slot. Sibling bakers (chunk / segment / prewarm /
  // note-mode) therefore cannot pile up N OfflineAudioContexts after the
  // first one yields on await — the previous depth>0 early-return did that
  // because depth stayed raised while scheduleTimelineEvents closed the
  // next tiles.
  //
  // Nested per-note bakes from inside an already-held slot MUST NOT call
  // this method (deadlock at maxConcurrentOfflineRenders === 1). They go
  // through renderEntryAudioBufferUngated via fromOuterSlot on
  // getSimpleNoteBuffer / getComplexNoteBuffer. A global "in slot" flag
  // would look held to sibling note-mode bakes too; the opt-in argument
  // is scoped to the call, not to the Player instance.
  protected async runWithOfflineRenderGate<T>(
    fn: () => Promise<T>,
  ): Promise<T> {
    const max = Math.max(1, this.maxConcurrentOfflineRenders | 0);
    while (this.offlineRenderActive >= max) {
      await new Promise<void>((resolve) => {
        this.offlineRenderWaiters.push(resolve);
      });
    }
    this.offlineRenderActive++;
    try {
      return await fn();
    } finally {
      this.offlineRenderActive--;
      const next = this.offlineRenderWaiters.shift();
      if (next) next();
    }
  }

  // Serializes/limits concurrent realtime chunk tile bakes so pure-TA tiles
  // cannot stampede the worker mix pool. forAudioOffline (song export) skips
  // this gate. maxConcurrentChunkBakes <= 0 → pass-through (unlimited).
  // When chunkBakePriorityByStart is true, waiters are released in ascending
  // chunkStart order so tiles nearer the playhead run before distant ones.
  protected async runWithChunkBakeGate<T>(
    fn: () => Promise<T>,
    chunkStart = 0,
  ): Promise<T> {
    const max = this.maxConcurrentChunkBakes | 0;
    if (max <= 0) return await fn();

    const tEnter = performance.now();
    let blocked = false;
    let depthAtEnter = 0;

    while (this.chunkBakeActive >= max) {
      if (!blocked) {
        blocked = true;
        depthAtEnter = this.chunkBakeWaiters.length;
        this.chunkGateWaitEnterCount++;
        this.chunkGateReasonActiveFull++;
        this.chunkGateWaitDepthSum += depthAtEnter;
        if (depthAtEnter > this.chunkGateWaitDepthMax) {
          this.chunkGateWaitDepthMax = depthAtEnter;
        }
        if (this.debug && this.debugDetail && depthAtEnter >= 1) {
          let oldest = chunkStart;
          for (let i = 0; i < this.chunkBakeWaiters.length; i++) {
            const s = this.chunkBakeWaiters[i].chunkStart;
            if (s < oldest) oldest = s;
          }
          console.warn(
            `[midy] gate-wait-enter | chunkStart=${chunkStart.toFixed(2)}s ` +
              `active=${this.chunkBakeActive}/${max} ` +
              `waiters=${depthAtEnter} ` +
              `oldestWaiter=${oldest.toFixed(2)}s ` +
              `mixAwaiting=${this.mixAwaitingCount} ` +
              `priorityByStart=${this.chunkBakePriorityByStart}`,
          );
        }
      }
      await new Promise<void>((resolve) => {
        this.chunkBakeWaiters.push({ chunkStart, resolve });
      });
    }

    const waited = blocked ? performance.now() - tEnter : 0;
    if (blocked) {
      if (this.chunkGateWaitSamplesMs.length < Player.GATE_WAIT_SAMPLE_CAP) {
        this.chunkGateWaitSamplesMs.push(waited);
      }
      if (this.debug && this.debugDetail && waited >= 30) {
        console.warn(
          `[midy] gate-wait-exit | chunkStart=${chunkStart.toFixed(2)}s ` +
            `waited=${waited.toFixed(1)}ms ` +
            `depthAtEnter=${depthAtEnter} ` +
            `activeNow=${this.chunkBakeActive}/${max} ` +
            `waitersLeft=${this.chunkBakeWaiters.length} ` +
            `mixAwaiting=${this.mixAwaitingCount}`,
        );
      }
    }

    this.chunkBakeActive++;
    try {
      return await fn();
    } finally {
      this.chunkBakeActive--;
      this.wakeNextChunkBakeWaiter();
      // Prefer promoting deferred over growing an in-gate waiter queue.
      // queueMicrotask so the current stack finishes before pump runs.
      // Live + mixAwaiting: leave deferred idle so mix onmessage runs first.
      if (
        this.deferredChunkBakes.length > 0 &&
        this.canAcceptChunkBakeSlot() &&
        this.canStartChunkBakeThisPass()
      ) {
        queueMicrotask(() => {
          if (this.deferredChunkBakes.length > 0) {
            this.pumpDeferredChunkBakes();
          }
        });
      }
    }
  }

  /** Wake the waiting bake with the earliest chunkStart (FIFO if priority off). */
  protected wakeNextChunkBakeWaiter(): void {
    const waiters = this.chunkBakeWaiters;
    if (waiters.length === 0) return;
    let best = 0;
    if (this.chunkBakePriorityByStart) {
      for (let i = 1; i < waiters.length; i++) {
        if (waiters[i].chunkStart < waiters[best].chunkStart) best = i;
      }
    }
    const [w] = waiters.splice(best, 1);
    w.resolve();
  }

  /** Reset per-pass bake-start budget (schedule / updateChunkPipeline). */
  protected beginChunkBakePass(): void {
    this.chunkBakeStartsThisPass = 0;
  }

  /** Whether this pass may still kick another bake-now / deferred promotion. */
  protected canStartChunkBakeThisPass(): boolean {
    if (this.chunkPrerollActive) return true;
    if (!this.isPlaying) return true;
    if (this.mixAwaitingCount > 0) {
      this.chunkGateReasonMixAwaiting++;
      return false;
    }
    const max = this.maxChunkBakeStartsPerPass | 0;
    if (max <= 0) return true;
    if (this.chunkBakeStartsThisPass >= max) {
      this.chunkGateReasonPassBudget++;
      return false;
    }
    return true;
  }

  protected recordChunkBakeStartThisPass(): void {
    this.chunkBakeStartsThisPass++;
  }

  /**
   * Whether a new bake may enter the gate without exceeding the waiter cap.
   * With maxChunkBakeWaiters=0 this is simply chunkBakeActive < maxConcurrent.
   * maxConcurrentChunkBakes <= 0 → unlimited (legacy).
   */
  protected canAcceptChunkBakeSlot(): boolean {
    const max = this.maxConcurrentChunkBakes | 0;
    if (max <= 0) return true;
    const live = this.isPlaying && !this.chunkPrerollActive;
    // Live mix priority: never take a new bake slot while a worker mix
    // reply is outstanding (main must stay free for onmessage / copyBack).
    if (live && this.mixAwaitingCount > 0) {
      this.chunkGateReasonMixAwaiting++;
      return false;
    }
    // Live: tighter concurrency than preroll (see maxConcurrentChunkBakesLive).
    const effectiveMax = live
      ? Math.min(max, Math.max(1, this.maxConcurrentChunkBakesLive | 0))
      : max;
    const waitCap = Math.max(0, this.maxChunkBakeWaiters | 0);
    return (this.chunkBakeActive + this.chunkBakeWaiters.length) <
      (effectiveMax + waitCap);
  }

  /**
   * Whether a closed tile at chunkStart may enter the bake gate now.
   * Horizon: tiles beyond currentTime + horizon stay deferred.
   * Near window: tiles in (near, horizon] also stay deferred so a large
   * lookAhead discovery does not bake everything inside the horizon at once.
   * Rate limit (maxChunkBakeStartsPerPass) is applied by the caller.
   */
  protected shouldBakeChunkNow(chunkStart: number): boolean {
    if (this.chunkBakeHorizonSec <= 0) return true;
    if (this.chunkPrerollActive) return true;
    if (!this.isPlaying) return true;
    let now = 0;
    try {
      now = this.internalTime();
    } catch {
      return true;
    }
    if (chunkStart > now + this.chunkBakeHorizonSec) {
      this.chunkGateReasonHorizon++;
      return false;
    }
    const near = this.chunkBakeNearSec;
    // near <= 0 → any tile inside horizon is bake-now (legacy).
    if (near > 0 && chunkStart > now + near) {
      this.chunkGateReasonHorizon++;
      return false;
    }
    return true;
  }

  /** Start periodic setTimeout(0) lag probe (main-thread starvation detector). */
  protected startEventLoopLagProbe(): void {
    this.stopEventLoopLagProbe();
    this.eventLoopLagProbeActive = true;
    const interval = Math.max(10, this.eventLoopLagProbeMs | 0);
    const warnMs = Math.max(interval, this.eventLoopLagWarnMs | 0);
    const tick = () => {
      if (!this.eventLoopLagProbeActive) return;
      const t0 = performance.now();
      this.eventLoopLagProbeTimer = setTimeout(() => {
        const lag = performance.now() - t0;
        // lag ≈ interval when healthy; excess = main-thread blockage.
        const excess = Math.max(0, lag - interval);
        this.eventLoopLagSamples++;
        this.eventLoopLagExcessSumMs += excess;
        if (excess > this.eventLoopLagExcessMaxMs) {
          this.eventLoopLagExcessMaxMs = excess;
        }
        if (excess >= warnMs) {
          this.eventLoopLagWarnCount++;
          let songT = 0;
          try {
            songT = this.internalTime();
          } catch { /* audio context may be closed */ }
          if (this.debug && this.debugDetail) {
            console.warn(
              `[midy] event-loop-lag | excess=${excess.toFixed(0)}ms ` +
                `timer=${lag.toFixed(0)}ms interval=${interval}ms ` +
                `songT=${songT.toFixed(2)}s ` +
                `chunkBake=${this.chunkBakeActive} ` +
                `offline=${this.offlineRenderActive} ` +
                `deferred=${this.deferredChunkBakes.length} ` +
                `pending=${this.chunkPendingCount()}`,
            );
          }
        }
        tick();
      }, interval) as unknown as number;
    };
    tick();
  }

  protected stopEventLoopLagProbe(): void {
    this.eventLoopLagProbeActive = false;
    if (this.eventLoopLagProbeTimer != null) {
      clearTimeout(this.eventLoopLagProbeTimer);
      this.eventLoopLagProbeTimer = null;
    }
  }

  /**
   * Measure event-loop lag concurrent with an await: fire setTimeout(0) at
   * t0 and read how late it ran when the awaited work finishes. If the timer
   * has not yet fired, the excess is at least (now - t0).
   */
  protected beginAwaitLagProbe(): {
    sample: () => number;
  } {
    let firedLag = -1;
    const t0 = performance.now();
    setTimeout(() => {
      firedLag = performance.now() - t0;
    }, 0);
    return {
      sample: () => {
        if (firedLag >= 0) return firedLag;
        // Timer still pending → main has not drained macrotasks yet.
        return performance.now() - t0;
      },
    };
  }

  /**
   * Yield to the browser event loop so worker onmessage / rAF / audio
   * worklets can run. Prefers scheduler.yield() (Chrome) then setTimeout(0).
   * Promise.resolve() is intentionally NOT used — it only drains microtasks
   * and leaves worker messages queued behind long schedule/bake chains.
   */
  protected yieldToMain(): Promise<void> {
    // deno-lint-ignore no-explicit-any
    const sched = (globalThis as any).scheduler;
    if (sched && typeof sched.yield === "function") {
      return sched.yield();
    }
    // MessageChannel macrotask runs ahead of setTimeout(0) in Chromium and
    // returns to waiting mix onmessage sooner under main congestion.
    return new Promise((resolve) => {
      if (typeof MessageChannel !== "undefined") {
        const ch = new MessageChannel();
        ch.port1.onmessage = () => resolve();
        ch.port2.postMessage(null);
        return;
      }
      setTimeout(resolve, 0);
    });
  }

  /**
   * Promote deferred tiles whose chunkStart is inside the bake horizon.
   * Called from the realtime schedule loop so far tiles do not stampede the
   * gate at preroll boundaries.
   */
  protected pumpDeferredChunkBakes(): void {
    const deferred = this.deferredChunkBakes;
    if (deferred.length === 0) return;
    const live = this.isPlaying && !this.chunkPrerollActive;
    // Hold promotions while mix replies are in flight so main stays free
    // for onmessage (cuts residual). Preroll/offline never wait.
    if (live && this.mixAwaitingCount > 0) {
      this.chunkGateReasonMixAwaiting++;
      return;
    }
    // Stable: process earliest chunkStart first.
    deferred.sort((a, b) => a.chunkStart - b.chunkStart);
    // Live + offline busy: only promote urgent tiles (near playhead).
    let liveNow = 0;
    let offlineHold = false;
    if (live && this.offlineRenderActive > 0) {
      const urg = this.chunkBakeLiveOfflineUrgencySec;
      if (urg > 0) {
        offlineHold = true;
        try {
          liveNow = this.internalTime();
        } catch {
          offlineHold = false;
        }
      }
    }
    const still: typeof deferred = [];
    for (let i = 0; i < deferred.length; i++) {
      const d = deferred[i];
      if (this.chunkGeneration !== d.pending.generation) {
        d.resolve(null);
        continue;
      }
      if (!this.shouldBakeChunkNow(d.chunkStart)) {
        // Sorted by chunkStart: once one is beyond near/horizon, the rest are too.
        still.push(d);
        for (let j = i + 1; j < deferred.length; j++) {
          still.push(deferred[j]);
        }
        break;
      }
      if (
        offlineHold &&
        d.chunkStart > liveNow + this.chunkBakeLiveOfflineUrgencySec
      ) {
        // Not urgent while offline is occupying main — keep deferred.
        this.chunkGateReasonLiveOfflineHold++;
        still.push(d);
        for (let j = i + 1; j < deferred.length; j++) {
          still.push(deferred[j]);
        }
        break;
      }
      // Do not push into an unbounded in-gate waiter queue. Stay deferred
      // until an active slot is free (maxChunkBakeWaiters caps extras).
      if (!this.canAcceptChunkBakeSlot()) {
        still.push(d);
        for (let j = i + 1; j < deferred.length; j++) {
          still.push(deferred[j]);
        }
        break;
      }
      // Rate-limit promotions so one pump cannot drain the whole deferred
      // queue into the gate (same budget as closeChunk bake-now).
      if (!this.canStartChunkBakeThisPass()) {
        still.push(d);
        // Keep order: later tiles stay deferred too.
        for (let j = i + 1; j < deferred.length; j++) {
          still.push(deferred[j]);
        }
        break;
      }
      this.recordChunkBakeStartThisPass();
      if (
        d.chunkStart >= this.diagSongTimeLo &&
        d.chunkStart <= this.diagSongTimeHi
      ) {
        if (this.debug && this.debugDetail) {
          console.warn(
            `[midy] bake-start | chunkStart=${d.chunkStart.toFixed(2)}s ` +
              `notes=${d.chunk.notes.length} cost=${d.chunk.cost.toFixed(1)} ` +
              `via=pump chunkBake=${this.chunkBakeActive} ` +
              `deferredLeft=${deferred.length - i - 1} ` +
              `passStarts=${this.chunkBakeStartsThisPass}`,
          );
        }
      }
      this.startDeferredChunkBake(d);
    }
    this.deferredChunkBakes = still;
  }

  /**
   * Preroll: keep promoting deferred tiles up to maxConcurrentChunkBakes
   * until the deferred queue is empty. Yields on each completed bake so the
   * gate never grows an unbounded waiter list (maxChunkBakeWaiters=0).
   */
  protected async drainDeferredChunkBakesForPreroll(): Promise<void> {
    const t0 = performance.now();
    let spins = 0;
    for (;;) {
      this.beginChunkBakePass();
      this.pumpDeferredChunkBakes();
      if (this.deferredChunkBakes.length === 0) {
        if (this.chunkBakeActive === 0 && this.chunkBakeWaiters.length === 0) {
          break;
        }
        // Deferred empty but work still in flight — wait for a slot to free.
      }
      const pending = this.allChunkPending();
      const inflight: Promise<AudioBuffer | null>[] = [];
      for (let i = 0; i < pending.length; i++) {
        const p = pending[i];
        if (!p.bufferReady) inflight.push(p.bufferPromise);
      }
      if (inflight.length === 0) {
        // No promises in flight. If deferred remains, force another pump;
        // otherwise we are done.
        if (this.deferredChunkBakes.length === 0) break;
        this.beginChunkBakePass();
        this.pumpDeferredChunkBakes();
        spins++;
        if (spins > 10000) {
          if (this.debug) {
            console.warn(
              `[midy] preroll drain: abort spins=${spins} ` +
                `deferred=${this.deferredChunkBakes.length} ` +
                `active=${this.chunkBakeActive}`,
            );
          }
          break;
        }
        await new Promise<void>((r) => queueMicrotask(r));
        continue;
      }
      await Promise.race(inflight);
      spins++;
      if (spins > 10000) {
        if (this.debug) {
          console.warn(
            `[midy] preroll drain: abort spins=${spins} ` +
              `deferred=${this.deferredChunkBakes.length} ` +
              `active=${this.chunkBakeActive}`,
          );
        }
        break;
      }
    }
    if (this.debug) {
      console.log(
        `[midy] preroll drain | spins=${spins} ` +
          `wall=${(performance.now() - t0).toFixed(0)}ms ` +
          `deferredLeft=${this.deferredChunkBakes.length} ` +
          `active=${this.chunkBakeActive}`,
      );
    }
  }

  protected startDeferredChunkBake(d: {
    chunkStart: number;
    chunk: OpenChunk;
    pending: PendingChunk;
    state: ChunkState;
    resolve: (buffer: AudioBuffer | null) => void;
    reject: (err: unknown) => void;
  }): void {
    const { chunk, pending, state, resolve } = d;
    // Race: slot may have filled between pump check and here.
    if (!this.canAcceptChunkBakeSlot()) {
      this.deferredChunkBakes.push(d);
      return;
    }
    const generation = pending.generation;
    const tEnqueue = performance.now();
    this.runWithChunkBakeGate(() => {
      const gateWaitMs = performance.now() - tEnqueue;
      return this.renderChunkBuffer(chunk, false, gateWaitMs);
    }, chunk.chunkStart)
      .then((result) => {
        if (this.chunkGeneration !== generation) {
          const idx = state.pending.indexOf(pending);
          if (idx !== -1) state.pending.splice(idx, 1);
          pending.buffer = null;
          pending.done = true;
          resolve(null);
          return;
        }
        pending.buffer = result?.buffer ?? null;
        pending.revBuffer = result?.revBuffer ?? null;
        pending.choBuffer = result?.choBuffer ?? null;
        pending.delBuffer = result?.delBuffer ?? null;
        pending.bufferReady = true;
        resolve(pending.buffer);
      })
      .catch((err) => {
        if (this.debug) console.warn("chunk render failed", err);
        pending.buffer = null;
        pending.bufferReady = true;
        resolve(null);
      });
  }

  // Copy PCM into a fresh AudioBuffer allocated against the live context so
  // the OfflineAudioContext's rendered buffer can be dropped. On iOS the
  // buffer returned by startRendering often keeps the OAC graph alive.
  protected detachAudioBuffer(src: AudioBuffer): AudioBuffer {
    const dst = this.audioContext.createBuffer(
      src.numberOfChannels,
      src.length,
      src.sampleRate,
    );
    for (let ch = 0; ch < src.numberOfChannels; ch++) {
      dst.getChannelData(ch).set(src.getChannelData(ch));
    }
    return dst;
  }

  createOfflineRenderPlayer(
    offlineContext: OfflineAudioContext,
    activeChannelNumbers: number[],
    lightweight = false,
  ): Player<TNote, TChannel> {
    const offlinePlayer = new (this.constructor as new (
      audioContext: AudioContext | OfflineAudioContext,
      options?: {
        activeChannelNumbers?: Iterable<number>;
        offlineRenderOnly?: boolean;
      },
    ) => Player<TNote, TChannel>)(
      offlineContext as unknown as AudioContext,
      {
        activeChannelNumbers,
        offlineRenderOnly: lightweight,
      },
    );
    offlinePlayer.cacheMode = "none";
    offlinePlayer.offlineRenderOnly = lightweight;
    offlinePlayer.useAlmostSimplePitchBend = this.useAlmostSimplePitchBend;
    // Same for velocity quantization (item 5): offline bakes must use the
    // outer player's step, not the default 0.
    offlinePlayer.simpleNoteVelocityQuantStep =
      this.simpleNoteVelocityQuantStep;
    offlineContext.suspend = () => Promise.resolve();
    offlineContext.resume = () => Promise.resolve();
    offlinePlayer.soundFonts = this.soundFonts;
    offlinePlayer.soundFontTable = this.soundFontTable;
    offlinePlayer.rawAudioBufferCache = this.rawAudioBufferCache;
    return offlinePlayer;
  }

  override async loadMIDI(input: string | Uint8Array): Promise<void> {
    if (this.isPlaying || this.isPaused) {
      await this.stop();
    }
    this.voiceCounter.clear();
    this.clearPlaybackCaches();
    this.renderedAudioBuffer = null;
    this.noteAudioBufferIds = [];
    this.preloadEntries = [];
    this.tiledBakedSet.clear();
    this.longNoteBakedSet.clear();
    this.noteBakeDurations = [];
    this.exclusiveChokeSet.clear();
    this.simpleNoteSet.clear();
    this.simpleNoteBufferCache.clear();
    this.simpleNoteDerivedCache.clear();
    this.mixPcmCache.clear();
    this.tileMixCache.clear();
    this.simpleNoteCounts.clear();
    this.simpleNoteOnsets.clear();
    this.simpleNoteReleaseOnsets.clear();
    this.simpleNoteCacheReleaseKey.clear();
    this.simpleNoteRemaining.clear();
    this.simpleNoteMaxDurTicks.clear();
    this.simpleNoteDerivedCache.clear();
    this.complexNoteBufferCache.clear();
    this.complexNoteCounts.clear();
    this.complexNoteRemaining.clear();
    this.tiledVoiceParams = [];
    this.tiledVoices = [];
    this.noteOnDurations = [];
    this.noteOnEvents = [];
    this.resumeTime = 0;
    this.isPaused = false;

    const uint8Array = await this.toUint8Array(input);
    const midi = parseMidi(uint8Array);
    this.ticksPerBeat = midi.header.ticksPerBeat ?? 480;
    const midiData = this.extractMidiData(midi);
    this.instruments = midiData.instruments;
    this.timeline = midiData.timeline;
    // SMFs often pad a huge delta to endOfTrack after the last noteOff.
    // Drop that trailing silence so the scheduler does not wait for it.
    this.trimTrailingSilence();
    this.totalTime = this.calcTotalTime();
    if (this.cacheMode === "audio" && this.debug) {
      console.log(
        "[midy] audio bake deferred until soundfonts are loaded (start/render)",
      );
    }
  }

  buildNoteOnDurations(): void {
    const { timeline, totalTime, noteOnDurations, noteOnEvents, numChannels } =
      this;
    noteOnDurations.length = 0;
    noteOnEvents.length = 0;
    noteOnDurations.length = timeline.length;
    noteOnEvents.length = timeline.length;
    const inverseTempo = 1 / this.tempo;
    const sustainPedal = new Uint8Array(numChannels);
    const activeNotes = new Map<number, NoteOnEntry[]>();
    const pendingOff = new Map<number, PendingOffItem[]>();
    const finalizeEntry = (
      entry: NoteOnEntry,
      endTime: number,
      endTicks: number | null,
      soundOff = false,
    ): void => {
      const duration = Math.max(0, endTime - entry.startTime);
      const durationTicks = (endTicks == null || endTicks === Infinity)
        ? Infinity
        : Math.max(0, endTicks - entry.startTicks);
      noteOnDurations[entry.idx] = duration;
      noteOnEvents[entry.idx] = {
        duration,
        durationTicks,
        startTime: entry.startTime,
        startTicks: entry.startTicks,
        events: entry.events,
        soundOff: soundOff || undefined,
      };
    };
    for (let i = 0; i < timeline.length; i++) {
      const event = timeline[i];
      const t = event.startTime * inverseTempo;
      switch (event.type) {
        case "noteOn": {
          const ch = event.channel ?? 0;
          const key = event.noteNumber! * numChannels + ch;
          if (!activeNotes.has(key)) activeNotes.set(key, []);
          activeNotes.get(key)!.push({
            idx: i,
            startTime: t,
            startTicks: event.ticks,
            events: [],
          });
          const pendingStack = pendingOff.get(key);
          if (pendingStack && pendingStack.length > 0) pendingStack.shift();
          break;
        }
        case "noteOff": {
          const ch = event.channel ?? 0;
          const key = event.noteNumber! * numChannels + ch;
          if (sustainPedal[ch]) {
            if (!pendingOff.has(key)) pendingOff.set(key, []);
            pendingOff.get(key)!.push({ t, ticks: event.ticks });
          } else {
            const stack = activeNotes.get(key);
            if (stack && stack.length > 0) {
              finalizeEntry(stack.shift()!, t, event.ticks);
              if (stack.length === 0) activeNotes.delete(key);
            }
          }
          break;
        }
        case "controller": {
          const ch = event.channel ?? 0;
          {
            const pairs = Array.from(activeNotes);
            for (let pi = 0; pi < pairs.length; pi++) {
              const key = pairs[pi][0];
              if (key % numChannels !== ch) continue;
              const entries = pairs[pi][1];
              for (let ei = 0; ei < entries.length; ei++) {
                entries[ei].events.push(event);
              }
            }
          }
          switch (event.controllerType) {
            case 64: { // Sustain Pedal
              const on = event.value! >= 64;
              sustainPedal[ch] = on ? 1 : 0;
              if (!on) {
                const pairs = Array.from(pendingOff);
                for (let pi = 0; pi < pairs.length; pi++) {
                  const key = pairs[pi][0];
                  if (key % numChannels !== ch) continue;
                  const offItems = pairs[pi][1];
                  const activeStack = activeNotes.get(key);
                  for (let oi = 0; oi < offItems.length; oi++) {
                    if (activeStack && activeStack.length > 0) {
                      // Duration uses the original noteOff time (stored in
                      // pendingOff), not the sustain pedal-up time.
                      const off = offItems[oi];
                      finalizeEntry(activeStack.shift()!, off.t, off.ticks);
                      if (activeStack.length === 0) activeNotes.delete(key);
                    }
                  }
                  pendingOff.delete(key);
                }
              }
              break;
            }
            case 121: // Reset All Controllers
              sustainPedal[ch] = 0;
              break;
            case 120: // All Sound Off — instant mute, no release tail
            case 123: { // All Notes Off — normal release
              const soundOff = event.controllerType === 120;
              const pairs = Array.from(activeNotes);
              for (let pi = 0; pi < pairs.length; pi++) {
                const key = pairs[pi][0];
                if (key % numChannels !== ch) continue;
                const stack = pairs[pi][1];
                for (let ei = 0; ei < stack.length; ei++) {
                  finalizeEntry(stack[ei], t, event.ticks, soundOff);
                }
                activeNotes.delete(key);
              }
              const pendingPairs = Array.from(pendingOff);
              for (let pi = 0; pi < pendingPairs.length; pi++) {
                const key = pendingPairs[pi][0];
                if (key % numChannels === ch) pendingOff.delete(key);
              }
              break;
            }
          }
          break;
        }
        case "sysEx": {
          const data = event.data!;
          if (data[0] === 126 && data[1] === 9 && data[2] === 3) {
            // GM1 System On
            if (data[3] === 1) {
              sustainPedal.fill(0);
              pendingOff.clear();
              const pairs = Array.from(activeNotes);
              for (let pi = 0; pi < pairs.length; pi++) {
                const stack = pairs[pi][1];
                for (let ei = 0; ei < stack.length; ei++) {
                  finalizeEntry(stack[ei], t, event.ticks);
                }
              }
              activeNotes.clear();
            }
          } else if (this.sysExAffectsNoteWaveform(data)) {
            // Only attach SysEx that can reshape sounding note PCM.
            // Master Volume (7F 7F 04 01 …) and similar must not pollute
            // every active note's automation list (false complex).
            const pairs = Array.from(activeNotes);
            for (let pi = 0; pi < pairs.length; pi++) {
              const entries = pairs[pi][1];
              for (let ei = 0; ei < entries.length; ei++) {
                entries[ei].events.push(event);
              }
            }
          }
          break;
        }
        case "pitchBend":
        case "programChange": {
          // Pitch bend is intentionally recorded on active notes so that
          // isSimpleNote / simpleNoteSet treat in-note pitch bends as
          // non-simple (same as CC). programChange is also recorded for
          // completeness; offline bakers may ignore it.
          const ch = event.channel ?? 0;
          const pairs = Array.from(activeNotes);
          for (let pi = 0; pi < pairs.length; pi++) {
            const key = pairs[pi][0];
            if (key % numChannels !== ch) continue;
            const entries = pairs[pi][1];
            for (let ei = 0; ei < entries.length; ei++) {
              entries[ei].events.push(event);
            }
          }
          break;
        }
      }
    }
    {
      const pairs = Array.from(activeNotes);
      for (let pi = 0; pi < pairs.length; pi++) {
        const stack = pairs[pi][1];
        for (let ei = 0; ei < stack.length; ei++) {
          finalizeEntry(stack[ei], totalTime, Infinity);
        }
      }
    }
  }

  cacheVoiceIds(): void {
    const { channels, timeline, voiceCounter, cacheMode } = this;
    // Start from GM defaults so programNumber/isDrum don't depend on
    // whatever live MIDI / previous song left on this.channels. Otherwise
    // noteAudioBufferIds resolved here can disagree with a clean walk
    // (e.g. audio mode's renderChannels), binding the wrong sample id.
    const settings = (this.constructor as typeof Player).channelSettings;
    for (let ch = 0; ch < channels.length; ch++) {
      const channel = channels[ch];
      channel.resetSettings(settings);
      // Subclasses (MidyGM2 / Midy) must supply their own ControllerState
      // so LSB / softPedal / delaySend etc. getters keep working.
      channel.state = this.createControllerState();
      channel.isDrum = false;
      channel.detune = 0;
      channel.programNumber = 0;
    }
    if (channels[9]) channels[9].isDrum = true;
    const needsTiledData = isTiledCacheMode(cacheMode);
    const tiledVoiceParams: (VoiceParams | null)[] = needsTiledData
      ? new Array(timeline.length).fill(null)
      : [];
    const noteProgramNumbers: number[] = [];
    const tiledVoices: (Voice | null)[] = needsTiledData
      ? new Array(timeline.length).fill(null)
      : [];
    const noteAudioBufferIds: (number | undefined)[] = new Array(
      timeline.length,
    );
    const preloadEntries: {
      audioBufferId: number;
      voiceParams: VoiceParams;
    }[] = [];
    const seenPreloadIds = new Set<number>();
    for (let i = 0; i < timeline.length; i++) {
      const event = timeline[i];
      switch (event.type) {
        case "noteOn": {
          const channel = channels[event.channel!];
          const audioBufferId = this.getVoiceId(
            channel,
            event.noteNumber!,
            event.velocity!,
          );
          voiceCounter.set(
            audioBufferId!,
            (voiceCounter.get(audioBufferId!) ?? 0) + 1,
          );
          // finalizeSegmentClassification() runs after this loop, at which point
          // channel.programNumber reflects the last programChange in the song, not
          // the one in effect at each individual note. So voiceParams must be
          // resolved and snapshotted here, while programNumber is still correct.
          //
          // Exclusive-class drum notes are excluded from tiledVoiceParams
          // (and therefore from segment/chunk notes) because segmenting them
          // would bring no benefit -- exclusive class guarantees at most one
          // note of the same class sounds at a time, so they're scheduled via
          // the normal noteOnChannel path instead. However they still need
          // their raw sample decoded and cached so that noteOnChannel path
          // doesn't pay a decode penalty on first encounter. Preload them
          // unconditionally. Subclasses (e.g. GM2 kit tables) override
          // isSegmentExcludedDrum.
          const isExcludedDrum = this.isSegmentExcludedDrum(
            channel,
            event.noteNumber!,
          );
          noteProgramNumbers[i] = channel.programNumber;
          if (audioBufferId !== undefined) {
            noteAudioBufferIds[i] = audioBufferId;
            const voice = this.resolveVoice(
              channel,
              event.noteNumber!,
              event.velocity!,
            );
            if (voice) {
              const controllerState = this.getControllerState(
                channel,
                event.noteNumber!,
                event.velocity!,
                0,
              );
              const voiceParams = getVoiceParams(voice, controllerState);
              if (needsTiledData && !isExcludedDrum) {
                tiledVoiceParams[i] = voiceParams;
                tiledVoices[i] = voice;
              }
              if (!seenPreloadIds.has(audioBufferId)) {
                seenPreloadIds.add(audioBufferId);
                preloadEntries.push({ audioBufferId, voiceParams });
              }
            }
            // All SF2 layers (not only primary getVoiceId). Secondary zones
            // used to be uploaded on first noteOn during dense passages and
            // starved the worklet message queue → audible dropouts.
            const layers = this.resolveVoices(
              channel,
              event.noteNumber!,
              event.velocity!,
            );
            for (let li = 0; li < layers.length; li++) {
              const layer = layers[li];
              const instrument = layer.voice.generators.get("instrument") ?? 0;
              const sampleID = layer.voice.generators.get("sampleID") ?? 0;
              const layerId = layer.soundFontIndex * (2 ** 31) +
                instrument * (2 ** 24) + (sampleID << 8);
              if (seenPreloadIds.has(layerId)) continue;
              const layerCs = this.getControllerState(
                channel,
                event.noteNumber!,
                event.velocity!,
                0,
              );
              const layerVp = getVoiceParams(layer.voice, layerCs);
              seenPreloadIds.add(layerId);
              preloadEntries.push({
                audioBufferId: layerId,
                voiceParams: layerVp,
              });
            }
          }
          break;
        }
        case "programChange":
          channels[event.channel!].setProgramChange(event.programNumber!);
          break;
        default:
          // Bank select and other mode-specific walk side effects (GM2, etc.).
          this.onCacheTimelineEvent(event);
      }
    }
    this.noteAudioBufferIds = noteAudioBufferIds;
    this.noteProgramNumbers = noteProgramNumbers;
    this.preloadEntries = preloadEntries;
    {
      const pairs = Array.from(voiceCounter);
      for (let i = 0; i < pairs.length; i++) {
        if (pairs[i][1] === 1) voiceCounter.delete(pairs[i][0]);
      }
    }
    this.applySystemDefaultsAfterCache(this.audioContext.currentTime);
    if (needsNoteOnDurations(cacheMode)) {
      this.buildNoteOnDurations();
    }
    if (needsTiledData) {
      this.tiledVoiceParams = tiledVoiceParams;
      this.tiledVoices = tiledVoices;
      this.finalizeSegmentClassification();
      // Simple/complex-note classification is shared by note / segment / chunk / audio.
      this.finalizeSimpleNoteClassification();
      this.buildSimpleNoteCounts();
      this.buildComplexNoteCounts();
    } else if (usesSimpleComplexNoteCache(cacheMode)) {
      // audio mode uses renderChunkBuffer's simple-note path;
      // note mode reuses simpleNoteBufferCache for identical onsets.
      // Exclusive choke times are known from the MIDI timeline — bake them.
      this.longNoteBakedSet = new Set();
      this.finalizeExclusiveNoteBakeClassification();
      this.finalizeSimpleNoteClassification();
      this.buildSimpleNoteCounts();
      this.buildComplexNoteCounts();
    }
  }

  // Whether a drum note should be excluded from segment/chunk baking.
  // Exclusive-class drums are scheduled via the normal noteOn path so they
  // can still choke each other; segmenting them adds no polyphony win.
  // GM1 uses a fixed table; GM2 overrides with per-kit tables.
  protected isSegmentExcludedDrum(
    channel: TChannel,
    noteNumber: number,
  ): boolean {
    return channel.isDrum && this.drumExclusiveClasses[noteNumber] !== 0;
  }

  // Side effects while walking the timeline inside cacheVoiceIds (bank
  // select, etc.). Base does nothing; GM2 applies CC#0 / CC#32 so program
  // changes resolve against the correct bank during the walk.
  protected onCacheTimelineEvent(_event: TimelineEvent): void {}

  // Restore mode defaults after cacheVoiceIds has resolved voice ids.
  // Base = GM1 System On; GM2 overrides with GM2 System On.
  protected applySystemDefaultsAfterCache(scheduleTime: number): void {
    this.GM1SystemOn(scheduleTime);
  }

  // Factory for a fresh ControllerState used when resetting channels inside
  // cacheVoiceIds / prepareVoices. Base returns the shared GM-Lite state;
  // MidyGM2 / Midy override so channel.state keeps the right prototype
  // (softPedal, portamento, LSB controllers, delaySendLevel, ...).
  // Using `new ControllerState()` from this module would install the base
  // class and silence notes once subclass code reads missing getters.
  protected override createControllerState(): ControllerState {
    return new ControllerState();
  }

  // -------------------------------------------------------------------------
  // Preparation: note classification & cache keys (simple / complex / tiled)
  // Called from cacheVoiceIds / tempoChange. Pure-ish relative to the graph.
  // -------------------------------------------------------------------------

  // "segment" / "chunk" mode: combine the voiceParams resolved during cacheVoiceIds()
  // (at the correct point in program-change order) with noteOnDurations
  // (which needs its own full-timeline pass and isn't ready until after
  // that loop) to decide which notes are safe to bake into a segment/chunk.
  // Notes that ring too long, or that participate in an exclusive class
  // (hi-hat choke groups etc.), are left out of tiles.
  //
  // The duration+releaseTail gate is load-bearing: an onset tile sizes its
  // AudioBuffer to the longest note (see renderChunkBuffer). Baking a 40s
  // pad into a tile allocates ~15MB stereo PCM per note and will OOM under
  // polyphony. Do NOT remove this gate to "fix" realtime misses.
  //
  // Moderately long non-exclusive notes (up to maxNoteBakeDuration) go to
  // longNoteBakedSet → full-note offline bake (getNoteModeBuffer). Notes
  // longer than that fall back to ADS so ultra-long pads cannot starve the
  // tile pipeline. Exclusive-class notes are never tiled (choke across tile
  // boundaries is awkward) but for scheduled MIDI playback their choke
  // times are precomputed and they join longNoteBakedSet with a truncated
  // bake duration.
  //
  // Cheap (no voice resolution for the non-exclusive pass), so tempoChange()
  // can call this again after buildNoteOnDurations() without a full re-walk.

  /**
   * Raw classification releaseTail (seconds): releaseVolEnv * envelopeCurve * 5.
   * SF2 releaseVolEnv is the time for a 96dB drop (EMU 960cB); the product is a
   * conservative "practically done" estimate used by tile cost / classify.
   */
  protected rawReleaseTailSec(
    releaseVolEnv: number,
    soundOff = false,
  ): number {
    if (soundOff) return 0;
    return releaseVolEnv * envelopeCurve * 5;
  }

  /**
   * ReleaseTail for segment/chunk classification and tile cost.
   * When classifyReleaseCap is on, clamps extreme SF2 releases to
   * maxReleaseTailSec so short MIDI notes with huge release generators
   * do not all fall into adsFallback.
   */
  protected classifyReleaseTailSec(
    releaseVolEnv: number,
    soundOff = false,
  ): number {
    const raw = this.rawReleaseTailSec(releaseVolEnv, soundOff);
    if (!this.classifyReleaseCap || this.maxReleaseTailSec <= 0) return raw;
    return Math.min(raw, this.maxReleaseTailSec);
  }

  /**
   * Wall-clock release duration (seconds) for offline ADSR buffer length
   * and gain curves. SF2 uses releaseVolEnv as the 96dB-time buffer extent.
   * When playReleaseCap is on, caps to maxReleaseTailSec and adds the kill
   * fade so the buffer ends after a short ramp to zero.
   */
  protected playReleaseDurationSec(releaseVolEnv: number): number {
    if (!this.playReleaseCap || this.maxReleaseTailSec <= 0) {
      return releaseVolEnv;
    }
    // releaseVolEnv is SF2 96dB-time (seconds of buffer after note-off).
    // Cap wall-clock release to maxReleaseTailSec; only then append kill fade.
    if (releaseVolEnv <= this.maxReleaseTailSec) {
      return releaseVolEnv;
    }
    const kill = Math.max(0, this.releaseKillMs) / 1000;
    return this.maxReleaseTailSec + kill;
  }

  finalizeSegmentClassification(): void {
    const {
      noteOnDurations,
      tiledVoiceParams,
      noteOnEvents,
      maxTiledNoteDuration,
      maxNoteBakeDuration,
    } = this;
    // 0 = legacy (no ADS fallback for ultra-long notes).
    const bakeCap = maxNoteBakeDuration > 0
      ? Math.max(maxTiledNoteDuration, maxNoteBakeDuration)
      : Infinity;
    const bakedSet = new Set<number>();
    const longSet = new Set<number>();
    let adsFallback = 0;
    let releaseCapped = 0;
    let complexWorklet = 0;
    for (let i = 0; i < tiledVoiceParams.length; i++) {
      const voiceParams = tiledVoiceParams[i];
      if (!voiceParams) continue;
      // Exclusive-class: never tile (handled by exclusive note-bake below).
      if ((voiceParams.exclusiveClass ?? 0) !== 0) continue;
      // Complex notes (waveform automation: modulation / brightness /
      // sound CCs / SysEx, etc.) are NOT tiled and NOT note-baked: they
      // fall through to the worklet hybrid in setNoteAudioNode
      // (shouldRouteNoteToWorkletHybrid), which is the live path for
      // notes in neither tiledBakedSet nor longNoteBakedSet. Simple and
      // almost-simple notes (pitch-bend / pan / gain only, when the
      // almost-simple TA curves are enabled) stay tiled:
      // hasWaveformAutomation already returns false for them.
      // Offline export keeps its OAC per-note fallback because
      // AudioWorklet is unusable on OfflineAudioContext
      // (isAudioWorkletUsable returns false there).
      const noteEvent = noteOnEvents[i];
      if (noteEvent && this.hasWaveformAutomation(noteEvent)) {
        complexWorklet++;
        continue;
      }
      const duration = noteOnDurations[i] ?? 0;
      // All Sound Off ends the voice with no release tail.
      const soundOff = !!noteOnEvents[i]?.soundOff;
      const rawTail = this.rawReleaseTailSec(
        voiceParams.releaseVolEnv,
        soundOff,
      );
      const releaseTail = this.classifyReleaseTailSec(
        voiceParams.releaseVolEnv,
        soundOff,
      );
      if (releaseTail < rawTail) releaseCapped++;
      const sum = duration + releaseTail;
      if (sum <= maxTiledNoteDuration) {
        bakedSet.add(i);
      } else if (sum <= bakeCap) {
        // Moderate long note: single-note offline bake.
        longSet.add(i);
      } else {
        // Ultra-long (pads etc.): leave both sets → worklet hybrid
        // (live AudioContext and OfflineAudioContext + AudioWorklet).
        // Full-note bake of 40s+ buffers would explode memory.
        adsFallback++;
      }
    }
    this.tiledBakedSet = bakedSet;
    this.longNoteBakedSet = longSet;
    this.finalizeExclusiveNoteBakeClassification();
    if (this.debug) {
      console.warn(
        `[midy] segment-classify | tiled=${this.tiledBakedSet.size} ` +
          `noteBake=${this.longNoteBakedSet.size} ` +
          `complexWorklet=${complexWorklet} ` +
          `workletOffline=${adsFallback} ` +
          `releaseCapped=${releaseCapped} ` +
          `exclBake=${
            this.noteBakeDurations.filter((d) => d !== undefined).length
          } maxTiled=${maxTiledNoteDuration} maxNoteBake=${
            maxNoteBakeDuration > 0 ? maxNoteBakeDuration : "inf"
          } maxReleaseTail=${this.maxReleaseTailSec} ` +
          `classifyReleaseCap=${this.classifyReleaseCap}`,
      );
    }
  }

  /**
   * Drum exclusive-class id for a kit program / note (GM1 default table).
   * GM2 overrides with per-kit tables.
   */
  protected exclusiveClassForDrumKit(
    _programNumber: number,
    noteNumber: number,
  ): number {
    return this.drumExclusiveClasses[noteNumber] ?? 0;
  }

  /**
   * Scheduled-playback exclusive notes: precompute choke time from the next
   * same-channel / same-exclusiveClass noteOn and full-note bake with that
   * duration. Live realtime (no timeline) is unchanged.
   *
   * Exclusive notes stay out of tiles; only the per-note bake path is used.
   */
  finalizeExclusiveNoteBakeClassification(): void {
    const {
      timeline,
      noteOnEvents,
      noteOnDurations,
      tiledVoiceParams,
      numChannels,
    } = this;
    const n = timeline.length;
    const bakeDurs: (number | undefined)[] = new Array(n);
    // key = channel * 128 + exclusiveClass → ordered timeline indices
    const groups = new Map<number, number[]>();
    // Track program per channel so GM2 kit exclusive tables resolve correctly.
    const programs = new Int32Array(numChannels);
    const drumCh = new Uint8Array(numChannels);
    if (numChannels > 9) drumCh[9] = 1;

    for (let i = 0; i < n; i++) {
      const event = timeline[i];
      if (event.type === "programChange") {
        const ch = event.channel ?? 0;
        if (ch >= 0 && ch < numChannels) {
          programs[ch] = event.programNumber ?? 0;
        }
        continue;
      }
      if (event.type !== "noteOn") continue;
      if (!noteOnEvents[i] || (noteOnDurations[i] ?? 0) <= 0) continue;

      const ch = event.channel ?? 0;
      let excl = tiledVoiceParams[i]?.exclusiveClass ?? 0;
      if (excl === 0 && (drumCh[ch] || ch === 9)) {
        excl = this.exclusiveClassForDrumKit(
          programs[ch] ?? 0,
          event.noteNumber!,
        );
      }
      if (excl === 0) continue;

      const key = ch * 128 + (excl & 127);
      let list = groups.get(key);
      if (!list) {
        list = [];
        groups.set(key, list);
      }
      list.push(i);
    }

    this.exclusiveChokeSet = new Set();
    const fade = Player.EXCLUSIVE_CHOKE_FADE_SEC;
    for (const list of groups.values()) {
      for (let j = 0; j < list.length; j++) {
        const i = list[j];
        // Complex exclusive notes go to the worklet hybrid instead of
        // the per-note bake path (same rule as
        // finalizeSegmentClassification). BasePlayer's exclusive choke
        // still applies via soundOffNote, which handles worklet voices.
        if (
          noteOnEvents[i] &&
          this.hasWaveformAutomation(noteOnEvents[i]!)
        ) continue;
        const start = noteOnEvents[i]!.startTime;
        const natural = noteOnDurations[i] ?? 0;
        let held = natural;
        if (j + 1 < list.length) {
          const nextStart = noteOnEvents[list[j + 1]]!.startTime;
          // Hold until just before the choking note, even when note-off
          // came earlier: otherwise the baked release rings past the
          // choke (short drum notes repeating every ~0.18s).
          held = Math.max(0, nextStart - start - fade);
          this.exclusiveChokeSet.add(i);
        }
        const bakeDur = j + 1 < list.length ? held : natural;
        if (bakeDur <= 1e-4) continue;
        bakeDurs[i] = bakeDur;
        this.longNoteBakedSet.add(i);
      }
    }
    this.noteBakeDurations = bakeDurs;
    // exclusiveChokeSet filled above
  }

  // Controllers that only scale amplitude (CC7/CC11 via SF2 modulators) and do not
  // change the pitched sample body. Notes whose in-interval automation is
  // exclusively these can stay on the simple TypedArray path: the gain curve
  // is applied sample-by-sample when baking the note buffer.
  static readonly GAIN_ONLY_CONTROLLER_TYPES: ReadonlySet<number> = new Set([
    7, // volume
    11, // expression
  ]);

  // CC10 pan: stereo balance only. Handled on the simple TypedArray path via
  // a per-sample L/R curve (computePanCurve).
  static readonly PAN_CONTROLLER_TYPE = 10;

  // Controllers that never reshape the pitched sample body of an offline bake.
  // CC111 is the RPG Maker loop marker; it must not force complex notes.
  static readonly NON_WAVEFORM_CONTROLLER_TYPES: ReadonlySet<number> = new Set([
    111, // RPG Maker loop marker (no waveform effect)
  ]);

  // True when a CC must not force the expensive complex offline path.
  protected isNonWaveformController(controller: number): boolean {
    // Sustain / sostenuto / all-sound-off / all-notes-off only determine
    // the duration, which buildNoteOnDurations has already resolved.
    if (
      controller === 64 || controller === 66 ||
      controller === 120 || controller === 123
    ) {
      return true;
    }
    if (Player.GAIN_ONLY_CONTROLLER_TYPES.has(controller)) return true;
    if (
      this.useAlmostSimplePan &&
      controller === Player.PAN_CONTROLLER_TYPE
    ) {
      return true;
    }
    if (Player.NON_WAVEFORM_CONTROLLER_TYPES.has(controller)) return true;
    // No handler in this player class: setControlChange only warns and
    // never applies the CC to sounding notes -- not in the complex OAC
    // replay, not live, not in the worklet. Baking such a note as simple
    // therefore sounds identical to the complex path; forcing complex
    // was pure waste (e.g. CC2 breath, CC4 foot, CC68/69, undefined
    // CCs, and -- in classes without sound-controller handlers --
    // CC71-78). The check is per instance, so a subclass that adds a
    // handler for a CC automatically keeps those notes complex.
    if (!this.controlChangeHandlers?.[controller]) return true;
    return false;
  }

  /**
   * Whether a SysEx payload can change the PCM of notes already sounding.
   * Used to decide complex-note classification and whether to attach the
   * event to noteEvent.events.
   *
   * Hunter.mid (and many SMFs) spam Universal Real-Time Master Volume
   * (F0 7F 7F 04 01 …). That only moves the player master GainNode; it does
   * not require a per-note OfflineAudioContext re-bake. Treating every SysEx
   * as complex made 98%+ of notes "onlySysEx" and caused multi-second tile
   * bakes / end-of-song silence in chunk mode.
   */
  protected sysExAffectsNoteWaveform(
    data: ArrayLike<number> | undefined | null,
  ): boolean {
    if (!data || data.length < 3) return false;
    // midi-file SysEx event.data is the payload after F0 (may include F7).
    let i = 0;
    // Tolerate accidental leading F0.
    if (data[0] === 0xf0) i = 1;
    if (i + 2 >= data.length) return false;
    const mfr = data[i];
    // Universal Non-Real-Time (0x7E) / Real-Time (0x7F)
    if (mfr === 0x7e || mfr === 0x7f) {
      // data[i+1] = device id (often 0x7F broadcast)
      const sub1 = data[i + 2];
      const sub2 = i + 3 < data.length ? data[i + 3] : -1;
      // Device Control (sub1=4): master volume/balance vs tuning
      if (sub1 === 0x04) {
        // 01 Master Volume, 02 Master Balance → global bus, not note PCM
        if (sub2 === 0x01 || sub2 === 0x02) return false;
        // 03/04 Master Fine/Coarse Tuning → pitch of sounding notes
        if (sub2 === 0x03 || sub2 === 0x04) return true;
        // 05 Global Parameter Control (reverb/chorus macro) → FX bus
        if (sub2 === 0x05) return false;
        return false;
      }
      // GM System On/Off / On2 (sub1=9 under 7E) — mode switch; duration
      // builder handles note cuts. Does not reshape an in-flight sample.
      if (mfr === 0x7e && sub1 === 0x09) return false;
      // Scale/octave tuning (common under 7E/7F sub1=8)
      if (sub1 === 0x08) return true;
      // Controller destination / pressure / key-based instrument control
      // (sub1 9/10 under real-time) can alter sounding notes.
      if (mfr === 0x7f && (sub1 === 0x09 || sub1 === 0x0a)) return true;
      // Other universal: ignore for complex classification
      return false;
    }
    // Manufacturer-specific (Roland GS, Yamaha XG, …). Midy's note bake path
    // does not re-apply arbitrary GS/XG dumps into an already-started sample;
    // live handlers may change channel state for *future* notes. Attaching
    // every vendor SysEx to every active note was the false-complex path.
    // Only treat as waveform-affecting when we know it retunes/reshapes
    // sounding notes (none identified as mandatory here).
    return false;
  }

  // Sustain (CC#64) and note-stop controllers only determine the duration,
  // which buildNoteOnDurations has already resolved. They do not alter a
  // baked waveform, so they must not force an expensive complex-note bake.
  // Volume (7) / expression (11) also no longer force complex: they are
  // handled as a per-sample gain curve on the simple TypedArray bake path
  // ("almost simple"). Pitch bend, pan, modulation, and *waveform* SysEx
  // still force the full complex path; Master Volume SysEx does not.
  // CCs with no handler in this player class never reach sounding notes
  // on any path, so they do not force complex either (see
  // isNonWaveformController).
  protected hasWaveformAutomation(noteEvent: NoteOnEventEntry): boolean {
    const events = noteEvent.events;
    for (let i = 0; i < events.length; i++) {
      const event = events[i];
      if (event.type === "pitchBend") {
        if (!this.useAlmostSimplePitchBend) return true;
        continue;
      }
      if (event.type === "sysEx") {
        if (this.sysExAffectsNoteWaveform(event.data)) return true;
        continue;
      }
      if (event.type !== "controller") continue;
      const controller = event.controllerType ?? -1;
      if (this.isNonWaveformController(controller)) continue;
      // Modulation / sound controllers / brightness / etc. force complex.
      return true;
    }
    // Pitch-bend-only (plus optional gain/pan/non-waveform) stays on the
    // TypedArray path when useAlmostSimplePitchBend is enabled.
    return false;
  }

  // True when the note has in-interval automation, but only volume/expression
  // (plus duration-only CCs already ignored by hasWaveformAutomation).
  // Chunk dry-simple applies the curve at mix time (no key fingerprint).
  // Mix-baked modes (note/audio, or pan almost-simple) still fingerprint
  // the trajectory when bakeChannelMix is true.
  protected hasGainOnlyAutomation(noteEvent: NoteOnEventEntry): boolean {
    const events = noteEvent.events;
    if (events.length === 0) return false;
    let sawGain = false;
    for (let i = 0; i < events.length; i++) {
      const event = events[i];
      if (event.type === "pitchBend") {
        // Bend coexists on the TypedArray path when almost-simple bend is on.
        if (!this.useAlmostSimplePitchBend) return false;
        continue;
      }
      if (event.type === "sysEx") {
        // Master volume etc. is global; do not disqualify gain-only.
        if (this.sysExAffectsNoteWaveform(event.data)) return false;
        continue;
      }
      if (event.type === "programChange") continue;
      if (event.type !== "controller") return false;
      const controller = event.controllerType ?? -1;
      if (Player.GAIN_ONLY_CONTROLLER_TYPES.has(controller)) {
        sawGain = true;
        continue;
      }
      if (this.isNonWaveformController(controller)) continue;
      return false;
    }
    return sawGain;
  }

  // True when in-interval automation includes CC10 pan and nothing that
  // forces complex (pitch bend / mod / other CC / SysEx). Gain may coexist.
  protected hasPanOnlyAutomation(noteEvent: NoteOnEventEntry): boolean {
    if (!this.useAlmostSimplePan) return false;
    const events = noteEvent.events;
    if (events.length === 0) return false;
    let sawPan = false;
    for (let i = 0; i < events.length; i++) {
      const event = events[i];
      if (event.type === "pitchBend") {
        if (!this.useAlmostSimplePitchBend) return false;
        continue;
      }
      if (event.type === "sysEx") {
        if (this.sysExAffectsNoteWaveform(event.data)) return false;
        continue;
      }
      if (event.type === "programChange") continue;
      if (event.type !== "controller") return false;
      const controller = event.controllerType ?? -1;
      if (controller === Player.PAN_CONTROLLER_TYPE) {
        sawPan = true;
        continue;
      }
      if (this.isNonWaveformController(controller)) continue;
      return false;
    }
    return sawPan;
  }

  // Gain and/or pan only — the extended "almost simple" set for mix bake.
  protected hasPanOrGainOnlyAutomation(noteEvent: NoteOnEventEntry): boolean {
    return this.hasGainOnlyAutomation(noteEvent) ||
      this.hasPanOnlyAutomation(noteEvent);
  }

  // True when in-interval automation includes pitch bend and nothing that
  // forces complex (mod / other CC / SysEx). Gain and pan may coexist and
  // stay on the TypedArray almost-simple curves.
  protected noteEventHasPitchBend(noteEvent: NoteOnEventEntry): boolean {
    const events = noteEvent.events;
    for (let i = 0; i < events.length; i++) {
      if (events[i].type === "pitchBend") return true;
    }
    return false;
  }

  protected hasPitchBendOnlyAutomation(noteEvent: NoteOnEventEntry): boolean {
    if (!this.useAlmostSimplePitchBend) return false;
    const events = noteEvent.events;
    if (events.length === 0) return false;
    let sawBend = false;
    for (let i = 0; i < events.length; i++) {
      const event = events[i];
      if (event.type === "pitchBend") {
        sawBend = true;
        continue;
      }
      if (event.type === "sysEx") {
        if (this.sysExAffectsNoteWaveform(event.data)) return false;
        continue;
      }
      if (event.type === "programChange") continue;
      if (event.type !== "controller") return false;
      const controller = event.controllerType ?? -1;
      if (this.isNonWaveformController(controller)) continue;
      // Modulation / sound controllers still force complex.
      return false;
    }
    return sawBend;
  }

  // True when the note carries in-interval pitch-bend events that the
  // TypedArray path cannot honour (modEnvToPitch ≠ 0). Such notes must
  // fall back to the OAC complex baker so bends are not silently dropped.
  protected pitchBendNeedsComplexPath(
    noteEvent: NoteOnEventEntry | undefined,
    voiceParams: VoiceParams | undefined,
  ): boolean {
    if (!noteEvent || !this.useAlmostSimplePitchBend) return false;
    // Rate-curve path has no mod envelope / LFO pitch modulators.
    const needsModPitch = (voiceParams?.modEnvToPitch ?? 0) !== 0 ||
      (voiceParams?.modLfoToPitch ?? 0) !== 0;
    if (!needsModPitch) return false;
    const events = noteEvent.events;
    for (let i = 0; i < events.length; i++) {
      if (events[i].type === "pitchBend") return true;
    }
    return false;
  }

  // Treat notes with no waveform-changing in-interval automation as simple.
  // noteEvent.events is filled by buildNoteOnDurations with every
  // controller / pitchBend / sysEx / programChange that occurs while the
  // note is active -- so pitch bend IS part of the simple/complex test,
  // not only CC. Notes that start after a pitch bend but have no further
  // automation remain simple; their onset detune is taken from the
  // per-note channelDetune snapshot instead.
  // Volume/expression-only automation ("almost simple") is also classified
  // as simple: the gain curve is baked via TypedArray (see
  // computeGainOnlyChannelCurve / renderSimpleNoteTypedArray).
  // (Conservative approximation -- events in the release gap after noteOff
  // are not captured.)
  //
  // durationTicks === Infinity (note still held at song end) must NOT force
  // complex: buildNoteOnDurations still sets a finite duration (seconds), and
  // CC64/120/123 only affect that duration. Rejecting Infinity ticks sent
  // long sustain-held notes through getComplexNoteBuffer (unique / slow)
  // and blew up complexSum / gateWait / late starts.
  finalizeSimpleNoteClassification(): void {
    const simple = new Set<number>();
    // Prefer the segment-baked subset when available (segment/chunk); fall
    // back to every noteOn with a known duration (note / audio mode).
    // Long non-exclusive notes (longNoteBakedSet) are also candidates so
    // their full-note prebake can use the simple TypedArray path / cache.
    const noteOnEvents = this.noteOnEvents;
    const candidates = this.tiledBakedSet.size > 0 ? this.tiledBakedSet : null;
    if (candidates) {
      const candidateArr = Array.from(candidates);
      for (let ci = 0; ci < candidateArr.length; ci++) {
        const i = candidateArr[ci];
        const noteEvent = noteOnEvents[i];
        if (!noteEvent) continue;
        if (noteEvent.duration <= 0) continue;
        if (this.hasWaveformAutomation(noteEvent)) continue;
        simple.add(i);
      }
      // Long notes excluded from tiles still need simple-note classification
      // for the full-note prebake path (getNoteModeBuffer / prewarm).
      for (const i of this.longNoteBakedSet) {
        if (simple.has(i)) continue;
        const noteEvent = noteOnEvents[i];
        if (!noteEvent) continue;
        if (noteEvent.duration <= 0) continue;
        if (this.hasWaveformAutomation(noteEvent)) continue;
        simple.add(i);
      }
    } else {
      for (let i = 0; i < noteOnEvents.length; i++) {
        const noteEvent = noteOnEvents[i];
        if (!noteEvent) continue;
        if (noteEvent.duration <= 0) continue;
        if (this.hasWaveformAutomation(noteEvent)) continue;
        simple.add(i);
      }
    }
    this.simpleNoteSet = simple;
  }

  // Flags present on a complex note's in-interval automation.
  // Multi-label (a note can set several flags). Used to decide which
  // TypedArray path to implement next.
  protected inspectComplexAutomation(noteEvent: NoteOnEventEntry): {
    pitchBend: boolean;
    pan: boolean;
    mod: boolean;
    gain: boolean;
    otherCc: boolean;
    sysEx: boolean;
    programChange: boolean;
    /** CC numbers that contributed to otherCc (waveform-affecting). */
    otherCcTypes: number[];
  } {
    let pitchBend = false;
    let pan = false;
    let mod = false;
    let gain = false;
    let otherCc = false;
    let sysEx = false;
    let programChange = false;
    const otherCcTypes: number[] = [];
    const events = noteEvent.events;
    for (let i = 0; i < events.length; i++) {
      const event = events[i];
      if (event.type === "pitchBend") {
        pitchBend = true;
        continue;
      }
      if (event.type === "sysEx") {
        if (this.sysExAffectsNoteWaveform(event.data)) sysEx = true;
        continue;
      }
      if (event.type === "programChange") {
        programChange = true;
        continue;
      }
      if (event.type !== "controller") continue;
      const controller = event.controllerType ?? -1;
      if (Player.GAIN_ONLY_CONTROLLER_TYPES.has(controller)) {
        gain = true;
        continue;
      }
      if (controller === 10) {
        pan = true;
        continue;
      }
      if (controller === 1) {
        mod = true;
        continue;
      }
      // Duration-only / no-handler CCs — ignored by
      // hasWaveformAutomation, so they are not why this note is complex.
      if (this.isNonWaveformController(controller)) continue;
      otherCc = true;
      otherCcTypes.push(controller);
    }
    return {
      pitchBend,
      pan,
      mod,
      gain,
      sysEx,
      programChange,
      otherCc,
      otherCcTypes,
    };
  }

  // Breakdown of complex notes for post-start() logging.
  // - with*: multi-label counts (sum can exceed complex)
  // - only* / bendGain / panGain / mixed: exclusive buckets for prioritization
  protected countComplexBreakdown(): {
    complex: number;
    withPitchBend: number;
    withPan: number;
    withMod: number;
    withGain: number;
    withOtherCc: number;
    withSysEx: number;
    withProgramChange: number;
    onlyPitchBend: number;
    onlyPan: number;
    onlyMod: number;
    onlyOtherCc: number;
    onlySysEx: number;
    bendGain: number;
    panGain: number;
    mixed: number;
    otherCcHistogram: Map<number, number>;
  } {
    const noteOnEvents = this.noteOnEvents;
    const candidates = this.tiledBakedSet.size > 0 ? this.tiledBakedSet : null;
    let complex = 0;
    let withPitchBend = 0;
    let withPan = 0;
    let withMod = 0;
    let withGain = 0;
    let withOtherCc = 0;
    let withSysEx = 0;
    let withProgramChange = 0;
    let onlyPitchBend = 0;
    let onlyPan = 0;
    let onlyMod = 0;
    let onlyOtherCc = 0;
    let onlySysEx = 0;
    let bendGain = 0;
    let panGain = 0;
    let mixed = 0;
    const otherCcHistogram: Map<number, number> = new Map();

    const consider = (i: number) => {
      const noteEvent = noteOnEvents[i];
      if (!noteEvent) return;
      if (noteEvent.duration <= 0) return;
      // Match isSimpleNote: Infinity ticks alone do not imply complex.
      if (!this.hasWaveformAutomation(noteEvent)) return;
      complex++;
      const f = this.inspectComplexAutomation(noteEvent);
      if (f.pitchBend) withPitchBend++;
      if (f.pan) withPan++;
      if (f.mod) withMod++;
      if (f.gain) withGain++;
      if (f.otherCc) withOtherCc++;
      if (f.sysEx) withSysEx++;
      if (f.programChange) withProgramChange++;
      if (f.otherCcTypes) {
        for (let ti = 0; ti < f.otherCcTypes.length; ti++) {
          const ct = f.otherCcTypes[ti];
          otherCcHistogram.set(ct, (otherCcHistogram.get(ct) ?? 0) + 1);
        }
      }

      // Exclusive buckets: waveform kinds only (gain is optional companion).
      const kinds: string[] = [];
      if (f.pitchBend) kinds.push("bend");
      if (f.pan) kinds.push("pan");
      if (f.mod) kinds.push("mod");
      if (f.otherCc) kinds.push("otherCc");
      if (f.sysEx) kinds.push("sysEx");
      if (f.programChange) kinds.push("pc");

      if (kinds.length === 1 && kinds[0] === "bend") {
        if (f.gain) bendGain++;
        else onlyPitchBend++;
      } else if (kinds.length === 1 && kinds[0] === "pan") {
        if (f.gain) panGain++;
        else onlyPan++;
      } else if (kinds.length === 1 && kinds[0] === "mod") {
        onlyMod++;
      } else if (kinds.length === 1 && kinds[0] === "otherCc") {
        onlyOtherCc++;
      } else if (kinds.length === 1 && kinds[0] === "sysEx") {
        onlySysEx++;
      } else {
        mixed++;
      }
    };

    if (candidates) {
      for (const i of candidates) consider(i);
    } else {
      for (let i = 0; i < noteOnEvents.length; i++) consider(i);
    }

    return {
      complex,
      withPitchBend,
      withPan,
      withMod,
      withGain,
      withOtherCc,
      withSysEx,
      withProgramChange,
      onlyPitchBend,
      onlyPan,
      onlyMod,
      onlyOtherCc,
      onlySysEx,
      bendGain,
      panGain,
      mixed,
      otherCcHistogram,
    };
  }

  // Walk the timeline once (same event application as audio-mode render())
  // and count how often each simple-note cache key will appear. Used by
  // segment/chunk/audio miss paths: count > 1 → bake via getSimpleNoteBuffer
  // (fills simpleNoteBufferCache for later hits); count === 1 → stay on the
  // shared mix OAC (scheduleSimpleNotesDirect) so a one-shot note never pays
  // an extra startRendering.
  // bakeChannelMix matches the mode: segment = dry mono, note/chunk/audio =
  // stereo mix. Key format is identical to makeSimpleNoteKey.
  buildSimpleNoteCounts(): void {
    this.simpleNoteCounts.clear();
    this.simpleNoteOnsets.clear();
    this.simpleNoteReleaseOnsets.clear();
    this.simpleNoteCacheReleaseKey.clear();
    this.simpleNoteRemaining.clear();
    this.simpleNoteMaxDurTicks.clear();
    this.simpleNoteDerivedCache.clear();
    if (!this.simpleNoteCache) return;
    const cacheMode = this.cacheMode;
    if (
      cacheMode !== "note" && cacheMode !== "segment" &&
      cacheMode !== "chunk" && cacheMode !== "audio"
    ) {
      return;
    }
    if (this.simpleNoteSet.size === 0) return;

    const settings = (this.constructor as typeof Player).channelSettings;
    const numChannels = this.numChannels;
    const channels = new Array<TChannel>(numChannels);
    for (let ch = 0; ch < numChannels; ch++) {
      const channel = this.createChannelInstance(ch, settings);
      channel.player = this;
      channels[ch] = channel;
    }
    if (channels[9]) channels[9].isDrum = true;

    const timeline = this.timeline;
    const inverseTempo = 1 / this.tempo;
    const simpleNoteSet = this.simpleNoteSet;
    const noteOnEvents = this.noteOnEvents;
    const simpleNoteCounts = this.simpleNoteCounts;
    const simpleNoteOnsets = this.simpleNoteOnsets;

    // Helper: walk timeline and invoke onNote for each simple note layer.
    const walkSimpleLayers = (
      onLayer: (
        i: number,
        offset: number,
        renderChannel: TChannel,
        noteEvent: TimelineEvent,
        noteOnEvent: NoteOnEventEntry,
        bakeMix: boolean,
        noteKeyBody: {
          audioBufferId: number;
          noteNumber: number;
          velocity: number;
          noteDuration: number;
          noteEvent: NoteOnEventEntry;
          channelDetune: number;
          channelStateArray: Float32Array;
          programNumber: number;
          isDrum: boolean;
          voiceParams: VoiceParams;
        },
      ) => void,
    ) => {
      for (let i = 0; i < timeline.length; i++) {
        const event = timeline[i];
        const offset = event.startTime * inverseTempo;
        this.processTimelineEvent(event, offset, {
          channels,
          onNoteOn: (renderChannel: TChannel, noteEvent: TimelineEvent) => {
            if (!simpleNoteSet.has(i)) return;
            const noteOnEvent = noteOnEvents[i];
            if (!noteOnEvent || noteOnEvent.duration <= 0) return;
            const layers = this.resolveVoices(
              renderChannel,
              noteEvent.noteNumber!,
              noteEvent.velocity!,
            );
            if (layers.length === 0) return;
            const ctrl = this.getControllerState(
              renderChannel,
              noteEvent.noteNumber!,
              noteEvent.velocity!,
              0,
            );
            const bakeMix = this.longNoteBakedSet.has(i)
              ? true
              : this.simpleBakeChannelMixForNote({ noteEvent: noteOnEvent });
            for (const layer of layers) {
              const voice = layer.voice;
              const voiceParams = getVoiceParams(voice, ctrl);
              if (!voiceParams) continue;
              const instrument = voice.generators.get("instrument") ?? 0;
              const sampleID = voice.generators.get("sampleID") ?? 0;
              const audioBufferId = layer.soundFontIndex * (2 ** 31) +
                instrument * (2 ** 24) + (sampleID << 8);
              const noteKeyBody = {
                audioBufferId,
                noteNumber: noteEvent.noteNumber!,
                velocity: noteEvent.velocity!,
                noteDuration: this.noteBakeDurations[i] ?? noteOnEvent.duration,
                noteEvent: noteOnEvent,
                channelDetune: renderChannel.detune,
                channelStateArray: renderChannel.state.array,
                programNumber: renderChannel.programNumber,
                isDrum: renderChannel.isDrum,
                voiceParams,
              };
              onLayer(
                i,
                offset,
                renderChannel,
                noteEvent,
                noteOnEvent,
                bakeMix,
                noteKeyBody,
              );
            }
          },
        });
      }
    };

    // Pass 1: measure max durationTicks per duration-less family.
    if (this.simpleNoteShareByMaxDuration) {
      walkSimpleLayers((_i, _off, _ch, _ne, noteOnEvent, bakeMix, body) => {
        const baseKey = this.makeSimpleNoteKeyBase(body, bakeMix);
        const durTicks = noteOnEvent.durationTicks ??
          Math.round(body.noteDuration * 1000);
        if (durTicks > 0 && durTicks !== Infinity) {
          const capped = this.maxNoteBakeDuration > 0
            ? Math.min(durTicks, Math.round(this.maxNoteBakeDuration * 1000))
            : durTicks;
          const prev = this.simpleNoteMaxDurTicks.get(baseKey) ?? 0;
          if (capped > prev) this.simpleNoteMaxDurTicks.set(baseKey, capped);
        }
      });
      // Reset channel state for a clean count walk.
      for (let ch = 0; ch < numChannels; ch++) {
        const channel = this.createChannelInstance(ch, settings);
        channel.player = this;
        channels[ch] = channel;
      }
      if (channels[9]) channels[9].isDrum = true;
    }

    // Pass 2: build counts / onsets with canonical (max-duration) keys.
    walkSimpleLayers((_i, offset, _ch, _ne, _noe, bakeMix, noteKeyBody) => {
      const key = this.makeSimpleNoteKey(noteKeyBody, bakeMix);
      simpleNoteCounts.set(key, (simpleNoteCounts.get(key) ?? 0) + 1);
      const onsetList = simpleNoteOnsets.get(key);
      if (onsetList) onsetList.push(offset);
      else simpleNoteOnsets.set(key, [offset]);
      const rKey = this.makeSimpleNoteReleaseKey(noteKeyBody, bakeMix);
      const rList = this.simpleNoteReleaseOnsets.get(rKey);
      if (rList) rList.push(offset);
      else this.simpleNoteReleaseOnsets.set(rKey, [offset]);
    });

    // Sort onset lists ascending for binary search in eviction / release.
    for (const list of simpleNoteOnsets.values()) {
      if (list.length > 1) list.sort((a, b) => a - b);
    }
    for (const list of this.simpleNoteReleaseOnsets.values()) {
      if (list.length > 1) list.sort((a, b) => a - b);
    }
    // Snapshot remaining uses so play/mix hits can free buffers after the
    // last scheduled onset (see releaseSimpleNoteIfExhausted).
    for (const [key, count] of simpleNoteCounts) {
      this.simpleNoteRemaining.set(key, count);
    }
  }

  isSimpleNote(n: {
    timelineIndex?: number;
    noteEvent?: NoteOnEventEntry;
  }): boolean {
    if (!this.simpleNoteCache) return false;
    // Prefer the precomputed set (O(1)). Fall through to a live event check
    // when the index is missing from the set but noteEvent is available —
    // covers song-end notes (durationTicks=Infinity) that used to be
    // excluded from the set and any classification lag after tempoChange.
    if (
      n.timelineIndex !== undefined && this.simpleNoteSet.has(n.timelineIndex)
    ) {
      return true;
    }
    const noteEvent = n.noteEvent;
    if (!noteEvent || noteEvent.duration <= 0) return false;
    // Finite song-time duration is enough; Infinity ticks (held to end of
    // song) must not force the complex path when automation is non-waveform
    // only (CC64 sustain, gain, pan, …).
    return !this.hasWaveformAutomation(noteEvent);
  }

  // bakeChannelMix flag (keys, getSimple/ComplexNoteBuffer, renderEntryAudioBuffer):
  //   true  → "mix": stereo offline graph keeps the channel bus (vol/pan/
  //           expression) and mix-level sends (e.g. Midy delay). note/chunk/audio.
  //           Those mix-level values belong in the cache key.
  //   false → "dry": mono note body only; volumeNode is rewired past the
  //           channel bus (dropping delay/reverb sends hung off it) so segment
  //           mode can apply gainL/gainR (and leave delay) live. Mix-level
  //           state must not split the dry cache key.
  //
  // Shared body is buildNoteCacheKeyParts; subclasses extend the key via
  // appendNoteKeyStateParts / isComplexKeyController instead of copying
  // these two methods.

  /**
   * Whether a simple note should be baked dry for the current cache mode.
   * Chunk + useChunkDrySimpleMix → dry unless in-note pan curves need to
   * live inside the buffer. Mid-note volume/expression stay dry and are
   * applied as a mix-time gain curve (see chunkNoteMixParams).
   */
  protected simpleBakeChannelMixForNote(
    n: { noteEvent?: NoteOnEventEntry | null },
  ): boolean {
    const modeMix = bakeChannelMixForMode(this.cacheMode);
    if (!modeMix) return false;
    if (!this.useChunkDrySimpleMix) return modeMix;
    if (!isChunkCacheMode(this.cacheMode)) return modeMix;
    const ne = n.noteEvent;
    // Pan curves need L/R trajectories inside the buffer (almost-simple pan).
    // Gain-only (CC7/CC11) stays dry — curve is applied at mix time.
    if (ne && this.hasPanOnlyAutomation(ne)) return true;
    return false;
  }

  /** Channel pan (0..1) combined with SF2 zone pan (-0.5..0.5). */
  protected combinedPanNorm(
    state: ArrayLike<number>,
    zonePan: number,
  ): number {
    // voiceParams.pan carries only the zone pan generator: the SF2
    // default CC10->pan modulator is not applied by transformAllParams
    // (measured: baked pan stayed centered at CC10=0/127). Add the
    // channel CC10 contribution here (bipolar, +-0.5 around center).
    const cc10 = state[128 + 10] ?? (64 / 127);
    return Math.max(0, Math.min(1, zonePan + 0.5 + (cc10 - 64 / 127)));
  }

  /** Onset channel vol²·expr² and pan → left/right gains for dry mix. */
  protected channelMixGainsFromState(
    state: ArrayLike<number>,
  ): { gainL: number; gainR: number } {
    const pan0 = state[128 + 10] ?? (64 / 127);
    const vol0 = state[128 + 7] ?? DEFAULT_VOLUME_MSB;
    const expr0 = state[128 + 11] ?? DEFAULT_EXPRESSION_MSB;
    // Volume/expression: channel owns SF2 gain (see updateChannelVolume);
    // attenuation excludes CC7/CC11, so dry mix gains carry it here.
    const channelGain = sf2VolumeExprGain(vol0, expr0) /
      DEFAULT_SF2_VOLUME_EXPR_GAIN;
    const { gainLeft, gainRight } = this.panToGain(pan0);
    return {
      gainL: channelGain * gainLeft,
      gainR: channelGain * gainRight,
    };
  }

  /** Mix scales for a chunk note: unity if mix-baked, else from state. */
  protected chunkNoteMixGains(
    n: {
      noteEvent?: NoteOnEventEntry | null;
      channelStateArray: ArrayLike<number>;
    },
  ): { gainL: number; gainR: number } {
    if (this.simpleBakeChannelMixForNote(n)) {
      return { gainL: 1, gainR: 1 };
    }
    return this.channelMixGainsFromState(n.channelStateArray);
  }

  /**
   * Chunk dry-simple mix params. When the note has mid-note volume/expression
   * automation, returns onset pan scales plus a per-sample gain curve
   * (vol²·expr² trajectory) so the dry buffer key stays shared across
   * different CC11 steps/ramps. Mix-baked notes return unity.
   */
  protected chunkNoteMixParams(
    n: {
      noteEvent?: NoteOnEventEntry | null;
      channelStateArray: ArrayLike<number>;
      voiceParams?: VoiceParams;
    },
    bufferLength: number,
    sampleRate: number,
  ): { gainL: number; gainR: number; gainCurve?: Float32Array } {
    if (this.simpleBakeChannelMixForNote(n)) {
      return { gainL: 1, gainR: 1 };
    }
    const state = n.channelStateArray;
    const vol0 = state[128 + 7] ?? DEFAULT_VOLUME_MSB;
    const pan0 = this.combinedPanNorm(state, n.voiceParams?.pan ?? 0);
    const expr0 = state[128 + 11] ?? DEFAULT_EXPRESSION_MSB;
    const { gainLeft, gainRight } = this.panToGain(pan0);
    const ne = n.noteEvent;
    if (
      ne &&
      this.hasGainOnlyAutomation(ne) &&
      bufferLength > 0 &&
      sampleRate > 0
    ) {
      const tMax = bufferLength / sampleRate;
      const gainCurve = this.computeGainOnlyChannelCurve(
        ne,
        vol0,
        expr0,
        bufferLength,
        sampleRate,
        tMax,
      );
      // gainCurve carries relative SF2 vol/expr; pan is a constant L/R scale.
      return { gainL: gainLeft, gainR: gainRight, gainCurve };
    }
    // Absolute SF2 vol/expr on channel (see updateChannelVolume).
    const channelGain = sf2VolumeExprGain(vol0, expr0) /
      DEFAULT_SF2_VOLUME_EXPR_GAIN;
    return {
      gainL: channelGain * gainLeft,
      gainR: channelGain * gainRight,
    };
  }

  /**
   * Fingerprint of a dry note's mix-time gain curve (item 5), for the tile
   * mix cache. computeGainOnlyChannelCurve is a deterministic function of
   * the CC7/CC11 trajectory (relative ticks + values), the onset vol/expr,
   * and the curve length, so these inputs fully identify the curve.
   * Returns null when the note has no gain automation (no curve to key).
   */
  protected makeGainCurveKey(
    n: {
      noteEvent?: NoteOnEventEntry | null;
      channelStateArray: ArrayLike<number>;
    },
    curveLength: number,
  ): string | null {
    const ne = n.noteEvent;
    if (!ne || !this.hasGainOnlyAutomation(ne)) return null;
    const state = n.channelStateArray;
    const vol0 = state[128 + 7] ?? DEFAULT_VOLUME_MSB;
    const expr0 = state[128 + 11] ?? DEFAULT_EXPRESSION_MSB;
    return `${this.serializeGainOnlyAutomationEvents(ne)}|` +
      `${Math.round(vol0 * 1e4)}|${Math.round(expr0 * 1e4)}|${curveLength}`;
  }

  // Debug-only: estimate how much simple-key cardinality is due to fine
  // velocity / durationTicks differences (candidates for key coarsening).
  // Walks simpleNoteSet the same way as buildSimpleNoteCounts.
  protected logSimpleKeyCoarseningStats(): void {
    if (!this.debug || !this.simpleNoteCache) return;
    if (this.simpleNoteSet.size === 0) return;
    const cacheMode = this.cacheMode;
    if (
      cacheMode !== "note" && cacheMode !== "segment" &&
      cacheMode !== "chunk" && cacheMode !== "audio"
    ) {
      return;
    }

    const settings = (this.constructor as typeof Player).channelSettings;
    const numChannels = this.numChannels;
    const channels = new Array<TChannel>(numChannels);
    for (let ch = 0; ch < numChannels; ch++) {
      const channel = this.createChannelInstance(ch, settings);
      channel.player = this;
      channels[ch] = channel;
    }
    if (channels[9]) channels[9].isDrum = true;

    const timeline = this.timeline;
    const inverseTempo = 1 / this.tempo;
    const simpleNoteSet = this.simpleNoteSet;
    const noteOnEvents = this.noteOnEvents;

    // baseNoVel → Map<velocity, count>
    const byNoVel = new Map<string, Map<number, number>>();
    // baseNoDur → Map<durTicks, count>
    const byNoDur = new Map<string, Map<number, number>>();
    let noteCount = 0;
    const fullKeys = new Set<string>();

    for (let i = 0; i < timeline.length; i++) {
      const event = timeline[i];
      const offset = event.startTime * inverseTempo;
      this.processTimelineEvent(event, offset, {
        channels,
        onNoteOn: (renderChannel: TChannel, noteEvent: TimelineEvent) => {
          if (!simpleNoteSet.has(i)) return;
          const noteOnEvent = noteOnEvents[i];
          if (!noteOnEvent || noteOnEvent.duration <= 0) return;

          const layers = this.resolveVoices(
            renderChannel,
            noteEvent.noteNumber!,
            noteEvent.velocity!,
          );
          if (layers.length === 0) return;
          const ctrl = this.getControllerState(
            renderChannel,
            noteEvent.noteNumber!,
            noteEvent.velocity!,
            0,
          );
          const bakeChannelMix = this.simpleBakeChannelMixForNote({
            noteEvent: noteOnEvent,
          });
          for (const layer of layers) {
            const voiceParams = getVoiceParams(layer.voice, ctrl);
            if (!voiceParams) continue;
            const instrument = layer.voice.generators.get("instrument") ?? 0;
            const sampleID = layer.voice.generators.get("sampleID") ?? 0;
            const audioBufferId = layer.soundFontIndex * (2 ** 31) +
              instrument * (2 ** 24) + (sampleID << 8);
            const n = {
              audioBufferId,
              noteNumber: noteEvent.noteNumber!,
              velocity: noteEvent.velocity!,
              noteDuration: noteOnEvent.duration,
              noteEvent: noteOnEvent,
              channelDetune: renderChannel.detune,
              channelStateArray: renderChannel.state.array,
              programNumber: renderChannel.programNumber,
              isDrum: renderChannel.isDrum,
              voiceParams,
            };
            const parts = this.buildNoteCacheKeyParts(n, bakeChannelMix, false);
            const fullKey = parts.join("|");
            fullKeys.add(fullKey);
            noteCount++;

            const vel = noteEvent.velocity! | 0;
            const durTicks = noteOnEvent.durationTicks ??
              Math.round(noteOnEvent.duration * 1000);

            const partsNoVel = parts.slice();
            partsNoVel[3] = "*";
            const baseNoVel = partsNoVel.join("|");
            let velMap = byNoVel.get(baseNoVel);
            if (!velMap) {
              velMap = new Map();
              byNoVel.set(baseNoVel, velMap);
            }
            velMap.set(vel, (velMap.get(vel) ?? 0) + 1);

            const partsNoDur = parts.slice();
            partsNoDur[4] = "*";
            const baseNoDur = partsNoDur.join("|");
            let durMap = byNoDur.get(baseNoDur);
            if (!durMap) {
              durMap = new Map();
              byNoDur.set(baseNoDur, durMap);
            }
            durMap.set(durTicks, (durMap.get(durTicks) ?? 0) + 1);
          }
        },
      });
    }

    if (noteCount === 0) return;

    // --- velocity coarsening ---
    let velSplitGroups = 0;
    let velSplitNotes = 0;
    let velUniqueSum = 0;
    // If velocity quantized to step S, unique keys = sum over groups of unique(floor(v/S))
    // Steps are defined in 7-bit units and scaled to the input range,
    // so the estimates stay meaningful for MIDI 2.0 velocities too.
    const velSteps = [2, 4, 8, 16].map(
      (s) => Math.max(1, Math.round(s * this.velocityMax / 127)),
    );
    const velKeysAtStep = new Map<number, number>();
    for (const s of velSteps) velKeysAtStep.set(s, 0);

    for (const velMap of byNoVel.values()) {
      const uniqueVels = velMap.size;
      if (uniqueVels > 1) {
        velSplitGroups++;
        let notesInGroup = 0;
        for (const c of velMap.values()) notesInGroup += c;
        velSplitNotes += notesInGroup;
        velUniqueSum += uniqueVels;
      }
      for (const s of velSteps) {
        const bins = new Set<number>();
        for (const v of velMap.keys()) bins.add((v / s) | 0);
        velKeysAtStep.set(s, (velKeysAtStep.get(s) ?? 0) + bins.size);
      }
    }
    // groups with uniqueVels==1 still contribute 1 key each at every step
    const velGroupCount = byNoVel.size;

    // --- durationTicks coarsening ---
    let durSplitGroups = 0;
    let durSplitNotes = 0;
    let durUniqueSum = 0;
    // Neighbor gaps: how often consecutive sorted durs differ by 1..5, 6..20, 21..100, 100+
    let gap1_5 = 0, gap6_20 = 0, gap21_100 = 0, gap100p = 0;
    const durQuants = [5, 10, 20, 50, 100];
    const durKeysAtQuant = new Map<number, number>();
    for (const q of durQuants) durKeysAtQuant.set(q, 0);

    for (const durMap of byNoDur.values()) {
      const uniqueDurs = durMap.size;
      if (uniqueDurs > 1) {
        durSplitGroups++;
        let notesInGroup = 0;
        for (const c of durMap.values()) notesInGroup += c;
        durSplitNotes += notesInGroup;
        durUniqueSum += uniqueDurs;
        const sorted = [...durMap.keys()].sort((a, b) => a - b);
        for (let gi = 1; gi < sorted.length; gi++) {
          const gap = sorted[gi] - sorted[gi - 1];
          if (gap <= 5) gap1_5++;
          else if (gap <= 20) gap6_20++;
          else if (gap <= 100) gap21_100++;
          else gap100p++;
        }
      }
      for (const q of durQuants) {
        const bins = new Set<number>();
        for (const d of durMap.keys()) bins.add(Math.round(d / q) * q);
        durKeysAtQuant.set(q, (durKeysAtQuant.get(q) ?? 0) + bins.size);
      }
    }

    const avgVelPerSplit = velSplitGroups > 0
      ? (velUniqueSum / velSplitGroups).toFixed(1)
      : "0";
    const avgDurPerSplit = durSplitGroups > 0
      ? (durUniqueSum / durSplitGroups).toFixed(1)
      : "0";

    const velStepParts = velSteps.map(
      (s) => `step${s}=${velKeysAtStep.get(s)}`,
    ).join(" ");
    const durQuantParts = durQuants.map(
      (q) => `q${q}=${durKeysAtQuant.get(q)}`,
    ).join(" ");

    if (!this.debug) return;
    console.log(
      `[midy] simple-key coarsen | notes=${noteCount} fullKeys=${fullKeys.size} | ` +
        `velocity: groups=${velGroupCount} splitGroups=${velSplitGroups} ` +
        `splitNotes=${velSplitNotes} avgVels/split=${avgVelPerSplit} | ` +
        `keysIf ${velStepParts}`,
    );
    console.log(
      `[midy] simple-key coarsen | durationTicks: groups=${byNoDur.size} ` +
        `splitGroups=${durSplitGroups} splitNotes=${durSplitNotes} ` +
        `avgDurs/split=${avgDurPerSplit} | ` +
        `neighborGaps: 1-5=${gap1_5} 6-20=${gap6_20} 21-100=${gap21_100} 100+=${gap100p} | ` +
        `keysIf ${durQuantParts}`,
    );
  }

  /**
   * Duration-less key used to group notes that differ only in duration.
   * Uses a sentinel durationTicks=0 so families collapse together.
   */
  makeSimpleNoteKeyBase(
    n: {
      audioBufferId?: number;
      noteNumber: number;
      velocity: number;
      noteDuration: number;
      noteEvent?: NoteOnEventEntry;
      channelDetune: number;
      channelStateArray: Float32Array;
      programNumber: number;
      isDrum: boolean;
      voiceParams: VoiceParams;
    },
    bakeChannelMix: boolean,
  ): string {
    const nBase = {
      ...n,
      noteDuration: 0,
      noteEvent: n.noteEvent
        ? { ...n.noteEvent, durationTicks: 0, duration: 0 }
        : undefined,
    };
    return this.buildNoteCacheKeyParts(nBase, bakeChannelMix, false).join("|");
  }

  /**
   * Max-duration sharing is unsafe when the filter envelope is audible:
   * note-off starts filter release, which cannot be recovered by volume-only
   * derive from a longer bake. Those notes keep per-duration keys.
   */
  protected canShareSimpleByMaxDuration(
    n: { voiceParams?: VoiceParams | null },
  ): boolean {
    if (!this.simpleNoteShareByMaxDuration) return false;
    const vp = n.voiceParams;
    if (!vp) return true;
    if (
      isFilterAudible(
        vp.initialFilterFc,
        vp.initialFilterQ,
        vp.modEnvToFilterFc,
      )
    ) {
      return false;
    }
    return true;
  }

  makeSimpleNoteKey(
    n: {
      audioBufferId?: number;
      noteNumber: number;
      velocity: number;
      noteDuration: number;
      noteEvent?: NoteOnEventEntry;
      channelDetune: number;
      channelStateArray: Float32Array;
      programNumber: number;
      isDrum: boolean;
      voiceParams: VoiceParams;
    },
    bakeChannelMix: boolean,
  ): string {
    if (this.canShareSimpleByMaxDuration(n)) {
      const baseKey = this.makeSimpleNoteKeyBase(n, bakeChannelMix);
      const maxTicks = this.simpleNoteMaxDurTicks.get(baseKey);
      if (maxTicks != null && maxTicks > 0 && maxTicks !== Infinity) {
        const nMax = {
          ...n,
          noteDuration: maxTicks / 1000,
          noteEvent: n.noteEvent
            ? { ...n.noteEvent, durationTicks: maxTicks }
            : {
              duration: maxTicks / 1000,
              durationTicks: maxTicks,
              startTime: 0,
              startTicks: 0,
              events: [],
            },
        };
        return this.buildNoteCacheKeyParts(nMax, bakeChannelMix, false).join(
          "|",
        );
      }
    }
    return this.buildNoteCacheKeyParts(n, bakeChannelMix, false).join("|");
  }

  /**
   * When simpleNoteShareByMaxDuration is on, return the song-measured max
   * duration (seconds) for this note's family so the bake matches the
   * canonical cache key. Otherwise return the note's own duration.
   */
  protected resolveSimpleBakeDurationSec(
    n: {
      audioBufferId?: number;
      noteNumber: number;
      velocity: number;
      noteDuration: number;
      noteEvent?: NoteOnEventEntry;
      channelDetune: number;
      channelStateArray: Float32Array;
      programNumber: number;
      isDrum: boolean;
      voiceParams: VoiceParams;
    },
    bakeChannelMix: boolean,
  ): number {
    if (!this.canShareSimpleByMaxDuration(n)) return n.noteDuration;
    const baseKey = this.makeSimpleNoteKeyBase(n, bakeChannelMix);
    const maxTicks = this.simpleNoteMaxDurTicks.get(baseKey);
    if (maxTicks != null && maxTicks > 0 && maxTicks !== Infinity) {
      // Prefer tempo-stable conversion when durationTicks is available.
      const ownTicks = n.noteEvent?.durationTicks;
      if (
        ownTicks != null && ownTicks > 0 && ownTicks !== Infinity &&
        n.noteDuration > 0
      ) {
        return maxTicks * (n.noteDuration / ownTicks);
      }
      return maxTicks / 1000;
    }
    return n.noteDuration;
  }

  /**
   * Derive a shorter note buffer from a longer cached bake.
   *
   * Body [0, noteOff) is identical for any longer bake of the same key, so
   * it is copied as-is. The release region is rebuilt to match
   * {@link computeAdsrVolumeGains}: SF2 exponential release from the true
   * envelope level at note-off, with optional playReleaseCap kill.
   *
   * longBuf still carries the long-note ADS envelope past short note-off, so
   * each release sample is scaled by desiredEnv(t) / longEnv(t).
   */
  protected deriveShorterSimpleNote(
    longBuf: AudioBuffer,
    requestedDurationSec: number,
    voiceParams: VoiceParams | null | undefined,
    sampleRate: number,
    soundOff = false,
  ): AudioBuffer {
    const noteOffTime = Math.max(0, requestedDurationSec);
    const reqSamples = Math.max(1, Math.ceil(noteOffTime * sampleRate));
    if (reqSamples >= longBuf.length) return longBuf;

    const releaseVolEnv = voiceParams?.releaseVolEnv ?? 0;
    // Match classification / bake tail length (incl. classifyReleaseCap).
    const releaseTailSec = soundOff
      ? 0
      : this.classifyReleaseTailSec(releaseVolEnv, false);
    const releaseSamples = Math.max(
      0,
      Math.ceil(releaseTailSec * sampleRate),
    );
    const outLen = Math.min(longBuf.length, reqSamples + releaseSamples);
    if (outLen <= reqSamples) {
      // Instant cut (soundOff / zero release): just the body prefix.
      const chCount = longBuf.numberOfChannels as 1 | 2;
      const out = this.createEmptyBuffer(chCount, reqSamples, sampleRate);
      for (let c = 0; c < chCount; c++) {
        out.getChannelData(c).set(
          longBuf.getChannelData(c).subarray(0, reqSamples),
        );
      }
      return out;
    }

    const chCount = longBuf.numberOfChannels as 1 | 2;
    const out = this.createEmptyBuffer(chCount, outLen, sampleRate);
    for (let c = 0; c < chCount; c++) {
      const src = longBuf.getChannelData(c);
      const dst = out.getChannelData(c);
      const copyLen = Math.min(reqSamples, src.length, outLen);
      dst.set(src.subarray(0, copyLen));
    }

    if (!voiceParams) {
      // No envelope params: exponential from unity over releaseTailSec.
      const tau = Math.max(1e-4, releaseTailSec * envelopeCurve);
      const ratio = Math.exp(-1 / (sampleRate * tau));
      for (let c = 0; c < chCount; c++) {
        const src = longBuf.getChannelData(c);
        const dst = out.getChannelData(c);
        let scale = 1;
        for (let i = reqSamples; i < outLen; i++) {
          dst[i] = (i < src.length ? src[i] : 0) * scale;
          scale *= ratio;
        }
      }
      return out;
    }

    // Envelope curves for the short note-off (desired) and the continuing
    // long-note ADS path (what is baked into longBuf past short note-off).
    // attenuationScale=1: relative ratio desired/long cancels absolute scale.
    const desired = this.computeAdsrVolumeGains(
      voiceParams,
      noteOffTime,
      outLen,
      sampleRate,
      1,
    );
    // Long bake's note-off is beyond our output so the curve stays on ADS.
    const longNoteOff = Math.max(
      noteOffTime + releaseTailSec + 1,
      longBuf.duration + 1,
    );
    const longEnv = this.computeAdsrVolumeGains(
      voiceParams,
      longNoteOff,
      outLen,
      sampleRate,
      1,
    );

    for (let c = 0; c < chCount; c++) {
      const src = longBuf.getChannelData(c);
      const dst = out.getChannelData(c);
      for (let i = reqSamples; i < outLen; i++) {
        const longG = longEnv[i];
        const scale = longG > 1e-12 ? desired[i] / longG : 0;
        dst[i] = (i < src.length ? src[i] : 0) * scale;
      }
    }
    return out;
  }

  /**
   * Rewrite a BakeNoteEntry so noteDuration / durationTicks match the
   * song-measured max for this duration-less family (canonical cache key).
   * No-op when simpleNoteShareByMaxDuration is off or no max is known.
   */
  protected withSimpleBakeMaxDuration(
    n: BakeNoteEntry,
    bakeChannelMix: boolean,
  ): BakeNoteEntry {
    if (!this.canShareSimpleByMaxDuration(n)) return n;
    const bakeDur = this.resolveSimpleBakeDurationSec(n, bakeChannelMix);
    if (!(bakeDur > 0) || Math.abs(bakeDur - n.noteDuration) < 1e-9) return n;
    const baseKey = this.makeSimpleNoteKeyBase(n, bakeChannelMix);
    const maxTicks = this.simpleNoteMaxDurTicks.get(baseKey);
    return {
      ...n,
      noteDuration: bakeDur,
      noteEvent: n.noteEvent
        ? {
          ...n.noteEvent,
          duration: bakeDur,
          durationTicks: maxTicks ?? n.noteEvent.durationTicks,
        }
        : n.noteEvent,
    };
  }

  /**
   * If the cached/baked buffer is longer than the note's own duration,
   * take a prefix and rebuild the SF2 release so the long tail is not mixed.
   */
  protected makeSimpleDerivedCacheKey(
    primaryKey: string,
    requestedDurationSec: number,
    soundOff: boolean,
  ): string {
    // 1ms quantization is enough; durations come from MIDI ticks.
    return primaryKey + "|" + (requestedDurationSec * 1000 | 0) + "|" +
      (soundOff ? "1" : "0");
  }

  protected simpleNoteDerivedCacheSet(key: string, buf: AudioBuffer): void {
    if (this.simpleNoteDerivedCache.size >= this.simpleNoteDerivedCacheMax) {
      // FIFO-ish: drop oldest insertion (Map preserves order).
      const first = this.simpleNoteDerivedCache.keys().next().value;
      if (first != null) this.simpleNoteDerivedCache.delete(first);
    }
    this.simpleNoteDerivedCache.set(key, buf);
  }

  /** Drop derived shorter buffers that belong to a primary cache key. */
  protected purgeSimpleNoteDerivedForPrimary(primaryKey: string): void {
    if (this.simpleNoteDerivedCache.size === 0) return;
    const prefix = primaryKey + "|";
    for (const k of [...this.simpleNoteDerivedCache.keys()]) {
      if (k.startsWith(prefix)) this.simpleNoteDerivedCache.delete(k);
    }
  }

  /**
   * If the cached/baked buffer is longer than the note's own duration,
   * take a prefix and rebuild the SF2 release so the long tail is not mixed.
   * When primaryKey is provided, the derived buffer is memoized.
   */
  protected maybeDeriveShorterSimple(
    buf: AudioBuffer,
    requestedDurationSec: number,
    voiceParams: VoiceParams | null | undefined,
    sampleRate: number,
    soundOff = false,
    primaryKey?: string,
  ): AudioBuffer {
    if (
      !this.canShareSimpleByMaxDuration({ voiceParams }) ||
      !(requestedDurationSec > 0) ||
      buf.duration <= requestedDurationSec + 0.02
    ) {
      return buf;
    }
    if (primaryKey) {
      const dKey = this.makeSimpleDerivedCacheKey(
        primaryKey,
        requestedDurationSec,
        soundOff,
      );
      const hit = this.simpleNoteDerivedCache.get(dKey);
      if (hit) return hit;
      const out = this.deriveShorterSimpleNote(
        buf,
        requestedDurationSec,
        voiceParams,
        sampleRate,
        soundOff,
      );
      this.simpleNoteDerivedCacheSet(dKey, out);
      return out;
    }
    return this.deriveShorterSimpleNote(
      buf,
      requestedDurationSec,
      voiceParams,
      sampleRate,
      soundOff,
    );
  }

  /**
   * Stable identity for playhead release (not for buffer sharing).
   * Omits fine detune and CC7/10/11 which drift between the count-walk and
   * live mix snapshots and otherwise prevent onset lookup from matching the
   * cache key (no free → RSS climbs for the whole song).
   */
  makeSimpleNoteReleaseKey(
    n: {
      audioBufferId?: number;
      noteNumber: number;
      velocity: number;
      noteDuration: number;
      noteEvent?: NoteOnEventEntry;
      programNumber: number;
      isDrum: boolean;
      voiceParams: VoiceParams;
    },
    bakeChannelMix: boolean,
  ): string {
    const durTicks = n.noteEvent?.durationTicks ??
      Math.round(n.noteDuration * 1000);
    // Same velocity quantization as the cache key (item 5) so release-onset
    // grouping matches the sharing group; otherwise a shared buffer could
    // be released while a same-key note with a different exact velocity
    // still needs it.
    return [
      bakeChannelMix ? "mix" : "dry",
      n.audioBufferId ?? -1,
      n.noteNumber,
      this.quantizedVelocity(n.velocity),
      durTicks,
      n.programNumber,
      n.isDrum ? 1 : 0,
      Math.round(n.voiceParams.releaseVolEnv * 1e6),
      Math.round(n.voiceParams.playbackRate * 1e6),
      n.noteEvent?.soundOff ? 1 : 0,
    ].join("|");
  }

  /** Bind full cache key → release key; call on insert/hit when `n` is known. */
  protected bindSimpleNoteReleaseKey(
    cacheKey: string,
    n: {
      audioBufferId?: number;
      noteNumber: number;
      velocity: number;
      noteDuration: number;
      noteEvent?: NoteOnEventEntry;
      programNumber: number;
      isDrum: boolean;
      voiceParams: VoiceParams;
    },
    bakeChannelMix: boolean,
  ): void {
    this.simpleNoteCacheReleaseKey.set(
      cacheKey,
      this.makeSimpleNoteReleaseKey(n, bakeChannelMix),
    );
  }

  // Controllers that change the offline-baked waveform when replayed inside
  // renderEntryAudioBuffer. Sustain (64), all-notes-off, etc. affect note
  // lifetime which is already captured by durationTicks -- including them in
  // the key would split otherwise-identical bakes.
  // Subclasses extend via isComplexKeyController (do not replace this set).
  static readonly COMPLEX_KEY_CONTROLLER_TYPES: ReadonlySet<number> = new Set([
    1, // modulation
    7, // volume
    10, // pan
    11, // expression
    6, // data entry MSB (RPN / pitch-bend range)
    38, // data entry LSB
    100, // RPN LSB
    101, // RPN MSB
  ]);

  // Whether a CC type is part of the complex-note automation fingerprint.
  // Base uses COMPLEX_KEY_CONTROLLER_TYPES; Midy adds LSB / sound CCs / delay.
  protected isComplexKeyController(controllerType: number): boolean {
    return Player.COMPLEX_KEY_CONTROLLER_TYPES.has(controllerType);
  }

  // Append channel-state fields that affect the offline bake to a note
  // cache key. Base: volumeMSB / panMSB / expressionMSB when bakeChannelMix
  // (zeros when dry so field positions stay stable -- dry leaves the channel
  // bus live). Subclasses push note-body slots always and mix-level slots
  // (LSB, delay send, …) only when bakeChannelMix is true.
  protected appendNoteKeyStateParts(
    parts: (string | number)[],
    channelStateArray: Float32Array,
    bakeChannelMix: boolean,
  ): void {
    // ControllerState indices: volumeMSB=135, panMSB=138, expressionMSB=139
    // pitchWheelSensitivity=16 — must be in the key so range=2 vs range=12
    // almost-simple rate curves never collide (same detune/trajectory, different cents).
    // Mix-level only: ignored for dry (segment) keys on purpose.
    const vol = bakeChannelMix ? (channelStateArray[128 + 7] ?? 0) : 0;
    const pan = bakeChannelMix ? (channelStateArray[128 + 10] ?? 0) : 0;
    const expr = bakeChannelMix ? (channelStateArray[128 + 11] ?? 0) : 0;
    const sens = channelStateArray[16] ?? (2 / 128);
    parts.push(
      Math.round(vol * 1e4),
      Math.round(pan * 1e4),
      Math.round(expr * 1e4),
      Math.round(sens * 1e6),
    );
  }

  /**
   * Quantize a MIDI velocity to the simple-note cache step
   * (simpleNoteVelocityQuantStep). 0/1 disables quantization.
   * The step is defined in 7-bit units and scaled by velocityMax / 127,
   * so MIDI 2.0 16-bit velocities get the same bin count (~32 for step 4)
   * and the same relative error as MIDI 1.0 — quantization is defined on
   * normalized velocity, never on the raw 0–127 range.
   */
  protected quantizedVelocity(velocity: number): number {
    const step = this.simpleNoteVelocityQuantStep | 0;
    if (step <= 1) return velocity;
    const stepEff = step * this.velocityMax / 127;
    const q = Math.round(velocity / stepEff) * stepEff;
    let qv = Math.min(this.velocityMax, Math.max(1, Math.round(q)));
    // Never cross the SF2 default velocity->filterFc switch threshold
    // (inactive below velocity 64, i.e. normalized 0.5): the default
    // contribution jumps by ~1190 cents there, so rounding 62/63 up to
    // 64 would bake a far darker filter than the note's own velocity.
    // Clamping to the same side keeps the quantization error at the
    // usual ~19 cents per velocity unit. Cache key and bake both go
    // through this function, so they stay in agreement.
    const half = this.velocityMax / 2;
    if (velocity < half && qv >= half) qv = Math.ceil(half) - 1;
    else if (velocity >= half && qv < half) qv = Math.ceil(half);
    return qv;
  }

  /**
   * SF2 default velocity modulators (see @marmooo/soundfont
   * DefaultModulators, ModulatorSource.map), on normalized velocity
   * vn = velocity / velocityMax (0 < vn ≤ 1):
   * - velocity → initialAttenuation, amount 960, concave, direction=1:
   *   contribution = 960 * (-(400/960)*log10(vn)) = -400*log10(vn) cB.
   * - velocity → initialFilterFc, amount -2400, linear, direction=1,
   *   with a switch amount source (SF2 8.4.2): the contribution is
   *   -2400*(1 - vn) cents at velocity >= 64 (vn >= 0.5) and 0 below.
   * Both are additive on the generator value, so the delta between two
   * velocities is exact regardless of other modulators. Normalized form
   * keeps the formulas valid for MIDI 2.0 16-bit velocities too.
   */
  private static velocityAttenCbNorm(vn: number): number {
    // SF2 default velocity->attenuation (amount 960, concave map):
    // -400 * log10(v / 127) centibels (amplitude ~ (v / 127)^2).
    return -400 * Math.log10(Math.min(1, Math.max(1e-9, vn)));
  }

  private static velocityFilterCentsNorm(vn: number): number {
    // Switch amount source: inactive below velocity 64 (vn < 0.5).
    if (vn < 0.5) return 0;
    return -2400 * (1 - Math.min(1, Math.max(0, vn)));
  }

  /**
   * Return voiceParams adjusted so the bake renders at the quantized
   * velocity instead of the exact one (item 5). Returns the input object
   * unchanged when quantization is off or the velocity already lands on a
   * step boundary; otherwise returns a shallow copy with only the two
   * velocity-modulated fields shifted (initialAttenuation,
   * initialFilterFc). The shared voiceParams object is never mutated.
   *
   * NOTE: this uses the SF2 *default* modulator amounts only
   * (attenuation 960, filterFc -2400). It is only a fallback for entries
   * without a Voice (see quantizedBakeVoiceParams). A bank may add its
   * own preset/instrument velocity modulators on top of the defaults —
   * GeneralUser GS "Stereo Grand" does exactly that, so its effective
   * amounts are 1800 / -6200 and this fallback under-corrects by
   * ~0.8 dB gain and ~60 cents filter (v=18→20 measured 2026-12-11).
   * Prefer quantizedBakeVoiceParams, which re-resolves through the
   * soundfont library and is exact for any bank.
   */
  protected velocityAdjustedVoiceParams(
    voiceParams: VoiceParams,
    velocity: number,
  ): VoiceParams {
    const vQ = this.quantizedVelocity(velocity);
    if (vQ === velocity) return voiceParams;
    const vClamped = Math.min(this.velocityMax, Math.max(1, velocity));
    const vn = vClamped / this.velocityMax;
    const vnQ = vQ / this.velocityMax;
    return {
      ...voiceParams,
      initialAttenuation: voiceParams.initialAttenuation +
        (Player.velocityAttenCbNorm(vnQ) - Player.velocityAttenCbNorm(vn)),
      initialFilterFc: voiceParams.initialFilterFc +
        (Player.velocityFilterCentsNorm(vnQ) -
          Player.velocityFilterCentsNorm(vn)),
    };
  }

  /**
   * VoiceParams a simple-note bake should use when velocity quantization
   * is on: the voice resolved at the QUANTIZED velocity (item 5).
   *
   * Re-resolving through getVoiceParams (which runs the soundfont
   * library's transformAllParams) is exact for any bank: it applies the
   * bank's own velocity modulators with their real amounts, including
   * preset/instrument modulators that ADD to the SF2 defaults. The
   * formula fallback (velocityAdjustedVoiceParams) hardcodes the defaults
   * only and is wrong for such banks — GeneralUser GS "Stereo Grand"
   * has effective amounts 1800 / -6200 (defaults 960 / -2400 plus preset
   * 840 / -3800), so the fallback bakes v=18 at +0.92 dB / +38 cents
   * instead of the true +1.72 dB / +98 cents, and a shared v=20 note
   * comes out -1.51 dB (measured 2026-12-11). Re-resolving also covers
   * any other velocity modulator a bank might define, which the two-field
   * formula cannot.
   *
   * The controller state is the entry's channel snapshot with only the
   * velocity (and key) replaced, so CC7/CC11/pan/etc. stay exactly as
   * the bake already uses them. Returns the entry's voiceParams unchanged
   * when quantization is off, the velocity is already on a step boundary,
   * or the entry carries no Voice (fallback to the formula then).
   */
  protected quantizedBakeVoiceParams(entry: BakeNoteEntry): VoiceParams {
    const vQ = this.quantizedVelocity(entry.velocity);
    if (vQ === entry.velocity) return entry.voiceParams;
    const voice = entry.voice;
    if (!voice) {
      return this.velocityAdjustedVoiceParams(
        entry.voiceParams,
        entry.velocity,
      );
    }
    const state = entry.channelStateArray.slice();
    state[2] = vQ / 127;
    state[3] = entry.noteNumber / 127;
    return getVoiceParams(voice, state);
  }

  // Shared key body for simple + complex note caches.
  // complex=false → fine detune quantize, no automation suffix.
  // complex=true  → coarse detune + "cx" prefix + automation fingerprint.
  protected buildNoteCacheKeyParts(
    n: {
      audioBufferId?: number;
      noteNumber: number;
      velocity: number;
      noteDuration: number;
      noteEvent?: NoteOnEventEntry;
      channelDetune: number;
      channelStateArray: Float32Array;
      programNumber: number;
      isDrum: boolean;
      voiceParams: VoiceParams;
    },
    bakeChannelMix: boolean,
    complex: boolean,
  ): (string | number)[] {
    const durTicks = n.noteEvent?.durationTicks ??
      Math.round(n.noteDuration * 1000);
    // Complex uses coarser detune: cumulative pitch-bend FP drift between a
    // clean count-walk and live playback can otherwise split identical bakes.
    const detuneQ = complex
      ? Math.round(n.channelDetune)
      : Math.round(n.channelDetune * 100) / 100;
    // Simple keys quantize velocity (item 5); the bake renders at the same
    // quantized velocity via quantizedBakeVoiceParams, so key and bake
    // agree. Complex keys keep exact velocity (their bakes are not
    // adjusted).
    const velKey = complex ? n.velocity : this.quantizedVelocity(n.velocity);
    const parts: (string | number)[] = [];
    if (complex) parts.push("cx");
    parts.push(
      bakeChannelMix ? "mix" : "dry",
      n.audioBufferId ?? -1,
      n.noteNumber,
      velKey,
      durTicks,
      detuneQ,
    );
    this.appendNoteKeyStateParts(parts, n.channelStateArray, bakeChannelMix);
    parts.push(
      n.programNumber,
      n.isDrum ? 1 : 0,
      Math.round(n.voiceParams.releaseVolEnv * 1e6),
      Math.round(n.voiceParams.playbackRate * 1e6),
      // Distinguish All Sound Off (zero release) from normal note-off of the
      // same duration so the shared simple-note cache never reuses a buffer
      // that still has a release tail.
      n.noteEvent?.soundOff ? 1 : 0,
    );
    // Item 6: vibrato. The TA bake now includes the vibrato LFO rate curve,
    // so simple notes with different vibrato depth/delay/freq must not
    // share a key. Push only when audible so non-vibrato notes keep their
    // existing keys (no extra splitting). Complex keys do not need it
    // (OAC/worklet apply vibrato per note, not from the cached buffer).
    if (!complex) {
      const vibDepth = this.vibratoDepthCents(
        n.voiceParams,
        n.channelStateArray,
      );
      if (vibDepth !== 0) {
        parts.push(
          "vib",
          Math.round(vibDepth * 100) / 100,
          Math.round((n.voiceParams.delayVibLFO ?? 0) * 1000),
          Math.round(n.voiceParams.freqVibLFO ?? 0),
        );
      }
      if ((n.voiceParams.modEnvToPitch ?? 0) !== 0) {
        parts.push(
          "modenv",
          Math.round((n.voiceParams.modEnvToPitch ?? 0) * 100) / 100,
          Math.round((n.voiceParams.delayModEnv ?? 0) * 1000),
          Math.round((n.voiceParams.attackModEnv ?? 0) * 1000),
          Math.round((n.voiceParams.holdModEnv ?? 0) * 1000),
          Math.round((n.voiceParams.decayModEnv ?? 0) * 1000),
          Math.round((n.voiceParams.sustainModEnv ?? 0) * 1000),
          Math.round((n.voiceParams.releaseModEnv ?? 0) * 1000),
        );
      }
      if (
        (n.voiceParams.modLfoToPitch ?? 0) !== 0 ||
        (n.voiceParams.modLfoToVolume ?? 0) !== 0 ||
        (n.voiceParams.modLfoToFilterFc ?? 0) !== 0
      ) {
        parts.push(
          "modlfo",
          Math.round((n.voiceParams.modLfoToPitch ?? 0) * 100) / 100,
          Math.round((n.voiceParams.modLfoToVolume ?? 0) * 100) / 100,
          Math.round((n.voiceParams.modLfoToFilterFc ?? 0) * 100) / 100,
          Math.round((n.voiceParams.delayModLFO ?? 0) * 1000),
          Math.round(n.voiceParams.freqModLFO ?? 0),
        );
      }
    }
    if (complex) {
      parts.push(this.serializeNoteAutomationEvents(n.noteEvent));
    } else if (n.noteEvent) {
      // Almost-simple curves baked into the TypedArray buffer must fingerprint
      // the key. Dry chunk notes apply gain (CC7/CC11) at mix time, so gain
      // trajectories must NOT split the dry key. Pan / pitch-bend still bake
      // into the buffer when present and need fingerprints.
      if (bakeChannelMix && this.hasPanOrGainOnlyAutomation(n.noteEvent)) {
        parts.push(this.serializeGainOnlyAutomationEvents(n.noteEvent));
        parts.push(this.serializePanAutomationEvents(n.noteEvent));
      } else if (bakeChannelMix && this.hasPanOnlyAutomation(n.noteEvent)) {
        parts.push(this.serializePanAutomationEvents(n.noteEvent));
      }
      if (this.hasPitchBendOnlyAutomation(n.noteEvent)) {
        const onsetAbs = this.readPitchWheelAbs(n.channelStateArray);
        parts.push(onsetAbs);
        parts.push(this.serializePitchBendAutomationEvents(n.noteEvent));
      }
    }
    return parts;
  }

  // Fingerprint of volume/expression events only (relative ticks). Used as a
  // suffix on simple-note cache keys for almost-simple notes.
  serializeGainOnlyAutomationEvents(
    noteEvent: NoteOnEventEntry | undefined,
  ): string {
    if (!noteEvent || noteEvent.events.length === 0) return "";
    const startTicks = noteEvent.startTicks ?? 0;
    const parts: string[] = [];
    for (let i = 0; i < noteEvent.events.length; i++) {
      const event = noteEvent.events[i];
      if (event.type !== "controller") continue;
      const ct = event.controllerType ?? -1;
      if (!Player.GAIN_ONLY_CONTROLLER_TYPES.has(ct)) continue;
      const absTick = event.ticks ?? event.startTime ?? 0;
      const rel = absTick - startTicks;
      parts.push(`g:${rel}:${ct}:${event.value}`);
    }
    return parts.join(";");
  }

  // Fingerprint of pan (CC10) events only (relative ticks). Used as a suffix
  // on simple-note cache keys for pan almost-simple notes.
  serializePanAutomationEvents(
    noteEvent: NoteOnEventEntry | undefined,
  ): string {
    if (!noteEvent || noteEvent.events.length === 0) return "";
    const startTicks = noteEvent.startTicks ?? 0;
    const parts: string[] = [];
    for (let i = 0; i < noteEvent.events.length; i++) {
      const event = noteEvent.events[i];
      if (event.type !== "controller") continue;
      const ct = event.controllerType ?? -1;
      if (ct !== Player.PAN_CONTROLLER_TYPE) continue;
      const absTick = event.ticks ?? event.startTime ?? 0;
      const rel = absTick - startTicks;
      parts.push(`p:${rel}:${event.value}`);
    }
    return parts.join(";");
  }

  // Fingerprint of pitch-bend events only (relative ticks + signed value).
  // Used as a suffix on simple-note cache keys for almost-simple bend notes.
  serializePitchBendAutomationEvents(
    noteEvent: NoteOnEventEntry | undefined,
  ): string {
    if (!noteEvent || noteEvent.events.length === 0) return "";
    const startTicks = noteEvent.startTicks ?? 0;
    const parts: string[] = [];
    for (let i = 0; i < noteEvent.events.length; i++) {
      const event = noteEvent.events[i];
      if (event.type !== "pitchBend") continue;
      const absTick = event.ticks ?? event.startTime ?? 0;
      const rel = absTick - startTicks;
      // midi-file signed [-8192,8191] or absolute [0,16383] — keep raw value
      // in the key; curve builder normalizes the same way as BasePlayer.
      parts.push(`b:${rel}:${event.value}`);
    }
    return parts.join(";");
  }

  // Serialize in-note automation as a tempo-independent relative-tick string.
  // programChange is omitted (renderEntryAudioBuffer skips it). Field names
  // match TimelineEvent usage in this module / BasePlayer.
  serializeNoteAutomationEvents(
    noteEvent: NoteOnEventEntry | undefined,
  ): string {
    if (!noteEvent || noteEvent.events.length === 0) return "";
    const startTicks = noteEvent.startTicks ?? 0;
    const parts: string[] = [];
    for (let i = 0; i < noteEvent.events.length; i++) {
      const event = noteEvent.events[i];
      if (event.type === "programChange") continue;
      // Prefer startTime (absolute ticks on TimelineEvent) when ticks is
      // missing; both are set by extractMidiData in BasePlayer.
      const absTick = event.ticks ?? event.startTime ?? 0;
      const rel = absTick - startTicks;
      switch (event.type) {
        case "controller": {
          const ct = event.controllerType ?? -1;
          if (!this.isComplexKeyController(ct)) continue;
          parts.push(`cc:${rel}:${ct}:${event.value}`);
          break;
        }
        case "pitchBend": {
          // TimelineEvent.value is the 14-bit pitch wheel (0..16383).
          const v = event.value ?? 0;
          parts.push(`pb:${rel}:${v}`);
          break;
        }
        case "sysEx": {
          const data = event.data as ArrayLike<number> | undefined;
          if (!this.sysExAffectsNoteWaveform(data)) break;
          let dataStr = "";
          if (data) {
            const len = data.length;
            const segs = new Array<string>(len);
            for (let di = 0; di < len; di++) segs[di] = String(data[di]);
            dataStr = segs.join(",");
          }
          parts.push(`sx:${rel}:${dataStr}`);
          break;
        }
        default:
          break;
      }
    }
    return parts.join(";");
  }

  // bakeChannelMix matches makeSimpleNoteKey. Automation fingerprint is
  // relative ticks so the same pitch-bend / CC pattern at different absolute
  // times (or after tempo change with rebuilt durations) still collides.
  makeComplexNoteKey(
    n: {
      audioBufferId?: number;
      noteNumber: number;
      velocity: number;
      noteDuration: number;
      noteEvent?: NoteOnEventEntry;
      channelDetune: number;
      channelStateArray: Float32Array;
      programNumber: number;
      isDrum: boolean;
      voiceParams: VoiceParams;
    },
    bakeChannelMix: boolean,
  ): string {
    return this.buildNoteCacheKeyParts(n, bakeChannelMix, true).join("|");
  }

  // Pre-count complex-note cache keys (same key as makeComplexNoteKey).
  // Only keys with count > 1 are filled into complexNoteBufferCache on first
  // miss; unique patterns stay on the one-shot renderEntryAudioBuffer path.
  buildComplexNoteCounts(): void {
    this.complexNoteCounts.clear();
    this.complexNoteRemaining.clear();
    if (!this.complexNoteCache) return;
    const cacheMode = this.cacheMode;
    if (
      cacheMode !== "note" && cacheMode !== "segment" &&
      cacheMode !== "chunk" && cacheMode !== "audio"
    ) {
      return;
    }

    const bakeChannelMix = bakeChannelMixForMode(cacheMode);
    const settings = (this.constructor as typeof Player).channelSettings;
    const numChannels = this.numChannels;
    const channels = new Array<TChannel>(numChannels);
    for (let ch = 0; ch < numChannels; ch++) {
      const channel = this.createChannelInstance(ch, settings);
      channel.player = this;
      channels[ch] = channel;
    }
    if (channels[9]) channels[9].isDrum = true;

    const timeline = this.timeline;
    const inverseTempo = 1 / this.tempo;
    const needsSegmentVoice = isTiledCacheMode(cacheMode);
    // Complex candidates: baked notes that are not simple, or all non-simple
    // noteOns when no segment set exists (note / audio mode).
    const candidates = this.tiledBakedSet.size > 0 ? this.tiledBakedSet : null;
    const simpleNoteSet = this.simpleNoteSet;
    const noteOnEvents = this.noteOnEvents;
    const tiledVoiceParams = this.tiledVoiceParams;
    const noteAudioBufferIds = this.noteAudioBufferIds;
    const complexNoteCounts = this.complexNoteCounts;

    const considerIndex = (i: number): boolean => {
      if (simpleNoteSet.has(i)) return false;
      const noteOnEvent = noteOnEvents[i];
      if (!noteOnEvent || noteOnEvent.duration <= 0) return false;
      // Match isSimpleNote: Infinity ticks alone do not imply complex.
      // Must have automation -- otherwise it would be simple.
      if (!this.hasWaveformAutomation(noteOnEvent)) return false;
      return true;
    };

    for (let i = 0; i < timeline.length; i++) {
      const event = timeline[i];
      const offset = event.startTime * inverseTempo;
      this.processTimelineEvent(event, offset, {
        channels,
        onNoteOn: (renderChannel: TChannel, noteEvent: TimelineEvent) => {
          if (candidates && !candidates.has(i)) return;
          if (!considerIndex(i)) return;
          const noteOnEvent = noteOnEvents[i]!;

          let voiceParams: VoiceParams | null = null;
          if (needsSegmentVoice) {
            voiceParams = tiledVoiceParams[i];
          }
          if (!voiceParams) {
            const voice = this.resolveVoice(
              renderChannel,
              noteEvent.noteNumber!,
              noteEvent.velocity!,
            );
            if (!voice) return;
            voiceParams = getVoiceParams(
              voice,
              this.getControllerState(
                renderChannel,
                noteEvent.noteNumber!,
                noteEvent.velocity!,
                0,
              ),
            );
          }
          if (!voiceParams) return;

          const key = this.makeComplexNoteKey(
            {
              audioBufferId: noteAudioBufferIds[i],
              noteNumber: noteEvent.noteNumber!,
              velocity: noteEvent.velocity!,
              noteDuration: this.noteBakeDurations[i] ?? noteOnEvent.duration,
              noteEvent: noteOnEvent,
              channelDetune: renderChannel.detune,
              channelStateArray: renderChannel.state.array,
              programNumber: renderChannel.programNumber,
              isDrum: renderChannel.isDrum,
              voiceParams,
            },
            bakeChannelMix,
          );
          complexNoteCounts.set(key, (complexNoteCounts.get(key) ?? 0) + 1);
        },
      });
    }
    for (const [key, count] of complexNoteCounts) {
      this.complexNoteRemaining.set(key, count);
    }
  }

  // -------------------------------------------------------------------------
  // Playback scheduling & control
  // -------------------------------------------------------------------------

  override scheduleTimelineEvents(
    scheduleTime: number,
    queueIndex: number,
  ): number {
    const tSched0 = performance.now();
    const timeOffset = this.resumeTime - this.startTime;
    const cacheMode = this.cacheMode;
    const isSegmentMode = isSegmentCacheMode(cacheMode);
    const isChunkMode = isChunkCacheMode(cacheMode);
    // Fresh bake-start budget for this schedule pass (closeChunk + pump).
    if (isChunkMode) this.beginChunkBakePass();
    // Segment/chunk mode needs notes discovered far enough ahead that
    // closeSegment/closeChunk + render have time to finish before each
    // segment/chunk's scheduled start time. The worst case render length scales
    // with how long a single note in the segment can ring
    // (maxTiledNoteDuration), on top of the segment's own discovery
    // window (lookAhead), so segment/chunk mode adds the two rather than reusing
    // the plain lookAhead other cache modes use for note-on scheduling.
    const effectiveLookAhead = isTiledCacheMode(cacheMode)
      ? this.lookAhead + this.maxTiledNoteDuration
      : this.lookAhead;
    const lookAheadCheckTime = scheduleTime + timeOffset + effectiveLookAhead;
    const schedulingOffset = this.startDelay - timeOffset;
    const timeline = this.timeline;
    const inverseTempo = 1 / this.tempo;
    const noteAudioBufferIds = this.noteAudioBufferIds;
    const tiledBakedSet = this.tiledBakedSet;
    const noteOnDurations = this.noteOnDurations;
    const qi0 = queueIndex;
    let firstSongT = -1;
    let lastSongT = -1;
    let noteOnCount = 0;
    let chunkAppendCount = 0;
    let skippedPreroll = 0;
    // Soft wall budget for one schedule pass (ms). Dense MIDI can otherwise
    // spend seconds in this sync loop, starving worker onmessage (mix residual)
    // and audio callbacks. 0 = unlimited. Remaining events stay queued for the
    // next play-loop tick (queueIndex is preserved).
    // Tighter budget while mix replies pending so schedule passes yield sooner.
    const scheduleBudgetMs = isChunkMode
      ? (this.mixAwaitingCount > 0 ? 3 : 6)
      : 0;
    let budgetHit = false;
    while (queueIndex < timeline.length) {
      const event = timeline[queueIndex];
      const t = event.startTime * inverseTempo;
      if (lookAheadCheckTime < t) break;
      // Do not schedule past totalTime (last noteOff + startDelay). Consume
      // any remaining trailing events so the end condition can fire.
      if (this.totalTime > 0 && t > this.internalEndTime()) {
        queueIndex = timeline.length;
        break;
      }
      if (
        scheduleBudgetMs > 0 &&
        queueIndex > qi0 &&
        performance.now() - tSched0 >= scheduleBudgetMs
      ) {
        budgetHit = true;
        break;
      }
      if (firstSongT < 0) firstSongT = t;
      lastSongT = t;
      const startTime = t + schedulingOffset;
      this.processTimelineEvent(event, startTime, {
        onNoteOn: (channel, event, startTime) => {
          const snapProg = this.noteProgramNumbers[queueIndex];
          if (snapProg !== undefined && snapProg !== channel.programNumber) {
            channel.programNumber = snapProg;
          }
          noteOnCount++;
          const note = this.createNoteInstance(
            event.noteNumber!,
            event.velocity!,
            startTime,
          );
          note.timelineIndex = queueIndex;
          note.audioBufferId = noteAudioBufferIds[queueIndex];
          const isSegmentNote = isSegmentMode &&
            tiledBakedSet.has(queueIndex);
          const isChunkNote = isChunkMode &&
            tiledBakedSet.has(queueIndex);
          if (isSegmentNote || isChunkNote) {
            note.isTiledGhost = true;
            note.tiledNoteDuration = noteOnDurations[queueIndex] ?? 0;
          } else if (
            this.debug && this.debugDetail && isTiledCacheMode(cacheMode)
          ) {
            // Diagnostic: why this note is outside tiles, and which path it
            // will take (long-note full bake vs workletHybrid / exclusive).
            const vp = this.tiledVoiceParams[queueIndex];
            const duration = noteOnDurations[queueIndex] ?? 0;
            // Prefer snapshotted voiceParams; fall back to live resolve for
            // exclusive drums that were never written into tiledVoiceParams.
            let releaseVolEnv = vp?.releaseVolEnv ?? 0;
            let excl = vp?.exclusiveClass ?? 0;
            if (!vp) {
              const resolved = this.resolveVoice(
                channel,
                event.noteNumber!,
                event.velocity!,
              );
              if (resolved) {
                const ctrl = this.getControllerState(
                  channel,
                  event.noteNumber!,
                  event.velocity!,
                  0,
                );
                const liveVp = getVoiceParams(resolved, ctrl);
                if (liveVp) {
                  releaseVolEnv = liveVp.releaseVolEnv;
                  excl = liveVp.exclusiveClass ?? 0;
                }
              }
              if (
                excl === 0 && this.isSegmentExcludedDrum(
                  channel,
                  event.noteNumber!,
                )
              ) {
                excl = this.drumExclusiveClasses[event.noteNumber!] ?? 1;
              }
            }
            const soundOff = !!this.noteOnEvents[queueIndex]?.soundOff;
            const releaseTailRaw = this.rawReleaseTailSec(
              releaseVolEnv,
              soundOff,
            );
            const releaseTail = this.classifyReleaseTailSec(
              releaseVolEnv,
              soundOff,
            );
            const inLong = this.longNoteBakedSet.has(queueIndex);
            // Classification uses effective = midiDur + releaseTail (the
            // value that would size a tile buffer). "midiDur" alone is the
            // MIDI noteOn→noteOff length and can look short even when the
            // note is treated as long for tiling (long release or pad).
            const effective = duration + releaseTail;
            // Hybrid: non-noteBake leftovers play via worklet (not main ADS).
            const hybrid = !inLong;
            const path = inLong
              ? "noteBake"
              : (excl !== 0
                ? (hybrid ? "workletHybrid" : "realtimeExcl")
                : (effective > this.maxTiledNoteDuration
                  ? (hybrid ? "workletHybrid" : "ads")
                  : (hybrid ? "workletHybrid" : "realtime")));
            // Human-readable reason for being outside tiledBakedSet.
            let reason: string;
            if (excl !== 0) {
              reason = hybrid
                ? `exclusiveClass=${excl}→workletHybrid`
                : `exclusiveClass=${excl}`;
            } else if (effective > this.maxTiledNoteDuration) {
              reason = inLong
                ? `effective>${this.maxTiledNoteDuration}s→noteBake(≤${
                  this.maxNoteBakeDuration || "inf"
                }s)`
                : (hybrid
                  ? `effective>${this.maxTiledNoteDuration}s→workletHybrid(>maxNoteBake)`
                  : `effective>${this.maxTiledNoteDuration}s→ads(>maxNoteBake)`);
            } else {
              reason = hybrid ? "other→workletHybrid" : "other(notInTiledSet)";
            }
            const capNote = releaseTail < releaseTailRaw
              ? ` rawRelease=${releaseTailRaw.toFixed(2)}s`
              : "";
            if (path === "noteBake") {
              this.noteBakePathCount++;
              this.noteBakeEffectiveSum += effective;
            } else if (path === "ads") {
              this.noteBakeAdsPathCount++;
            } else if (path === "realtimeExcl") {
              this.noteBakeRealtimeExclCount++;
            }
            // workletHybrid counted at setNoteAudioNode (actual dispatch).
            const isDrum = channel.channelNumber === 9 ||
              channel.channelNumber === 10;
            if (isDrum && path === "noteBake") {
              this.noteBakeDrumCount++;
              this.noteBakeDrumEffectiveSum += effective;
              if (excl !== 0) this.noteBakeDrumExclusiveCount++;
            }
            if (releaseTail < releaseTailRaw) {
              this.noteBakeReleaseCappedCount++;
              if (isDrum) this.noteBakeDrumReleaseCappedCount++;
            }
            if (
              this.debug && this.debugDetail && isDrum && path === "noteBake" &&
              (this.noteBakeDrumCount <= 8 ||
                this.noteBakeDrumCount % 32 === 0)
            ) {
              console.warn(
                `[midy] noteBake-drum | ch=${channel.channelNumber} ` +
                  `note=${event.noteNumber!} idx=${queueIndex} ` +
                  `songT=${t.toFixed(2)}s ` +
                  `midiDur=${duration.toFixed(2)}s ` +
                  `releaseTail=${releaseTail.toFixed(2)}s ` +
                  `rawRelease=${releaseTailRaw.toFixed(2)}s ` +
                  `effective=${effective.toFixed(2)}s ` +
                  `excl=${excl} ` +
                  `capped=${releaseTail < releaseTailRaw} ` +
                  `inLong=${inLong} ` +
                  `maxTiled=${this.maxTiledNoteDuration} ` +
                  `maxNoteBake=${this.maxNoteBakeDuration} ` +
                  `maxReleaseTail=${this.maxReleaseTailSec}`,
              );
            }
            if (this.debug) {
              console.warn(
                `[midy] non-tiled noteOn | ch=${channel.channelNumber} ` +
                  `note=${event.noteNumber!} idx=${queueIndex} ` +
                  `songT=${t.toFixed(2)}s ` +
                  `midiDur=${duration.toFixed(2)}s ` +
                  `releaseTail=${releaseTail.toFixed(2)}s${capNote} ` +
                  `effective=${effective.toFixed(2)}s ` +
                  `reason=${reason} ` +
                  `excl=${excl} inLong=${inLong} path=${path} ` +
                  `maxTiled=${this.maxTiledNoteDuration} ` +
                  `maxNoteBake=${this.maxNoteBakeDuration} ` +
                  `maxReleaseTail=${this.maxReleaseTailSec}`,
              );
            }
          }
          channel.noteOn(
            event.noteNumber!,
            event.velocity!,
            startTime,
            note,
          );
          // Tiled notes with t < prerollUntilSongTime were already appended
          // and baked during prerollTiledPipeline — do not queue them again.
          const alreadyPrerolled = t < this.prerollUntilSongTime;
          if (isSegmentNote && !alreadyPrerolled) {
            this.appendToSegmentQueue(
              channel.channelNumber,
              t,
              queueIndex,
              event.noteNumber!,
              event.velocity!,
            );
          }
          if (isChunkNote && !alreadyPrerolled) {
            chunkAppendCount++;
            this.appendToChunkQueue(
              channel,
              t,
              queueIndex,
              event.noteNumber!,
              event.velocity!,
            );
          } else if (isChunkNote && alreadyPrerolled) {
            skippedPreroll++;
          }
        },
        onNoteOff: (channel, event, startTime) => {
          channel.noteOff(event.noteNumber!, event.velocity!, startTime, false);
        },
      });
      queueIndex++;
    }
    // Promote deferred chunk bakes that are now inside the horizon.
    // Runs after the sync pass so worker onmessage can interleave.
    if (isChunkMode) this.pumpDeferredChunkBakes();
    const schedMs = performance.now() - tSched0;
    this.playMainSchedSumMs += schedMs;
    this.playMainSchedCount++;
    if (schedMs > this.playMainSchedMaxMs) this.playMainSchedMaxMs = schedMs;
    const inWindow = (firstSongT >= this.diagSongTimeLo &&
      firstSongT <= this.diagSongTimeHi) ||
      (lastSongT >= this.diagSongTimeLo && lastSongT <= this.diagSongTimeHi) ||
      (firstSongT >= 0 && firstSongT < this.diagSongTimeLo &&
        lastSongT > this.diagSongTimeHi);
    if (schedMs >= 20 || budgetHit || (inWindow && queueIndex > qi0)) {
      if (this.debug && this.debugDetail) {
        console.warn(
          `[midy] schedule | wall=${schedMs.toFixed(0)}ms ` +
            `events=${queueIndex - qi0} noteOn=${noteOnCount} ` +
            `chunkAppend=${chunkAppendCount} skipPreroll=${skippedPreroll} ` +
            `budgetHit=${budgetHit ? 1 : 0} ` +
            `songRange=[${firstSongT < 0 ? "-" : firstSongT.toFixed(2)}, ` +
            `${lastSongT < 0 ? "-" : lastSongT.toFixed(2)}] ` +
            `lookAheadCheck=${lookAheadCheckTime.toFixed(2)} ` +
            `prerollUntil=${this.prerollUntilSongTime.toFixed(2)} ` +
            `openChunk=${this.chunkPendingCount() > 0 ? "open" : "none"} ` +
            `deferred=${this.deferredChunkBakes.length} ` +
            `pending=${this.chunkPendingCount()}`,
        );
      }
    }
    return queueIndex;
  }

  // Drop intermediate bake maps after cacheMode "audio" has a final buffer.
  // Must NOT clear renderedAudioBuffer / audioModeBufferSource.
  protected releaseAudioModeBakeCaches(): void {
    this.releaseTiledPlaybackResources();
    this.rawAudioBufferCache.clear();
    this.mixPcmCache.clear();
    this.tileMixCache.clear();
    this.simpleNoteBufferCache = new Map();
    this.simpleNoteDerivedCache = new Map();
    this.simpleNoteCounts = new Map();
    this.simpleNoteOnsets = new Map();
    this.simpleNoteReleaseOnsets = new Map();
    this.simpleNoteCacheReleaseKey = new Map();
    this.simpleNoteRemaining = new Map();
    this.simpleNoteMaxDurTicks = new Map();
    this.simpleNoteDerivedCache = new Map();
    this.complexNoteBufferCache = new Map();
    this.complexNoteCounts = new Map();
    this.complexNoteRemaining = new Map();
  }

  override clearPlaybackCaches(): void {
    // Drop tiled sources + pending buffers first so large AudioBuffers are
    // detached from live AudioBufferSourceNodes before Map.clear().
    this.releaseTiledPlaybackResources();
    if (this.audioModeBufferSource) {
      this.neuterBufferSource(this.audioModeBufferSource);
      this.audioModeBufferSource = null;
    }
    this.renderedAudioBuffer = null;

    this.rawAudioBufferCache.clear();
    // PCM slices hold strong refs to the same buffers as simpleNoteBufferCache.
    // Without this, end-of-play / stop leave multi-MB Float32Arrays alive even
    // after the note-buffer Maps are replaced.
    this.mixPcmCache.clear();
    this.tileMixCache.clear();
    // Worker-resident sources reference the same PCM. Drop them so workers
    // do not hold stale note buffers after the caches are replaced.
    // Guarded: do not create a pool just to clear it.
    if (this.bakeWorkerPool) {
      this.bakeWorkerPool.clearSources();
    }
    // Replace maps rather than only clear(): in-flight Promise callbacks that
    // still hold the old Map entry lose their only strong path into the shared
    // cache object once we drop this reference.
    this.simpleNoteBufferCache = new Map();
    this.simpleNoteDerivedCache = new Map();
    this.simpleNoteCounts = new Map();
    this.simpleNoteOnsets = new Map();
    this.simpleNoteReleaseOnsets = new Map();
    this.simpleNoteCacheReleaseKey = new Map();
    this.simpleNoteRemaining = new Map();
    this.simpleNoteMaxDurTicks = new Map();
    this.simpleNoteDerivedCache = new Map();
    this.complexNoteBufferCache = new Map();
    this.complexNoteCounts = new Map();
    this.complexNoteRemaining = new Map();
  }

  // Stop tiled BufferSources, null pending AudioBuffers, bump generations so
  // in-flight OfflineAudioContext results are discarded on completion.
  // Does not change bake logic -- only releases references for GC / iOS.
  protected releaseTiledPlaybackResources(): void {
    this.segmentGeneration++;
    this.chunkGeneration++;
    this.prerollUntilSongTime = 0;
    // Drop deferred bakes (their promises resolve null via generation mismatch
    // if already mid-flight; clear the queue so pump does not restart them).
    const deferred = this.deferredChunkBakes;
    this.deferredChunkBakes = [];
    for (let i = 0; i < deferred.length; i++) {
      deferred[i].resolve(null);
    }
    this.chunkBakeWaiters = [];

    const states = this.segmentChannelStates;
    for (let ch = 0; ch < states.length; ch++) {
      const state = states[ch];
      if (!state) continue;
      const pending = state.pending;
      for (let i = 0; i < pending.length; i++) {
        const p = pending[i];
        this.neuterBufferSource(p.source);
        p.source = null;
        p.buffer = null;
        p.bufferReady = true;
        p.done = true;
      }
      state.pending = [];
      state.openSegment = null;
    }

    const chunkPending = this.allChunkPending();
    for (let i = 0; i < chunkPending.length; i++) {
      const p = chunkPending[i];
      this.neuterBufferSource(p.source);
      p.source = null;
      p.buffer = null;
      p.bufferReady = true;
      p.done = true;
    }
    this.chunkChannelStates = [];
  }

  async playAudioBuffer(): Promise<void> {
    const audioContext = this.audioContext;
    const paused = this.isPaused;
    this.isPlaying = true;
    this.isPaused = false;
    this.playbackClockArmed = false;
    this.startTime = audioContext.currentTime;
    this.playbackClockArmed = true;
    if (paused) {
      this.dispatchEvent(new Event("resumed"));
    } else {
      this.dispatchEvent(new Event("started"));
    }
    let exitReason: string | undefined;
    outer: while (true) {
      const buffer = this.renderedAudioBuffer;
      const bufferSource = new AudioBufferSourceNode(audioContext, { buffer });
      bufferSource.playbackRate.value = this.tempo;
      bufferSource.connect(this.masterVolume);
      const offset = Math.min(Math.max(this.resumeTime, 0), buffer!.duration);
      bufferSource.start(audioContext.currentTime, offset);
      this.audioModeBufferSource = bufferSource;
      let naturalEnded = false;
      bufferSource.onended = () => {
        naturalEnded = true;
      };
      while (true) {
        // Prefer a plain timer during audio-mode playback: scheduleTask()
        // allocates a one-shot AudioBufferSourceNode every tick and was
        // measurable on long songs (shk_mid_215) even though the music
        // path is a single BufferSource.
        await new Promise<void>((resolve) => {
          const ms = Math.max(50, (this.noteCheckInterval || 0.1) * 1000);
          setTimeout(resolve, ms);
        });
        if (naturalEnded || this.currentTime() >= this.totalTime) {
          this.neuterBufferSource(bufferSource);
          this.audioModeBufferSource = null;
          if (this.loop) {
            this.resumeTime = 0;
            this.startTime = audioContext.currentTime;
            this.dispatchEvent(new Event("looped"));
            continue outer;
          }
          await this.suspendAudioContext();
          exitReason = "ended";
          break outer;
        }
        if (this.isPausing) {
          this.cancelScheduledTasks();
          // resumeTime already corrected by pause() (startDelay excluded)
          this.neuterBufferSource(bufferSource);
          this.audioModeBufferSource = null;
          // await this.suspendAudioContext();
          this.isPausing = false;
          exitReason = "paused";
          break outer;
        } else if (this.isStopping) {
          this.cancelScheduledTasks();
          this.neuterBufferSource(bufferSource);
          this.audioModeBufferSource = null;
          await this.suspendAudioContext();
          this.isStopping = false;
          exitReason = "stopped";
          break outer;
        } else if (this.isSeeking) {
          this.cancelScheduledTasks();
          this.neuterBufferSource(bufferSource);
          this.audioModeBufferSource = null;
          this.startTime = audioContext.currentTime;
          this.isSeeking = false;
          this.dispatchEvent(new Event("seeked"));
          continue outer;
        }
      }
    }
    this.isPlaying = false;
    this.playbackClockArmed = false;
    if (exitReason === "paused") {
      this.isPaused = true;
      this.dispatchEvent(new Event("paused"));
    } else if (exitReason !== undefined) {
      this.isPaused = false;
      this.dispatchEvent(new Event(exitReason));
    }
  }

  override async playNotes(): Promise<void> {
    const audioContext = this.audioContext;
    if (audioContext.state === "suspended") {
      await audioContext.resume();
    }
    // audio mode must stay on the single pre-rendered buffer path. Falling
    // through to scheduleTimelineEvents (e.g. after clearPlaybackCaches left
    // renderedAudioBuffer null) is both heavy and sonically wrong.
    if (this.cacheMode === "audio") {
      if (!this.renderedAudioBuffer) {
        await this.render();
      }
      if (!this.renderedAudioBuffer) {
        throw new Error(
          'cacheMode="audio": render produced no AudioBuffer ' +
            `(timeline=${this.timeline.length} totalTime=${this.totalTime})`,
        );
      }
      return await this.playAudioBuffer();
    }
    const paused = this.isPaused;
    this.isPlaying = true;
    this.isPaused = false;
    // Clock stays unarmed during preroll so currentTime() returns resumeTime.
    this.playbackClockArmed = false;
    // Rebuild channel controller / pitch-bend state for resumeTime.
    // pause keeps residual detune; seek-while-paused only moves resumeTime.
    // Without this, preroll snapshots and live note-ons inherit the wrong
    // wheel/detune (chunk almost-simple onset snapshots go sharp/flat).
    {
      const qi = this.getQueueIndex(this.resumeTime);
      this.updateStates(0, qi);
    }
    // Step 2 of pre-start bake (after simple prewarm in start()): tiled head
    // for [resumeTime, resumeTime + prerollSec]. Same time axis as simple
    // phase-1 head (prerollSec + tileDuration). Arm startTime only after.
    this.prerollUntilSongTime = 0;
    this.prerollUntilPeak = 0;
    if (isTiledCacheMode(this.cacheMode)) {
      await this.prerollTiledPipeline();
    } else {
      this.initTiledPipeline();
    }
    // Arm playback clock only after head tiles are ready (or preroll skipped).
    this.startTime = audioContext.currentTime;
    this.playbackClockArmed = true;
    if (isTiledCacheMode(this.cacheMode)) {
      this.startReadyTiledSources();
    }
    if (paused) {
      this.dispatchEvent(new Event("resumed"));
    } else {
      this.dispatchEvent(new Event("started"));
    }
    // Detect main-thread stalls during live playback (preroll-boundary hunt).
    this.startEventLoopLagProbe();
    let queueIndex = this.getQueueIndex(this.resumeTime);
    let exitReason: string | undefined;
    this.notePromises = [];
    let diagLoopN = 0;
    while (true) {
      const now = audioContext.currentTime;
      const tLoop0 = performance.now();
      // End as soon as we pass totalTime (last noteOff + startDelay).
      // Trailing silence / meta events after the last noteOff must not block
      // song end — force the queue to the end so we do not wait for them.
      if (this.totalTime < this.currentTime()) {
        if (queueIndex < this.timeline.length) {
          queueIndex = this.timeline.length;
        }
        const pendingPromises = this.notePromises.slice();
        this.notePromises = [];
        // Interruptible + grace-bounded wait (see BasePlayer.waitNotePromisesInterruptible).
        // Dense songs can leave a large release backlog here; a blocking
        // allSettled would make seek/pause unresponsive until every tail ends.
        const result = await this.waitNotePromisesInterruptible(
          pendingPromises,
        );
        if (result === "completed") {
          if (this.loop) {
            this.resetAllStates();
            this.resumeTime = 0;
            queueIndex = 0;
            this.prerollUntilSongTime = 0;
            this.resetTiledPipeline();
            if (isTiledCacheMode(this.cacheMode)) {
              await this.prerollTiledPipeline();
            }
            this.startTime = audioContext.currentTime;
            if (isTiledCacheMode(this.cacheMode)) {
              this.startReadyTiledSources();
            }
            this.dispatchEvent(new Event("looped"));
            continue;
          } else {
            // Force-stop tiled sources instead of drain-wait: trailing tile
            // buffers may still be "playing" silence past the last noteOff.
            this.stopTiledSources();
            await this.stopNotes(now);
            await this.suspendAudioContext();
            exitReason = "ended";
            break;
          }
        }
        // aborted → fall through to isPausing / isStopping / isSeeking
      }
      if (this.isPausing) {
        this.cancelScheduledTasks();
        this.stopTiledSources();
        await this.stopNotes(now);
        // await this.suspendAudioContext();
        this.isPausing = false;
        exitReason = "paused";
        break;
      } else if (this.isStopping) {
        this.cancelScheduledTasks();
        this.stopTiledSources();
        await this.stopNotes(now);
        await this.suspendAudioContext();
        this.isStopping = false;
        exitReason = "stopped";
        break;
      } else if (this.isSeeking) {
        this.cancelScheduledTasks();
        await this.stopNotes(now);
        this.stopTiledSources();
        this.prerollUntilSongTime = 0;
        this.playbackClockArmed = false;
        const nextQueueIndex = this.getQueueIndex(this.resumeTime);
        this.updateStates(queueIndex, nextQueueIndex);
        queueIndex = nextQueueIndex;
        if (isTiledCacheMode(this.cacheMode)) {
          await this.prerollTiledPipeline();
        } else {
          this.initTiledPipeline();
        }
        this.startTime = audioContext.currentTime;
        this.playbackClockArmed = true;
        if (isTiledCacheMode(this.cacheMode)) {
          this.startReadyTiledSources();
        }
        this.isSeeking = false;
        this.dispatchEvent(new Event("seeked"));
        continue;
      }
      const qiBefore = queueIndex;
      queueIndex = this.scheduleTimelineEvents(now, queueIndex);
      const tAfterSched = performance.now();
      if (isTiledCacheMode(this.cacheMode)) {
        const timeOffset = this.resumeTime - this.startTime;
        // Cap tiled pipeline horizon at totalTime so trailing silence does not
        // keep chunk/segment work (and backlog logs) running past the song end.
        let horizon = now + timeOffset + this.lookAhead +
          this.maxTiledNoteDuration;
        const internalEnd = this.totalTime / (this.tempo || 1);
        if (internalEnd > 0 && horizon > internalEnd) {
          horizon = internalEnd;
        }
        this.updateTiledPipeline(horizon);
      }
      const tAfterPipe = performance.now();
      // Verbose loop log near preroll boundary or when a cycle is slow.
      diagLoopN++;
      let songT = 0;
      try {
        songT = this.internalTime();
      } catch { /* ignore */ }
      const loopMs = tAfterPipe - tLoop0;
      const inWindow = songT >= this.diagSongTimeLo &&
        songT <= this.diagSongTimeHi;
      if (inWindow || loopMs >= 50) {
        if (this.debug && this.debugDetail) {
          console.warn(
            `[midy] play-loop | n=${diagLoopN} songT=${songT.toFixed(2)}s ` +
              `loopMs=${loopMs.toFixed(0)} ` +
              `schedMs=${(tAfterSched - tLoop0).toFixed(0)} ` +
              `pipeMs=${(tAfterPipe - tAfterSched).toFixed(0)} ` +
              `qi=${qiBefore}→${queueIndex} ` +
              `chunkBake=${this.chunkBakeActive} ` +
              `deferred=${this.deferredChunkBakes.length} ` +
              `pending=${this.chunkPendingCount()} ` +
              `prerollUntil=${this.prerollUntilSongTime.toFixed(2)}s`,
          );
        }
      }
      const waitTime = now + this.noteCheckInterval;
      await this.scheduleTask(() => {}, waitTime);
    }
    this.stopEventLoopLagProbe();
    if (exitReason !== "paused") {
      this.resetAllStates();
    }
    this.isPlaying = false;
    this.playbackClockArmed = false;
    if (exitReason === "paused") {
      this.isPaused = true;
      this.dispatchEvent(new Event("paused"));
    } else {
      this.isPaused = false;
      this.dispatchEvent(new Event(exitReason!));
    }
  }

  override async start(
    { preload = true }: { preload?: boolean } = {},
  ): Promise<void> {
    if (this.isPlaying) return;
    if (this.isPaused) {
      await this.resume();
      return;
    }
    this.resumeTime = 0;
    const isAudioMode = this.cacheMode === "audio";
    if (this.voiceCounter.size === 0) this.cacheVoiceIds();
    // Samples must be present before an audio-mode bake (MIDIPlayer loads SF
    // immediately before start()).
    if (preload) await this.preloadSamples();
    // Hit/miss rates for this play (including prewarm). Counters survive
    // end-of-song map clears so the post-play log remains meaningful.
    this.resetNoteCacheHitStats();
    // audio: bake the whole song once samples are ready, then skip simple
    // prewarm (that was the 3.5s "simple-prewarm" cost on shk_mid_215).
    if (isAudioMode) {
      if (!this.renderedAudioBuffer) {
        if (this.debug) {
          console.log("[midy] audio mode: baking full buffer in start()");
        }
        await this.render();
      }
      if (!this.renderedAudioBuffer) {
        throw new Error(
          'cacheMode="audio": render produced no AudioBuffer in start() ' +
            `(timeline=${this.timeline.length} totalTime=${this.totalTime} ` +
            `soundFonts=${
              Array.isArray(this.soundFonts) ? this.soundFonts.length : 0
            })`,
        );
      }
    } else if (preload && usesSimpleComplexNoteCache(this.cacheMode)) {
      // Pre-start bake order (shared head window = prerollSec when tiled):
      //   1) simple-note keys (this prewarm) — cheap, reusable PCM
      //   2) tiled preroll in playNotes() — mixes those keys into head tiles
      await this.prewarmSimpleNoteCache();
    }
    // Wall-clock start for post-play RTF (worklet-perf / chunk-perf / segment-perf).
    // Taken after prewarm so both modes share the same measurement window.
    const playPerfT0 =
      (this.cacheMode === "worklet" || isTiledCacheMode(this.cacheMode))
        ? performance.now()
        : 0;
    if (this.cacheMode === "worklet") {
      this.workletMainSteal = 0;
      this.workletPeakGroups = 0;
      this.workletPeakLayers = 0;
    }
    // Path diagnostics for this play (must survive end-of-play resetAllStates).
    this.noteBakePathCount = 0;
    this.noteBakeAdsPathCount = 0;
    this.noteBakeWorkletHybridCount = 0;
    this.noteBakeRealtimeExclCount = 0;
    this.noteBakeDrumCount = 0;
    this.noteBakeDrumExclusiveCount = 0;
    this.noteBakeReleaseCappedCount = 0;
    this.noteBakeDrumReleaseCappedCount = 0;
    this.noteBakeEffectiveSum = 0;
    this.noteBakeDrumEffectiveSum = 0;
    // Main-thread load / stability (event-loop lag + schedule cost).
    this.eventLoopLagSamples = 0;
    this.eventLoopLagExcessSumMs = 0;
    this.eventLoopLagExcessMaxMs = 0;
    this.eventLoopLagWarnCount = 0;
    this.playMainSchedSumMs = 0;
    this.playMainSchedCount = 0;
    this.playMainSchedMaxMs = 0;
    this.playPromise = this.playNotes();
    await this.playPromise;
    if (this.cacheMode === "worklet" && this.workletEngine) {
      try {
        const wallMs = performance.now() - playPerfT0;
        const songSec = this.totalTime > 0 ? this.totalTime : 0;
        const st = await this.workletEngine.fetchStats(100);
        const ms = this.workletEngine.mainStats;
        const peak = st?.peakActive ?? st?.active ?? 0;
        const on = st?.noteOn ?? ms.noteOn;
        const steal = st?.steal ?? 0;
        const miss = st?.missingSample ?? 0;
        const q = st?.quantums ?? 0;
        const activeSum = st?.activeSum ?? 0;
        const avgActive = q > 0 ? activeSum / q : 0;
        const processMs = st?.processMs ?? 0;
        const processMaxMs = st?.processMaxMs ?? 0;
        const avgProcUs = q > 0 ? (processMs / q) * 1000 : 0;
        const simpleVQ = st?.simpleVQ ?? 0;
        const complexVQ = st?.complexVQ ?? 0;
        const vq = simpleVQ + complexVQ;
        const simplePct = vq > 0 ? (100 * simpleVQ) / vq : 0;
        const rtf = wallMs > 0 && songSec > 0 ? (songSec * 1000 / wallMs) : 0;
        const overruns = st?.processOverruns ?? 0;
        const maxActiveAtPeak = st?.processMaxActive ?? 0;
        const maxMsgsAtPeak = st?.processMaxMsgs ?? 0;
        const overrunMaxMs = st?.processOverrunMaxMs ?? 0;
        const h0 = st?.procHist0 ?? 0;
        const h1 = st?.procHist1 ?? 0;
        const h2 = st?.procHist2 ?? 0;
        const h3 = st?.procHist3 ?? 0;
        const h4 = st?.procHist4 ?? 0;
        const h5 = st?.procHist5 ?? 0;
        const timerSrc = (st as { timerSource?: string } | null)?.timerSource ??
          (st?.hasPerf ? "perf" : "date");
        // processMs / avgProcUs: audio-thread time in process() — compare these
        // across runs (wall/rtf stay ≈ song length under realtime playback).
        // maxProcMs spike context: active voices + port msgs in that quantum.
        // procHist buckets (ms): <1 | 1-2 | 2-3 | 3-5 | 5-10 | >=10
        if (this.debug) {
          console.log(
            `[midy] worklet-perf | wall=${wallMs.toFixed(0)}ms` +
              ` song=${songSec.toFixed(2)}s rtf=${rtf.toFixed(3)}` +
              ` peakActive=${peak}/${WORKLET_MAX_VOICES}` +
              ` avgActive=${avgActive.toFixed(1)}` +
              ` processMs=${processMs.toFixed(1)}` +
              ` avgProcUs=${avgProcUs.toFixed(1)}` +
              ` maxProcMs=${processMaxMs.toFixed(3)}` +
              ` overruns=${overruns}` +
              ` overrunMaxMs=${Number(overrunMaxMs).toFixed(3)}` +
              ` maxAt={active:${maxActiveAtPeak},msgs:${maxMsgsAtPeak}}` +
              ` timer=${timerSrc}` +
              ` procHist=<1:${h0} 1-2:${h1} 2-3:${h2} 3-5:${h3} 5-10:${h4} >=10:${h5}` +
              ` simpleVQ=${simpleVQ} complexVQ=${complexVQ}` +
              ` simplePct=${simplePct.toFixed(1)}%` +
              ` noteOn=${on}` +
              ` stealWorklet=${steal} stealMain=${this.workletMainSteal}` +
              ` miss=${miss}` +
              ` stop=${st?.stop ?? ms.stop} quantums=${q}` +
              ` samples=${
                st?.samples ?? this.workletEngine.dumpDebug(0).loadedSamples
              }` +
              ` limit=${JSON.stringify(this.workletVoiceLimit)}` +
              ` mainMax=${this.resolveWorkletMainMaxVoices()}` +
              ` peakGroups=${this.workletPeakGroups}` +
              ` peakLayers=${this.workletPeakLayers}` +
              ` (groups=MIDI noteOns, layers=SF2 zones, peakActive=worklet slots)`,
          );
        }
        // Stability / lightness (comparable to chunk play-load).
        const lagN = this.eventLoopLagSamples;
        const lagAvg = lagN > 0 ? this.eventLoopLagExcessSumMs / lagN : 0;
        const processPct = wallMs > 0 ? (100 * processMs / wallMs) : 0;
        const schedN = this.playMainSchedCount;
        const schedAvg = schedN > 0 ? this.playMainSchedSumMs / schedN : 0;
        if (this.debug) {
          console.log(
            `[midy] play-load | mode=worklet` +
              ` glitch=${overruns} (overruns)` +
              ` glitchMaxMs=${Number(overrunMaxMs).toFixed(1)}` +
              ` audioBusyMs=${processMs.toFixed(0)}` +
              ` audioBusyPct=${processPct.toFixed(1)}%` +
              ` lagWarns=${this.eventLoopLagWarnCount}/${lagN}` +
              ` lagAvgExcess=${lagAvg.toFixed(1)}ms` +
              ` lagMaxExcess=${this.eventLoopLagExcessMaxMs.toFixed(0)}ms` +
              ` mainSchedSum=${this.playMainSchedSumMs.toFixed(0)}ms` +
              ` mainSchedAvg=${schedAvg.toFixed(2)}ms` +
              ` mainSchedMax=${this.playMainSchedMaxMs.toFixed(0)}ms`,
          );
        }
      } catch (_) { /* ignore */ }
    }
    // Post-playback cache / complex-breakdown stats.
    try {
      const cx = this.countComplexBreakdown();
      const cxPct = (n: number) =>
        cx.complex > 0 ? ((100 * n) / cx.complex).toFixed(1) : "0.0";
      const sHit = this.simpleNoteCacheHits;
      const sMiss = this.simpleNoteCacheMisses;
      const sTotal = sHit + sMiss;
      const sRate = sTotal > 0 ? ((100 * sHit) / sTotal).toFixed(1) : "n/a";
      const cHit = this.complexNoteCacheHits;
      const cMiss = this.complexNoteCacheMisses;
      const cUnique = this.complexNoteCacheUniqueBakes;
      const cEligible = cHit + cMiss;
      const cRate = cEligible > 0
        ? ((100 * cHit) / cEligible).toFixed(1)
        : "n/a";
      // hit = served from Map (buffer or in-flight Promise).
      // miss = first bake for that key. unique = complex count<=1 (never cached).
      // prewarmMiss = misses that occurred inside prewarmSimpleNoteCache.
      // rate = hit/(hit+miss); unique excluded from complex rate denominator.
      if (this.debug) {
        console.log(
          `[midy] note-cache | simple: hit=${sHit} miss=${sMiss} ` +
            `rate=${sRate}% peak=${this.simpleNoteCachePeakSize} ` +
            `maxSize=${this.simpleNoteCacheMaxSize} ` +
            `prewarmMiss=${this.simpleNoteCachePrewarmMisses} | ` +
            `complex: hit=${cHit} miss=${cMiss} unique=${cUnique} ` +
            `rate=${cRate}% peak=${this.complexNoteCachePeakSize}`,
        );
        const tmc = this.tileMixCache;
        console.log(
          `[midy] tile-mix-cache | hit=${tmc.hits} miss=${tmc.misses} ` +
            `rate=${tmc.rateString()}% peak=${tmc.peakSize} ` +
            `size=${tmc.size} maxSize=${tmc.maxSize} ` +
            `skipped=${tmc.skipped} enabled=${this.tileMixCacheEnabled}`,
        );
        this.logSimpleKeyCoarseningStats();
      }
      // Multi-label (with*) can sum > complex. Exclusive buckets sum to complex.
      if (this.debug) {
        console.log(
          `[midy] complex breakdown | total=${cx.complex} | ` +
            `with: bend=${cx.withPitchBend}(${cxPct(cx.withPitchBend)}%) ` +
            `pan=${cx.withPan}(${cxPct(cx.withPan)}%) ` +
            `mod=${cx.withMod}(${cxPct(cx.withMod)}%) ` +
            `gain=${cx.withGain}(${cxPct(cx.withGain)}%) ` +
            `otherCc=${cx.withOtherCc}(${cxPct(cx.withOtherCc)}%) ` +
            `sysEx=${cx.withSysEx}(${cxPct(cx.withSysEx)}%) ` +
            `pc=${cx.withProgramChange}(${cxPct(cx.withProgramChange)}%) | ` +
            `exclusive: onlyBend=${cx.onlyPitchBend}(${
              cxPct(cx.onlyPitchBend)
            }%) ` +
            `bend+gain=${cx.bendGain}(${cxPct(cx.bendGain)}%) ` +
            `onlyPan=${cx.onlyPan}(${cxPct(cx.onlyPan)}%) ` +
            `pan+gain=${cx.panGain}(${cxPct(cx.panGain)}%) ` +
            `onlyMod=${cx.onlyMod}(${cxPct(cx.onlyMod)}%) ` +
            `onlyOtherCc=${cx.onlyOtherCc}(${cxPct(cx.onlyOtherCc)}%) ` +
            `onlySysEx=${cx.onlySysEx}(${cxPct(cx.onlySysEx)}%) ` +
            `mixed=${cx.mixed}(${cxPct(cx.mixed)}%)`,
        );
        // otherCc CC-number histogram (which controllers still force complex).
        if (cx.otherCcHistogram && cx.otherCcHistogram.size > 0) {
          const parts: string[] = [];
          const entries = [...cx.otherCcHistogram.entries()].sort(
            (a, b) => b[1] - a[1] || a[0] - b[0],
          );
          for (let ei = 0; ei < entries.length; ei++) {
            const [cc, n] = entries[ei];
            parts.push(`CC${cc}=${n}`);
          }
          console.log(`[midy] otherCc histogram | ${parts.join(" ")}`);
        }
      }
      // Chunk pipeline stability (realtime only; excludes renderFastMode).
      const cb = this.chunkBakeCount;
      const bakeAvg = cb > 0 ? this.chunkBakeSumMs / cb : 0;
      const bakeP50 = this.chunkBakePercentile(50);
      const bakeP95 = this.chunkBakePercentile(95);
      const lateN = this.chunkLateStarts;
      const lateAvg = lateN > 0 ? this.chunkLateSumMs / lateN : 0;
      const purePct = cb > 0
        ? ((100 * this.chunkPureTaTiles) / cb).toFixed(1)
        : "0.0";
      // Comparable to worklet-perf: same RTF definition (songSec*1000/wallMs).
      // play-load summarizes stability (glitch) + main-thread lightness.
      if (isTiledCacheMode(this.cacheMode) && playPerfT0 > 0) {
        const wallMs = performance.now() - playPerfT0;
        const songSec = this.totalTime > 0 ? this.totalTime : 0;
        const rtf = wallMs > 0 && songSec > 0 ? (songSec * 1000 / wallMs) : 0;
        const label = isChunkCacheMode(this.cacheMode)
          ? "chunk-perf"
          : "segment-perf";
        if (this.debug) {
          console.log(
            `[midy] ${label} | wall=${wallMs.toFixed(0)}ms` +
              ` song=${songSec.toFixed(2)}s rtf=${rtf.toFixed(3)}` +
              ` tiles=${cb} late=${lateN} dropped=${this.chunkDroppedLate}` +
              ` bakeAvg=${bakeAvg.toFixed(1)}ms` +
              ` bakeP95=${bakeP95.toFixed(1)}ms` +
              ` pureTA=${this.chunkPureTaTiles}` +
              ` pathWorkletHybrid=${this.noteBakeWorkletHybridCount}` +
              ` mode=${this.cacheMode}`,
          );
        }
        const lagN = this.eventLoopLagSamples;
        const lagAvg = lagN > 0 ? this.eventLoopLagExcessSumMs / lagN : 0;
        const glitch = lateN + this.chunkDroppedLate;
        const liveCold = this.chunkLiveColdTiles;
        const mixMainMs = this.chunkMixMainSumMs;
        const mixWorkerMs = this.chunkMixWorkerSumMs;
        const mixTotal = mixMainMs + mixWorkerMs;
        const mainMixPct = mixTotal > 0 ? (100 * mixMainMs / mixTotal) : 0;
        const schedN = this.playMainSchedCount;
        const schedAvg = schedN > 0 ? this.playMainSchedSumMs / schedN : 0;
        // mainBusyMs ≈ schedule work + main-thread mix (worker mix excluded).
        const mainBusyMs = this.playMainSchedSumMs + mixMainMs;
        const mainBusyPct = wallMs > 0 ? (100 * mainBusyMs / wallMs) : 0;
        if (this.debug) {
          console.log(
            `[midy] play-load | mode=${this.cacheMode}` +
              ` glitch=${glitch} (late+dropped)` +
              ` liveCold=${liveCold}` +
              ` liveColdMiss=${this.chunkLiveColdMissNotes}` +
              ` glitchMaxMs=${this.chunkLateMaxMs.toFixed(1)}` +
              ` mainBusyMs=${mainBusyMs.toFixed(0)}` +
              ` mainBusyPct=${mainBusyPct.toFixed(2)}%` +
              ` mixMainPct=${mainMixPct.toFixed(1)}%` +
              ` lagWarns=${this.eventLoopLagWarnCount}/${lagN}` +
              ` lagAvgExcess=${lagAvg.toFixed(1)}ms` +
              ` lagMaxExcess=${this.eventLoopLagExcessMaxMs.toFixed(0)}ms` +
              ` mainSchedSum=${this.playMainSchedSumMs.toFixed(0)}ms` +
              ` mainSchedAvg=${schedAvg.toFixed(2)}ms` +
              ` mainSchedMax=${this.playMainSchedMaxMs.toFixed(0)}ms` +
              ` workerMixMs=${mixWorkerMs.toFixed(0)}` +
              ` combineMs=${this.chunkMixCombineSumMs.toFixed(0)}` +
              ` parallelTiles=${this.chunkMixParallelTiles}` +
              ` timeSplitTiles=${this.chunkMixTimeSplitTiles}` +
              ` sharedTiles=${this.chunkMixSharedTiles}` +
              ` fallbackTiles=${this.chunkMixWorkerFallbackTiles}` +
              ` workerTiles=${this.chunkMixWorkerTiles}`,
          );
        }
      }
      const poolSize = this.bakeWorkerPool
        ? this.bakeWorkerPool.poolSize
        : (this.workerPoolSize > 0 ? this.workerPoolSize : Math.max(
          1,
          Math.min(
            4,
            typeof navigator !== "undefined"
              ? (navigator.hardwareConcurrency || 2)
              : 2,
          ),
        ));
      if (this.debug) {
        console.log(
          `[midy] worker | tileMix=${this.useWorkerTypedArrayMix} ` +
            `noteBake=${this.useWorkerSimpleNoteBake} ` +
            `(noteBake also used in segment/chunk when dest is long enough) ` +
            `transferable=${this.useWorkerTransferable} ` +
            `poolSize=${poolSize} ` +
            `mixParallelMaxParts=${this.mixParallelMaxParts || "auto"} ` +
            `useSharedDestMix=${this.useSharedDestMix} ` +
            `sharedDest=${BakeWorkerPool.canUseSharedDest()} ` +
            `mixMinEntries=${this.workerMixMinEntries} ` +
            `mixMinEntriesLive=${this.workerMixMinEntriesLive} ` +
            `preferLiveMix=${this.preferWorkerMixDuringLive} ` +
            `preferLiveBake=${this.preferWorkerBakeDuringLive} ` +
            `poolStarted=${!!this.bakeWorkerPool}`,
        );
        // Confirm almost-simple / cache knobs actually in effect this run.
        console.log(
          `[midy] almost-simple | bend=${this.useAlmostSimplePitchBend} ` +
            `pan=${this.useAlmostSimplePan} ` +
            `taNoteBake=${this.useTypedArraySimpleNoteBake} ` +
            `taChunkMiss=${this.useTypedArrayChunkSimpleMiss} ` +
            `taChunkComplex=${this.useTypedArrayChunkComplexBake} ` +
            `drySimple=${this.useChunkDrySimpleMix} ` +
            `simpleCacheMax=${this.simpleNoteCacheMaxSize} ` +
            `maxChunkBakes=${this.maxConcurrentChunkBakes} ` +
            `maxOffline=${this.maxConcurrentOfflineRenders} ` +
            `tileMix=${this.tileMixCacheEnabled}`,
        );
      }
      const simpleAvg = cb > 0 ? this.chunkBakeSimpleSumMs / cb : 0;
      const complexAvg = cb > 0 ? this.chunkBakeComplexSumMs / cb : 0;
      const mixAvg = cb > 0 ? this.chunkBakeMixSumMs / cb : 0;
      const oacAvg = cb > 0 ? this.chunkBakeOacSumMs / cb : 0;
      if (this.debug) {
        console.log(
          `[midy] chunk-pipeline | tiles=${cb} ` +
            `bakeAvg=${bakeAvg.toFixed(1)}ms bakeP50=${bakeP50.toFixed(1)}ms ` +
            `bakeP95=${bakeP95.toFixed(1)}ms bakeMax=${
              this.chunkBakeMaxMs.toFixed(1)
            }ms | ` +
            `pureTA=${this.chunkPureTaTiles}(${purePct}%) oac=${this.chunkOacTiles} ` +
            `(miss=${this.chunkOacFromMiss} cxLegacy=${this.chunkOacFromComplexLegacy} noTA=${this.chunkOacFromNoTa}) | ` +
            `gateWaitAvg=${
              cb > 0 ? (this.chunkGateWaitSumMs / cb).toFixed(1) : "0"
            }ms gateWaitMax=${this.chunkGateWaitMaxMs.toFixed(1)}ms ` +
            `workAvg=${
              cb > 0 ? (this.chunkWorkSumMs / cb).toFixed(1) : "0"
            }ms ` +
            `starts=${this.chunkStarts} late=${lateN} ` +
            `lateAvg=${lateAvg.toFixed(1)}ms lateMax=${
              this.chunkLateMaxMs.toFixed(1)
            }ms ` +
            `dropped=${this.chunkDroppedLate} | ` +
            `prerollUntil=${this.prerollUntilSongTime.toFixed(2)}s ` +
            `prerollPeak=${this.prerollUntilPeak.toFixed(2)}s ` +
            `prerollSec=${this.prerollSec}`,
        );
        // Live cold tiles: missBake during post-preroll bakes (can be silent
        // with late=0 dropped=0). Use for short-song dropout diagnosis.
        console.log(
          `[midy] live-cold | tiles=${this.chunkLiveColdTiles} ` +
            `missNotes=${this.chunkLiveColdMissNotes} ` +
            `missBakeMs=${this.chunkLiveColdMissBakeMs.toFixed(0)} ` +
            `maxMissNotes=${this.chunkLiveColdMaxMissNotes} ` +
            `maxMissRatio=${
              (this.chunkLiveColdMaxMissRatio * 100).toFixed(0)
            }%`,
        );
        // diag: gate / mix-overhead / noteBake summaries
        {
          const gwSamples = this.chunkGateWaitSamplesMs.slice().sort((a, b) =>
            a - b
          );
          const pct = (q: number) => {
            if (gwSamples.length === 0) return 0;
            const i = Math.min(
              gwSamples.length - 1,
              Math.floor(q * (gwSamples.length - 1)),
            );
            return gwSamples[i];
          };
          console.log(
            `[midy] gate-summary | enters=${this.chunkGateWaitEnterCount} ` +
              `depthAvg=${
                this.chunkGateWaitEnterCount > 0
                  ? (this.chunkGateWaitDepthSum /
                    this.chunkGateWaitEnterCount).toFixed(1)
                  : "0"
              } depthMax=${this.chunkGateWaitDepthMax} ` +
              `waitP50=${pct(0.5).toFixed(1)}ms ` +
              `waitP95=${pct(0.95).toFixed(1)}ms ` +
              `reasons: activeFull=${this.chunkGateReasonActiveFull} ` +
              `mixAwaiting=${this.chunkGateReasonMixAwaiting} ` +
              `horizon=${this.chunkGateReasonHorizon} ` +
              `passBudget=${this.chunkGateReasonPassBudget} ` +
              `liveOfflineHold=${this.chunkGateReasonLiveOfflineHold} ` +
              `maxConcurrent=${this.maxConcurrentChunkBakes} ` +
              `maxWaiters=${this.maxChunkBakeWaiters} ` +
              `priorityByStart=${this.chunkBakePriorityByStart}`,
          );
          const mixTiles = this.chunkMixWorkerTiles + this.chunkMixMainTiles;
          console.log(
            `[midy] mix-overhead-sum | tiles=${mixTiles} ` +
              `overheadSum=${this.chunkMixOverheadSumMs.toFixed(0)}ms ` +
              `overheadMax=${this.chunkMixOverheadMaxMs.toFixed(1)}ms ` +
              `highOverheadTiles=${this.chunkMixHighOverheadTiles} ` +
              `overheadAvg=${
                mixTiles > 0
                  ? (this.chunkMixOverheadSumMs / mixTiles).toFixed(1)
                  : "0"
              }ms`,
          );
          console.log(
            `[midy] noteBake-summary | pathNoteBake=${this.noteBakePathCount} ` +
              `pathAds=${this.noteBakeAdsPathCount} ` +
              `pathWorkletHybrid=${this.noteBakeWorkletHybridCount} ` +
              `pathRealtimeExcl=${this.noteBakeRealtimeExclCount} ` +
              `drumNoteBake=${this.noteBakeDrumCount} ` +
              `drumExclusive=${this.noteBakeDrumExclusiveCount} ` +
              `releaseCapped=${this.noteBakeReleaseCappedCount} ` +
              `drumReleaseCapped=${this.noteBakeDrumReleaseCappedCount} ` +
              `noteBakeEffAvg=${
                this.noteBakePathCount > 0
                  ? (this.noteBakeEffectiveSum / this.noteBakePathCount)
                    .toFixed(2)
                  : "0"
              }s ` +
              `drumEffAvg=${
                this.noteBakeDrumCount > 0
                  ? (this.noteBakeDrumEffectiveSum / this.noteBakeDrumCount)
                    .toFixed(2)
                  : "0"
              }s ` +
              `maxReleaseTail=${this.maxReleaseTailSec} ` +
              `maxNoteBake=${this.maxNoteBakeDuration} ` +
              `maxTiled=${this.maxTiledNoteDuration}`,
          );
          // Where chunk simple misses actually ran: sync main / worker batch /
          // serial getSimpleNoteBuffer. Use this to decide SIMD vs more threads
          // before spending more prewarm budget.
          const smSync = this.simpleMissPathSyncNotes;
          const smWb = this.simpleMissPathWorkerBatchNotes;
          const smSer = this.simpleMissPathSerialNotes;
          const smTotal = smSync + smWb + smSer;
          if (smTotal > 0) {
            console.log(
              `[midy] simple-miss-path | totalNotes=${smTotal} ` +
                `sync=${smSync} (${this.simpleMissPathSyncMs.toFixed(0)}ms) ` +
                `workerBatch=${smWb} ` +
                `jobs=${this.simpleMissPathWorkerBatchJobs} ` +
                `(${this.simpleMissPathWorkerBatchMs.toFixed(0)}ms) ` +
                `serial=${smSer} (${
                  this.simpleMissPathSerialMs.toFixed(0)
                }ms) ` +
                `| preferWorkerBakeDuringLive=${this.preferWorkerBakeDuringLive} ` +
                `useWorkerSimpleNoteBake=${this.useWorkerSimpleNoteBake}`,
            );
          }
          if (this.noteBakeWorkletHybridCount > 0 && this.workletEngine) {
            try {
              const st = await this.workletEngine.fetchStats(80);
              const peak = st?.peakActive ?? st?.active ?? 0;
              const q = st?.quantums ?? 0;
              const activeSum = st?.activeSum ?? 0;
              const avgActive = q > 0 ? activeSum / q : 0;
              const processMs = st?.processMs ?? 0;
              const avgProcUs = q > 0 ? (processMs / q) * 1000 : 0;
              console.log(
                `[midy] worklet-hybrid | notes=${this.noteBakeWorkletHybridCount}` +
                  ` peakActive=${peak}/${WORKLET_MAX_VOICES}` +
                  ` avgActive=${avgActive.toFixed(1)}` +
                  ` processMs=${processMs.toFixed(1)}` +
                  ` avgProcUs=${avgProcUs.toFixed(1)}` +
                  ` noteOn=${st?.noteOn ?? 0}` +
                  ` miss=${st?.missingSample ?? 0}` +
                  ` quantums=${q}`,
              );
            } catch { /* ignore */ }
          }
        }
      }
      const notesAvg = cb > 0 ? this.chunkBakeNoteCountSum / cb : 0;
      const complexNotesAvg = cb > 0 ? this.chunkBakeComplexCountSum / cb : 0;
      const sumDurAvg = cb > 0 ? this.chunkBakeSumNoteDuration / cb : 0;
      const costAvg = cb > 0 ? this.chunkBakeSumCost / cb : 0;
      if (this.debug) {
        console.log(
          `[midy] chunk-bake-parts | ` +
            `simpleAvg=${simpleAvg.toFixed(1)}ms ` +
            `complexAvg=${complexAvg.toFixed(1)}ms ` +
            `mixAvg=${mixAvg.toFixed(1)}ms ` +
            `oacAvg=${oacAvg.toFixed(1)}ms ` +
            `| simpleSum=${this.chunkBakeSimpleSumMs.toFixed(0)}ms ` +
            `complexSum=${this.chunkBakeComplexSumMs.toFixed(0)}ms ` +
            `mixSum=${this.chunkBakeMixSumMs.toFixed(0)}ms ` +
            `oacSum=${this.chunkBakeOacSumMs.toFixed(0)}ms`,
        );
        console.log(
          `[midy] mix-pcm-ensure | count=${this.mixPcmCache.ensureCount} ` +
            `bytes=${(this.mixPcmCache.ensureBytes / 1e6).toFixed(1)}MB ` +
            `ensureMs=${this.mixPcmCache.ensureMs.toFixed(0)}ms`,
        );
        const n = this.simpleBakeDetailNotes;
        if (n > 0) {
          const env = this.simpleBakeEnvSumMs;
          const alloc = this.simpleBakeAllocSumMs;
          const sample = this.simpleBakeSampleSumMs;
          const pan = this.simpleBakePanSumMs;
          const total = env + alloc + sample + pan;
          const samples = this.simpleBakeDetailSamples;
          const pct = (x: number) =>
            total > 0 ? (100 * x / total).toFixed(0) : "0";
          console.log(
            `[midy] simple-bake-detail | notes=${n} ` +
              `filterNotes=${this.simpleBakeFilterNotes} ` +
              `samples=${(samples / 1e6).toFixed(2)}M ` +
              `total=${total.toFixed(0)}ms ` +
              `| env=${env.toFixed(0)}ms (${pct(env)}%) ` +
              `alloc=${alloc.toFixed(0)}ms (${pct(alloc)}%) ` +
              `sample=${sample.toFixed(0)}ms (${pct(sample)}%) ` +
              `pan=${pan.toFixed(0)}ms (${pct(pan)}%) ` +
              `rateWorker=${this.rateCurveWorkerMsSum.toFixed(0)}ms ` +
              `| ms/Msample=${
                samples > 0 ? (sample / samples * 1e6).toFixed(2) : "0"
              }`,
          );
        }
      }
      {
        const mw = this.chunkMixWorkerTiles;
        const mm = this.chunkMixMainTiles;
        const mt = mw + mm;
        const prepAvg = mw > 0 ? this.chunkMixPrepareSumMs / mw : 0;
        const awaitAvg = mw > 0 ? this.chunkMixAwaitSumMs / mw : 0;
        const workerAvg = mw > 0 ? this.chunkMixWorkerSumMs / mw : 0;
        const queueAvg = mw > 0 ? this.chunkMixQueueSumMs / mw : 0;
        const postAvg = mw > 0 ? this.chunkMixPostSumMs / mw : 0;
        const residualAvg = mw > 0 ? this.chunkMixResidualSumMs / mw : 0;
        const copyAvg = mw > 0 ? this.chunkMixCopyBackSumMs / mw : 0;
        const mainAvg = mm > 0 ? this.chunkMixMainSumMs / mm : 0;
        const entriesAvg = mt > 0 ? this.chunkMixEntriesSum / mt : 0;
        if (this.debug) {
          console.log(
            `[midy] chunk-mix-parts | ` +
              `workerTiles=${mw} mainTiles=${mm} entriesAvg=${
                entriesAvg.toFixed(1)
              } | ` +
              `prepareAvg=${prepAvg.toFixed(1)}ms ` +
              `awaitAvg=${awaitAvg.toFixed(1)}ms ` +
              `queueAvg=${queueAvg.toFixed(1)}ms ` +
              `postAvg=${postAvg.toFixed(1)}ms ` +
              `workerAvg=${workerAvg.toFixed(1)}ms ` +
              `residualAvg=${residualAvg.toFixed(1)}ms ` +
              `copyBackAvg=${copyAvg.toFixed(1)}ms ` +
              `mainAvg=${mainAvg.toFixed(1)}ms | ` +
              `prepareSum=${this.chunkMixPrepareSumMs.toFixed(0)}ms ` +
              `awaitSum=${this.chunkMixAwaitSumMs.toFixed(0)}ms ` +
              `queueSum=${this.chunkMixQueueSumMs.toFixed(0)}ms ` +
              `postSum=${this.chunkMixPostSumMs.toFixed(0)}ms ` +
              `workerSum=${this.chunkMixWorkerSumMs.toFixed(0)}ms ` +
              `residualSum=${this.chunkMixResidualSumMs.toFixed(0)}ms ` +
              `copyBackSum=${this.chunkMixCopyBackSumMs.toFixed(0)}ms ` +
              `mainSum=${this.chunkMixMainSumMs.toFixed(0)}ms`,
          );
          // Always-on residual summary (no debugDetail required).
          {
            const rs = this.chunkMixResidualSamplesMs.slice().sort((a, b) =>
              a - b
            );
            const pct = (q: number) => {
              if (rs.length === 0) return 0;
              const i = Math.min(
                rs.length - 1,
                Math.floor(q * (rs.length - 1)),
              );
              return rs[i]!;
            };
            const residualMax = rs.length > 0 ? rs[rs.length - 1]! : 0;
            const corr = (
              n: number,
              sumX: number,
              sumY: number,
              sumXY: number,
              sumX2: number,
              sumY2: number,
            ): number => {
              if (n < 3) return NaN;
              const num = n * sumXY - sumX * sumY;
              const den = Math.sqrt(
                (n * sumX2 - sumX * sumX) * (n * sumY2 - sumY * sumY),
              );
              return den > 1e-12 ? num / den : NaN;
            };
            const rEntries = corr(
              this.mixResCorrN,
              this.mixResCorrSumR,
              this.mixResCorrSumE,
              this.mixResCorrSumRE,
              this.mixResCorrSumR2,
              this.mixResCorrSumE2,
            );
            const rSrc = corr(
              this.mixResCorrN,
              this.mixResCorrSumR,
              this.mixResCorrSumS,
              this.mixResCorrSumRS,
              this.mixResCorrSumR2,
              this.mixResCorrSumS2,
            );
            const fmtR = (v: number) =>
              Number.isFinite(v) ? v.toFixed(2) : "n/a";
            console.log(
              `[midy] mix-residual-summary | tiles=${mw} ` +
                `residualAvg=${residualAvg.toFixed(1)}ms ` +
                `residualP50=${pct(0.5).toFixed(1)}ms ` +
                `residualP95=${pct(0.95).toFixed(1)}ms ` +
                `residualMax=${residualMax.toFixed(1)}ms ` +
                `highResidualTiles(>=${this.residualWarnMs}ms)=${this.chunkMixHighResidualTiles} | ` +
                `corr residual↔entries=${fmtR(rEntries)} ` +
                `residual↔srcSum=${fmtR(rSrc)} | ` +
                `awaitAvg=${awaitAvg.toFixed(1)} workerAvg=${
                  workerAvg.toFixed(1)
                } copyBackAvg=${copyAvg.toFixed(1)} | ` +
                `residual=await-(queue+post+worker+combine) ` +
                `afterAwait=resolve→copyBack (both are path-wait, not add)`,
            );
          }
          // prepare breakdown: is slice the dominant cost? buffer reuse?
          const prepTiles = mw;
          const sliceAvg = prepTiles > 0
            ? this.chunkMixPrepareSliceSumMs / prepTiles
            : 0;
          const asmAvg = prepTiles > 0
            ? this.chunkMixPrepareAssemblySumMs / prepTiles
            : 0;
          const sliceEntryN = this.chunkMixPrepareSliceEntries;
          const viewEntryN = this.chunkMixPrepareViewEntries;
          const entryN = sliceEntryN + viewEntryN;
          const sliceBytes = this.chunkMixPrepareSliceBytes;
          const copySamp = this.chunkMixPrepareCopySamples;
          const srcFull = this.chunkMixPrepareSrcSamplesFull;
          const trimRatio = srcFull > 0 ? copySamp / srcFull : 0;
          const uniqueBufAvg = prepTiles > 0
            ? this.chunkMixPrepareUniqueBufSum / prepTiles
            : 0;
          const dupEntryN = this.chunkMixPrepareDupEntries;
          const slicePct = prepAvg > 0 ? (100 * sliceAvg / prepAvg) : 0;
          // sliceEntries counts actual Float32Array.slice calls (unique
          // buffers + one per shared buffer), not per-entry. With in-tile
          // ref coalescing, sliceEntries << entryN when dupEntries is high.
          console.log(
            `[midy] chunk-mix-prepare | ` +
              `prepareAvg=${prepAvg.toFixed(1)}ms ` +
              `sliceAvg=${sliceAvg.toFixed(1)}ms (${slicePct.toFixed(0)}%) ` +
              `assemblyAvg=${asmAvg.toFixed(1)}ms | ` +
              `sliceCallShare=${
                entryN > 0 ? (100 * sliceEntryN / entryN).toFixed(0) : "0"
              }% | ` +
              `sliceBytes=${(sliceBytes / 1e6).toFixed(2)}MB ` +
              `trimRatio=${trimRatio.toFixed(3)} ` +
              `uniqueBufAvg=${uniqueBufAvg.toFixed(1)} ` +
              `dupEntries=${dupEntryN} (${
                entryN > 0 ? (100 * dupEntryN / entryN).toFixed(0) : "0"
              }% of entries share a buffer in-tile)`,
          );
          // Minimal cost model: pure add (+= loop) vs overhead (prep/await/copy),
          // scaled by source sample volume (the only thing the loop should care about).
          const mixSum = this.chunkBakeMixSumMs;
          const addSum = this.chunkMixWorkerSumMs + this.chunkMixMainSumMs;
          const overheadSum = Math.max(0, mixSum - addSum);
          const srcSum = this.chunkMixSrcSamplesSum;
          const entrySum = this.chunkMixEntryCountSum;
          const mixP50 = this.chunkMixPercentile(50);
          const mixP95 = this.chunkMixPercentile(95);
          const msPerMSrc = srcSum > 0 ? (addSum / srcSum) * 1e6 : 0;
          console.log(
            `[midy] chunk-mix-cost | ` +
              `tiles=${mt} mixP50=${mixP50.toFixed(1)}ms ` +
              `mixP95=${mixP95.toFixed(1)}ms mixMax=${
                this.chunkMixMaxMs.toFixed(1)
              }ms | ` +
              `add=${addSum.toFixed(0)}ms (${
                mixSum > 0 ? (100 * addSum / mixSum).toFixed(0) : "0"
              }%) ` +
              `overhead=${overheadSum.toFixed(0)}ms (${
                mixSum > 0 ? (100 * overheadSum / mixSum).toFixed(0) : "0"
              }%) | ` +
              `entriesAvg=${entriesAvg.toFixed(1)} ` +
              `srcSamples=${srcSum} ms/Msrc=${msPerMSrc.toFixed(2)} ` +
              `src/entry=${
                entrySum > 0 ? (srcSum / entrySum).toFixed(0) : "0"
              }`,
          );
          // Explicit split: real sample-add vs path wait (pile-up / event-loop).
          // residual = await - queue - post - worker - combine (unexplained wait
          // inside the worker promise). afterAwait = resolve → copyBack gap.
          const pathWaitSum = this.chunkMixResidualSumMs +
            this.mixResAfterAwaitSumMs;
          const prepSum = this.chunkMixPrepareSumMs;
          const copySum = this.chunkMixCopyBackSumMs;
          const realAddPct = mixSum > 0 ? (100 * addSum / mixSum) : 0;
          const pathWaitPct = mixSum > 0 ? (100 * pathWaitSum / mixSum) : 0;
          const prepPct = mixSum > 0 ? (100 * prepSum / mixSum) : 0;
          let interpretation = "balanced";
          if (pathWaitPct >= 50 && pathWaitPct >= realAddPct) {
            interpretation =
              "path-wait-dominant (pile-up/event-loop; add is light)";
          } else if (realAddPct >= 50) {
            interpretation = "add-dominant (true mix compute)";
          } else if (prepPct >= 40) {
            interpretation = "prepare-heavy (slice/assembly)";
          } else if (pathWaitPct >= 30) {
            interpretation = "path-wait-significant";
          }
          const hi = this.chunkMixHighResidualTiles;
          const defAvg = hi > 0
            ? (this.mixResHighDeferredSum / hi).toFixed(1)
            : "0";
          const cbAvg = hi > 0
            ? (this.mixResHighChunkBakeSum / hi).toFixed(1)
            : "0";
          console.log(
            `[midy] mix-path-attribution | ` +
              `realAdd=${addSum.toFixed(0)}ms (${realAddPct.toFixed(0)}%) ` +
              `pathWait=${pathWaitSum.toFixed(0)}ms (${
                pathWaitPct.toFixed(0)
              }%) ` +
              `prepare=${prepSum.toFixed(0)}ms (${prepPct.toFixed(0)}%) ` +
              `copyBack=${copySum.toFixed(0)}ms | ` +
              `residualSum=${this.chunkMixResidualSumMs.toFixed(0)}ms ` +
              `afterAwaitSum=${this.mixResAfterAwaitSumMs.toFixed(0)}ms | ` +
              `highResidual: n=${hi} class={pathWait=${this.mixResClassPathWait} ` +
              `worker=${this.mixResClassWorker} ` +
              `prepare=${this.mixResClassPrepare} ` +
              `mixed=${this.mixResClassMixed}} ` +
              `deferredAvg=${defAvg} deferredPeak=${this.mixResHighDeferredPeak} ` +
              `chunkBakeAvg=${cbAvg} chunkBakePeak=${this.mixResHighChunkBakePeak} | ` +
              `→ ${interpretation}`,
          );
        }
        // Main-thread occupancy focus (compare baseline vs preferWorker* flags).
        // mixMainMs = time spent in mixSimpleBuffersTypedArray on main.
        // mixWorkerMs = pure mix loop inside workers (not main).
        // Ratio close to 0% means tile mix is largely off the main thread.
        const mixMainMs = this.chunkMixMainSumMs;
        const mixWorkerMs = this.chunkMixWorkerSumMs;
        const mixTiles = mw + mm;
        const mixMainRatio = mixTiles > 0 ? (100 * mm) / mixTiles : 0;
        const liveMixPolicy = this.preferWorkerMixDuringLive
          ? "worker"
          : "main";
        const liveBakePolicy = this.preferWorkerBakeDuringLive
          ? "worker"
          : "main";
        if (this.debug) {
          console.log(
            `[midy] main-thread | ` +
              `mixMainMs=${mixMainMs.toFixed(0)} ` +
              `mixWorkerMs=${mixWorkerMs.toFixed(0)} ` +
              `mixMainTiles=${mm} mixWorkerTiles=${mw} ` +
              `mixMainRatio=${mixMainRatio.toFixed(1)}% | ` +
              `liveMix=${liveMixPolicy} liveBake=${liveBakePolicy} ` +
              `preferWorkerMixDuringLive=${this.preferWorkerMixDuringLive} ` +
              `preferWorkerBakeDuringLive=${this.preferWorkerBakeDuringLive}`,
          );
        }
        if (this.debug) {
          console.log(
            `[midy] live-mix-summary | onMain=${this.liveMixOnMainCount} ` +
              `worker=${this.liveMixWorkerCount} ` +
              `notRealtime=${this.liveMixSkipNotRealtime} ` +
              `workerMixMinEntriesLive=${this.workerMixMinEntriesLive} ` +
              `workerMixMinEntries=${this.workerMixMinEntries} ` +
              `preferWorkerMixDuringLive=${this.preferWorkerMixDuringLive}`,
          );
        }
        // Parallel / SAB dest summary (debug only; per-tile detail is debugDetail).
        if (this.debug) {
          const par = this.chunkMixParallelTiles;
          const ser = this.chunkMixSerialTiles;
          const wt = mw; // worker tiles
          // partsAvg over result-bearing tiles (par+ser), not only successful
          // copyBack workerTiles — otherwise a copy failure collapses the avg.
          const resultTiles = par + ser;
          const partsAvg = resultTiles > 0
            ? this.chunkMixPartsSum / resultTiles
            : 0;
          const combineSum = this.chunkMixCombineSumMs;
          const combineAvg = resultTiles > 0 ? combineSum / resultTiles : 0;
          const destAvgPar = par > 0 ? this.chunkMixDestSumParallel / par : 0;
          const destAvgSer = ser > 0 ? this.chunkMixDestSumSerial / ser : 0;
          const shared = this.chunkMixSharedTiles;
          const timeSplit = this.chunkMixTimeSplitTiles;
          const fallback = this.chunkMixWorkerFallbackTiles;
          console.log(
            `[midy] chunk-mix-parallel | ` +
              `workerTiles=${wt} parallelTiles=${par} serialTiles=${ser} ` +
              `timeSplitTiles=${timeSplit} sharedTiles=${shared} ` +
              `fallbackTiles=${fallback} | ` +
              `partsAvg=${partsAvg.toFixed(2)} ` +
              `combineSum=${combineSum.toFixed(0)}ms ` +
              `combineAvg=${combineAvg.toFixed(2)}ms | ` +
              `destAvgParallel=${destAvgPar.toFixed(0)} ` +
              `destAvgSerial=${destAvgSer.toFixed(0)} ` +
              `useSharedDestMix=${this.useSharedDestMix} ` +
              `sharedDest=${BakeWorkerPool.canUseSharedDest()}`,
          );
        }
        // Offload summary (same numbers, easy to grep alongside older logs).
        if (this.debug) {
          console.log(
            `[midy] offload | mixMainTiles=${mm} mixWorkerTiles=${mw} ` +
              `mixMainRatio=${mixMainRatio.toFixed(1)}%`,
          );
        }
      }
      if (this.debug) {
        console.log(
          `[midy] chunk-tile-shape | ` +
            `notesAvg=${notesAvg.toFixed(1)} ` +
            `complexNotesAvg=${complexNotesAvg.toFixed(1)} ` +
            `sumDurAvg=${sumDurAvg.toFixed(3)}s ` +
            `costAvg=${costAvg.toFixed(3)} ` +
            `budget=${this.chunkCostBudget} ` +
            `complexWeight=${this.chunkComplexCostWeight} ` +
            `tileDuration=${this.tileDuration} ` +
            `maxChunkBakes=${this.maxConcurrentChunkBakes} ` +
            `maxChunkBakesLive=${this.maxConcurrentChunkBakesLive} ` +
            `horizon=${this.chunkBakeHorizonSec}s ` +
            `near=${this.chunkBakeNearSec}s ` +
            `startsPerPass=${this.maxChunkBakeStartsPerPass} ` +
            `maxChunkNotes=${this.maxChunkNotes}`,
        );
      }
    } catch (e) {
      if (this.debug) {
        console.warn("[midy] stats log failed", e);
      }
    }
  }

  // Bake simple-note cache keys before playNotes, prioritizing the song head.
  // Phase 1 fills keys whose earliest onset is inside the head window
  // (prewarmSimpleHeadSec, or auto prerollSec+tileDuration / lookAhead
  // fallback; including one-shots when headMinCount=1). Phase 2 spends
  // remaining wall budget on later multi-use keys, then phase 3 fills
  // leftover budget/capacity with one-shot keys by earliest onset.
  // Intended to run before
  // prerollTiledPipeline so head tiles mostly hit simpleNoteBufferCache.
  // Logging is intentional for bake diagnosis (tune against preroll logs).
  async prewarmSimpleNoteCache(): Promise<void> {
    if (!this.simpleNoteCache) return;
    if (this.simpleNoteCounts.size === 0) return;
    const cacheMode = this.cacheMode;
    if (!usesSimpleComplexNoteCache(cacheMode)) return;

    this.noteCacheStatsInPrewarm = true;
    try {
      await this.prewarmSimpleNoteCacheBody();
    } finally {
      this.noteCacheStatsInPrewarm = false;
    }
  }

  private async prewarmSimpleNoteCacheBody(): Promise<void> {
    const restMinCount = Math.max(1, this.prewarmSimpleMinCount | 0);
    const headMinCount = Math.max(1, this.prewarmSimpleHeadMinCount | 0);
    // prewarmSimpleMaxSec is seconds (same unit style as prerollSec); convert
    // to ms for the wall-clock deadline below.
    const maxMs = Math.max(0, (this.prewarmSimpleMaxSec | 0) * 1000);
    // Align phase-1 with tiled preroll head when preroll is enabled so
    // pre-start work shares one song-time axis (simple → tile).
    const headSec = this.prewarmSimpleHeadSec > 0
      ? this.prewarmSimpleHeadSec
      : (this.prerollSec > 0
        ? Math.max(0.001, this.prerollSec + this.tileDuration)
        : Math.max(0.001, this.lookAhead + this.maxTiledNoteDuration));

    const settings = (this.constructor as typeof Player).channelSettings;
    const numChannels = this.numChannels;
    const channels = new Array<TChannel>(numChannels);
    for (let ch = 0; ch < numChannels; ch++) {
      const channel = this.createChannelInstance(ch, settings);
      channel.player = this;
      channels[ch] = channel;
    }
    if (channels[9]) channels[9].isDrum = true;

    const timeline = this.timeline;
    const inverseTempo = 1 / this.tempo;
    const simpleNoteSet = this.simpleNoteSet;
    const noteOnEvents = this.noteOnEvents;
    const simpleNoteCounts = this.simpleNoteCounts;

    type Cand = {
      key: string;
      entry: BakeNoteEntry;
      count: number;
      earliest: number;
      duration: number;
    };
    // All simple keys seen while walking; earliest onset tracked.
    const allKeys = new Map<string, Cand>();

    for (let i = 0; i < timeline.length; i++) {
      const event = timeline[i];
      const offset = event.startTime * inverseTempo;
      this.processTimelineEvent(event, offset, {
        channels,
        onNoteOn: (renderChannel: TChannel, noteEvent: TimelineEvent) => {
          if (!simpleNoteSet.has(i)) return;
          const noteOnEvent = noteOnEvents[i];
          if (!noteOnEvent || noteOnEvent.duration <= 0) return;

          const layers = this.resolveVoices(
            renderChannel,
            noteEvent.noteNumber!,
            noteEvent.velocity!,
          );
          if (layers.length === 0) return;
          const ctrl = this.getControllerState(
            renderChannel,
            noteEvent.noteNumber!,
            noteEvent.velocity!,
            0,
          );
          for (const layer of layers) {
            const voiceParams = getVoiceParams(layer.voice, ctrl);
            if (!voiceParams) continue;
            const instrument = layer.voice.generators.get("instrument") ?? 0;
            const sampleID = layer.voice.generators.get("sampleID") ?? 0;
            const audioBufferId = layer.soundFontIndex * (2 ** 31) +
              instrument * (2 ** 24) + (sampleID << 8);
            const entry: BakeNoteEntry = {
              channelNumber: renderChannel.channelNumber,
              audioBufferId,
              noteNumber: noteEvent.noteNumber!,
              velocity: noteEvent.velocity!,
              noteDuration: this.noteBakeDurations[i] ?? noteOnEvent.duration,
              noteEvent: noteOnEvent,
              channelDetune: renderChannel.detune,
              channelStateArray: renderChannel.state.array.slice(),
              programNumber: renderChannel.programNumber,
              isDrum: renderChannel.isDrum,
              voiceParams,
              voice: layer.voice,
            };
            // Long-note / exclusive prebakes always embed channel mix
            // (isFull → masterVolume).
            const bakeMix = this.longNoteBakedSet.has(i)
              ? true
              : this.simpleBakeChannelMixForNote(entry);
            const key = this.makeSimpleNoteKey(entry, bakeMix);
            const count = simpleNoteCounts.get(key) ?? 0;
            const prev = allKeys.get(key);
            if (prev) {
              if (offset < prev.earliest) {
                prev.earliest = offset;
                prev.entry = entry;
              }
              // Keep the longer instance as the duration hint for sort.
              const d = entry.noteDuration;
              if (d > prev.duration) prev.duration = d;
              continue;
            }
            allKeys.set(key, {
              key,
              entry,
              count,
              earliest: offset,
              duration: entry.noteDuration,
            });
          }
        },
      });
    }

    if (allKeys.size === 0) return;

    const head: Cand[] = [];
    const rest: Cand[] = [];
    const singles: Cand[] = [];
    {
      const values = Array.from(allKeys.values());
      for (let i = 0; i < values.length; i++) {
        const c = values[i];
        if (c.earliest < headSec && c.count >= headMinCount) {
          head.push(c);
        } else if (c.count >= restMinCount) {
          // Post-head multi-use, or head keys that failed headMinCount
          // (shouldn't happen when headMinCount <= restMinCount).
          if (c.earliest >= headSec) rest.push(c);
        } else if (this.prewarmSimpleFillSingles) {
          singles.push(c);
        }
      }
    }

    const byEarliestThenCount = (a: Cand, b: Cand): number => {
      if (a.earliest !== b.earliest) return a.earliest - b.earliest;
      return b.count - a.count;
    };
    // Head: protect song start (earliest first).
    head.sort(byEarliestThenCount);
    // Rest: longer notes first — these miss late and dominate bakeMax when
    // left uncached. Tie-break: earlier onset, then higher reuse count.
    const byDurationDescThenEarliest = (a: Cand, b: Cand): number => {
      if (a.duration !== b.duration) return b.duration - a.duration;
      if (a.earliest !== b.earliest) return a.earliest - b.earliest;
      return b.count - a.count;
    };
    rest.sort(byDurationDescThenEarliest);
    // One-shots: earliest onset first (they are needed soonest); longer
    // first on ties, as those dominate a live miss.
    singles.sort((a, b) =>
      a.earliest !== b.earliest
        ? a.earliest - b.earliest
        : b.duration - a.duration
    );

    const t0 = performance.now();
    let stoppedEarly = false;
    let bakedOk = 0;
    let bakedFail = 0;

    // Parallel prewarm: sequential await left most of the budget idle while
    // one worker ran. Concurrency is hardwareConcurrency * 4 by default.
    // Start pool so parallel getSimpleNoteBuffer can offload sample render.
    if (this.useWorkerSimpleNoteBake) this.getBakeWorkerPool();
    const hw = typeof navigator !== "undefined"
      ? (navigator.hardwareConcurrency || 2)
      : 2;
    const concurrency = this.prewarmConcurrency > 0
      ? this.prewarmConcurrency
      : Math.max(1, hw * 4);

    const bakeOne = async (c: Cand): Promise<void> => {
      try {
        const entry = c.entry;
        const releaseTail = this.classifyReleaseTailSec(
          entry.voiceParams.releaseVolEnv,
          !!entry.noteEvent?.soundOff,
        );
        const bakeMix =
          this.maxTiledNoteDuration < entry.noteDuration + releaseTail
            ? true
            : this.simpleBakeChannelMixForNote(entry);
        await this.getSimpleNoteBuffer(entry, bakeMix);
        bakedOk++;
      } catch {
        bakedFail++;
      }
    };

    const bakeList = async (list: Cand[]): Promise<void> => {
      let next = 0;
      const workers: Promise<void>[] = [];
      const run = async (): Promise<void> => {
        while (next < list.length) {
          if (maxMs > 0 && performance.now() - t0 >= maxMs) {
            stoppedEarly = true;
            return;
          }
          const i = next++;
          await bakeOne(list[i]);
        }
      };
      const n = Math.min(concurrency, Math.max(1, list.length));
      for (let w = 0; w < n; w++) workers.push(run());
      await Promise.all(workers);
    };

    const headBakedBefore = bakedOk;
    const headFailBefore = bakedFail;
    await bakeList(head);
    const headBaked = bakedOk - headBakedBefore;
    const headFail = bakedFail - headFailBefore;
    // Keys still missing from cache after phase-1 (budget cut or bake error).
    let headIncomplete = 0;
    for (let i = 0; i < head.length; i++) {
      const cached = this.simpleNoteBufferCache.get(head[i].key);
      if (!(cached instanceof AudioBuffer) && !(cached instanceof Promise)) {
        headIncomplete++;
      }
    }
    if (!stoppedEarly && rest.length > 0) {
      await bakeList(rest);
    }
    let singlesBaked = 0;
    if (!stoppedEarly && singles.length > 0) {
      // Do not let one-shots evict head/multi-use entries: only fill the
      // capacity left after phases 1-2.
      const room = Math.max(
        0,
        this.simpleNoteCacheMaxSize - this.simpleNoteBufferCache.size,
      );
      const fill = singles.slice(0, room);
      const before = bakedOk;
      if (fill.length > 0) await bakeList(fill);
      singlesBaked = bakedOk - before;
    }

    const wallMs = performance.now() - t0;
    if (this.debug || bakedOk > 0) {
      const headComplete = head.length === 0 || headIncomplete === 0;
      console.warn(
        `[midy] simple-prewarm | headSec=${headSec.toFixed(2)}s ` +
          `prerollSec=${this.prerollSec} tileDuration=${this.tileDuration} ` +
          `head=${head.length} headBaked=${headBaked} headFail=${headFail} ` +
          `headIncomplete=${headIncomplete} headComplete=${headComplete} ` +
          `rest=${rest.length} singles=${singles.length} ` +
          `singlesBaked=${singlesBaked} allKeys=${allKeys.size} ` +
          `baked=${bakedOk} fail=${bakedFail} ` +
          `wall=${wallMs.toFixed(0)}ms budget=${maxMs}ms ` +
          `stoppedEarly=${stoppedEarly} concurrency=${concurrency} ` +
          `cacheSize=${this.simpleNoteBufferCache.size} ` +
          `maxSize=${this.simpleNoteCacheMaxSize}`,
      );
      if (this.debug && !headComplete) {
        // Head keys left unbaked → first tiles/notes will miss and lag at t≈0.
        console.warn(
          `[midy] simple-prewarm INCOMPLETE | ` +
            `targetHead=[0, ${headSec.toFixed(2)}s] ` +
            `missingKeys=${headIncomplete}/${head.length} ` +
            `budget=${maxMs}ms wall=${wallMs.toFixed(0)}ms ` +
            `(raise prewarmSimpleMaxSec or lower song density in head)`,
        );
      }
    }
  }

  override async stop(): Promise<void> {
    if (this.isPlaying) {
      this.isStopping = true;
      this.cancelScheduledTasks();
      await this.playPromise;
      return;
    }
    if (this.isPaused) {
      const now = this.audioContext.currentTime;
      await this.stopNotes(now);
      this.stopTiledSources();
      if (this.audioModeBufferSource) {
        this.neuterBufferSource(this.audioModeBufferSource);
        this.audioModeBufferSource = null;
      }
      this.resetAllStates();
      this.resumeTime = 0;
      this.isPaused = false;
      this.dispatchEvent(new Event("stopped"));
    }
  }

  override tempoChange(tempo: number): void {
    const cacheMode = this.cacheMode;
    const pos = this.currentTime();
    this.tempo = tempo;
    this.totalTime = this.calcTotalTime();
    this.seekTo(pos);
    if (
      needsNoteOnDurations(cacheMode)
    ) {
      this.buildNoteOnDurations();
    }
    if (isTiledCacheMode(cacheMode)) {
      this.finalizeSegmentClassification();
    }
    if (
      usesSimpleComplexNoteCache(cacheMode)
    ) {
      this.finalizeSimpleNoteClassification();
      this.simpleNoteBufferCache.clear();
      this.simpleNoteDerivedCache.clear();
      this.mixPcmCache.clear();
      this.tileMixCache.clear();
      this.complexNoteBufferCache.clear();
      this.buildSimpleNoteCounts();
      this.buildComplexNoteCounts();
    }
    if (cacheMode === "audio") {
      if (this.audioModeBufferSource) {
        this.audioModeBufferSource.playbackRate.setValueAtTime(
          this.tempo,
          this.audioContext.currentTime,
        );
      }
    }
    this.dispatchEvent(new Event("tempoChanged"));
  }

  override internalTime(): number {
    if (!this.isPlaying || !this.playbackClockArmed) return this.resumeTime;
    const now = this.audioContext.currentTime;
    if (this.cacheMode === "audio") {
      // Buffer is tempo=1; playbackRate scales wall time. Internal offset is
      // buffer seconds (= position/tempo), advanced by wall delta.
      return this.resumeTime + (now - this.startTime);
    }
    return now + this.resumeTime - this.startTime;
  }

  // Bake tiled tiles covering [resumeTime, resumeTime + prerollSec] before the
  // playback clock is armed. Runs after simple prewarm (same head window when
  // prewarmSimpleHeadSec is auto). Uses a channel walk so this.channels state
  // matches the later live scheduleTimelineEvents pass.
  // Pending buffers stay in chunkChannelStates / segmentChannelStates; sources are
  // started later via startReadyTiledSources() once startTime is set.
  async prerollTiledPipeline(): Promise<void> {
    this.chunkPrerollActive = true;
    try {
      await this.prerollTiledPipelineBody();
    } finally {
      this.chunkPrerollActive = false;
    }
  }

  private async prerollTiledPipelineBody(): Promise<void> {
    const cacheMode = this.cacheMode;
    if (!isTiledCacheMode(cacheMode)) {
      this.initTiledPipeline();
      return;
    }
    const prerollSec = Math.max(0, this.prerollSec);
    this.initTiledPipeline();
    if (prerollSec <= 0) {
      this.prerollUntilSongTime = 0;
      return;
    }

    // Ensure tiled note classification exists (needed for append gating).
    if (this.tiledBakedSet.size === 0 && isTiledCacheMode(cacheMode)) {
      this.finalizeSegmentClassification();
    }

    const t0 = performance.now();
    const maxMs = Math.max(0, this.prerollMaxMs | 0);
    const songStart = this.resumeTime;
    // Preroll axis matches resumeTime (internal = position / tempo).
    let total = this.totalTime / (this.tempo || 1);
    if (!(total > 0) && this.timeline.length > 0) {
      const inv = 1 / this.tempo;
      total = this.timeline[this.timeline.length - 1].startTime * inv;
    }
    const songEnd = Math.min(
      total > 0 ? total : songStart + prerollSec,
      songStart + prerollSec,
    );
    if (songEnd <= songStart) {
      this.prerollUntilSongTime = songStart;
      if (this.debug) {
        console.warn(
          `[midy] preroll skipped: songEnd(${
            songEnd.toFixed(3)
          }) <= songStart(${songStart.toFixed(3)}) ` +
            `totalTime=${this.totalTime} timeline=${this.timeline.length} prerollSec=${prerollSec}`,
        );
      }
      return;
    }
    if (this.debug) {
      console.log(
        `[midy] preroll start | mode=${cacheMode} window=[${
          songStart.toFixed(2)
        }, ${songEnd.toFixed(2)}] ` +
          `tiledNotes=${this.tiledBakedSet.size} maxChunkBakes=${this.maxConcurrentChunkBakes}`,
      );
    }

    const isSegmentMode = isSegmentCacheMode(cacheMode);
    const isChunkMode = isChunkCacheMode(cacheMode);
    // Walk this.channels so appendToSegmentQueue snapshots match (it reads
    // this.channels by channelNumber). Controller events set absolute values,
    // so the later live scheduleTimelineEvents re-walk from resumeTime is safe.
    // Do NOT call channel.noteOn here — only queue tiled notes for offline bake.

    const timeline = this.timeline;
    const inverseTempo = 1 / this.tempo;
    const tiledBakedSet = this.tiledBakedSet;
    let queueIndex = this.getQueueIndex(songStart);
    let stoppedEarly = false;

    while (queueIndex < timeline.length) {
      if (maxMs > 0 && performance.now() - t0 >= maxMs) {
        stoppedEarly = true;
        break;
      }
      const event = timeline[queueIndex];
      const t = event.startTime * inverseTempo;
      if (t >= songEnd) break;

      this.processTimelineEvent(event, t, {
        onNoteOn: (channel: TChannel, noteEvent: TimelineEvent) => {
          const isSegmentNote = isSegmentMode &&
            tiledBakedSet.has(queueIndex);
          const isChunkNote = isChunkMode &&
            tiledBakedSet.has(queueIndex);
          if (!isSegmentNote && !isChunkNote) return;
          if (isSegmentNote) {
            this.appendToSegmentQueue(
              channel.channelNumber,
              t,
              queueIndex,
              noteEvent.noteNumber!,
              noteEvent.velocity!,
            );
          }
          if (isChunkNote) {
            this.appendToChunkQueue(
              channel,
              t,
              queueIndex,
              noteEvent.noteNumber!,
              noteEvent.velocity!,
            );
          }
        },
      });
      queueIndex++;
    }

    // Close any open tile still collecting notes inside the preroll window.
    if (isChunkMode) {
      for (const state of this.chunkChannelStates) {
        if (state?.openChunk) this.closeChunk(state);
      }
    }
    if (isSegmentMode) {
      const states = this.segmentChannelStates;
      const liveChannels = this.channels;
      for (let ch = 0; ch < states.length; ch++) {
        const state = states[ch];
        if (state?.openSegment) {
          this.closeSegment(state, liveChannels[ch]);
        }
      }
    }

    // Flush any short mixBatch remainder (explicit preroll batch, not coalesce).
    await this.flushPendingMixBatches();

    // Drain deferred under the concurrent slot limit. Without this, preroll
    // closeChunk would either flood the gate (old) or hang on unresolved
    // deferred bufferPromises (bounded closeChunk).
    if (isChunkMode) {
      await this.drainDeferredChunkBakesForPreroll();
    }

    // Await every in-flight offline bake before arming the clock.
    const bufferPromises: Promise<AudioBuffer | null>[] = [];
    if (isChunkMode) {
      const pending = this.allChunkPending();
      for (let i = 0; i < pending.length; i++) {
        bufferPromises.push(pending[i].bufferPromise);
      }
    }
    if (isSegmentMode) {
      const states = this.segmentChannelStates;
      for (let ch = 0; ch < states.length; ch++) {
        const state = states[ch];
        if (!state) continue;
        const pending = state.pending;
        for (let i = 0; i < pending.length; i++) {
          bufferPromises.push(pending[i].bufferPromise);
        }
      }
    }
    if (bufferPromises.length > 0) {
      await Promise.allSettled(bufferPromises);
    }

    // Mark song time covered so live scheduling does not re-append these notes.
    // If we stopped early on wall budget, only claim time up to the last event
    // we actually walked (queueIndex points at the first unprocessed event).
    let coveredEnd = songEnd;
    if (stoppedEarly && queueIndex > 0 && queueIndex <= timeline.length) {
      const lastIdx = Math.min(queueIndex, timeline.length) - 1;
      if (lastIdx >= 0) {
        const lastT = timeline[lastIdx].startTime * inverseTempo;
        // Include the tile that may still be open beyond last note onset:
        // we already closed open tiles, so coveredEnd is last onset + epsilon.
        coveredEnd = Math.min(songEnd, lastT + 1e-6);
      }
    }
    this.prerollUntilSongTime = coveredEnd;
    if (coveredEnd > this.prerollUntilPeak) {
      this.prerollUntilPeak = coveredEnd;
    }
    const wallMs = performance.now() - t0;
    const targetEnd = Math.min(
      this.totalTime > 0
        ? this.totalTime / (this.tempo || 1)
        : songStart + prerollSec,
      songStart + prerollSec,
    );
    // How far the head is *actually* playable (contiguous ready buffers
    // from songStart). bufferReady with buffer==null counts as a hole
    // (bake failed) — same audible gap as not-ready.
    const headReady = this.measurePrerollHeadReady(songStart, targetEnd);
    if (this.debug) {
      const coveragePct = targetEnd > songStart
        ? (100 * (Math.min(coveredEnd, targetEnd) - songStart) /
          (targetEnd - songStart)).toFixed(0)
        : "100";
      const readyPct = targetEnd > songStart
        ? (100 * (Math.min(headReady.readyUntil, targetEnd) - songStart) /
          (targetEnd - songStart)).toFixed(0)
        : "100";
      console.log(
        `[midy] preroll done | target=[${songStart.toFixed(2)}, ${
          targetEnd.toFixed(2)
        }]s ` +
          `coveredEnd=${coveredEnd.toFixed(2)}s (${coveragePct}%) ` +
          `readyUntil=${headReady.readyUntil.toFixed(2)}s (${readyPct}%) ` +
          `gap=${headReady.gapSec.toFixed(2)}s ` +
          `tiles=${headReady.tileTotal} ready=${headReady.tileReady} ` +
          `failed=${headReady.tileFailed} notReady=${headReady.tileNotReady} ` +
          `wall=${wallMs.toFixed(0)}ms maxMs=${maxMs || "none"} ` +
          `stoppedEarly=${stoppedEarly} ` +
          `deferredLeft=${this.deferredChunkBakes.length}`,
      );
      const coverageShort = coveredEnd + 1e-3 < targetEnd;
      if (headReady.incomplete || coverageShort) {
        // Head not fully baked before clock arm → lag / late starts at t≈0.
        console.warn(
          `[midy] preroll INCOMPLETE | ` +
            `readyUntil=${headReady.readyUntil.toFixed(2)}s ` +
            `coveredEnd=${coveredEnd.toFixed(2)}s ` +
            `targetEnd=${targetEnd.toFixed(2)}s ` +
            `gap=${headReady.gapSec.toFixed(2)}s ` +
            `firstHole@${headReady.firstHoleAt.toFixed(2)}s ` +
            `failed=${headReady.tileFailed} notReady=${headReady.tileNotReady} ` +
            `stoppedEarly=${stoppedEarly} coverageShort=${coverageShort} ` +
            `(raise prerollMaxMs / maxConcurrentChunkBakes, or wait for head)`,
        );
      }
    }
  }

  /**
   * Contiguous head readiness for preroll diagnostics (debug).
   * Walks pending tiles in chunkStart order from songStart; the first
   * missing/failed buffer ends the ready span. Segment mode aggregates
   * all channels (a hole on any channel ends the span).
   */
  protected measurePrerollHeadReady(
    songStart: number,
    targetEnd: number,
  ): {
    readyUntil: number;
    gapSec: number;
    firstHoleAt: number;
    tileTotal: number;
    tileReady: number;
    tileFailed: number;
    tileNotReady: number;
    incomplete: boolean;
  } {
    type Tile = { start: number; ready: boolean; failed: boolean };
    const tiles: Tile[] = [];
    if (isChunkCacheMode(this.cacheMode)) {
      const pending = this.allChunkPending();
      for (let i = 0; i < pending.length; i++) {
        const p = pending[i];
        tiles.push({
          start: p.chunkStart,
          ready: !!(p.bufferReady && p.buffer),
          failed: !!(p.bufferReady && !p.buffer),
        });
      }
    } else if (isSegmentCacheMode(this.cacheMode)) {
      const states = this.segmentChannelStates;
      for (let ch = 0; ch < states.length; ch++) {
        const state = states[ch];
        if (!state) continue;
        const pending = state.pending;
        for (let i = 0; i < pending.length; i++) {
          const p = pending[i];
          tiles.push({
            start: p.segmentStart,
            ready: !!(p.bufferReady && p.buffer),
            failed: !!(p.bufferReady && !p.buffer),
          });
        }
      }
    }

    tiles.sort((a, b) => a.start - b.start);

    let tileReady = 0;
    let tileFailed = 0;
    let tileNotReady = 0;
    for (let i = 0; i < tiles.length; i++) {
      if (tiles[i].ready) tileReady++;
      else if (tiles[i].failed) tileFailed++;
      else tileNotReady++;
    }

    // Contiguous span from songStart: advance while tiles at/after the
    // frontier are ready. A gap in chunkStart larger than ~2 tiles is still
    // treated as covered up to the previous tile end (no onset in between).
    let readyUntil = songStart;
    let firstHoleAt = targetEnd;
    for (let i = 0; i < tiles.length; i++) {
      const t = tiles[i];
      if (t.start >= targetEnd + this.tileDuration) break;
      if (t.start > readyUntil + this.tileDuration + 1e-3) {
        // Sparse head: no tile in between — keep readyUntil (silence is fine).
        // Only a non-ready tile at/near frontier is a hole.
      }
      if (!t.ready) {
        firstHoleAt = t.start;
        break;
      }
      const end = t.start + this.tileDuration;
      if (end > readyUntil) readyUntil = end;
    }
    if (tiles.length === 0) {
      // No tiled notes in window — head is vacuously ready through target.
      readyUntil = targetEnd;
    }

    const gapSec = Math.max(0, targetEnd - readyUntil);
    // Incomplete only when a tile inside the target window is missing or
    // failed. A ready span ending slightly before targetEnd (last onset
    // early in the window) is still a complete head bake.
    const hasHole = tileFailed > 0 || tileNotReady > 0 ||
      (tiles.length > 0 && firstHoleAt < targetEnd - 1e-3);
    return {
      readyUntil,
      gapSec,
      firstHoleAt,
      tileTotal: tiles.length,
      tileReady,
      tileFailed,
      tileNotReady,
      incomplete: hasHole,
    };
  }

  /** Log first 3 close-chunks, then every 20th — avoids DevTools stall. */
  protected shouldLogCloseChunk(): boolean {
    const n = ++this.closeChunkLogCount;
    return n <= 3 || n % 20 === 0;
  }

  /**
   * Whether a ready tiled buffer should get an AudioBufferSourceNode now
   * during live playback (updateChunkPipeline).
   * Starting dozens of large buffers in one sync pass can block the main
   * thread; during play we only arm sources inside a short horizon and let
   * later ticks catch up. Initial arming after preroll uses a separate
   * bulk path in startReadyTiledSources (bypass this gate).
   */
  protected shouldStartChunkSourceNow(chunkStart: number): boolean {
    const horizon = Math.max(2, this.chunkBakeHorizonSec);
    let songT = 0;
    try {
      songT = this.internalTime();
    } catch {
      return true;
    }
    return chunkStart <= songT + horizon;
  }

  // Start preroll-baked tiles now that startTime is set.
  // Chunk mode: bulk-start every bufferReady tile in the preroll window
  // (or all ready tiles if prerollUntil is unset). Bypassing the live
  // horizon gate here is intentional — the bake cost is already paid;
  // deferring AudioBufferSourceNode.start() is pure wasted latency and
  // the main cause of note/chunk "missed its scheduled start" at t≈0.
  // Live updateChunkPipeline still uses shouldStartChunkSourceNow to
  // avoid stampede while the playhead advances.
  startReadyTiledSources(): void {
    if (this.cacheMode === "chunk") {
      const pending = this.allChunkPending();
      let started = 0;
      let deferred = 0;
      let notReadyInWindow = 0;
      let failedInWindow = 0;
      const t0 = performance.now();
      // Prefer the preroll coverage window; fall back to full ready set so
      // seek/resume after a short preroll still arms what is already baked.
      const prerollUntil = this.prerollUntilSongTime;
      const bulkUntil = prerollUntil > 0
        ? prerollUntil + this.tileDuration
        : Number.POSITIVE_INFINITY;
      for (let i = 0; i < pending.length; i++) {
        const p = pending[i];
        const inWindow = p.chunkStart < bulkUntil;
        if (!p.source && p.bufferReady && p.buffer) {
          if (inWindow) {
            this.startPendingChunk(p);
            started++;
          } else {
            deferred++;
          }
          continue;
        }
        if (!inWindow) continue;
        if (!p.bufferReady) notReadyInWindow++;
        else if (!p.buffer) failedInWindow++;
      }
      if (
        this.debug &&
        (started + deferred + notReadyInWindow + failedInWindow > 0)
      ) {
        console.warn(
          `[midy] start-ready | started=${started} deferred=${deferred} ` +
            `notReadyInWindow=${notReadyInWindow} failedInWindow=${failedInWindow} ` +
            `bulkUntil=${
              Number.isFinite(bulkUntil) ? bulkUntil.toFixed(2) + "s" : "inf"
            } ` +
            `wall=${(performance.now() - t0).toFixed(0)}ms ` +
            `pending=${pending.length}`,
        );
        if (notReadyInWindow > 0 || failedInWindow > 0) {
          console.warn(
            `[midy] start-ready HEAD GAP | ` +
              `notReady=${notReadyInWindow} failed=${failedInWindow} ` +
              `— playhead may hit unbaked tiles at t≈0`,
          );
        }
      }
    } else if (this.cacheMode === "segment") {
      const states = this.segmentChannelStates;
      const channels = this.channels;
      for (let ch = 0; ch < states.length; ch++) {
        const state = states[ch];
        if (!state) continue;
        const pending = state.pending;
        for (let i = 0; i < pending.length; i++) {
          const p = pending[i];
          if (!p.source && p.bufferReady) {
            this.startPendingSegment(channels[ch], p);
          }
        }
      }
    }
  }

  initSegmentPipeline(): void {
    const numChannels = this.numChannels;
    const states = new Array<SegmentChannelState>(numChannels);
    for (let ch = 0; ch < numChannels; ch++) {
      states[ch] = { openSegment: null, pending: [] };
    }
    this.segmentChannelStates = states;
    if (this.segmentNoteWorklet && !this.segmentWorkletNode) {
      const ctx = this.audioContext;
      if (typeof AudioWorkletNode === "function" && ctx.audioWorklet) {
        createSegmentWorkletNode(ctx, this.channels.slice(0, numChannels))
          .then((node) => {
            this.segmentWorkletNode = node;
            this.segmentWorkletReady = true;
            node.port.onmessage = (e) => {
              if (e.data?.type === "stats" && e.data.count) {
                console.log(
                  `[midy] segment-worklet-process | avgSamplesPerQuantum=${
                    (e.data.sum / e.data.count).toFixed(0)
                  } quanta=${e.data.count}`,
                );
              }
            };
          })
          .catch((err) => {
            if (this.debug) console.warn("segment worklet failed", err);
          });
      }
    }
  }

  // No-op unless cacheMode is segment/chunk.
  initTiledPipeline(): void {
    if (this.cacheMode === "segment") this.initSegmentPipeline();
    else if (this.cacheMode === "chunk") this.initChunkPipeline();
  }

  // Stop sources + invalidate in-flight offline renders (segment/chunk).
  stopTiledSources(): void {
    if (this.cacheMode === "segment") this.stopSegmentSources();
    else if (this.cacheMode === "chunk") this.stopChunkSources();
  }

  // Close open tiles, await pending bakes, start any ready sources.
  async drainTiledPipeline(): Promise<void> {
    if (this.cacheMode === "segment") await this.drainSegmentPipeline();
    else if (this.cacheMode === "chunk") await this.drainChunkPipeline();
  }

  // Loop boundary: bump generation and open a fresh empty pipeline.
  resetTiledPipeline(): void {
    if (this.cacheMode === "segment") {
      this.segmentGeneration++;
      this.initSegmentPipeline();
    } else if (this.cacheMode === "chunk") {
      this.chunkGeneration++;
      this.initChunkPipeline();
    }
  }

  // Advance open tiles / start ready sources for the current tiled mode.
  updateTiledPipeline(lookAheadCheckTime: number): void {
    if (this.cacheMode === "segment") {
      this.updateSegmentPipeline(lookAheadCheckTime);
    } else if (this.cacheMode === "chunk") {
      this.updateChunkPipeline(lookAheadCheckTime);
    }
  }

  async drainSegmentPipeline(): Promise<void> {
    const channels = this.channels;
    const states = this.segmentChannelStates;
    for (let ch = 0; ch < states.length; ch++) {
      const state = states[ch];
      if (!state) continue;
      if (state.openSegment) {
        this.closeSegment(state, channels[ch]);
      }
    }
    let promiseCount = 0;
    for (let ch = 0; ch < states.length; ch++) {
      const state = states[ch];
      if (state) promiseCount += state.pending.length;
    }
    const allBufferPromises = new Array<Promise<AudioBuffer | null>>(
      promiseCount,
    );
    let pi = 0;
    for (let ch = 0; ch < states.length; ch++) {
      const state = states[ch];
      if (!state) continue;
      const pending = state.pending;
      for (let i = 0; i < pending.length; i++) {
        allBufferPromises[pi++] = pending[i].bufferPromise;
      }
    }
    await Promise.allSettled(allBufferPromises);
    for (let ch = 0; ch < states.length; ch++) {
      const state = states[ch];
      if (!state) continue;
      const pending = state.pending;
      for (let i = 0; i < pending.length; i++) {
        if (!pending[i].source && pending[i].bufferReady) {
          this.startPendingSegment(channels[ch], pending[i]);
        }
      }
    }
    await this.waitForPendingSources("drainSegmentPipeline", () => {
      let total = 0;
      for (let ch = 0; ch < states.length; ch++) {
        const state = states[ch];
        if (state) total += state.pending.length;
      }
      const result = new Array<PendingSegment>(total);
      let ri = 0;
      for (let ch = 0; ch < states.length; ch++) {
        const state = states[ch];
        if (!state) continue;
        const pending = state.pending;
        for (let i = 0; i < pending.length; i++) result[ri++] = pending[i];
      }
      return result;
    });
  }

  stopSegmentSources(): void {
    if (this.debug && (this.segmentStarts || this.segmentWorkletTiles)) {
      console.log(
        `[midy] segment-starts | starts=${this.segmentStarts} workletTiles=${this.segmentWorkletTiles}`,
      );
    }
    this.segmentStarts = 0;
    this.segmentWorkletTiles = 0;
    if (this.segmentWorkletNode) {
      const node = this.segmentWorkletNode;
      node.port.onmessage = (e) => {
        if (e.data?.type === "stats" && e.data.count) {
          console.log(
            `[midy] segment-worklet-process | avgSamplesPerQuantum=${
              (e.data.sum / e.data.count).toFixed(0)
            } quanta=${e.data.count}`,
          );
        }
      };
      node.port.postMessage({ type: "stats" });
      node.port.postMessage({ type: "flush" });
    }
    // Invalidate any renderSegmentBuffer() calls still in flight. They keep
    // running in the background (OfflineAudioContext has no cancel API),
    // but closeSegment()'s completion handler checks this generation and
    // discards stale results instead of scheduling them or re-adding them
    // to state.pending. Without this, a backlog of now-irrelevant renders
    // from before a seek/stop/loop can play at the wrong moment once they
    // finally finish, and -- since startRendering() is serialized by the
    // browser -- can delay the fresh segments that should render next,
    // pushing them past lookAhead too.
    // Also neuter sources + drop buffer refs so iOS can reclaim PCM.
    this.segmentGeneration++;
    const states = this.segmentChannelStates;
    for (let ch = 0; ch < states.length; ch++) {
      const state = states[ch];
      if (!state) continue;
      const pending = state.pending;
      for (let i = 0; i < pending.length; i++) {
        const p = pending[i];
        this.neuterBufferSource(p.source);
        p.source = null;
        p.buffer = null;
        p.bufferReady = true;
        p.done = true;
      }
      state.pending = [];
      state.openSegment = null;
    }
  }

  appendToSegmentQueue(
    channelNumber: number,
    t: number,
    timelineIndex: number,
    noteNumber: number,
    velocity: number,
  ): void {
    const state = this.segmentChannelStates[channelNumber];
    if (!state) return;
    const channel = this.channels[channelNumber];
    // Expand every SF2 zone. tiledVoiceParams only stores the primary zone;
    // multi-layer instruments must contribute all zones to the tile mix.
    const layers = this.resolveVoices(channel, noteNumber, velocity);
    if (layers.length === 0) return;
    if (
      state.openSegment &&
      this.tileDuration <= t - state.openSegment.segmentStart
    ) {
      this.closeSegment(state, channel);
    }
    if (!state.openSegment) {
      state.openSegment = {
        segmentStart: t,
        notes: [],
        channelDetune: channel.detune,
        channelStateArray: channel.state.array.slice(),
        programNumber: channel.programNumber,
      };
    }
    const ctrl = this.getControllerState(channel, noteNumber, velocity, 0);
    const noteDuration = this.noteOnDurations[timelineIndex] ?? 0;
    const noteEvent = this.noteOnEvents[timelineIndex];
    const offset = t - state.openSegment.segmentStart;
    for (const layer of layers) {
      const voiceParams = getVoiceParams(layer.voice, ctrl);
      if (!voiceParams) continue;
      const instrument = layer.voice.generators.get("instrument") ?? 0;
      const sampleID = layer.voice.generators.get("sampleID") ?? 0;
      const audioBufferId = layer.soundFontIndex * (2 ** 31) +
        instrument * (2 ** 24) + (sampleID << 8);
      state.openSegment.notes.push({
        offset,
        noteNumber,
        velocity,
        voiceParams,
        noteDuration,
        noteEvent,
        audioBufferId,
        voice: layer.voice,
        channelDetune: channel.detune,
        channelStateArray: channel.state.array.slice(),
        programNumber: channel.programNumber,
        timelineIndex,
      });
    }
  }

  closeSegment(state: SegmentChannelState, channel: TChannel): void {
    const segment = state.openSegment;
    state.openSegment = null;
    if (!segment || segment.notes.length === 0) return;
    const generation = this.segmentGeneration;
    const pending: PendingSegment = {
      segmentStart: segment.segmentStart,
      buffer: null,
      bufferReady: false,
      source: null,
      done: false,
      bufferPromise: Promise.resolve(null),
      generation,
    };
    pending.bufferPromise = this.renderSegmentBuffer(channel, segment)
      .then((buffer) => {
        if (this.segmentGeneration !== generation) {
          // A seek/stop/loop happened while this segment was rendering.
          // Drop the result: scheduling it now would play audio at the
          // wrong moment (its absoluteStart was computed against a
          // startTime/resumeTime that's no longer current), and letting
          // it linger in state.pending would let updateSegmentPipeline
          // start it later regardless. Also remove it from state.pending
          // in case it's a newer SegmentChannelState array than the one
          // this closure captured (initSegmentPipeline replaces the whole
          // array on seek), so it can't be picked up from there either.
          const idx = state.pending.indexOf(pending);
          if (idx !== -1) state.pending.splice(idx, 1);
          pending.buffer = null;
          pending.done = true;
          return null;
        }
        pending.buffer = buffer;
        pending.bufferReady = true;
        return buffer;
      })
      .catch((err) => {
        if (this.debug) console.warn("segment render failed", err);
        pending.buffer = null;
        pending.bufferReady = true;
        return null;
      });
    state.pending.push(pending);
  }

  startPendingSegment(channel: TChannel, pending: PendingSegment): void {
    if (!pending.buffer) {
      pending.done = true;
      return;
    }
    const timeOffset = this.resumeTime - this.startTime;
    const schedulingOffset = this.startDelay - timeOffset;
    const nominalStart = pending.segmentStart + schedulingOffset;
    const now = this.audioContext.currentTime;
    this.warnIfStartTimeMissed(
      `segment (channel ${channel.channelNumber})`,
      nominalStart,
    );
    this.segmentStarts++;
    const source = new AudioBufferSourceNode(this.audioContext, {
      buffer: pending.buffer,
    });
    source.connect(channel.gainL);
    source.connect(channel.gainR);
    source.onended = () => {
      pending.done = true;
      this.neuterBufferSource(source);
      // Drop the tile buffer once the source has finished so repeated
      // loadMIDI/play cycles do not keep every past tile alive via pending.
      pending.buffer = null;
      pending.source = null;
    };
    // If the offline bake finished late, start at `now` with a buffer
    // offset so remaining notes stay time-aligned with the rest of the
    // song. Starting at a past `when` (or at 0) would replay the whole
    // segment late and drop / smear dense runs (e.g. glissandi).
    if (nominalStart <= now) {
      const offsetSec = now - nominalStart;
      if (offsetSec >= pending.buffer.duration) {
        pending.done = true;
        this.neuterBufferSource(source);
        pending.buffer = null;
        pending.source = null;
        return;
      }
      source.start(now, offsetSec);
    } else {
      source.start(nominalStart);
    }
    pending.source = source;
  }

  updateSegmentPipeline(lookAheadCheckTime: number): void {
    const channels = this.channels;
    const states = this.segmentChannelStates;
    for (let ch = 0; ch < states.length; ch++) {
      const state = states[ch];
      if (!state) continue;
      if (
        state.openSegment &&
        state.openSegment.segmentStart + this.tileDuration <=
          lookAheadCheckTime
      ) {
        this.closeSegment(state, channels[ch]);
      }
      const pending = state.pending;
      let write = 0;
      for (let i = 0; i < pending.length; i++) {
        const p = pending[i];
        if (p.done) {
          // Finished tiles: drop buffer so repeated play cycles don't retain
          // every past segment AudioBuffer until the next loadMIDI.
          this.neuterBufferSource(p.source);
          p.source = null;
          p.buffer = null;
          continue;
        }
        pending[write++] = p;
      }
      pending.length = write;
      for (let i = 0; i < pending.length; i++) {
        const p = pending[i];
        if (!p.source && p.bufferReady) {
          this.startPendingSegment(channels[ch], p);
        }
      }
    }
    this.releasePastSimpleNoteCaches(this.internalTime());
  }

  initChunkPipeline(): void {
    this.chunkChannelStates = [];
  }

  /**
   * Abandon deferred / not-yet-baked chunk tiles. Live closeChunk() parks
   * work on deferredChunkBakes with a Promise that only resolves when
   * pumpDeferredChunkBakes starts the bake. At song end the play loop no
   * longer pumps, so those Promises would hang drainChunkPipeline forever
   * (hunter.mid / dense files with "chunk missed its scheduled start").
   */
  protected abandonDeferredChunkBakes(reason: string): void {
    const deferred = this.deferredChunkBakes;
    this.deferredChunkBakes = [];
    if (deferred.length > 0 && this.debug) {
      console.warn(
        `[midy] abandon deferred chunk bakes | n=${deferred.length} (${reason})`,
      );
    }
    for (let i = 0; i < deferred.length; i++) {
      const d = deferred[i];
      d.pending.buffer = null;
      d.pending.bufferReady = true;
      d.pending.done = true;
      try {
        d.resolve(null);
      } catch {
        /* already settled */
      }
    }
  }

  async drainChunkPipeline(): Promise<void> {
    for (const state of this.chunkChannelStates) {
      if (state?.openChunk) this.closeChunk(state);
    }
    // Must run after closeChunk (which may push more deferred entries).
    this.abandonDeferredChunkBakes("drainChunkPipeline");

    const pending = this.allChunkPending();
    const allBufferPromises: Promise<AudioBuffer | null>[] = new Array(
      pending.length,
    );
    for (let i = 0; i < pending.length; i++) {
      allBufferPromises[i] = pending[i].bufferPromise;
    }
    // Bound the wait: a stuck bake gate must not prevent song end.
    const timeoutMs = Math.max(1000, this.drainTimeoutMs);
    await Promise.race([
      Promise.allSettled(allBufferPromises),
      new Promise<void>((resolve) => setTimeout(resolve, timeoutMs)),
    ]);
    for (let i = 0; i < pending.length; i++) {
      const p = pending[i];
      if (!p.bufferReady) {
        // Timed out still baking — drop so waitForPendingSources can finish.
        p.buffer = null;
        p.bufferReady = true;
        p.done = true;
        continue;
      }
      if (!p.source && p.bufferReady) {
        this.startPendingChunk(p);
      }
    }
    await this.waitForPendingSources(
      "drainChunkPipeline",
      () => this.allChunkPending(),
    );
  }

  stopChunkSources(): void {
    // Invalidate in-flight renderChunkBuffer() calls (same rationale as
    // stopSegmentSources -- stale renders must not be scheduled after a
    // seek/stop/loop). Also neuter sources + drop buffer refs for iOS.
    this.chunkGeneration++;
    // Resolve deferred park promises so nothing awaits them after stop.
    this.abandonDeferredChunkBakes("stopChunkSources");
    const pending = this.allChunkPending();
    for (let i = 0; i < pending.length; i++) {
      const p = pending[i];
      this.neuterBufferSource(p.source);
      p.source = null;
      p.buffer = null;
      p.bufferReady = true;
      p.done = true;
    }
    this.chunkChannelStates = [];
  }

  /** Estimate bake cost for one note (seconds of note body + release tail). */
  private estimateChunkNoteCost(
    noteDuration: number,
    voiceParams: VoiceParams,
    noteEvent: NoteOnEventEntry | undefined,
    isComplex: boolean,
  ): number {
    const releaseTail = this.classifyReleaseTailSec(
      voiceParams.releaseVolEnv,
      !!noteEvent?.soundOff,
    );
    const base = noteDuration + releaseTail;
    return isComplex ? base * this.chunkComplexCostWeight : base;
  }

  appendToChunkQueue(
    channel: TChannel,
    t: number,
    timelineIndex: number,
    noteNumber: number,
    velocity: number,
  ): void {
    const state = this.chunkStateFor(channel.channelNumber);
    // Expand every SF2 zone (tiledVoiceParams is primary-only).
    const layers = this.resolveVoices(channel, noteNumber, velocity);
    if (layers.length === 0) return;

    const noteDuration = this.noteOnDurations[timelineIndex] ?? 0;
    const noteEvent = this.noteOnEvents[timelineIndex];
    const isComplex = !this.isSimpleNote({
      timelineIndex,
      noteEvent,
    });
    const ctrl = this.getControllerState(channel, noteNumber, velocity, 0);
    // Cost from primary layer only (budget should not scale with zone count).
    const primaryParams = getVoiceParams(layers[0].voice, ctrl);
    if (!primaryParams) return;
    const noteCost = this.estimateChunkNoteCost(
      noteDuration,
      primaryParams,
      noteEvent,
      isComplex,
    );

    if (
      state.openChunk &&
      this.tileDuration <= t - state.openChunk.chunkStart
    ) {
      this.closeChunk(state);
    }
    const budget = this.chunkCostBudget;
    const maxNotes = this.maxChunkNotes | 0;
    if (
      state.openChunk &&
      state.openChunk.notes.length > 0 &&
      t > state.openChunk.lastOnsetTime
    ) {
      const overCost = budget > 0 &&
        state.openChunk.cost + noteCost > budget;
      const overNotes = maxNotes > 0 &&
        state.openChunk.notes.length >= maxNotes;
      if (overCost || overNotes) {
        this.closeChunk(state);
      }
    }
    if (!state.openChunk) {
      state.openChunk = {
        chunkStart: t,
        notes: [],
        cost: 0,
        complexCount: 0,
        sumNoteDuration: 0,
        lastOnsetTime: t,
      };
    }
    const offset = t - state.openChunk.chunkStart;
    for (const layer of layers) {
      const voiceParams = getVoiceParams(layer.voice, ctrl);
      if (!voiceParams) continue;
      const instrument = layer.voice.generators.get("instrument") ?? 0;
      const sampleID = layer.voice.generators.get("sampleID") ?? 0;
      const audioBufferId = layer.soundFontIndex * (2 ** 31) +
        instrument * (2 ** 24) + (sampleID << 8);
      state.openChunk.notes.push({
        channelNumber: channel.channelNumber,
        offset,
        noteNumber,
        velocity,
        voiceParams,
        noteDuration,
        noteEvent,
        audioBufferId,
        voice: layer.voice,
        channelDetune: channel.detune,
        channelStateArray: channel.state.array.slice(),
        programNumber: channel.programNumber,
        isDrum: channel.isDrum,
        timelineIndex,
      });
    }
    state.openChunk.cost += noteCost;
    state.openChunk.sumNoteDuration += noteDuration;
    state.openChunk.lastOnsetTime = t;
    if (isComplex) state.openChunk.complexCount++;
  }

  closeChunk(state: ChunkState): void {
    const chunk = state.openChunk;
    state.openChunk = null;
    if (!chunk || chunk.notes.length === 0) return;
    const generation = this.chunkGeneration;
    let fxW = 0, fxRev = 0, fxCho = 0, fxDel = 0;
    for (const n of chunk.notes) {
      const w = Math.max(n.noteDuration, 0.05) * (n.velocity / 127);
      fxW += w;
      fxRev += w * (n.voiceParams.reverbEffectsSend ?? 0) *
        (n.channelStateArray[128 + 91] ?? 0);
      fxCho += w * (n.voiceParams.chorusEffectsSend ?? 0) *
        (n.channelStateArray[128 + 93] ?? 0);
      fxDel += w * (n.channelStateArray[128 + 94] ?? 0);
    }
    const pending: PendingChunk = {
      chunkStart: chunk.chunkStart,
      buffer: null,
      bufferReady: false,
      source: null,
      done: false,
      bufferPromise: Promise.resolve(null),
      generation,
      fxReverb: fxW > 0 ? fxRev / fxW : 0,
      fxChorus: fxW > 0 ? fxCho / fxW : 0,
      fxDelay: fxW > 0 ? fxDel / fxW : 0,
    };
    state.pending.push(pending);

    const inDiagWindow = chunk.chunkStart >= this.diagSongTimeLo &&
      chunk.chunkStart <= this.diagSongTimeHi;
    const inNearWindow = this.shouldBakeChunkNow(chunk.chunkStart);

    // Never kick renderChunkBuffer from inside scheduleTimelineEvents /
    // appendToChunkQueue while LIVE playback is running (except preroll).
    // A long synchronous schedule pass otherwise blocks main from processing
    // worker mix onmessage → residual of several seconds while workerMs is
    // ~30ms. Live path always enqueues; pumpDeferredChunkBakes at
    // schedule/update end starts bakes after the sync pass yields.
    //
    // Offline renderWholeSongLive and preroll both await pending.bufferPromise
    // with no pump in between — those must bake-now or the await hangs
    // forever (protocolTimeout under headless tests). Align with
    // canStartChunkBakeThisPass / shouldBakeChunkNow which already treat
    // !isPlaying and chunkPrerollActive as immediate-bake.
    const liveDeferAll = this.isPlaying && !this.chunkPrerollActive;
    // Preroll/offline used to flood runWithChunkBakeGate (depth 30–60).
    // Require a free slot; overflow stays on deferredChunkBakes and is
    // drained by pumpDeferredChunkBakes (preroll body drains explicitly).
    const bakeNow = !liveDeferAll && inNearWindow &&
      this.canStartChunkBakeThisPass() &&
      this.canAcceptChunkBakeSlot();

    if (!bakeNow) {
      // Throttle: full stack traces per tile can stall DevTools for seconds
      // (wall≈10s with mix main≈10ms and alloc <50ms — not CPU of mix itself).
      if (inDiagWindow && this.shouldLogCloseChunk()) {
        const reason = liveDeferAll
          ? "live-defer"
          : !inNearWindow
          ? (this.chunkBakeNearSec > 0 ? "near/horizon" : "horizon")
          : !this.canAcceptChunkBakeSlot()
          ? "slot-full"
          : "rate-limit";
        if (this.debug && this.debugDetail) {
          console.warn(
            `[midy] close-chunk | start=${chunk.chunkStart.toFixed(2)}s ` +
              `notes=${chunk.notes.length} cost=${chunk.cost.toFixed(1)} ` +
              `deferred (${reason}) chunkBake=${this.chunkBakeActive} ` +
              `deferredN=${this.deferredChunkBakes.length} ` +
              `passStarts=${this.chunkBakeStartsThisPass}`,
          );
        }
      }
      pending.bufferPromise = new Promise<AudioBuffer | null>(
        (resolve, reject) => {
          this.deferredChunkBakes.push({
            chunkStart: chunk.chunkStart,
            chunk,
            pending,
            state,
            resolve,
            reject,
          });
        },
      );
      return;
    }

    this.recordChunkBakeStartThisPass();

    if (inDiagWindow && this.shouldLogCloseChunk()) {
      if (this.debug && this.debugDetail) {
        console.warn(
          `[midy] close-chunk | start=${chunk.chunkStart.toFixed(2)}s ` +
            `notes=${chunk.notes.length} cost=${chunk.cost.toFixed(1)} ` +
            `bake-now chunkBake=${this.chunkBakeActive} ` +
            `pending=${state.pending.length} ` +
            `passStarts=${this.chunkBakeStartsThisPass}`,
        );
      }
    }

    // tEnqueue: when this tile joined the bake queue. gateWait =
    // (gate entry − tEnqueue); work = renderChunkBuffer wall time.
    const tEnqueue = performance.now();
    pending.bufferPromise = this.runWithChunkBakeGate(() => {
      const gateWaitMs = performance.now() - tEnqueue;
      return this.renderChunkBuffer(chunk, false, gateWaitMs);
    }, chunk.chunkStart)
      .then((result) => {
        if (this.chunkGeneration !== generation) {
          const idx = state.pending.indexOf(pending);
          if (idx !== -1) state.pending.splice(idx, 1);
          pending.buffer = null;
          pending.done = true;
          return null;
        }
        pending.buffer = result?.buffer ?? null;
        pending.revBuffer = result?.revBuffer ?? null;
        pending.choBuffer = result?.choBuffer ?? null;
        pending.delBuffer = result?.delBuffer ?? null;
        pending.bufferReady = true;
        return pending.buffer;
      })
      .catch((err) => {
        if (this.debug) console.warn("chunk render failed", err);
        pending.buffer = null;
        pending.bufferReady = true;
        return null;
      });
  }

  async startMergedPendingChunks(group: PendingChunk[]): Promise<void> {
    // Worker merge when pool available; main merge below is fallback.
    try {
      const pool = this.getBakeWorkerPool();
      const first0 = group[0];
      if (pool && first0.buffer) {
        const sr0 = first0.buffer.sampleRate;
        let total0 = 0;
        const offs = group.map((p) => {
          const off = Math.round((p.chunkStart - first0.chunkStart) * sr0);
          total0 = Math.max(total0, off + (p.buffer?.length ?? 0));
          return off;
        });
        const mk = (
          pick: (p: PendingChunk) => AudioBuffer | null | undefined,
          fx: (p: PendingChunk) => number,
        ) => {
          const parts: {
            left: Float32Array;
            right?: Float32Array;
            offset: number;
            scale?: number;
          }[] = [];
          group.forEach((p, i) => {
            const hasWet = !!(p.revBuffer || p.choBuffer || p.delBuffer);
            const wet = pick(p);
            const src = wet ?? (!hasWet && fx(p) > 0.001 ? p.buffer : null);
            if (!src) return;
            parts.push({
              left: src.getChannelData(0).slice(),
              right: src.numberOfChannels > 1
                ? src.getChannelData(1).slice()
                : undefined,
              offset: offs[i],
              scale: wet ? 1 : Math.min(1, fx(p)),
            });
          });
          return parts;
        };
        const toBuf = async (parts: ReturnType<typeof mk>) => {
          if (!parts.length) return null;
          const r = await pool.mergeBuffers(parts, total0);
          const b = this.audioContext.createBuffer(2, total0, sr0);
          b.getChannelData(0).set(r.left);
          b.getChannelData(1).set(r.right);
          return b;
        };
        const [dry, rev, cho, del] = await Promise.all([
          toBuf(mk((p) => p.buffer, () => 0)),
          toBuf(mk((p) => p.revBuffer, (p) => p.fxReverb ?? 0)),
          toBuf(mk((p) => p.choBuffer, (p) => p.fxChorus ?? 0)),
          toBuf(mk((p) => p.delBuffer, (p) => p.fxDelay ?? 0)),
        ]);
        if (dry) {
          first0.buffer = dry;
          first0.revBuffer = rev;
          first0.choBuffer = cho;
          first0.delBuffer = del;
          first0.fxReverb = 0;
          first0.fxChorus = 0;
          first0.fxDelay = 0;
          for (let i = 1; i < group.length; i++) {
            const p = group[i];
            p.done = true;
            p.source = null;
            p.buffer = null;
            p.revBuffer = null;
            p.choBuffer = null;
            p.delBuffer = null;
          }
          this.startPendingChunk(first0);
          return;
        }
      }
    } catch { /* fall through to main merge */ }
    const first = group[0];
    if (!first.buffer) return;
    const sr = first.buffer.sampleRate;
    const ch = first.buffer.numberOfChannels;
    // Merging assumes one sample rate / channel count across the group;
    // anything else starts tile by tile as before.
    for (const p of group) {
      if (
        !p.buffer || p.buffer.sampleRate !== sr ||
        p.buffer.numberOfChannels !== ch
      ) {
        for (const q of group) this.startPendingChunk(q);
        return;
      }
    }
    const offsets: number[] = [];
    let total = 0;
    for (const p of group) {
      const off = Math.round((p.chunkStart - first.chunkStart) * sr);
      offsets.push(off);
      total = Math.max(total, off + p.buffer!.length);
    }
    const merge = (
      pick: (p: PendingChunk) => AudioBuffer | null | undefined,
      fxLevel: (p: PendingChunk) => number,
    ): AudioBuffer | null => {
      // A tile contributes its wet buffer when it has one. A tile with
      // no wet buffers at all fell back to a gain send on its dry
      // buffer in startPendingChunk, so bake that send in scaled.
      // A tile with some wet buffers sent silence to the other
      // effects, so a missing buffer there stays silence.
      let any = false;
      for (const p of group) {
        const hasWet = !!(p.revBuffer || p.choBuffer || p.delBuffer);
        if (pick(p) || (!hasWet && fxLevel(p) > 0.001)) any = true;
      }
      if (!any) return null;
      const out = this.audioContext.createBuffer(ch, total, sr);
      for (let i = 0; i < group.length; i++) {
        const p = group[i];
        const wet = pick(p);
        const hasWet = !!(p.revBuffer || p.choBuffer || p.delBuffer);
        const src = wet ?? (!hasWet && fxLevel(p) > 0.001 ? p.buffer : null);
        if (!src) continue;
        const scale = wet ? 1 : Math.min(1, fxLevel(p));
        const len = Math.min(src.length, p.buffer!.length);
        const chans = Math.min(ch, src.numberOfChannels);
        for (let c = 0; c < chans; c++) {
          const dst = out.getChannelData(c);
          const data = src.getChannelData(c);
          if (scale === 1) {
            for (let s2 = 0; s2 < len; s2++) dst[offsets[i] + s2] += data[s2];
          } else {
            for (let s = 0; s < len; s++) {
              dst[offsets[i] + s] += data[s] * scale;
            }
          }
        }
      }
      return out;
    };
    const mergedDry = merge((p) => p.buffer, () => 0)!;
    const mergedRev = merge((p) => p.revBuffer, (p) => p.fxReverb ?? 0);
    const mergedCho = merge((p) => p.choBuffer, (p) => p.fxChorus ?? 0);
    const mergedDel = merge((p) => p.delBuffer, (p) => p.fxDelay ?? 0);
    // The first tile carries the merged buffers and the one source, so
    // stop/seek/onended handling stays on a real pending entry. The
    // other tiles are done with no source: marking them done while
    // sharing the merged source would let the pipeline compaction
    // neuter (stop) that source on the next tick.
    first.buffer = mergedDry;
    first.revBuffer = mergedRev;
    first.choBuffer = mergedCho;
    first.delBuffer = mergedDel;
    first.fxReverb = 0;
    first.fxChorus = 0;
    first.fxDelay = 0;
    for (let i = 1; i < group.length; i++) {
      const p = group[i];
      p.done = true;
      p.source = null;
      p.buffer = null;
      p.revBuffer = null;
      p.choBuffer = null;
      p.delBuffer = null;
    }
    this.startPendingChunk(first);
  }

  startPendingChunk(pending: PendingChunk): void {
    if (!pending.buffer) {
      pending.done = true;
      return;
    }
    const timeOffset = this.resumeTime - this.startTime;
    const schedulingOffset = this.startDelay - timeOffset;
    const nominalStart = pending.chunkStart + schedulingOffset;
    const now = this.audioContext.currentTime;
    this.warnIfStartTimeMissed("chunk", nominalStart);
    this.chunkStarts++;
    if (nominalStart <= now) {
      const lateMs = (now - nominalStart) * 1000;
      this.chunkLateStarts++;
      this.chunkLateSumMs += lateMs;
      if (lateMs > this.chunkLateMaxMs) this.chunkLateMaxMs = lateMs;
    }
    const source = new AudioBufferSourceNode(this.audioContext, {
      buffer: pending.buffer,
    });
    // chunk buffers are stereo and already include channel volume/pan,
    // so connect directly to masterVolume (bypassing per-channel gainL/R).
    source.connect(this.masterVolume);
    // Effect sends: TA-rendered tiles carry per-note send-weighted wet
    // buffers (exact sends); OAC-rendered tiles fall back to the tile's
    // duration/velocity-weighted average send from closeChunk.
    const wetSources: AudioBufferSourceNode[] = [];
    {
      const fx = this.getWorkletEffectInputs();
      const startWet = (
        buf: AudioBuffer | null | undefined,
        input?: AudioNode | null,
      ) => {
        if (!buf || !input) return;
        const ws = new AudioBufferSourceNode(this.audioContext, {
          buffer: buf,
        });
        ws.connect(input);
        wetSources.push(ws);
      };
      const hasWet = !!(pending.revBuffer || pending.choBuffer ||
        pending.delBuffer);
      if (hasWet) {
        startWet(pending.revBuffer, fx.reverbInput);
        startWet(pending.choBuffer, fx.chorusInput);
        startWet(pending.delBuffer, fx.delayInput);
      } else {
        const connectSend = (level: number, input?: AudioNode | null) => {
          if (level <= 0.001 || !input) return;
          const g = this.audioContext.createGain();
          g.gain.value = Math.min(1, level);
          source.connect(g);
          g.connect(input);
        };
        connectSend(pending.fxReverb ?? 0, fx.reverbInput);
        connectSend(pending.fxChorus ?? 0, fx.chorusInput);
        connectSend(pending.fxDelay ?? 0, fx.delayInput);
      }
    }
    source.onended = () => {
      pending.done = true;
      this.neuterBufferSource(source);
      for (const ws of wetSources) this.neuterBufferSource(ws);
      pending.buffer = null;
      pending.revBuffer = null;
      pending.choBuffer = null;
      pending.delBuffer = null;
      pending.source = null;
    };
    // Same late-start handling as startPendingSegment: offset into the
    // buffer when the offline bake finishes after the scheduled time.
    if (nominalStart <= now) {
      const offsetSec = now - nominalStart;
      if (offsetSec >= pending.buffer.duration) {
        this.chunkDroppedLate++;
        pending.done = true;
        this.neuterBufferSource(source);
        for (const ws of wetSources) this.neuterBufferSource(ws);
        pending.buffer = null;
        pending.revBuffer = null;
        pending.choBuffer = null;
        pending.delBuffer = null;
        pending.source = null;
        return;
      }
      source.start(now, offsetSec);
      for (const ws of wetSources) ws.start(now, offsetSec);
    } else {
      source.start(nominalStart);
      for (const ws of wetSources) ws.start(nominalStart);
    }
    pending.source = source;
  }

  updateChunkPipeline(lookAheadCheckTime: number): void {
    // Separate pass budget from scheduleTimelineEvents so open-chunk close
    // + deferred promotions can still progress once per play-loop tick.
    this.beginChunkBakePass();
    for (const state of this.chunkChannelStates) {
      if (
        state?.openChunk &&
        state.openChunk.chunkStart + this.tileDuration <= lookAheadCheckTime
      ) {
        this.closeChunk(state);
      }
    }
    const pendingAll = this.allChunkPending();
    // [diag F] backlog — play-time only (debugDetail).
    if (this.debug && this.debugDetail) {
      const deferred = this.deferredChunkBakes;
      let notReadyN = 0;
      for (let i = 0; i < pendingAll.length; i++) {
        if (!pendingAll[i].bufferReady) notReadyN++;
      }
      // Skip empty idle snapshots.
      if (deferred.length === 0 && notReadyN === 0) {
        // still allow occasional empty lines only if we want — skip entirely
      } else {
        const nowWall = performance.now();
        if (nowWall - this.lastBacklogLogMs >= this.backlogLogIntervalMs) {
          this.lastBacklogLogMs = nowWall;
          let songT = 0;
          try {
            songT = this.internalTime();
          } catch { /* closed */ }
          const oldest = deferred.length > 0
            ? deferred.reduce(
              (m, d) => d.chunkStart < m ? d.chunkStart : m,
              deferred[0].chunkStart,
            )
            : -1;
          let readyN = 0;
          for (let i = 0; i < pendingAll.length; i++) {
            if (pendingAll[i].bufferReady) readyN++;
          }
          console.warn(
            `[midy] backlog | songT=${songT.toFixed(2)}s ` +
              `deferred=${deferred.length} pending=${pendingAll.length} ` +
              `ready=${readyN} notReady=${notReadyN} ` +
              `chunkBake=${this.chunkBakeActive} offline=${this.offlineRenderActive} ` +
              `oldestDeferred=${
                oldest >= 0 ? oldest.toFixed(2) : "-"
              }s lookAhead=${lookAheadCheckTime.toFixed(2)}s`,
          );
        }
      }
    }
    for (const state of this.chunkChannelStates) {
      if (!state) continue;
      const pending = state.pending;
      let write = 0;
      for (let i = 0; i < pending.length; i++) {
        const p = pending[i];
        if (p.done) {
          this.neuterBufferSource(p.source);
          p.source = null;
          p.buffer = null;
          continue;
        }
        pending[write++] = p;
      }
      pending.length = write;
    }
    const pending = this.allChunkPending().sort((a, b) =>
      a.chunkStart - b.chunkStart
    );
    // Arm near-window sources FIRST (cheap when horizon-limited), then kick
    // deferred bakes. Previously pump ran before starting ~67 preroll
    // sources in one sync pass → worker mix finished in ~30ms but main
    // stayed busy for seconds inside startPendingChunk → residual multi-sec.
    for (let i = 0; i < pending.length; i++) {
      const p = pending[i];
      if (
        !p.source && p.bufferReady &&
        this.shouldStartChunkSourceNow(p.chunkStart)
      ) {
        if (this.mergeTilePlayback) {
          const group = [p];
          let expect = p.chunkStart + (p.buffer?.duration ?? this.tileDuration);
          for (
            let j = i + 1;
            j < pending.length && group.length < this.mergeTileMax;
            j++
          ) {
            const q = pending[j];
            if (q.source || !q.bufferReady || !q.buffer) break;
            if (
              Math.abs(q.chunkStart - expect) > 0.001 &&
              Math.abs(q.chunkStart - p.chunkStart) > 0.001
            ) break;
            group.push(q);
            expect = q.chunkStart + q.buffer.duration;
          }
          if (group.length > 1) {
            this.startMergedPendingChunks(group);
            i += group.length - 1;
            continue;
          }
        }
        this.startPendingChunk(p);
      }
    }
    this.pumpDeferredChunkBakes();
    // Free simple-note / MixPcmCache entries whose last onset is behind the
    // playhead so memory does not climb for the whole song.
    this.releasePastSimpleNoteCaches(this.internalTime());
  }

  // forAudioOffline=false → realtime "chunk" mode (soft-clamp only; never
  //                         peak-normalize per window)
  // Both paths use simpleNote when the note has no in-interval automation
  // (pitch bend / CC are already excluded by isSimpleNote). Onset detune /
  // volume come from the per-note channelDetune / channelStateArray
  // snapshot taken at append (or offline walk) time -- same as segment.
  //
  // Simple-note optimization: cache hits are placed as BufferSources; cache
  // misses are scheduled directly into this offline context (no per-note
  // OfflineAudioContext / startRendering). Complex notes share one mix OAC
  // and are grouped by MIDI channel (see scheduleComplexNotesDirect).
  // Per-note effect send levels for tile wet mixes: instrument send x
  // channel CC91/93/94 state, with the GM2 key-based factor for drums
  // (mirrors calcReverbSendLevel / calcChorusSendLevel / delay send).
  protected chunkNoteSendLevels(n: ChunkNoteEntry): {
    sendRev: number;
    sendCho: number;
    sendDel: number;
  } {
    const state = n.channelStateArray;
    const rel = (cc: number): number => {
      const ccState = state[128 + cc] ?? 0;
      if (!n.isDrum) return ccState;
      const channel = this.channels[n.channelNumber] as
        | { keyBasedTable?: ArrayLike<number> }
        | undefined;
      const kb = channel?.keyBasedTable?.[n.noteNumber * 128 + cc] ?? -1;
      return kb < 0 ? ccState : ccState * kb / 64;
    };
    return {
      sendRev: (n.voiceParams.reverbEffectsSend ?? 0) * rel(91),
      sendCho: (n.voiceParams.chorusEffectsSend ?? 0) * rel(93),
      sendDel: rel(94),
    };
  }

  async renderChunkBuffer(
    chunk: OpenChunk,
    forAudioOffline = false,
    // Ms waiting for maxConcurrentChunkBakes (0 when unlimited / offline).
    gateWaitMs = 0,
  ): Promise<
    {
      buffer: AudioBuffer;
      revBuffer: AudioBuffer | null;
      choBuffer: AudioBuffer | null;
      delBuffer: AudioBuffer | null;
    } | null
  > {
    const notes = chunk.notes;
    if (notes.length === 0) return null;

    // Compute total duration across all notes in all channels.
    // Hard-cap buffer length so a mis-classified long note cannot allocate
    // multi-10s stereo PCM and OOM the tab (classification should already
    // exclude duration+release > maxTiledNoteDuration).
    // forAudioOffline (renderFastMode / audio mode export) must NOT clamp:
    // long notes are intentionally present and the final mix is one song-length
    // buffer; truncating here produces late-window silence (see compare-long-
    // note-bake_test).
    let totalDuration = 0;
    const notesLen = notes.length;
    for (let i = 0; i < notesLen; i++) {
      const n = notes[i];
      const releaseEnd = n.noteEvent?.soundOff
        ? 0
        : n.voiceParams.releaseVolEnv * envelopeCurve * 5;
      const end = n.offset + n.noteDuration + releaseEnd;
      if (end > totalDuration) totalDuration = end;
    }
    if (totalDuration <= 0) return null;
    if (!forAudioOffline) {
      const maxTileBufSec = this.tileDuration +
        Math.max(0, this.maxTiledNoteDuration);
      if (totalDuration > maxTileBufSec) {
        if (this.debug && this.debugDetail) {
          console.warn(
            `[midy] chunk buffer clamped ${totalDuration.toFixed(2)}s → ${
              maxTileBufSec.toFixed(2)
            }s ` +
              `(maxTiledNoteDuration=${this.maxTiledNoteDuration})`,
          );
        }
        totalDuration = maxTileBufSec;
      }
    }

    // Over-allocate then trim -- avoids a second isSimpleNote pass.
    const simpleNotes = new Array<ChunkNoteEntry>(notesLen);
    const complexNotes = new Array<ChunkNoteEntry>(notesLen);
    let simpleCount = 0;
    let complexCount = 0;
    for (let i = 0; i < notesLen; i++) {
      const n = notes[i];
      if (this.isSimpleNote(n)) simpleNotes[simpleCount++] = n;
      else complexNotes[complexCount++] = n;
    }
    simpleNotes.length = simpleCount;
    complexNotes.length = complexCount;

    // Per-tile complex automation flags (multi-label; heavy-tile logs).
    let cxBend = 0;
    let cxPan = 0;
    let cxMod = 0;
    let cxGain = 0;
    let cxOtherCc = 0;
    let cxSysEx = 0;
    let cxPc = 0;
    for (let i = 0; i < complexCount; i++) {
      const ne = complexNotes[i].noteEvent;
      if (!ne) continue;
      const f = this.inspectComplexAutomation(ne);
      if (f.pitchBend) cxBend++;
      if (f.pan) cxPan++;
      if (f.mod) cxMod++;
      if (f.gain) cxGain++;
      if (f.otherCc) cxOtherCc++;
      if (f.sysEx) cxSysEx++;
      if (f.programChange) cxPc++;
    }

    // Realtime A/B: wall time + pure-TA vs tile-level OAC path.
    // forAudioOffline (renderFastMode windows) is excluded so song-export
    // does not pollute playback stability numbers.
    const trackStats = !forAudioOffline;
    const bakeT0 = trackStats ? performance.now() : 0;
    let pureTaPath = false;
    let simpleMs = 0;
    let complexMs = 0;
    let mixMs = 0;
    let oacMs = 0;

    const sampleRate = this.audioContext.sampleRate;
    const bufferLength = Math.ceil(totalDuration * sampleRate);
    const useTA = this.useTypedArraySimpleMix;

    // Collect simple hits for TypedArray mix (or schedule into OAC if !useTA).
    // useTypedArrayChunkSimpleMiss: bake cache misses into buffers (via
    // getSimpleNoteBuffer / TypedArray note bake) and mix with TA, instead of
    // scheduleSimpleNotesDirect on a shared OAC. Pure-simple chunks then skip
    // OfflineAudioContext entirely.
    //
    // Simple/complex resolution runs OUTSIDE the offline gate so pure-TA
    // tiles from different chunks can progress in parallel. Nested OAC work
    // inside getSimpleNoteBuffer / getComplexNoteBuffer still takes its own
    // gate slot (fromOuterSlot=false).
    const simpleHits: {
      buffer: AudioBuffer;
      offset: number;
      gainL?: number;
      gainR?: number;
      gainCurve?: Float32Array;
      sendRev?: number;
      sendCho?: number;
      sendDel?: number;
    }[] = [];
    const simpleMisses = new Array<ChunkNoteEntry>(simpleCount);
    let missCount = 0;
    let simpleCacheHits = 0;
    let simpleMissesBaked = 0;
    // Per-note wall contributions (sum across notes; overlaps under Promise.all
    // so sum can exceed simpleMs wall). Used to diagnose "hits=N but simple=Xs".
    let simpleLookupMs = 0;
    let simpleAwaitInflightMs = 0;
    let simpleMissBakeMs = 0;
    const simpleCounts = this.simpleNoteCounts;
    const bakeChunkMiss = this.useTypedArrayChunkSimpleMiss;

    const tSimple0 = performance.now();
    if (simpleCount > 0) {
      // Phase 1: resolve AudioBuffer cache hits synchronously (no await).
      // Awaiting Promise.all for pure-hit tiles previously attributed the rest
      // of scheduleTimelineEvents / event-loop time to simpleMs (hits=N but
      // simple≈10s while lookup/inflight/missBake≈0). Only inflight Promises
      // and cache misses need async work below.
      // useWorkerSimpleNoteBake still offloads each long note's sample loop.
      type AsyncSimpleNote = {
        note: ChunkNoteEntry;
        key: string;
        entry: Promise<AudioBuffer> | undefined;
        lookupMs: number;
      };
      const needAsync: AsyncSimpleNote[] = [];
      for (let si = 0; si < simpleCount; si++) {
        const n = simpleNotes[si];
        const tLookup0 = performance.now();
        let handled = false;
        if (this.simpleNoteCache) {
          const bakeMix = this.simpleBakeChannelMixForNote(n);
          const key = this.makeSimpleNoteKey(n, bakeMix);
          this.bindSimpleNoteReleaseKey(key, n, bakeMix);
          const entry = this.simpleNoteBufferCache.get(key);
          if (entry instanceof AudioBuffer) {
            this.noteCacheRecordSimpleHit();
            this.releaseSimpleNoteIfExhausted(key);
            simpleLookupMs += performance.now() - tLookup0;
            const useBuf = this.maybeDeriveShorterSimple(
              entry,
              n.noteDuration,
              n.voiceParams,
              sampleRate,
              !!n.noteEvent?.soundOff,
              key,
            );
            const gains = this.chunkNoteMixParams(n, useBuf.length, sampleRate);
            simpleHits.push({
              buffer: useBuf,
              offset: n.offset,
              gainL: gains.gainL,
              gainR: gains.gainR,
              gainCurve: gains.gainCurve,
              ...this.chunkNoteSendLevels(n),
            });
            simpleCacheHits++;
            handled = true;
          } else if (entry instanceof Promise) {
            // In-flight bake — must await; defer to phase 2.
            needAsync.push({
              note: n,
              key,
              entry,
              lookupMs: performance.now() - tLookup0,
            });
            handled = true;
          } else {
            needAsync.push({
              note: n,
              key,
              entry: undefined,
              lookupMs: performance.now() - tLookup0,
            });
            handled = true;
          }
        }
        if (!handled) {
          // simpleNoteCache disabled — treat as miss / direct path.
          needAsync.push({
            note: n,
            key: "",
            entry: undefined,
            lookupMs: performance.now() - tLookup0,
          });
        }
      }

      if (needAsync.length > 0) {
        // LIVE: never await resolved Promises for miss bake — same residual
        // pathology as mix (body tens of ms, await wall seconds).
        // Prefer worker batch when preferWorkerBakeDuringLive; otherwise
        // try fully synchronous TypedArray bake when the raw sample is
        // already in rawAudioBufferCache as an AudioBuffer.
        const liveRealtime = this.isPlaying && !this.chunkPrerollActive &&
          !forAudioOffline;
        if (liveRealtime && bakeChunkMiss) {
          // LIVE:
          // - preferWorkerBakeDuringLive=true → bakeSimpleNotesBatch (worker)
          // - else: 1) sync TypedArray when raw is ready (no await)
          //         2) remaining → bakeSimpleNotesBatch
          // Avoid sequential getSimpleNoteBuffer (that serialized simpleMs).
          type LivePend = {
            note: (typeof needAsync)[0]["note"];
            key: string;
            entry: BakeNoteEntry;
            bakeMix: boolean;
            lookupMs: number;
          };
          const pending: LivePend[] = [];

          for (let ai = 0; ai < needAsync.length; ai++) {
            const item = needAsync[ai];
            const n = item.note;
            // Settled cache hit (skip in-flight Promises — awaiting them is the bug).
            if (item.key) {
              const again = this.simpleNoteBufferCache.get(item.key);
              if (again instanceof AudioBuffer) {
                this.noteCacheRecordSimpleHit();
                this.releaseSimpleNoteIfExhausted(item.key);
                {
                  const useBuf = this.maybeDeriveShorterSimple(
                    again,
                    n.noteDuration,
                    n.voiceParams,
                    sampleRate,
                    !!n.noteEvent?.soundOff,
                    item.key,
                  );
                  const gains = this.chunkNoteMixParams(
                    n,
                    useBuf.length,
                    sampleRate,
                  );
                  simpleHits.push({
                    buffer: useBuf,
                    offset: n.offset,
                    gainL: gains.gainL,
                    gainR: gains.gainR,
                    gainCurve: gains.gainCurve,
                    ...this.chunkNoteSendLevels(n),
                  });
                }
                simpleCacheHits++;
                simpleLookupMs += item.lookupMs;
                continue;
              }
            }
            const bakeMixLive = this.simpleBakeChannelMixForNote(n);
            const bakeDur = this.resolveSimpleBakeDurationSec(n, bakeMixLive);
            const entry: BakeNoteEntry = {
              channelNumber: n.channelNumber,
              audioBufferId: n.audioBufferId,
              noteNumber: n.noteNumber,
              velocity: n.velocity,
              noteDuration: bakeDur,
              noteEvent: n.noteEvent && bakeDur !== n.noteDuration
                ? {
                  ...n.noteEvent,
                  duration: bakeDur,
                  durationTicks: this.simpleNoteMaxDurTicks.get(
                    this.makeSimpleNoteKeyBase(n, bakeMixLive),
                  ) ?? n.noteEvent.durationTicks,
                }
                : n.noteEvent,
              channelDetune: n.channelDetune,
              channelStateArray: n.channelStateArray,
              programNumber: n.programNumber,
              isDrum: n.isDrum,
              voiceParams: n.voiceParams,
              voice: n.voice,
            };
            // When preferWorkerBakeDuringLive is set, skip the sync path so
            // tile misses reach bakeSimpleNotesBatch (worker). Previously
            // tryBakeSimpleNoteSync absorbed almost all live misses (raw is
            // usually preloaded), leaving workerBatch=0 despite the flag.
            if (!this.preferWorkerBakeDuringLive) {
              const tSync0 = performance.now();
              const noteBufRaw = this.tryBakeSimpleNoteSync(
                entry,
                bakeMixLive,
                item.key,
              );
              if (noteBufRaw) {
                const noteBuf = this.maybeDeriveShorterSimple(
                  noteBufRaw,
                  n.noteDuration,
                  n.voiceParams,
                  sampleRate,
                  !!n.noteEvent?.soundOff,
                  item.key,
                );
                const syncMs = performance.now() - tSync0;
                this.simpleMissPathSyncNotes++;
                this.simpleMissPathSyncMs += syncMs;
                const gains = this.chunkNoteMixParams(
                  n,
                  noteBuf.length,
                  sampleRate,
                );
                simpleHits.push({
                  buffer: noteBuf,
                  offset: n.offset,
                  gainL: gains.gainL,
                  gainR: gains.gainR,
                  gainCurve: gains.gainCurve,
                  ...this.chunkNoteSendLevels(n),
                });
                simpleMissesBaked++;
                simpleLookupMs += item.lookupMs;
                simpleMissBakeMs += syncMs;
                continue;
              }
            }
            pending.push({
              note: n,
              key: item.key,
              entry,
              bakeMix: bakeMixLive,
              lookupMs: item.lookupMs,
            });
          }

          if (pending.length > 0) {
            const tBake0 = performance.now();
            // Group by bakeChannelMix (batch API is one flag for the batch).
            for (const mixFlag of [true, false]) {
              const group = pending.filter((p) => p.bakeMix === mixFlag);
              if (group.length === 0) continue;
              let bufs: AudioBuffer[];
              try {
                bufs = await this.bakeSimpleNotesBatch(
                  group.map((p) => p.entry),
                  mixFlag,
                );
              } catch {
                bufs = [];
              }
              for (let gi = 0; gi < group.length; gi++) {
                const p = group[gi];
                simpleLookupMs += p.lookupMs;
                let noteBuf = bufs[gi] ?? null;
                if (noteBuf) {
                  // Entry was baked at max duration; derive to the note's own length.
                  noteBuf = this.maybeDeriveShorterSimple(
                    noteBuf,
                    p.note.noteDuration,
                    p.note.voiceParams,
                    sampleRate,
                    !!p.note.noteEvent?.soundOff,
                    p.key,
                  );
                  const gains = this.chunkNoteMixParams(
                    p.note,
                    noteBuf.length,
                    sampleRate,
                  );
                  simpleHits.push({
                    buffer: noteBuf,
                    offset: p.note.offset,
                    gainL: gains.gainL,
                    gainR: gains.gainR,
                    gainCurve: gains.gainCurve,
                    ...this.chunkNoteSendLevels(p.note),
                  });
                  simpleMissesBaked++;
                } else {
                  simpleMisses[missCount++] = p.note;
                }
              }
            }
            simpleMissBakeMs += performance.now() - tBake0;
          }
          simpleMisses.length = missCount;
        } else {
          const simpleResults = await Promise.all(
            needAsync.map(async (item) => {
              const n = item.note;
              let awaitInflight = 0;
              let cached: AudioBuffer | null = null;
              // Re-check cache: another tile may have finished the bake since
              // phase 1, or we already hold an in-flight Promise.
              if (item.entry) {
                const tInf0 = performance.now();
                try {
                  cached = await item.entry;
                  this.noteCacheRecordSimpleHit();
                  if (item.key) this.releaseSimpleNoteIfExhausted(item.key);
                } catch {
                  cached = null;
                }
                awaitInflight = performance.now() - tInf0;
              } else if (this.simpleNoteCache && item.key) {
                const again = this.simpleNoteBufferCache.get(item.key);
                if (again instanceof AudioBuffer) {
                  this.noteCacheRecordSimpleHit();
                  this.releaseSimpleNoteIfExhausted(item.key);
                  cached = again;
                } else if (again instanceof Promise) {
                  const tInf0 = performance.now();
                  try {
                    cached = await again;
                    this.noteCacheRecordSimpleHit();
                    this.releaseSimpleNoteIfExhausted(item.key);
                  } catch {
                    cached = null;
                  }
                  awaitInflight = performance.now() - tInf0;
                }
              }
              const lookupMs = item.lookupMs + awaitInflight;
              if (cached) {
                const gains = this.chunkNoteMixParams(
                  n,
                  cached.length,
                  sampleRate,
                );
                return {
                  kind: "hit" as const,
                  buffer: cached,
                  offset: n.offset,
                  gainL: gains.gainL,
                  gainR: gains.gainR,
                  gainCurve: gains.gainCurve,
                  baked: false,
                  ...this.chunkNoteSendLevels(n),
                  lookupMs,
                  awaitInflightMs: awaitInflight,
                  missBakeMs: 0,
                };
              }
              if (bakeChunkMiss) {
                const tBake0 = performance.now();
                const bakeMix = this.simpleBakeChannelMixForNote(n);
                const noteBuf = await this.getSimpleNoteBuffer(
                  {
                    channelNumber: n.channelNumber,
                    audioBufferId: n.audioBufferId,
                    noteNumber: n.noteNumber,
                    velocity: n.velocity,
                    noteDuration: n.noteDuration,
                    noteEvent: n.noteEvent,
                    channelDetune: n.channelDetune,
                    channelStateArray: n.channelStateArray,
                    programNumber: n.programNumber,
                    isDrum: n.isDrum,
                    voiceParams: n.voiceParams,
                    voice: n.voice,
                  },
                  bakeMix,
                  false, // not holding an outer gate slot
                );
                const missBakeMs = performance.now() - tBake0;
                // Non-live / preroll path: per-note getSimpleNoteBuffer (may
                // itself use worker for the sample loop). Count as serial at
                // the tile orchestration layer (Promise.all of individuals).
                this.simpleMissPathSerialNotes++;
                this.simpleMissPathSerialMs += missBakeMs;
                const gainsMiss = this.chunkNoteMixParams(
                  n,
                  noteBuf.length,
                  sampleRate,
                );
                return {
                  kind: "hit" as const,
                  buffer: noteBuf,
                  offset: n.offset,
                  gainL: gainsMiss.gainL,
                  gainR: gainsMiss.gainR,
                  gainCurve: gainsMiss.gainCurve,
                  baked: true,
                  ...this.chunkNoteSendLevels(n),
                  lookupMs,
                  awaitInflightMs: awaitInflight,
                  missBakeMs,
                };
              }
              if (!forAudioOffline) {
                return {
                  kind: "miss" as const,
                  note: n,
                  lookupMs,
                  awaitInflightMs: awaitInflight,
                  missBakeMs: 0,
                };
              }
              const key = item.key ||
                this.makeSimpleNoteKey(n, this.simpleBakeChannelMixForNote(n));
              const count = simpleCounts.get(key) ?? 0;
              if (count > 1) {
                const tBake0 = performance.now();
                const noteBuf = await this.getSimpleNoteBuffer(
                  {
                    channelNumber: n.channelNumber,
                    audioBufferId: n.audioBufferId,
                    noteNumber: n.noteNumber,
                    velocity: n.velocity,
                    noteDuration: n.noteDuration,
                    noteEvent: n.noteEvent,
                    channelDetune: n.channelDetune,
                    channelStateArray: n.channelStateArray,
                    programNumber: n.programNumber,
                    isDrum: n.isDrum,
                    voiceParams: n.voiceParams,
                    voice: n.voice,
                  },
                  this.simpleBakeChannelMixForNote(n),
                  false,
                );
                const missBakeMs = performance.now() - tBake0;
                this.simpleMissPathSerialNotes++;
                this.simpleMissPathSerialMs += missBakeMs;
                const gainsBake = this.chunkNoteMixParams(
                  n,
                  noteBuf.length,
                  sampleRate,
                );
                return {
                  kind: "hit" as const,
                  buffer: noteBuf,
                  offset: n.offset,
                  gainL: gainsBake.gainL,
                  gainR: gainsBake.gainR,
                  gainCurve: gainsBake.gainCurve,
                  baked: true,
                  ...this.chunkNoteSendLevels(n),
                  lookupMs,
                  awaitInflightMs: awaitInflight,
                  missBakeMs,
                };
              }
              return {
                kind: "miss" as const,
                note: n,
                lookupMs,
                awaitInflightMs: awaitInflight,
                missBakeMs: 0,
              };
            }),
          );
          for (let i = 0; i < simpleResults.length; i++) {
            const r = simpleResults[i];
            simpleLookupMs += r.lookupMs;
            simpleAwaitInflightMs += r.awaitInflightMs;
            simpleMissBakeMs += r.missBakeMs;
            if (r.kind === "hit") {
              const rr = r as {
                buffer: AudioBuffer;
                offset: number;
                gainL?: number;
                gainR?: number;
                gainCurve?: Float32Array;
                baked?: boolean;
                sendRev?: number;
                sendCho?: number;
                sendDel?: number;
              };
              simpleHits.push({
                buffer: rr.buffer,
                offset: rr.offset,
                gainL: rr.gainL,
                gainR: rr.gainR,
                gainCurve: rr.gainCurve,
                sendRev: rr.sendRev,
                sendCho: rr.sendCho,
                sendDel: rr.sendDel,
              });
              if (rr.baked) simpleMissesBaked++;
              else simpleCacheHits++;
            } else {
              simpleMisses[missCount++] = r.note;
            }
          }
          simpleMisses.length = missCount;
        } // end else (non-live Promise.all path)
      }
    }
    simpleMs = performance.now() - tSimple0;

    // Complex: optional per-note bake → TypedArray mix (segment-style).
    // fromOuterSlot=false so each complex OAC bake contends for the gate
    // independently (maxConcurrentOfflineRenders still limits peak OACs).
    const bakeChunkComplex = this.useTypedArrayChunkComplexBake;
    const complexBufs: {
      buffer: AudioBuffer;
      offset: number;
      gainL?: number;
      gainR?: number;
      gainCurve?: Float32Array;
      sendRev?: number;
      sendCho?: number;
      sendDel?: number;
    }[] = [];
    const tComplex0 = performance.now();
    if (bakeChunkComplex && complexCount > 0) {
      const complexResults = await Promise.all(
        complexNotes.map(async (n) => {
          const entry: BakeNoteEntry = {
            channelNumber: n.channelNumber,
            noteNumber: n.noteNumber,
            velocity: n.velocity,
            voiceParams: n.voiceParams,
            noteDuration: n.noteDuration,
            noteEvent: n.noteEvent,
            channelDetune: n.channelDetune,
            channelStateArray: n.channelStateArray,
            programNumber: n.programNumber,
            isDrum: n.isDrum,
            audioBufferId: n.audioBufferId,
            voice: n.voice,
          };
          let buf = await this.lookupComplexNoteBuffer(entry, true);
          if (!buf) {
            buf = await this.getComplexNoteBuffer(entry, true, false);
          }
          return {
            buffer: buf,
            offset: n.offset,
            ...this.chunkNoteSendLevels(n),
          };
        }),
      );
      for (let i = 0; i < complexResults.length; i++) {
        complexBufs.push(complexResults[i]);
      }
    }
    complexMs = performance.now() - tComplex0;

    // With bakeChunkMiss, simple misses are already in simpleHits → missCount
    // stays 0. With bakeChunkComplex, complex notes are in complexBufs.
    // OAC only when mix is legacy, residual simple misses, or legacy complex.
    // Residual simple misses are the dominant pureTA killer: one miss forces
    // the whole tile through OfflineAudioContext + gate.
    const needsOAC = !useTA || missCount > 0 ||
      (complexCount > 0 && !bakeChunkComplex);
    if (needsOAC) {
      if (missCount > 0) this.chunkOacFromMiss++;
      if (complexCount > 0 && !bakeChunkComplex) {
        this.chunkOacFromComplexLegacy++;
      }
      if (!useTA) this.chunkOacFromNoTa++;
    }

    // Pure TypedArray path: no Offline gate — multiple tiles can bake in
    // parallel. Worker pool (useWorkerTypedArrayMix) handles the mix.
    if (useTA && !needsOAC) {
      pureTaPath = true;
      const allEntries = simpleHits.length > 0 && complexBufs.length > 0
        ? simpleHits.concat(complexBufs)
        : simpleHits.length > 0
        ? simpleHits
        : complexBufs;
      const tMix0 = performance.now();
      const mixDetail: MixTileDetail = {
        prepareMs: 0,
        awaitMs: 0,
        queueMs: 0,
        postMs: 0,
        workerMs: 0,
        residualMs: 0,
        copyBackMs: 0,
        mainMs: 0,
        usedWorker: false,
      };

      // --- Multi-note tile mix cache (pure simple tiles only) ---
      // When complexCount===0 and every simpleHit has a stable note key,
      // try to reuse a previously mixed buffer for the same composition.
      // Gain-curve notes are keyable via their curve fingerprint (item 5);
      // the cached mix is relative to the earliest onset, so the same
      // pattern at a different offset inside the tile still hits (loop
      // reuse even when the loop period is not a multiple of tileDuration).
      let tileMixHit = false;
      let tileMixKey: string | null = null;
      let tileMixShiftSamples = 0;
      let tileMixRelSamples = 0;
      let buffer: AudioBuffer | undefined;
      let revBuffer: AudioBuffer | null = null;
      let choBuffer: AudioBuffer | null = null;
      let delBuffer: AudioBuffer | null = null;
      if (
        this.tileMixCacheEnabled &&
        complexCount === 0 &&
        simpleHits.length === simpleCount &&
        simpleCount > 0 &&
        !forAudioOffline
      ) {
        const tileInputs: TileMixEntryInput[] = new Array(simpleCount);
        let canKey = true;
        for (let i = 0; i < simpleCount; i++) {
          const n = simpleNotes[i];
          const h = simpleHits[i];
          if (!h) {
            canKey = false;
            break;
          }
          const bakeMix = this.simpleBakeChannelMixForNote(n);
          const noteKey = this.makeSimpleNoteKey(n, bakeMix);
          tileInputs[i] = {
            noteKey,
            offset: h.offset,
            gainL: h.gainL ?? 1,
            gainR: h.gainR ?? 1,
            sendRev: h.sendRev ?? 0,
            sendCho: h.sendCho ?? 0,
            sendDel: h.sendDel ?? 0,
            gainCurve: !!h.gainCurve,
            gainCurveKey: h.gainCurve
              ? this.makeGainCurveKey(n, h.buffer.length) ?? undefined
              : undefined,
          };
        }
        if (canKey) {
          const keyResult = this.tileMixCache.makeKey(
            tileInputs,
            bufferLength,
            sampleRate,
          );
          if (keyResult) {
            tileMixKey = keyResult.key;
            tileMixShiftSamples = keyResult.shiftSamples;
            tileMixRelSamples = keyResult.relSamples;
            const cached = this.tileMixCache.get(tileMixKey);
            if (cached && cached.dry.length === tileMixRelSamples) {
              // Place the stored relative mixes at this tile's shift.
              // Fresh buffers: a hit never shares storage with the cache.
              const place = (src: AudioBuffer): AudioBuffer => {
                const placed = this.createEmptyBuffer(
                  2,
                  bufferLength,
                  sampleRate,
                );
                const chCount = Math.min(2, src.numberOfChannels);
                for (let ch = 0; ch < chCount; ch++) {
                  placed.getChannelData(ch).set(
                    src.getChannelData(ch),
                    tileMixShiftSamples,
                  );
                }
                return placed;
              };
              buffer = place(cached.dry);
              revBuffer = cached.rev ? place(cached.rev) : null;
              choBuffer = cached.cho ? place(cached.cho) : null;
              delBuffer = cached.del ? place(cached.del) : null;
              tileMixHit = true;
              mixMs = performance.now() - tMix0;
              mixDetail.mainMs = mixMs;
              mixDetail.usedWorker = false;
              mixDetail.entryCount = simpleCount;
              mixDetail.destSamples = bufferLength;
            }
          }
        }
      }

      if (!tileMixHit) {
        // LIVE default: synchronous mix on main (avoids worker await residual
        // ~130ms/tile). preferWorkerMixDuringLive=true opts into async+worker
        // during live to minimise main-thread occupancy (games etc.).
        // Dry-simple gainL/gainR still apply via mixSimpleBuffersTypedArray.
        const liveRealtime = this.isPlaying && !this.chunkPrerollActive &&
          !forAudioOffline;
        // Prefer worker only for denser live tiles. Small tiles: sync main mix
        // is cheaper than postMessage + await residual (often > add cost).
        const liveMinEntries = this.workerMixMinEntriesLive > 0
          ? this.workerMixMinEntriesLive
          : this.workerMixMinEntries;
        const liveMixOnMain = liveRealtime && (
          !this.preferWorkerMixDuringLive ||
          allEntries.length < liveMinEntries
        );
        if (!liveRealtime) {
          this.liveMixSkipNotRealtime++;
        } else if (liveMixOnMain) {
          this.liveMixOnMainCount++;
        } else {
          this.liveMixWorkerCount++;
        }
        if (
          this.debug && this.debugDetail &&
          (this.liveMixOnMainCount + this.liveMixWorkerCount +
              this.liveMixSkipNotRealtime) <= 12
        ) {
          console.warn(
            `[midy] live-mix-decision | onMain=${liveMixOnMain} ` +
              `liveRealtime=${liveRealtime} ` +
              `entries=${allEntries.length} ` +
              `liveMinEntries=${liveMinEntries} ` +
              `workerMixMinEntriesLive=${this.workerMixMinEntriesLive} ` +
              `workerMixMinEntries=${this.workerMixMinEntries} ` +
              `preferWorker=${this.preferWorkerMixDuringLive} ` +
              `isPlaying=${this.isPlaying} preroll=${this.chunkPrerollActive} ` +
              `offline=${forAudioOffline} ` +
              `chunkStart=${chunk.chunkStart.toFixed(2)}s`,
          );
        }
        if (liveMixOnMain) {
          buffer = this.mixEntriesToBufferSync(
            allEntries,
            2,
            bufferLength,
            sampleRate,
            1,
            mixDetail,
          );
          mixMs = performance.now() - tMix0;
          if (mixMs >= 200 && this.debug && this.debugDetail) {
            console.warn(
              `[midy] mix-sync | wall=${mixMs.toFixed(0)}ms ` +
                `main=${mixDetail.mainMs.toFixed(0)}ms ` +
                `chunkStart=${chunk.chunkStart.toFixed(2)}s ` +
                `entries=${allEntries.length}`,
            );
          }
        } else {
          const lagProbe = this.beginAwaitLagProbe();
          buffer = await this.mixEntriesToBuffer(
            allEntries,
            2,
            bufferLength,
            sampleRate,
            1,
            mixDetail,
          );
          const awaitLagMs = lagProbe.sample();
          const mixWorkMs = mixDetail.usedWorker
            ? (mixDetail.prepareMs + mixDetail.workerMs + mixDetail.copyBackMs +
              mixDetail.postMs + mixDetail.queueMs)
            : mixDetail.mainMs;
          mixMs = performance.now() - tMix0;
          if (mixMs >= 200 && mixMs > mixWorkMs + 50) {
            if (this.debug && this.debugDetail) {
              console.warn(
                `[midy] mix-await-lag | wall=${mixMs.toFixed(0)}ms ` +
                  `work=${mixWorkMs.toFixed(0)}ms ` +
                  `setTimeout0=${awaitLagMs.toFixed(0)}ms ` +
                  `usedWorker=${mixDetail.usedWorker} ` +
                  `main=${mixDetail.mainMs.toFixed(0)} ` +
                  `residual=${mixDetail.residualMs.toFixed(0)} ` +
                  `parts=${mixDetail.parts ?? 1} shared=${!!mixDetail
                    .shared} ` +
                  `chunkStart=${chunk.chunkStart.toFixed(2)}s ` +
                  `entries=${allEntries.length} ` +
                  `chunkBake=${this.chunkBakeActive}`,
              );
            }
          }
        }
        // diag: mix overhead breakdown (worker path)
        if (!forAudioOffline && mixDetail.usedWorker) {
          const addMs = mixDetail.workerMs;
          const overheadMs = Math.max(0, mixMs - addMs);
          this.chunkMixOverheadSumMs += overheadMs;
          if (overheadMs > this.chunkMixOverheadMaxMs) {
            this.chunkMixOverheadMaxMs = overheadMs;
          }
          const ratio = mixMs > 0 ? overheadMs / mixMs : 0;
          if (overheadMs >= 50 || ratio >= 0.6) {
            this.chunkMixHighOverheadTiles++;
            if (this.debug && this.debugDetail) {
              console.warn(
                `[midy] mix-overhead | chunkStart=${
                  chunk.chunkStart.toFixed(2)
                }s ` +
                  `mixMs=${mixMs.toFixed(1)} ` +
                  `overhead=${overheadMs.toFixed(1)} ` +
                  `ratio=${(ratio * 100).toFixed(0)}% ` +
                  `prepare=${mixDetail.prepareMs.toFixed(1)} ` +
                  `await=${mixDetail.awaitMs.toFixed(1)} ` +
                  `queue=${mixDetail.queueMs.toFixed(1)} ` +
                  `post=${mixDetail.postMs.toFixed(1)} ` +
                  `worker=${mixDetail.workerMs.toFixed(1)} ` +
                  `residual=${mixDetail.residualMs.toFixed(1)} ` +
                  `copyBack=${mixDetail.copyBackMs.toFixed(1)} ` +
                  `parts=${mixDetail.parts ?? 1} ` +
                  `timeSplit=${!!mixDetail.timeSplit} ` +
                  `shared=${!!mixDetail.shared} ` +
                  `combine=${(mixDetail.combineMs ?? 0).toFixed(1)} ` +
                  `afterAwait=${(mixDetail.afterAwaitMs ?? 0).toFixed(1)} ` +
                  `entries=${mixDetail.entryCount ?? allEntries.length} ` +
                  `srcSum=${mixDetail.srcSamplesSum ?? 0} ` +
                  `transferable=${mixDetail.transferable} ` +
                  `chunkBake=${this.chunkBakeActive} ` +
                  `mixAwaiting=${this.mixAwaitingCount}`,
              );
            }
          }
        }
        // Wet mixes: same entries scaled by each note's own send level,
        // so reverb/chorus/delay inputs match per-note sends exactly
        // (the tile-averaged send mixed channels and drum keys).
        {
          const wetEntries = (
            pick: (e: (typeof allEntries)[number]) => number,
          ) =>
            allEntries
              .filter((e) => pick(e) > 0.001)
              .map((e) => {
                const send = pick(e);
                let gainCurve: Float32Array | undefined;
                if (e.gainCurve) {
                  gainCurve = new Float32Array(e.gainCurve.length);
                  for (let i = 0; i < e.gainCurve.length; i++) {
                    gainCurve[i] = e.gainCurve[i] * send;
                  }
                }
                return {
                  buffer: e.buffer,
                  offset: e.offset,
                  gainL: (e.gainL ?? 1) * send,
                  gainR: (e.gainR ?? 1) * send,
                  gainCurve,
                };
              });
          const mixWet = async (
            pick: (e: (typeof allEntries)[number]) => number,
          ): Promise<AudioBuffer | null> => {
            const entries = wetEntries(pick);
            if (entries.length === 0) return null;
            return liveMixOnMain
              ? this.mixEntriesToBufferSync(
                entries,
                2,
                bufferLength,
                sampleRate,
                1,
              )
              : await this.mixEntriesToBuffer(
                entries,
                2,
                bufferLength,
                sampleRate,
                1,
              );
          };
          revBuffer = await mixWet((e) => e.sendRev ?? 0);
          choBuffer = await mixWet((e) => e.sendCho ?? 0);
          delBuffer = await mixWet((e) => e.sendDel ?? 0);
          mixMs = performance.now() - tMix0;
        }
        // Clamp then store so subsequent hits see a stable, already-clamped buffer.
        if (!forAudioOffline && buffer) {
          this.softClampBuffer(buffer);
        }
        if (tileMixKey && buffer && tileMixRelSamples > 0) {
          // Store only the relative mixes (from the earliest onset); the
          // leading silence is not stored, and the stored copies never
          // alias the live tile buffers.
          const relOf = (src: AudioBuffer): AudioBuffer => {
            const rel = this.createEmptyBuffer(
              2,
              tileMixRelSamples,
              sampleRate,
            );
            const chCount = Math.min(2, src.numberOfChannels);
            for (let ch = 0; ch < chCount; ch++) {
              rel.getChannelData(ch).set(
                src.getChannelData(ch).subarray(
                  tileMixShiftSamples,
                  tileMixShiftSamples + tileMixRelSamples,
                ),
              );
            }
            return rel;
          };
          this.tileMixCache.set(tileMixKey, {
            dry: relOf(buffer),
            rev: revBuffer ? relOf(revBuffer) : undefined,
            cho: choBuffer ? relOf(choBuffer) : undefined,
            del: delBuffer ? relOf(delBuffer) : undefined,
          });
        }
      } // end if (!tileMixHit)

      if (!buffer) {
        // Should not happen; defensive.
        return null;
      }
      // Hit path: buffer is a fresh copy of the already soft-clamped
      // stored mix, placed at this tile's shift.
      if (trackStats) {
        let topNoteDuration = 0;
        let topReleaseTail = 0;
        for (let i = 0; i < notesLen; i++) {
          const n = notes[i];
          const rel = n.noteEvent?.soundOff
            ? 0
            : n.voiceParams.releaseVolEnv * envelopeCurve * 5;
          if (n.noteDuration > topNoteDuration) {
            topNoteDuration = n.noteDuration;
          }
          if (rel > topReleaseTail) topReleaseTail = rel;
        }
        const workMs = performance.now() - bakeT0;
        this.recordChunkBake(workMs, pureTaPath, {
          simpleMs,
          complexMs,
          mixMs,
          oacMs: 0,
          gateWaitMs,
          noteCount: notesLen,
          complexCount,
          sumNoteDuration: chunk.sumNoteDuration,
          cost: chunk.cost,
          chunkStart: chunk.chunkStart,
          bufferDuration: bufferLength / sampleRate,
          simpleHits: simpleCacheHits,
          simpleMissesBaked,
          // Use missCount, not simpleMisses.length: the array is pre-sized to
          // simpleCount and length is only truncated when needAsync ran.
          simpleMissesDirect: missCount,
          topNoteDuration,
          topReleaseTail,
          cxBend,
          cxPan,
          cxMod,
          cxGain,
          cxOtherCc,
          cxSysEx,
          cxPc,
          simpleLookupMs,
          simpleAwaitInflightMs,
          simpleMissBakeMs,
          mixPrepareMs: mixDetail.prepareMs,
          mixAwaitMs: mixDetail.awaitMs,
          mixQueueMs: mixDetail.queueMs,
          mixPostMs: mixDetail.postMs,
          mixWorkerMs: mixDetail.workerMs,
          mixResidualMs: mixDetail.residualMs,
          mixCopyBackMs: mixDetail.copyBackMs,
          mixMainMs: mixDetail.mainMs,
          mixUsedWorker: mixDetail.usedWorker,
          mixEntryCount: mixDetail.entryCount,
          mixDestSamples: mixDetail.destSamples,
          mixSrcSamplesSum: mixDetail.srcSamplesSum,
          mixTransferable: mixDetail.transferable,
          mixAfterAwaitMs: mixDetail.afterAwaitMs,
          mixChunkBakeActive: mixDetail.chunkBakeActive,
          mixOfflineRenderActive: mixDetail.offlineRenderActive,
          mixDeferredBakes: mixDetail.deferredBakes,
          mixCombineMs: mixDetail.combineMs,
          mixParts: mixDetail.parts,
          mixTimeSplit: mixDetail.timeSplit,
          mixShared: mixDetail.shared,
        });
        // [diag B] tile-bake-detail (sampled + always when heavy/complex/mix-heavy)
        const mixAddMs = mixDetail.usedWorker
          ? mixDetail.workerMs
          : mixDetail.mainMs;
        this.maybeLogTileBakeDetail({
          chunkStart: chunk.chunkStart,
          notes: notesLen,
          simple: simpleCount,
          complex: complexCount,
          missBakes: simpleMissesBaked,
          missDirect: missCount,
          bufSec: bufferLength / sampleRate,
          simpleMs,
          complexMs,
          mixMs,
          gateWaitMs,
          workMs,
          usedWorker: mixDetail.usedWorker === true,
          pureTa: pureTaPath,
          cost: chunk.cost,
          mixAddMs,
          mixEntryCount: mixDetail.entryCount ?? allEntries.length,
          mixSrcSamplesSum: mixDetail.srcSamplesSum,
        });
      }
      return { buffer, revBuffer, choBuffer, delBuffer };
    }

    // OAC path (legacy full mix, or hybrid: complex/misses via OAC + TA hits).
    // Gate serialises large OfflineAudioContext allocations (iOS memory).
    const tOac0 = performance.now();
    const result = await this.runWithOfflineRenderGate(async () => {
      const offlineContext = new OfflineAudioContext(
        2,
        bufferLength,
        sampleRate,
      );

      if (!useTA) {
        // Legacy: schedule all simple hits as BufferSources
        for (let i = 0; i < simpleHits.length; i++) {
          const h = simpleHits[i];
          const src = new AudioBufferSourceNode(offlineContext, {
            buffer: h.buffer,
          });
          src.connect(offlineContext.destination);
          src.start(h.offset);
        }
        // Complex buffers already baked (bakeChunkComplex) → BufferSource
        for (let i = 0; i < complexBufs.length; i++) {
          const h = complexBufs[i];
          const src = new AudioBufferSourceNode(offlineContext, {
            buffer: h.buffer,
          });
          src.connect(offlineContext.destination);
          src.start(h.offset);
        }
      }

      // Residual simple misses → shared offline schedule
      if (missCount > 0) {
        const activeCh = new Set<number>();
        for (let i = 0; i < simpleMisses.length; i++) {
          activeCh.add(simpleMisses[i].channelNumber);
        }
        const offlinePlayer = this.createOfflineRenderPlayer(
          offlineContext,
          Array.from(activeCh),
          true,
        );
        await this.scheduleSimpleNotesDirect(
          offlineContext,
          offlinePlayer,
          simpleMisses,
          true,
        );
      }

      // Skipped when bakeChunkComplex already filled complexBufs for TA mix.
      if (!bakeChunkComplex && complexCount > 0) {
        const directComplexNotes: (BakeNoteEntry & { offset: number })[] = [];
        for (let i = 0; i < complexCount; i++) {
          const n = complexNotes[i];
          const entry: BakeNoteEntry = {
            channelNumber: n.channelNumber,
            noteNumber: n.noteNumber,
            velocity: n.velocity,
            voiceParams: n.voiceParams,
            noteDuration: n.noteDuration,
            noteEvent: n.noteEvent,
            channelDetune: n.channelDetune,
            channelStateArray: n.channelStateArray,
            programNumber: n.programNumber,
            isDrum: n.isDrum,
            audioBufferId: n.audioBufferId,
            voice: n.voice,
          };
          const buf = await this.lookupComplexNoteBuffer(entry, true);
          if (!buf) {
            directComplexNotes.push({ ...entry, offset: n.offset });
            continue;
          }
          const src = new AudioBufferSourceNode(offlineContext, {
            buffer: buf,
          });
          src.connect(offlineContext.destination);
          src.start(n.offset);
        }
        if (directComplexNotes.length > 0) {
          await this.scheduleComplexNotesDirect(
            offlineContext,
            directComplexNotes,
            true,
          );
        }
      }

      const rendered = await offlineContext.startRendering();

      const buffer = this.detachAudioBuffer(rendered);

      // Hybrid: add pre-baked simple/complex buffers on top of OAC result
      if (useTA) {
        if (simpleHits.length > 0) {
          this.mixSimpleBuffersTypedArray(buffer, simpleHits, sampleRate, 1);
        }
        if (complexBufs.length > 0) {
          this.mixSimpleBuffersTypedArray(buffer, complexBufs, sampleRate, 1);
        }
      }

      // Realtime chunk: never peak-normalize per window (dense chunks would
      // get quieter than sparse ones). Soft-clamp only samples outside
      // [-1, 1] so relative level stays stable across chunk boundaries.
      if (!forAudioOffline) {
        this.softClampBuffer(buffer);
      }

      return buffer;
    });
    oacMs = performance.now() - tOac0;
    // OAC-rendered tiles keep the averaged-send fallback at start time
    // (wet buffers are produced by the TA path above).

    if (trackStats) {
      let topNoteDuration = 0;
      let topReleaseTail = 0;
      for (let i = 0; i < notesLen; i++) {
        const n = notes[i];
        const rel = n.noteEvent?.soundOff
          ? 0
          : n.voiceParams.releaseVolEnv * envelopeCurve * 5;
        if (n.noteDuration > topNoteDuration) topNoteDuration = n.noteDuration;
        if (rel > topReleaseTail) topReleaseTail = rel;
      }
      const workMs = performance.now() - bakeT0;
      this.recordChunkBake(workMs, pureTaPath, {
        simpleMs,
        complexMs,
        mixMs,
        oacMs,
        gateWaitMs,
        noteCount: notesLen,
        complexCount,
        sumNoteDuration: chunk.sumNoteDuration,
        cost: chunk.cost,
        chunkStart: chunk.chunkStart,
        bufferDuration: bufferLength / sampleRate,
        simpleHits: simpleCacheHits,
        simpleMissesBaked,
        simpleMissesDirect: missCount,
        topNoteDuration,
        topReleaseTail,
        cxBend,
        cxPan,
        cxMod,
        cxGain,
        cxOtherCc,
        cxSysEx,
        cxPc,
        simpleLookupMs,
        simpleAwaitInflightMs,
        simpleMissBakeMs,
      });
      // [diag B] tile-bake-detail (OAC path)
      this.maybeLogTileBakeDetail({
        chunkStart: chunk.chunkStart,
        notes: notesLen,
        simple: simpleCount,
        complex: complexCount,
        missBakes: simpleMissesBaked,
        missDirect: missCount,
        bufSec: bufferLength / sampleRate,
        simpleMs,
        complexMs,
        mixMs,
        gateWaitMs,
        workMs,
        usedWorker: false,
        pureTa: pureTaPath,
        cost: chunk.cost,
        oacMs,
      });
    }
    return result
      ? { buffer: result, revBuffer: null, choBuffer: null, delBuffer: null }
      : null;
  }

  async render(): Promise<AudioBuffer | undefined> {
    if (this.isRendering) {
      if (this.debug) {
        console.warn("[midy] render() skipped: already rendering");
      }
      return this.renderedAudioBuffer ?? undefined;
    }
    if (this.timeline.length === 0) return;
    if (this.voiceCounter.size === 0) this.cacheVoiceIds();
    this.isRendering = true;
    this.renderedAudioBuffer = null;
    this.dispatchEvent(new Event("rendering"));

    try {
      let buffer: AudioBuffer | undefined;
      switch (this.cacheMode) {
        case "none":
        case "note":
        case "segment":
        case "chunk":
        case "worklet":
          // Live: full worklet. Offline OAC: main-thread residual (AudioWorklet
          // on OfflineAudioContext hangs in headless Chromium startRendering).
          buffer = await this.renderWholeSongLive(this.cacheMode);
          break;
        case "audio": {
          // Prefer full-song chunk parity; fall back to windowed mix if the
          // OfflineAudioContext path returns nothing (some environments).
          buffer = await this.renderWholeSongLive("chunk");
          if (!buffer) {
            if (this.debug) {
              console.warn(
                "[midy] renderWholeSongLive(chunk) returned empty; trying renderFastMode",
              );
            }
            buffer = await this.renderFastMode();
          }
          if (buffer) this.peakNormalizeBuffer(buffer);
          break;
        }
        default: {
          const _exhaustive: never = this.cacheMode;
          throw new Error(`render: unknown cacheMode ${_exhaustive}`);
        }
      }

      this.renderedAudioBuffer = buffer ?? null;
      if (
        this.cacheMode === "audio" &&
        this.renderedAudioBuffer &&
        this.totalTime > 0
      ) {
        const bufSec = this.renderedAudioBuffer.duration;
        const expectSec = this.internalEndTime();
        if (bufSec + 0.05 < expectSec * 0.9) {
          console.warn(
            `[midy] audio bake shorter than song: buffer=${
              bufSec.toFixed(2)
            }s ` +
              `expect=${expectSec.toFixed(2)}s — check render path`,
          );
        } else if (this.debug) {
          console.log(
            `[midy] audio bake ok: buffer=${bufSec.toFixed(2)}s ` +
              `expect=${
                expectSec.toFixed(2)
              }s frames=${this.renderedAudioBuffer.length}`,
          );
        }
        // Playback only needs renderedAudioBuffer.
        this.releaseAudioModeBakeCaches();
      }
      this.dispatchEvent(new Event("rendered"));
      return this.renderedAudioBuffer ?? undefined;
    } finally {
      this.isRendering = false;
    }
  }

  // Optional windowed offline mix (not the default for cacheMode "audio").
  // Default audio path is renderWholeSongLive("chunk") for completeness and
  // parity. Call this explicitly only when a speed-oriented export is preferred.
  async renderFastMode(): Promise<AudioBuffer | undefined> {
    const settings = (this.constructor as typeof Player).channelSettings;
    const numChannels = this.numChannels;
    const renderChannels = new Array<TChannel>(numChannels);
    for (let ch = 0; ch < numChannels; ch++) {
      const channel = this.createChannelInstance(ch, settings);
      channel.player = this;
      renderChannels[ch] = channel;
    }
    renderChannels[9].isDrum = true;

    const timeline = this.timeline;
    const inverseTempo = 1 / this.tempo;
    const notes: ChunkNoteEntry[] = [];

    for (let i = 0; i < timeline.length; i++) {
      const event = timeline[i];
      // Same time base as realtime chunk/segment (no startDelay). Pass the
      // real event time so any time-dependent controller/pitchBend handling
      // matches playback; state snapshots for each noteOn then reflect the
      // correct cumulative pitch bend.
      const offset = event.startTime * inverseTempo;
      this.processTimelineEvent(event, offset, {
        channels: renderChannels,
        onNoteOn: (renderChannel: TChannel, event: TimelineEvent) => {
          const noteEvent = this.noteOnEvents[i];
          const noteDuration = noteEvent?.duration ??
            this.noteOnDurations[i] ?? 0;
          if (noteDuration <= 0) return;
          const { noteNumber, velocity } = event;
          const layers = this.resolveVoices(
            renderChannel,
            noteNumber!,
            velocity!,
          );
          if (layers.length === 0) return;
          const ctrl = this.getControllerState(
            renderChannel,
            noteNumber!,
            velocity!,
            0,
          );
          for (const layer of layers) {
            const voiceParams = getVoiceParams(layer.voice, ctrl);
            if (!voiceParams) continue;
            const instrument = layer.voice.generators.get("instrument") ?? 0;
            const sampleID = layer.voice.generators.get("sampleID") ?? 0;
            const audioBufferId = layer.soundFontIndex * (2 ** 31) +
              instrument * (2 ** 24) + (sampleID << 8);
            notes.push({
              channelNumber: renderChannel.channelNumber,
              offset,
              noteNumber: noteNumber!,
              velocity: velocity!,
              voiceParams,
              noteDuration,
              noteEvent,
              audioBufferId,
              voice: layer.voice,
              channelDetune: renderChannel.detune,
              channelStateArray: renderChannel.state.array.slice(),
              programNumber: renderChannel.programNumber,
              isDrum: renderChannel.isDrum,
              timelineIndex: i,
            });
          }
        },
      });
    }

    if (notes.length === 0) {
      return undefined;
    }

    // Window length in seconds (audioWindowDuration). Keep small enough that
    // concurrent notes in one offlineAudioContext stay manageable; large
    // enough to limit the number of startRendering() calls.
    const windowSec = this.audioWindowDuration;
    let maxEnd = 0;
    for (let i = 0; i < notes.length; i++) {
      const n = notes[i];
      const releaseEnd = n.noteEvent?.soundOff
        ? 0
        : (n.voiceParams.releaseVolEnv ?? 0) * envelopeCurve * 5;
      const end = n.offset + n.noteDuration + releaseEnd;
      if (end > maxEnd) maxEnd = end;
    }

    const sampleRate = this.audioContext.sampleRate;
    const totalFrames = Math.ceil(maxEnd * sampleRate);
    const mixed = new AudioBuffer({
      numberOfChannels: 2,
      length: totalFrames,
      sampleRate,
    });
    const mixedL = mixed.getChannelData(0);
    const mixedR = mixed.getChannelData(1);

    const windowCount = Math.max(1, Math.ceil(maxEnd / windowSec));
    for (let w = 0; w < windowCount; w++) {
      const winStart = w * windowSec;
      const winEnd = winStart + windowSec;
      // Only notes whose onset falls inside [winStart, winEnd) are rendered
      // in this window; each note is fully rendered (including its release)
      // relative to onset, so release tails are not cut and there is no
      // double-mixing across windows.
      const localNotes = new Array<ChunkNoteEntry>(notes.length);
      let localCount = 0;
      for (let ni = 0; ni < notes.length; ni++) {
        const n = notes[ni];
        if (n.offset < winStart || n.offset >= winEnd) continue;
        // Shift offsets so the offline context starts near 0 (small context).
        // channelStateArray is a typed array -- copy so mutations in one
        // window can't affect another.
        localNotes[localCount++] = {
          ...n,
          offset: n.offset - winStart,
          channelStateArray: n.channelStateArray.slice(),
        };
      }
      if (localCount === 0) continue;
      localNotes.length = localCount;

      const chunk: OpenChunk = {
        chunkStart: winStart,
        notes: localNotes,
        cost: 0,
        complexCount: 0,
        sumNoteDuration: 0,
        lastOnsetTime: winStart,
      };
      // forAudioOffline=true: allow simpleNote cache; no per-window clamp
      // (final peakNormalize on the mixed buffer preserves dynamics).
      const rendered = await this.renderChunkBuffer(chunk, true);
      const buf = rendered?.buffer;
      if (!buf) continue;

      // Mix into the final buffer at the correct absolute frame offset.
      const destOffset = Math.floor(winStart * sampleRate);
      const copyFrames = Math.min(buf.length, totalFrames - destOffset);
      if (copyFrames <= 0) continue;
      const srcL = buf.getChannelData(0);
      const srcR = buf.numberOfChannels > 1 ? buf.getChannelData(1) : srcL;
      for (let i = 0; i < copyFrames; i++) {
        mixedL[destOffset + i] += srcL[i];
        mixedR[destOffset + i] += srcR[i];
      }
    }

    // Peak normalize instead of tanh soft-clip: linear gain preserves
    // timbre when overlapping tails sum above 1.0. Only scale down when
    // the peak exceeds the target; quiet songs keep their original level.
    this.peakNormalizeBuffer(mixed);

    return mixed;
  }

  // Drive the real note/segment/chunk/ads/adsr/none scheduling pipelines
  // against one OfflineAudioContext sized for the whole song, so the
  // exported buffer matches what `cacheMode` actually sounds like live.
  //
  // Builds a fresh, non-lightweight Player of the same subclass bound to
  // that OfflineAudioContext, with its own cacheMode set to the requested
  // mode -- note classification (tiledBakedSet / simpleNoteSet /
  // noteOnDurations) depends on cacheMode, so it must be (re)computed for
  // the mode being rendered rather than reused from `this`.
  //
  // Segment/chunk buffers are scheduled via the same appendToSegmentQueue /
  // appendToChunkQueue / closeSegment / closeChunk / startPendingSegment /
  // startPendingChunk used by real playback. note / adsr / ads / none notes
  // go through the same channel.noteOn() -> noteOnChannel() ->
  // setNoteAudioNode() dispatch real playback uses (cacheMode picks the
  // live-graph / cached-buffer / ads(r)-buffer branch there).
  //
  // Deliberately does NOT reuse waitForPendingSources()/drainChunkPipeline():
  // those poll AudioBufferSourceNode.onended, which only fires once
  // offlineContext.startRendering() actually runs -- polling for it before
  // that call would hang. Instead this awaits each pending tile's
  // bufferPromise directly, then starts its source without waiting for it
  // to finish playing.
  private async renderWholeSongLive(
    cacheMode: CacheMode,
  ): Promise<AudioBuffer | undefined> {
    if (this.timeline.length === 0) return undefined;

    // Release tails / segment-chunk lookahead aren't known ahead of the
    // scheduling walk here, so pad generously rather than measuring exactly
    // (renderFastMode's windowed mixer does the tight per-note version).
    const tailMargin = Math.max(0, this.maxTiledNoteDuration) + 10;
    const totalDuration = Math.max(0.001, this.internalEndTime() + tailMargin);
    const sampleRate = this.audioContext.sampleRate;
    const offlineContext = new OfflineAudioContext(
      2,
      Math.ceil(totalDuration * sampleRate),
      sampleRate,
    );
    // Match createOfflineRenderPlayer(): OAC.suspend/resume are unused here
    // but some shared code paths call them defensively.
    offlineContext.suspend = () => Promise.resolve();
    offlineContext.resume = () => Promise.resolve();

    const activeChannelNumbers = Array.from(
      { length: this.numChannels },
      (_, i) => i,
    );
    const offlinePlayer = new (this.constructor as new (
      audioContext: AudioContext | OfflineAudioContext,
      options?: {
        activeChannelNumbers?: Iterable<number>;
        offlineRenderOnly?: boolean;
      },
    ) => Player<TNote, TChannel>)(
      offlineContext as unknown as AudioContext,
      { activeChannelNumbers, offlineRenderOnly: false },
    );
    offlinePlayer.soundFonts = this.soundFonts;
    offlinePlayer.soundFontTable = this.soundFontTable;
    offlinePlayer.rawAudioBufferCache = this.rawAudioBufferCache;
    offlinePlayer.instruments = this.instruments;
    offlinePlayer.timeline = this.timeline;
    offlinePlayer.ticksPerBeat = this.ticksPerBeat;
    offlinePlayer.tempo = this.tempo;
    offlinePlayer.totalTime = this.totalTime;
    offlinePlayer.tileDuration = this.tileDuration;
    offlinePlayer.chunkCostBudget = this.chunkCostBudget;
    offlinePlayer.chunkComplexCostWeight = this.chunkComplexCostWeight;
    offlinePlayer.maxConcurrentChunkBakes = this.maxConcurrentChunkBakes;
    offlinePlayer.maxChunkBakeWaiters = this.maxChunkBakeWaiters;
    offlinePlayer.workerMixMinEntriesLive = this.workerMixMinEntriesLive;
    offlinePlayer.maxChunkNotes = this.maxChunkNotes;
    offlinePlayer.maxTiledNoteDuration = this.maxTiledNoteDuration;
    offlinePlayer.maxNoteBakeDuration = this.maxNoteBakeDuration;
    offlinePlayer.maxReleaseTailSec = this.maxReleaseTailSec;
    offlinePlayer.classifyReleaseCap = this.classifyReleaseCap;
    offlinePlayer.playReleaseCap = this.playReleaseCap;
    offlinePlayer.releaseKillMs = this.releaseKillMs;
    offlinePlayer.lookAhead = this.lookAhead;
    offlinePlayer.cacheMode = cacheMode;
    // Almost-simple pitch-bend path must follow the outer player: otherwise
    // renderWholeSongLive always bakes with the default (false), so A/B
    // flag-on vs flag-off compares identical audio (onset-bent, bend-up, …).
    offlinePlayer.useAlmostSimplePitchBend = this.useAlmostSimplePitchBend;
    // Same for velocity quantization (item 5): the offline player builds
    // its own cache keys and bakes, so without this copy it always uses
    // the default step 0 and the render ignores the setting entirely.
    offlinePlayer.simpleNoteVelocityQuantStep =
      this.simpleNoteVelocityQuantStep;
    // Absolute time base: no real-time start delay / resume offset.
    offlinePlayer.startTime = 0;
    offlinePlayer.resumeTime = 0;
    offlinePlayer.startDelay = 0;

    // (Re)classify notes for THIS mode -- tiledBakedSet / simpleNoteSet /
    // noteOnDurations all depend on cacheMode, so this cannot be reused
    // from `this.cacheVoiceIds()` unless `this.cacheMode === cacheMode`.
    offlinePlayer.cacheVoiceIds();
    await offlinePlayer.preloadSamples();
    // Worklet samples only on live AudioContext (never OfflineAudioContext).
    if (
      isAudioWorkletUsable(offlinePlayer.audioContext) &&
      (cacheMode === "worklet" ||
        (isTiledCacheMode(cacheMode) &&
          offlinePlayer.hasWorkletHybridCandidates()))
    ) {
      await offlinePlayer.preloadWorkletSamples();
    }

    const isSegmentMode = isSegmentCacheMode(cacheMode);
    const isChunkMode = isChunkCacheMode(cacheMode);
    if (isSegmentMode) offlinePlayer.initSegmentPipeline();
    if (isChunkMode) offlinePlayer.initChunkPipeline();

    const timeline = offlinePlayer.timeline;
    const inverseTempo = 1 / offlinePlayer.tempo;
    const channels = offlinePlayer.channels;
    const tiledBakedSet = offlinePlayer.tiledBakedSet;
    const noteOnDurations = offlinePlayer.noteOnDurations;
    const noteAudioBufferIds = offlinePlayer.noteAudioBufferIds;
    const allNotes: TNote[] = [];

    for (let i = 0; i < timeline.length; i++) {
      const event = timeline[i];
      const t = event.startTime * inverseTempo;
      // Track this iteration's noteOn/noteOff promise so it can be awaited
      // before moving to the next timeline event (see below) -- real-time
      // playback can safely fire-and-forget these because noteOn and its
      // note's later noteOff are naturally seconds apart in wall-clock
      // time, but here the whole timeline is walked in one tight loop, so
      // without awaiting, a note's noteOff can reach noteOnChannel() before
      // its own noteOn's async setNoteAudioNode() has finished. noteOnChannel
      // checks note.ending (set by noteOff) right after that await and, if
      // it's already true, skips setNoteRouting() entirely -- the note gets
      // built but never connected to any output, i.e. silently dropped.
      let pending: Promise<unknown> | undefined;
      const ctrlPending = offlinePlayer.processTimelineEvent(event, t, {
        channels,
        onNoteOn: (channel, ev) => {
          const note = offlinePlayer.createNoteInstance(
            ev.noteNumber!,
            ev.velocity!,
            t,
          );
          note.timelineIndex = i;
          note.audioBufferId = noteAudioBufferIds[i];
          const isSegmentNote = isSegmentMode && tiledBakedSet.has(i);
          const isChunkNote = isChunkMode && tiledBakedSet.has(i);
          if (isSegmentNote || isChunkNote) {
            note.isTiledGhost = true;
            note.tiledNoteDuration = noteOnDurations[i] ?? 0;
          }
          allNotes.push(note);
          pending = channel.noteOn(ev.noteNumber!, ev.velocity!, t, note);
          if (isSegmentNote) {
            offlinePlayer.appendToSegmentQueue(
              channel.channelNumber,
              t,
              i,
              ev.noteNumber!,
              ev.velocity!,
            );
          }
          if (isChunkNote) {
            offlinePlayer.appendToChunkQueue(
              channel,
              t,
              i,
              ev.noteNumber!,
              ev.velocity!,
            );
          }
        },
        onNoteOff: (channel, ev) => {
          pending = channel.noteOff(ev.noteNumber!, ev.velocity!, t, false);
        },
      });
      if (ctrlPending) await ctrlPending;
      if (pending) await pending;
    }

    // Wait for every note's async setup (decode / getAudioBuffer / bake) to
    // finish before rendering, or its bufferSource.start() may not have
    // been called yet.
    await Promise.all(allNotes.map((n) => n.ready));

    if (isSegmentMode) {
      const states = offlinePlayer.segmentChannelStates;
      for (let ch = 0; ch < states.length; ch++) {
        const state = states[ch];
        if (state?.openSegment) {
          offlinePlayer.closeSegment(state, channels[ch]);
        }
      }
      const allPending = states.flatMap((s) => s?.pending ?? []);
      await Promise.allSettled(allPending.map((p) => p.bufferPromise));
      for (let ch = 0; ch < states.length; ch++) {
        const state = states[ch];
        if (!state) continue;
        for (let i = 0; i < state.pending.length; i++) {
          const p = state.pending[i];
          if (!p.source && p.bufferReady) {
            offlinePlayer.startPendingSegment(channels[ch], p);
          }
        }
      }
    }
    if (isChunkMode) {
      for (const state of offlinePlayer.chunkChannelStates) {
        if (state?.openChunk) offlinePlayer.closeChunk(state);
      }
      await offlinePlayer.drainDeferredChunkBakesForPreroll();
      const pending = offlinePlayer.allChunkPending();
      await Promise.allSettled(pending.map((p) => p.bufferPromise));
      for (let i = 0; i < pending.length; i++) {
        const p = pending[i];
        if (!p.source && p.bufferReady) {
          offlinePlayer.startPendingChunk(p);
        }
      }
    }

    const rendered = await offlineContext.startRendering();
    return this.detachAudioBuffer(rendered);
  }

  // Clamp any sample outside [-1, 1] without changing overall gain.
  // Used by realtime chunk mode so dense polyphony cannot grit on output
  // while quiet and loud chunks keep the same relative level (unlike
  // peakNormalize, which scales whole windows independently).
  softClampBuffer(buffer: AudioBuffer): void {
    const channels = buffer.numberOfChannels;
    const length = buffer.length;
    for (let ch = 0; ch < channels; ch++) {
      const data = buffer.getChannelData(ch);
      for (let i = 0; i < length; i++) {
        const x = data[i];
        if (x > 1) data[i] = 1;
        else if (x < -1) data[i] = -1;
      }
    }
  }

  // Sum pre-baked simple-note buffers into a destination AudioBuffer by
  // direct Float32Array addition (no OfflineAudioContext). Used when
  // useTypedArraySimpleMix is true. gain scales the mix (segment polyphony
  // headroom). mono dest + stereo src takes channel 0 of src.
  protected mixSimpleBuffersTypedArray(
    dest: AudioBuffer,
    entries: {
      buffer: AudioBuffer;
      offset: number;
      gainL?: number;
      gainR?: number;
      /** Per-sample gain (vol²·expr²); multiplied with gainL/gainR. */
      gainCurve?: Float32Array;
    }[],
    sampleRate: number,
    gain = 1,
  ): void {
    const destChCount = dest.numberOfChannels;
    const destLen = dest.length;
    const destChannels: Float32Array[] = new Array(destChCount);
    for (let c = 0; c < destChCount; c++) {
      destChannels[c] = dest.getChannelData(c);
    }
    const gDefault = gain;
    for (let ei = 0; ei < entries.length; ei++) {
      const { buffer: src, offset, gainL, gainR, gainCurve } = entries[ei];
      const startSample = Math.round(offset * sampleRate);
      if (startSample >= destLen) continue;
      const srcChCount = src.numberOfChannels;
      const srcLen = src.length;
      const copyLen = Math.min(srcLen, destLen - startSample);
      if (copyLen <= 0) continue;
      const gL = gainL ?? gDefault;
      const gR = gainR ?? gDefault;
      const curve = gainCurve;
      if (destChCount === 1) {
        const srcData = src.getChannelData(0);
        const dst = destChannels[0];
        // Equal-power mono: center pan (≈0.707,0.707) must yield gain 1, not
        // -3 dB. Matches note-mode isFull path (unity into masterVolume).
        // When only one side is specified, keep that absolute gain.
        const gMono = (gainL != null && gainR != null)
          ? Math.hypot(gL, gR)
          : gL;
        if (curve) {
          for (let i = 0; i < copyLen; i++) {
            dst[startSample + i] += srcData[i] * gMono * curve[i];
          }
        } else {
          for (let i = 0; i < copyLen; i++) {
            dst[startSample + i] += srcData[i] * gMono;
          }
        }
      } else if (srcChCount === 1) {
        // mono src → stereo dest (dry note + pan at mix)
        const srcData = src.getChannelData(0);
        const dstL = destChannels[0];
        const dstR = destChannels[1];
        if (curve) {
          for (let i = 0; i < copyLen; i++) {
            const s = srcData[i] * curve[i];
            dstL[startSample + i] += s * gL;
            dstR[startSample + i] += s * gR;
          }
        } else {
          for (let i = 0; i < copyLen; i++) {
            const s = srcData[i];
            dstL[startSample + i] += s * gL;
            dstR[startSample + i] += s * gR;
          }
        }
      } else {
        const srcL = src.getChannelData(0);
        const srcR = src.getChannelData(1);
        const dstL = destChannels[0];
        const dstR = destChannels[1];
        if (curve) {
          for (let i = 0; i < copyLen; i++) {
            const cg = curve[i];
            dstL[startSample + i] += srcL[i] * gL * cg;
            dstR[startSample + i] += srcR[i] * gR * cg;
          }
        } else {
          for (let i = 0; i < copyLen; i++) {
            dstL[startSample + i] += srcL[i] * gL;
            dstR[startSample + i] += srcR[i] * gR;
          }
        }
        for (let c = 2; c < destChCount; c++) {
          const srcData = src.getChannelData(Math.min(c, srcChCount - 1));
          const dst = destChannels[c];
          if (curve) {
            for (let i = 0; i < copyLen; i++) {
              dst[startSample + i] += srcData[i] * gL * curve[i];
            }
          } else {
            for (let i = 0; i < copyLen; i++) {
              dst[startSample + i] += srcData[i] * gL;
            }
          }
        }
      }
    }
  }

  /** Lazy shared / instance worker pool for TypedArray mix. */
  protected getBakeWorkerPool(): BakeWorkerPool {
    if (!this.bakeWorkerPool) {
      this.bakeWorkerPool = getSharedBakeWorkerPool(this.workerPoolSize);
    }
    // Keep pool cap in sync with Player setting (bench --set friendly).
    this.bakeWorkerPool.maxParallelParts = this.mixParallelMaxParts;
    this.bakeWorkerPool.maxParallelPartsNoSharedDest =
      this.mixParallelMaxPartsNoSharedDest;
    // SAB dest path: allow benches to force the copy fallback.
    BakeWorkerPool.preferSharedDest = this.useSharedDestMix;
    // Source PCM sharing: register once per worker, reference by id after.
    this.bakeWorkerPool.useSharedSourceMix = this.useSharedSourceMix;
    this.mixPcmCache.useSharedPcm = this.useSharedSourcePcm;
    this.bakeWorkerPool.useWorkerMixAffinity = this.useWorkerMixAffinity;
    return this.bakeWorkerPool;
  }

  /**
   * Enqueue one tile mix. Policy (residual-safe, no setTimeout(0) coalesce):
   * - Always start a flush immediately (no timer).
   * - Flush takes up to MAX_TILES_PER_MIX_BATCH (4) jobs per postMessage.
   * - Queue length 1 → pool.mix (single, no batch overhead).
   * - Queue length 2..4 (concurrent closes / preroll) → pool.mixBatch.
   * Preroll end also calls flushPendingMixBatches() to drain races.
   */
  protected workerMix(
    entries: MixSourceEntry[],
    destLen: number,
    destChCount: 1 | 2,
    transferable: boolean,
  ): Promise<MixResult> {
    return new Promise<MixResult>((resolve, reject) => {
      this.mixBatchQueue.push({
        entries,
        destLen,
        destChCount,
        transferable,
        resolve,
        reject,
      });
      // Immediate flush — never setTimeout(0). Concurrent enqueues before
      // the first splice land in the same mixBatch of up to 4.
      void this.flushPendingMixBatches();
    });
  }

  /**
   * Drain mixBatchQueue in groups of up to MAX_TILES_PER_MIX_BATCH.
   * Single job → pool.mix; several → one mixBatch postMessage.
   */
  protected async flushPendingMixBatches(): Promise<void> {
    if (this.mixBatchFlushing && !this.mixBatchParallelFlush) return;
    this.mixBatchFlushing = true;
    const max = Math.max(1, this.mixBatchMaxTiles | 0);
    const dispatched: Promise<void>[] = [];
    try {
      while (this.mixBatchQueue.length > 0) {
        const take = Math.min(max, this.mixBatchQueue.length);
        const batch = this.mixBatchQueue.splice(0, take);
        const pool = this.getBakeWorkerPool();
        const runBatch = async () => {
          try {
            if (batch.length === 1) {
              // Single-tile: heavy tiles use mixParallel (entry or time split
              // across the pool); light tiles stay on pool.mix.
              const j = batch[0];
              const work = j.entries.length * j.destLen;
              const result = (
                  j.entries.length >= 4 &&
                  work >= BakeWorkerPool.MIN_WORK_FOR_PARALLEL
                )
                ? await pool.mixParallel(
                  j.entries,
                  j.destLen,
                  j.destChCount,
                  j.transferable,
                )
                : await pool.mix(
                  j.entries,
                  j.destLen,
                  j.destChCount,
                  j.transferable,
                );
              j.resolve(result);
            } else {
              // Closed tiles / preroll: up to 4 tiles in one postMessage.
              // Hybrid transfer: pool only moves ArrayBuffers that appear once
              // across the whole batch; multi-ref (shared slices) stay cloned.
              const useTransferable = batch.some((j) => j.transferable);
              const jobs: MixBatchJob[] = batch.map((j) => ({
                entries: j.entries,
                destLen: j.destLen,
                destChCount: j.destChCount,
              }));
              const batchResult = await pool.mixBatch(jobs, useTransferable);
              const results = batchResult.results;
              for (let i = 0; i < batch.length; i++) {
                const r = results[i] ?? {
                  left: new Float32Array(batch[i].destLen),
                  right: batch[i].destChCount > 1
                    ? new Float32Array(batch[i].destLen)
                    : undefined,
                };
                if (batchResult.queueMs != null && r.queueMs == null) {
                  r.queueMs = batchResult.queueMs;
                }
                if (batchResult.postMs != null && r.postMs == null) {
                  r.postMs = batchResult.postMs;
                }
                batch[i].resolve(r);
              }
            }
          } catch (err) {
            const e = err instanceof Error ? err : new Error(String(err));
            for (const j of batch) j.reject(e);
          }
        };
        if (this.mixBatchParallelFlush) {
          dispatched.push(runBatch());
        } else {
          await runBatch();
        }
      }
      await Promise.all(dispatched);
    } finally {
      this.mixBatchFlushing = false;
      // Jobs enqueued while we held the lock.
      if (this.mixBatchQueue.length > 0) {
        void this.flushPendingMixBatches();
      }
    }
  }

  /**
   * Build an AudioBuffer by mixing pre-baked note buffers (tile-level).
   *
   * Primary worker path for segment / chunk: tile mix via {@link workerMix}
   * (single → pool.mix immediately; concurrent closes / preroll → up to 4
   * tiles per mixBatch postMessage). Not mixParallel — parallel partial
   * mixes monopolised the pool and inflated queue wait. Per-note sample
   * bake is not involved here — callers already hold AudioBuffers.
   *
   * Uses a Web Worker pool when useWorkerTypedArrayMix is enabled and the
   * entry count is large enough; otherwise falls back to the main-thread
   * mixSimpleBuffersTypedArray path.
   */
  /**
   * Fully synchronous simple-note TypedArray bake for live chunk misses.
   * Returns null if the raw sample is not yet a settled AudioBuffer in
   * rawAudioBufferCache, or if the note needs the OAC path (mod wheel etc.).
   * No await — avoids the multi-second resolved-Promise residual.
   */
  /** Accumulate TypedArray simple-bake phase timings (miss path only). */
  protected recordSimpleBakeDetail(
    length: number,
    chCount: number,
    envMs: number,
    allocMs: number,
    sampleMs: number,
    panMs: number,
    usedFilter: boolean,
  ): void {
    this.simpleBakeDetailNotes++;
    this.simpleBakeDetailSamples += length * Math.max(1, chCount);
    this.simpleBakeEnvSumMs += envMs;
    this.simpleBakeAllocSumMs += allocMs;
    this.simpleBakeSampleSumMs += sampleMs;
    this.simpleBakePanSumMs += panMs;
    if (usedFilter) this.simpleBakeFilterNotes++;
  }

  protected tryBakeSimpleNoteSync(
    entry: BakeNoteEntry,
    bakeChannelMix: boolean,
    cacheKey: string,
  ): AudioBuffer | null {
    // Item 5: bake at the quantized velocity so the buffer matches its
    // (quantized) cache key. Re-resolves through the soundfont library
    // so bank-specific velocity modulators are honoured (see
    // quantizedBakeVoiceParams).
    const voiceParams = this.quantizedBakeVoiceParams(entry);
    if (!voiceParams) return null;
    // TypedArray path only when mod wheel is idle (same gate as async path).
    const modDepth = entry.channelStateArray?.[128 + 1] ?? 0;
    if (modDepth > 0) return null;
    // Pitch bend + modEnvToPitch cannot use the rate-curve path; force OAC.
    if (this.pitchBendNeedsComplexPath(entry.noteEvent, voiceParams)) {
      return null;
    }

    let audioBuffer: AudioBuffer | null = null;
    if (entry.audioBufferId !== undefined) {
      const raw = this.rawAudioBufferCache.get(entry.audioBufferId);
      if (raw instanceof AudioBuffer) audioBuffer = raw;
      else return null; // still decoding / missing
    } else {
      return null; // would need createAudioBuffer (async decode)
    }

    const releaseEndDuration = entry.noteEvent?.soundOff
      ? 0
      : voiceParams.releaseVolEnv * envelopeCurve * 5;
    const noteOffTime = Math.max(0, entry.noteDuration);
    const totalDuration = Math.max(0.001, noteOffTime + releaseEndDuration);
    const sampleRate = this.audioContext.sampleRate;
    const length = Math.ceil(totalDuration * sampleRate);

    const isLoop = entry.isDrum
      ? (this.isLoopDrum(
        { programNumber: entry.programNumber } as TChannel,
        entry.noteNumber,
        voiceParams,
      ) && voiceParams.sampleModes % 2 !== 0)
      : (voiceParams.sampleModes % 2 !== 0);
    const loopStartTime = voiceParams.loopStart / voiceParams.sampleRate;
    const loopDuration = isLoop
      ? (voiceParams.loopEnd - voiceParams.loopStart) / voiceParams.sampleRate
      : 0;
    // In-note pitch-wheel *changes* ride on the relative rate curve when
    // onlyBend; onset wheel stays in channelDetune / base playbackRate so
    // it is never double-applied or dropped. Also force complex when the
    // instrument has modLfoToPitch (TypedArray path has no LFO → pitch drift).
    const onlyBend = !!(entry.noteEvent &&
      this.hasPitchBendOnlyAutomation(entry.noteEvent) &&
      (voiceParams.modEnvToPitch ?? 0) === 0 &&
      (voiceParams.modLfoToPitch ?? 0) === 0);
    // Strip onset wheel from base rate when the absolute rate curve carries it.
    const detune = (
      onlyBend
        ? this.detuneWithoutPitchWheel(
          entry.channelDetune,
          entry.channelStateArray,
        )
        : entry.channelDetune
    ) + (voiceParams.detune || 0);
    const playbackRate = voiceParams.playbackRate *
      Math.pow(2, detune / 1200);

    const filterAudible = isFilterAudible(
      voiceParams.initialFilterFc,
      voiceParams.initialFilterQ,
      voiceParams.modEnvToFilterFc,
    );
    // The SF2 p.59 filter gain (1/sqrt(q)) applies even when the
    // filter coefficients are skipped as fully open: EMU/FluidSynth
    // keep it in the filter at any Fc, so fully-open notes would
    // otherwise lose ~1.5 dB at Q=0.
    const qDc = sf2FilterQ(voiceParams.initialFilterQ);
    const filterDcGain = qDc.dcGain;
    let filterQ = Math.SQRT1_2;
    if (filterAudible) {
      filterQ = qDc.q;
    }

    const tEnv0 = performance.now();
    let channelGain = 1;
    let panLeft = 1;
    let panRight = 1;
    let channelGainCurve: Float32Array | null = null;
    let panCurveLeft: Float32Array | null = null;
    let panCurveRight: Float32Array | null = null;
    if (bakeChannelMix) {
      const state = entry.channelStateArray;
      const vol0 = state[128 + 7] ?? DEFAULT_VOLUME_MSB;
      const pan0 = this.combinedPanNorm(state, voiceParams.pan ?? 0);
      const expr0 = state[128 + 11] ?? DEFAULT_EXPRESSION_MSB;
      channelGain = sf2VolumeExprGain(vol0, expr0) /
        DEFAULT_SF2_VOLUME_EXPR_GAIN;
      const { gainLeft, gainRight } = this.panToGain(pan0);
      panLeft = gainLeft;
      panRight = gainRight;
      if (entry.noteEvent && this.hasGainOnlyAutomation(entry.noteEvent)) {
        channelGainCurve = this.computeGainOnlyChannelCurve(
          entry.noteEvent,
          vol0,
          expr0,
          length,
          sampleRate,
          totalDuration,
        );
      }
      if (entry.noteEvent && this.hasPanOnlyAutomation(entry.noteEvent)) {
        const pc = this.computePanCurve(
          entry.noteEvent,
          pan0,
          length,
          sampleRate,
          totalDuration,
        );
        panCurveLeft = pc.left;
        panCurveRight = pc.right;
      }
    }

    let rateMultipliers: Float32Array | null = null;
    if (onlyBend && entry.noteEvent) {
      const state = entry.channelStateArray;
      // ControllerState: pitchWheel=14, pitchWheelSensitivity=16
      const onsetWheel = this.readPitchWheelAbs(state) / 16383;
      const sensitivity = this.readPitchWheelSensitivity(state);
      rateMultipliers = this.computePitchBendRateCurve(
        entry.noteEvent,
        onsetWheel,
        sensitivity,
        length,
        sampleRate,
        totalDuration,
        // Item 4: pooled scratch (slot 0, single-note path).
        this.acquireCurveBuffer("rates", 0, length),
      );
    }
    // Item 6: vibrato LFO (pitch-only). The TA path had no LFO, so
    // vibrato was silently dropped; fold the triangle LFO into the rate curve
    // (multiplied into the bend curve when present, otherwise the
    // vibrato curve itself). The pooled "rates" scratch is used only
    // when there is no bend curve to multiply into.
    rateMultipliers = this.applyVibratoRate(
      rateMultipliers,
      voiceParams,
      entry.channelStateArray,
      length,
      sampleRate,
      rateMultipliers ? undefined : this.acquireCurveBuffer("rates", 0, length),
      noteOffTime,
    );

    const gains = this.computeAdsrVolumeGains(
      voiceParams,
      noteOffTime,
      length,
      sampleRate,
      filterDcGain * (channelGainCurve ? 1 : channelGain),
      // Item 4: pooled scratch (slot 0, single-note path).
      this.acquireCurveBuffer("gains", 0, length),
    );
    if (channelGainCurve) {
      for (let i = 0; i < length; i++) gains[i] *= channelGainCurve[i];
    }
    const filterFreqs = this.computeFilterFreqCurve(
      voiceParams,
      length,
      sampleRate,
      noteOffTime,
      // Item 4: pooled scratch (slot 0); only when audible, otherwise
      // the curve is null and no scratch is needed.
      filterAudible ? this.acquireCurveBuffer("freqs", 0, length) : undefined,
    );
    const startOffsetSrc = voiceParams.sample.type === "compressed"
      ? voiceParams.start / audioBuffer.sampleRate
      : 0;
    const envMs = performance.now() - tEnv0;

    // Never return null just to prefer the worker. liveRealtime used to skip
    // awaiting the deferred path; null became missCount>0 and forced the WHOLE
    // tile through OfflineAudioContext + gate. Always finish the TypedArray
    // bake here when the sample is ready. Worker remains available via
    // getSimpleNoteBuffer when the caller can await.

    const tAlloc0 = performance.now();
    const body = this.createEmptyBuffer(
      audioBuffer.numberOfChannels,
      length,
      sampleRate,
    );
    const allocMs = performance.now() - tAlloc0;
    const tSample0 = performance.now();
    this.renderSampleTypedArray(
      audioBuffer,
      body,
      playbackRate,
      isLoop,
      loopStartTime,
      loopStartTime + loopDuration,
      startOffsetSrc,
      gains,
      filterFreqs,
      filterQ,
      rateMultipliers,
    );
    const sampleMs = performance.now() - tSample0;

    let out: AudioBuffer;
    let panMs = 0;
    if (!bakeChannelMix) {
      out = body;
    } else {
      const tPan0 = performance.now();
      const stereo = this.createEmptyBuffer(2, length, sampleRate);
      const srcL = body.getChannelData(0);
      // Stereo sources: keep both channels and apply pan as balance.
      // Using only channel 0 discarded half the energy for true-stereo samples
      // (~3 dB quiet vs FluidSynth / ads path that preserve both channels).
      const srcR = body.numberOfChannels > 1 ? body.getChannelData(1) : srcL;
      const left = stereo.getChannelData(0);
      const right = stereo.getChannelData(1);
      if (panCurveLeft && panCurveRight) {
        for (let i = 0; i < length; i++) {
          left[i] = srcL[i] * panCurveLeft[i];
          right[i] = srcR[i] * panCurveRight[i];
        }
      } else {
        for (let i = 0; i < length; i++) {
          left[i] = srcL[i] * panLeft;
          right[i] = srcR[i] * panRight;
        }
      }
      out = stereo;
      panMs = performance.now() - tPan0;
    }
    this.recordSimpleBakeDetail(
      length,
      out.numberOfChannels,
      envMs,
      allocMs,
      sampleMs,
      panMs,
      filterFreqs != null,
    );

    if (this.simpleNoteCache && cacheKey) {
      this.simpleNoteBufferCache.set(cacheKey, out);
      // mix PCM is ensured lazily at worker-mix prepare;
      // eager ensure copied ~1GB on main for main-mix tiles.
      this.noteCacheTouchPeakSizes();
    }
    this.noteCacheRecordSimpleMiss();
    return out;
  }

  /**
   * Synchronous main-thread mix (no Promise / await). Used for live chunk
   * tiles so a resolved async microtask cannot sit for seconds before the
   * caller's continuation runs (observed: body <100ms, await wall 3–10s).
   */
  protected mixEntriesToBufferSync(
    entries: {
      buffer: AudioBuffer;
      offset: number;
      gainL?: number;
      gainR?: number;
      gainCurve?: Float32Array;
    }[],
    destChCount: 1 | 2,
    bufferLength: number,
    sampleRate: number,
    gain = 1,
    detailOut?: MixTileDetail,
  ): AudioBuffer {
    const buffer = this.createEmptyBuffer(
      destChCount,
      bufferLength,
      sampleRate,
    );
    if (entries.length === 0) return buffer;
    this.chunkMixEntriesSum += entries.length;
    let srcSamplesSum = 0;
    for (let i = 0; i < entries.length; i++) {
      srcSamplesSum += entries[i].buffer.getChannelData(0).length;
    }
    const tMain0 = performance.now();
    this.mixSimpleBuffersTypedArray(buffer, entries, sampleRate, gain);
    const mainMs = performance.now() - tMain0;
    this.chunkMixMainSumMs += mainMs;
    this.chunkMixMainTiles++;
    if (detailOut) {
      detailOut.mainMs = mainMs;
      detailOut.usedWorker = false;
      detailOut.entryCount = entries.length;
      detailOut.destSamples = bufferLength;
      detailOut.srcSamplesSum = srcSamplesSum;
    }
    return buffer;
  }

  protected async mixEntriesToBuffer(
    entries: {
      buffer: AudioBuffer;
      offset: number;
      gainL?: number;
      gainR?: number;
      gainCurve?: Float32Array;
    }[],
    destChCount: 1 | 2,
    bufferLength: number,
    sampleRate: number,
    gain = 1,
    /** Optional out: per-tile mix phase timings (for chunk-heavy logs). */
    detailOut?: MixTileDetail,
  ): Promise<AudioBuffer> {
    // Time whole body vs alloc vs mix loop. If mix-body total ≈ mainMs but
    // caller's mix-await-lag wall is seconds, the stall is OUTSIDE this
    // function (other main work / DevTools / GC between promise resolve and
    // continuation). If mix-body total is also seconds, the stall is inside.
    const tBody0 = performance.now();
    const tAlloc0 = performance.now();
    const buffer = this.createEmptyBuffer(
      destChCount,
      bufferLength,
      sampleRate,
    );
    const allocMs = performance.now() - tAlloc0;
    if (entries.length === 0) return buffer;

    // LIVE PLAYBACK default: mix on main (predictable tens of ms; avoids
    // worker residual). preferWorkerMixDuringLive opts into the worker path
    // to minimise main-thread time when sharing the thread with a game loop.
    const liveRealtime = this.isPlaying && !this.chunkPrerollActive;
    let mixPathReason = "worker";
    if (liveRealtime && !this.preferWorkerMixDuringLive) {
      mixPathReason = "liveRealtime";
    } else if (!this.useWorkerTypedArrayMix) {
      mixPathReason = "disabled";
    } else if (entries.length < this.workerMixMinEntries) {
      mixPathReason =
        `minEntries(${entries.length}<${this.workerMixMinEntries})`;
    } else if (typeof Worker === "undefined") {
      mixPathReason = "noWorker";
    }
    const useWorker = mixPathReason === "worker";

    // [diag E] mix-path (throttled)
    if (
      this.debug &&
      this.mixPathLogCount < this.mixPathLogMax
    ) {
      this.mixPathLogCount++;
      console.warn(
        `[midy] mix-path | entries=${entries.length} path=${
          useWorker ? "worker" : "main"
        } reason=${mixPathReason} ` +
          `destSamples=${bufferLength} live=${liveRealtime} ` +
          `preroll=${this.chunkPrerollActive} n=${this.mixPathLogCount}`,
      );
    }

    if (!useWorker) {
      this.chunkMixEntriesSum += entries.length;
      const tMain0 = performance.now();
      this.mixSimpleBuffersTypedArray(buffer, entries, sampleRate, gain);
      const mainMs = performance.now() - tMain0;
      this.chunkMixMainSumMs += mainMs;
      this.chunkMixMainTiles++;
      if (detailOut) {
        detailOut.mainMs = mainMs;
        detailOut.usedWorker = false;
        detailOut.entryCount = entries.length;
      }
      const bodyMs = performance.now() - tBody0;
      if (bodyMs >= 100 || allocMs >= 50) {
        if (this.debug && this.debugDetail) {
          console.warn(
            `[midy] mix-body | total=${bodyMs.toFixed(0)}ms alloc=${
              allocMs.toFixed(0)
            }ms main=${mainMs.toFixed(0)}ms entries=${entries.length} ` +
              `destSamples=${bufferLength} ` +
              `simpleCache=${this.simpleNoteBufferCache.size}`,
          );
        }
      }
      return buffer;
    }

    try {
      const tPrep0 = performance.now();
      let srcSamplesSum = 0;
      // Per-tile prepare: count in-tile buffer refs first, then
      //   - unique (ref==1): slice once (owned copy). Live cache AudioBuffers
      //     must not be transferred raw; the slice is transferred zero-copy
      //     by the pool when it appears only once in the message.
      //   - shared (ref>=2): slice once to max copyLen and reuse the same
      //     Float32Arrays across entries. Pool skips transfer for buffers
      //     referenced 2+ times (structured-clone dedupe) so multi-ref
      //     payloads stay valid — hybrid unique-transfer + shared-clone.
      // Full per-entry slice was the dominant main-thread cost (see
      // chunk-mix-prepare sliceBytes / sliceShare) when dry simple notes
      // reuse the same AudioBuffer many times inside one tile.
      const mixEntries: MixSourceEntry[] = [];
      // Per-tile prepare diagnostics (aggregated into chunkMixPrepare* sums).
      let sliceMs = 0;
      let sliceEntries = 0;
      let sliceBytes = 0;
      let copySamples = 0;
      let srcSamplesFull = 0;

      // --- Pass 1: resolve channel views + ref counts + max copyLen ---
      type PrepRow = {
        startSample: number;
        copyLen: number;
        left: Float32Array;
        right?: Float32Array;
        gLAbs: number;
        gRAbs: number;
        gainCurve?: Float32Array;
        src: AudioBuffer;
      };
      const prepRows: PrepRow[] = [];
      const bufSeen = new Map<AudioBuffer, number>();
      const bufMaxCopy = new Map<AudioBuffer, number>();
      for (let i = 0; i < entries.length; i++) {
        const ent = entries[i];
        const src = ent.buffer;
        const offset = ent.offset;
        const startSample = Math.round(offset * sampleRate);
        if (startSample >= bufferLength) continue;
        const left = src.getChannelData(0);
        const right = src.numberOfChannels > 1
          ? src.getChannelData(1)
          : undefined;
        const copyLen = Math.min(left.length, bufferLength - startSample);
        if (copyLen <= 0) continue;
        srcSamplesSum += copyLen;
        copySamples += copyLen;
        srcSamplesFull += left.length;
        bufSeen.set(src, (bufSeen.get(src) ?? 0) + 1);
        const prevMax = bufMaxCopy.get(src) ?? 0;
        if (copyLen > prevMax) bufMaxCopy.set(src, copyLen);
        const gLAbs = ent.gainL != null ? ent.gainL * gain : gain;
        const gRAbs = ent.gainR != null ? ent.gainR * gain : gLAbs;
        prepRows.push({
          startSample,
          copyLen,
          left,
          right,
          gLAbs,
          gRAbs,
          gainCurve: ent.gainCurve,
          src,
        });
      }

      // Hybrid transfer + MixPcmCache: unique full-length transfers without
      // re-slice on the prepare critical path; shared still one slice/tile.
      // Shared-source path (useSharedSourceMix): never transfer — the pool
      // clones each source once per worker for registration and references
      // it by id thereafter, so the cached PCM must stay attached.
      const transferable = this.useSharedSourceMix
        ? false
        : this.useWorkerTransferable;

      const transferredBufs: AudioBuffer[] = [];

      const sharedViews = new Map<AudioBuffer, {
        left: Float32Array;
        right?: Float32Array;
      }>();

      // --- Pass 2: build MixSourceEntry list ---
      for (let i = 0; i < prepRows.length; i++) {
        const row = prepRows[i];
        const gainCurve = row.gainCurve;

        if (this.useSharedSourceMix) {
          // Shared-source path: pass the stable cached PCM (full note
          // buffer) and select (0, copyLen) via srcOffset/srcLen. No
          // per-tile slice and no transfer — the pool clones the PCM once
          // per worker for registration and later tiles send only the id +
          // offset/len + gain. gainCurve is per-entry and still sliced.
          const tSlice0 = performance.now();
          const pcm = this.mixPcmCache.ensure(row.src);
          const curveS = gainCurve
            ? (typeof SharedArrayBuffer !== "undefined" &&
                gainCurve.buffer instanceof SharedArrayBuffer
              ? gainCurve.subarray(0, Math.min(gainCurve.length, row.copyLen))
              : gainCurve.slice(0, Math.min(gainCurve.length, row.copyLen)))
            : undefined;
          sliceMs += performance.now() - tSlice0;
          sliceEntries++;
          if (curveS) sliceBytes += curveS.byteLength;
          mixEntries.push({
            left: pcm.left,
            right: pcm.right,
            srcOffset: 0,
            srcLen: row.copyLen,
            startSample: row.startSample,
            gain: row.gLAbs,
            gainRight: row.gRAbs,
            gainCurve: curveS,
          });
          if ((i & 15) === 15 && performance.now() - tPrep0 > 4) {
            await this.yieldToMain();
          }
          continue;
        }

        const count = bufSeen.get(row.src) ?? 1;

        if (count === 1) {
          const tSlice0 = performance.now();
          let leftS: Float32Array;
          let rightS: Float32Array | undefined;
          if (transferable) {
            const taken = this.mixPcmCache.takeForTransfer(
              row.src,
              row.copyLen,
            );
            leftS = taken.left;
            rightS = taken.right;
            if (row.copyLen >= row.left.length) {
              transferredBufs.push(row.src);
            }
          } else {
            const pcm = this.mixPcmCache.ensure(row.src);
            if (row.copyLen >= pcm.left.length) {
              leftS = pcm.left.slice();
              rightS = pcm.right ? pcm.right.slice() : undefined;
            } else {
              leftS = pcm.left.slice(0, row.copyLen);
              rightS = pcm.right ? pcm.right.slice(0, row.copyLen) : undefined;
            }
          }
          const curveS = gainCurve
            ? (typeof SharedArrayBuffer !== "undefined" &&
                gainCurve.buffer instanceof SharedArrayBuffer
              ? gainCurve.subarray(0, Math.min(gainCurve.length, row.copyLen))
              : gainCurve.slice(0, Math.min(gainCurve.length, row.copyLen)))
            : undefined;
          sliceMs += performance.now() - tSlice0;
          sliceEntries++;
          sliceBytes += leftS.byteLength;
          if (rightS) sliceBytes += rightS.byteLength;
          if (curveS) sliceBytes += curveS.byteLength;
          mixEntries.push({
            left: leftS,
            right: rightS,
            startSample: row.startSample,
            gain: row.gLAbs,
            gainRight: row.gRAbs,
            gainCurve: curveS,
          });
        } else {
          let sliced = sharedViews.get(row.src);
          if (!sliced) {
            const maxLen = bufMaxCopy.get(row.src) ?? row.copyLen;
            const tSlice0 = performance.now();
            if (this.mixPcmCache.has(row.src)) {
              const view = this.mixPcmCache.viewForShared(row.src, maxLen);
              // SAB-backed views can go to the worker as-is; slicing
              // them copies the whole source PCM on the main thread.
              const isShared = typeof SharedArrayBuffer !== "undefined" &&
                view.left.buffer instanceof SharedArrayBuffer;
              sliced = isShared ? { left: view.left, right: view.right } : {
                left: view.left.slice(),
                right: view.right ? view.right.slice() : undefined,
              };
            } else {
              sliced = {
                left: row.left.slice(0, maxLen),
                right: row.right ? row.right.slice(0, maxLen) : undefined,
              };
              this.mixPcmCache.ensure(row.src);
            }
            sliceMs += performance.now() - tSlice0;
            sliceEntries++;
            sliceBytes += sliced.left.byteLength;
            if (sliced.right) sliceBytes += sliced.right.byteLength;
            sharedViews.set(row.src, sliced);
          }
          let curveOut = gainCurve;
          if (gainCurve) {
            const tSlice0 = performance.now();
            const cLen = Math.min(gainCurve.length, row.copyLen);
            curveOut = typeof SharedArrayBuffer !== "undefined" &&
                gainCurve.buffer instanceof SharedArrayBuffer
              ? gainCurve.subarray(0, cLen)
              : (gainCurve.length > cLen
                ? gainCurve.slice(0, cLen)
                : gainCurve.slice());
            sliceMs += performance.now() - tSlice0;
            sliceBytes += curveOut.byteLength;
          }
          mixEntries.push({
            left: sliced.left,
            right: sliced.right,
            startSample: row.startSample,
            gain: row.gLAbs,
            gainRight: row.gRAbs,
            gainCurve: curveOut,
          });
        }

        if ((i & 15) === 15 && performance.now() - tPrep0 > 4) {
          await this.yieldToMain();
        }
      }

      const prepareMs = performance.now() - tPrep0;
      const assemblyMs = Math.max(0, prepareMs - sliceMs);
      this.chunkMixPrepareSumMs += prepareMs;
      this.chunkMixPrepareSliceSumMs += sliceMs;
      this.chunkMixPrepareAssemblySumMs += assemblyMs;
      this.chunkMixPrepareSliceEntries += sliceEntries;
      this.chunkMixPrepareSliceBytes += sliceBytes;
      this.chunkMixPrepareCopySamples += copySamples;
      this.chunkMixPrepareSrcSamplesFull += srcSamplesFull;
      this.chunkMixPrepareUniqueBufSum += bufSeen.size;
      let dupEntries = 0;
      for (const c of bufSeen.values()) {
        if (c > 1) dupEntries += c;
      }
      this.chunkMixPrepareDupEntries += dupEntries;
      this.chunkMixEntriesSum += mixEntries.length;

      const concurrentSnap = {
        chunkBakeActive: this.chunkBakeActive,
        offlineRenderActive: this.offlineRenderActive,
        deferredBakes: this.deferredChunkBakes.length,
        mixAwaiting: this.mixAwaitingCount,
      };

      // Macrotask yield (not just microtask): worker onmessage is a task, so
      // Promise.resolve() alone can leave residuals of tens–hundreds of ms
      // when main is in a long microtask chain (schedule + multi-tile bake).
      // No yieldToMain before postMessage: it delayed worker start and
      // inflated awaitMs. Residual is handled by mixAwaiting coordination.
      const tAwait0 = performance.now();
      // Serial tile mix via batch coordinator: single → pool.mix immediately;
      // preroll / multi-close → up to MAX_TILES_PER_MIX_BATCH per postMessage.
      // Never setTimeout(0) coalesce (worsens residual).
      // mixAwaitingCount: pause new chunk-bake starts so main stays responsive
      // to this onmessage (cuts residual under concurrent bake).
      this.mixAwaitingCount++;
      let result;
      try {
        result = await this.workerMix(
          mixEntries,
          bufferLength,
          destChCount,
          transferable,
        );
      } finally {
        this.mixAwaitingCount--;
        // Mix done: yield so sibling worker messages can land, then promote.
        if (this.mixAwaitingCount === 0 && this.deferredChunkBakes.length > 0) {
          void this.yieldToMain().then(() => {
            if (this.deferredChunkBakes.length > 0) {
              this.pumpDeferredChunkBakes();
            }
          });
        }
      }
      const tAwaitDone = performance.now();
      const awaitMs = tAwaitDone - tAwait0;
      this.chunkMixAwaitSumMs += awaitMs;
      const workerMs = typeof result.workerMs === "number"
        ? result.workerMs
        : 0;
      const queueMs = typeof result.queueMs === "number" ? result.queueMs : 0;
      const postMs = typeof result.postMs === "number" ? result.postMs : 0;
      const combineMs = typeof result.combineMs === "number"
        ? result.combineMs
        : 0;
      const parts = typeof result.parts === "number" ? result.parts : 1;
      const timeSplit = !!result.timeSplit;
      const shared = !!result.shared;
      this.chunkMixWorkerSumMs += workerMs;
      this.chunkMixCombineSumMs += combineMs;
      this.chunkMixPartsSum += parts;
      if (parts > 1) {
        this.chunkMixParallelTiles++;
        this.chunkMixDestSumParallel += bufferLength;
      } else {
        this.chunkMixSerialTiles++;
        this.chunkMixDestSumSerial += bufferLength;
      }
      if (timeSplit) this.chunkMixTimeSplitTiles++;
      if (shared) this.chunkMixSharedTiles++;
      this.chunkMixQueueSumMs += queueMs;
      this.chunkMixPostSumMs += postMs;
      // Residual = reply path + event-loop lag (not explained by
      // queue/post/worker/combine). combineMs is main-thread sum of partials.
      const residualMs = Math.max(
        0,
        awaitMs - queueMs - postMs - workerMs - combineMs,
      );
      this.chunkMixResidualSumMs += residualMs;
      this.chunkMixResidualSamplesMs.push(residualMs);
      if (residualMs >= this.residualWarnMs) {
        this.chunkMixHighResidualTiles++;
        const def = concurrentSnap.deferredBakes;
        const cb = concurrentSnap.chunkBakeActive;
        this.mixResHighDeferredSum += def;
        if (def > this.mixResHighDeferredPeak) {
          this.mixResHighDeferredPeak = def;
        }
        this.mixResHighChunkBakeSum += cb;
        if (cb > this.mixResHighChunkBakePeak) {
          this.mixResHighChunkBakePeak = cb;
        }
        // Dominant-factor class for this high-residual tile.
        const prep = prepareMs;
        if (
          residualMs >= workerMs && residualMs >= prep &&
          residualMs >= 0.5 * Math.max(awaitMs, 1)
        ) {
          this.mixResClassPathWait++;
        } else if (workerMs >= residualMs && workerMs >= prep) {
          this.mixResClassWorker++;
        } else if (prep >= residualMs && prep >= workerMs) {
          this.mixResClassPrepare++;
        } else {
          this.mixResClassMixed++;
        }
      }
      // Correlation accumulators (residual vs entries / src sample volume).
      {
        const e = mixEntries.length;
        const s = srcSamplesSum;
        this.mixResCorrN++;
        this.mixResCorrSumR += residualMs;
        this.mixResCorrSumE += e;
        this.mixResCorrSumS += s;
        this.mixResCorrSumRE += residualMs * e;
        this.mixResCorrSumRS += residualMs * s;
        this.mixResCorrSumE2 += e * e;
        this.mixResCorrSumS2 += s * s;
        this.mixResCorrSumR2 += residualMs * residualMs;
      }

      // Gap between promise resolve and copyBack (microtask / other main work).
      // Prefer getChannelData().set over copyToChannel: SAB-backed Float32Array
      // (mixTimeSplitShared dest) is rejected by copyToChannel in Chromium and
      // was aborting into the main-thread fallback (sharedTiles≫workerTiles).
      const tCopy0 = performance.now();
      const afterAwaitMs = tCopy0 - tAwaitDone;
      this.mixResAfterAwaitSumMs += afterAwaitMs;
      {
        const dstL = buffer.getChannelData(0);
        const srcL = result.left;
        const nL = srcL.length < dstL.length ? srcL.length : dstL.length;
        dstL.set(nL === srcL.length ? srcL : srcL.subarray(0, nL), 0);
        if (destChCount > 1 && result.right) {
          const dstR = buffer.getChannelData(1);
          const srcR = result.right;
          const nR = srcR.length < dstR.length ? srcR.length : dstR.length;
          dstR.set(nR === srcR.length ? srcR : srcR.subarray(0, nR), 0);
        }
      }
      const copyBackMs = performance.now() - tCopy0;
      this.chunkMixCopyBackSumMs += copyBackMs;
      this.chunkMixWorkerTiles++;
      // Collect unique source buffers for post-mix MixPcmCache hygiene.
      const mixSources: AudioBuffer[] = [];
      {
        const seenSrc = new Set<AudioBuffer>();
        for (let si = 0; si < entries.length; si++) {
          const b = entries[si].buffer;
          if (!seenSrc.has(b)) {
            seenSrc.add(b);
            mixSources.push(b);
          }
        }
      }
      if (transferredBufs.length > 0) {
        const bufs = transferredBufs;
        const pcmCache = this.mixPcmCache;
        queueMicrotask(() => {
          // Only restore PCM for buffers still in the simple-note cache.
          // One-shot / exhausted sources must not be re-sliced back into
          // mixPcmCache or memory grows for the whole song.
          const retained = this.retainedSimpleNoteBuffers();
          const keep: AudioBuffer[] = [];
          for (let i = 0; i < bufs.length; i++) {
            const b = bufs[i];
            if (retained.has(b)) keep.push(b);
            else pcmCache.delete(b);
          }
          if (keep.length > 0) pcmCache.restoreAfterTransfer(keep);
        });
      }
      this.cleanupMixPcmAfterTile(mixSources);
      if (detailOut) {
        detailOut.prepareMs = prepareMs;
        detailOut.awaitMs = awaitMs;
        detailOut.queueMs = queueMs;
        detailOut.postMs = postMs;
        detailOut.workerMs = workerMs;
        detailOut.residualMs = residualMs;
        detailOut.copyBackMs = copyBackMs;
        detailOut.usedWorker = true;
        detailOut.entryCount = mixEntries.length;
        detailOut.destSamples = bufferLength;
        detailOut.srcSamplesSum = srcSamplesSum;
        detailOut.transferable = transferable;
        detailOut.afterAwaitMs = afterAwaitMs;
        detailOut.chunkBakeActive = concurrentSnap.chunkBakeActive;
        detailOut.offlineRenderActive = concurrentSnap.offlineRenderActive;
        detailOut.deferredBakes = concurrentSnap.deferredBakes;
        detailOut.combineMs = combineMs;
        detailOut.parts = parts;
        detailOut.timeSplit = timeSplit;
        detailOut.shared = shared;
      }
      // Residual ≥ residualWarnMs is already audible as main-thread jank.
      // Log under debug alone (not only debugDetail), rate-limited.
      // Emphasize realAdd (worker/combine) vs pathWait (residual/afterAwait).
      if (
        residualMs >= this.residualWarnMs &&
        this.debug &&
        this.mixResidualWarnCount < this.mixResidualWarnMax
      ) {
        this.mixResidualWarnCount++;
        const realAdd = workerMs + combineMs;
        const pathWait = residualMs + afterAwaitMs;
        let klass = "mixed";
        if (
          residualMs >= workerMs && residualMs >= prepareMs &&
          residualMs >= 0.5 * Math.max(awaitMs, 1)
        ) {
          klass = "path-wait";
        } else if (workerMs >= residualMs && workerMs >= prepareMs) {
          klass = "worker";
        } else if (prepareMs >= residualMs && prepareMs >= workerMs) {
          klass = "prepare";
        }
        console.warn(
          `[midy] mix-residual | class=${klass} ` +
            `realAdd=${realAdd.toFixed(0)}ms pathWait=${
              pathWait.toFixed(0)
            }ms ` +
            `(residual=${residualMs.toFixed(0)} afterAwait=${
              afterAwaitMs.toFixed(1)
            }) | ` +
            `await=${awaitMs.toFixed(0)} queue=${queueMs.toFixed(0)} ` +
            `post=${postMs.toFixed(0)} worker=${workerMs.toFixed(0)} ` +
            `prepare=${prepareMs.toFixed(0)} copyBack=${
              copyBackMs.toFixed(0)
            } | ` +
            `entries=${mixEntries.length} destSamples=${bufferLength} ` +
            `srcSamplesSum=${srcSamplesSum} transferable=${transferable} ` +
            `parts=${parts} timeSplit=${timeSplit} shared=${shared} ` +
            `combine=${combineMs.toFixed(1)} | ` +
            `concurrent: chunkBake=${concurrentSnap.chunkBakeActive} ` +
            `offline=${concurrentSnap.offlineRenderActive} ` +
            `deferred=${concurrentSnap.deferredBakes}` +
            ` | n=${this.mixResidualWarnCount}/${this.mixResidualWarnMax}`,
        );
      }
      return buffer;
    } catch (err) {
      // Worker failure → fall back to main-thread mix so playback continues.
      // Includes copyBack failures (historically SAB + copyToChannel).
      this.chunkMixWorkerFallbackTiles++;
      if (this.debug && this.chunkMixWorkerFallbackTiles <= 8) {
        console.warn(
          "[midy] worker mix failed, falling back to main thread",
          err,
        );
        console.warn(
          `[midy] mix-path | entries=${entries.length} path=main reason=error ` +
            `destSamples=${bufferLength} ` +
            `fallbackTiles=${this.chunkMixWorkerFallbackTiles}`,
        );
      }
      const tMain0 = performance.now();
      this.mixSimpleBuffersTypedArray(buffer, entries, sampleRate, gain);
      const mainMs = performance.now() - tMain0;
      this.chunkMixMainSumMs += mainMs;
      this.chunkMixMainTiles++;
      if (detailOut) {
        detailOut.mainMs = mainMs;
        detailOut.usedWorker = false;
      }
      // Main-thread mix does not touch mixPcmCache; still drop any stale
      // one-shot PCM that earlier worker tiles may have left.
      {
        const seenSrc = new Set<AudioBuffer>();
        const mixSources: AudioBuffer[] = [];
        for (let si = 0; si < entries.length; si++) {
          const b = entries[si].buffer;
          if (!seenSrc.has(b)) {
            seenSrc.add(b);
            mixSources.push(b);
          }
        }
        this.cleanupMixPcmAfterTile(mixSources);
      }
      return buffer;
    }
  }

  // Item 4 — per-note curve scratch pool.
  //
  // computeAdsrVolumeGains / computeFilterFreqCurve / computePitchBendRateCurve
  // used to allocate a fresh Float32Array(destLen) per baked note (up to
  // ~200 notes per tile batch, each 100KB+). The builders now accept an
  // optional `out` buffer and fill it instead of allocating; callers get
  // that buffer from a grow-only scratch pool.
  //
  // Ownership rules (read before reusing a slot):
  // - A returned view is scratch: valid only until the same (kind, slot)
  //   is acquired again, or until its consumer has copied / transferred /
  //   rendered it. Nobody may retain a view across those points.
  // - Slot 0 of the shared pool is the single-note slot
  //   (tryBakeSimpleNoteSync, renderSimpleNoteTypedArray). Its consumers
  //   copy or transfer the curves synchronously before the first await
  //   (worker pool slices or transfers inside renderSample /
  //   renderSamplesBatch; Wasm copies into wasm memory; the main-thread
  //   render is synchronous), so a concurrent single-note bake cannot
  //   clobber a view that is still in flight.
  // - Batch slots (0..MAX_NOTES_PER_BATCH-1, one per chunk position) live
  //   in a scratch record owned by one bakeSimpleNotesBatch call. Chunks
  //   render (and their postMessage copies/transfers) before the next
  //   chunk's prepares begin, so reuse across chunks is safe. A separate
  //   record per call means concurrent tile bakes cannot alias each other.
  // - Worker transferable mode detaches the gains/filterFreqs buffer it is
  //   given (rate curves are sliced first, so they survive). acquire
  //   detects a detached buffer (byteLength 0) and allocates a fresh one,
  //   so a pooled buffer is never handed out detached — a zero-length rate
  //   view would otherwise silently drop the bend (wrong pitch).
  // - Deliberately NOT pooled: the long-note trim path (two ADSR curves
  //   alive at once) and the gain/pan channel curves (retained in mix
  //   entries across the tile mix). Those keep fresh allocations.
  // - Deliberately NOT cached/shared across notes: identical curves for
  //   same length/velocity would alias, and worker transfer would detach
  //   the shared entry. Pool reuse across sequential bakes is the safe
  //   form of "same length reuse".
  private curveScratch: CurveScratch = { gains: [], freqs: [], rates: [] };

  protected acquireCurveBuffer(
    kind: CurveKind,
    slot: number,
    length: number,
  ): Float32Array {
    return acquireCurveScratch(this.curveScratch, kind, slot, length);
  }

  // Build a per-sample channel gain curve for almost-simple notes with
  // mid-note CC7/CC11. Absolute SF2 concave gains (same as updateChannelVolume);
  // voice params no longer include vol/expr modulators (channel owns them).
  protected computeGainOnlyChannelCurve(
    noteEvent: NoteOnEventEntry,
    vol0: number,
    expr0: number,
    length: number,
    sampleRate: number,
    tMax: number,
  ): Float32Array {
    // SAB-backed so worker mix prepare can pass a view, no slice copy.
    const curve = typeof SharedArrayBuffer !== "undefined"
      ? new Float32Array(new SharedArrayBuffer(length * 4))
      : new Float32Array(length);
    type Step = { t: number; vol: number; expr: number };
    const steps: Step[] = [{ t: 0, vol: vol0, expr: expr0 }];
    const events = noteEvent.events;
    for (let i = 0; i < events.length; i++) {
      const event = events[i];
      if (event.type !== "controller") continue;
      const ct = event.controllerType ?? -1;
      if (!Player.GAIN_ONLY_CONTROLLER_TYPES.has(ct)) continue;
      let t = this.relativeTimeInNote(event, noteEvent, noteEvent.startTime);
      if (t < -1e-4 || t > tMax) continue;
      if (t < 0) t = 0;
      const prev = steps[steps.length - 1];
      let vol = prev.vol;
      let expr = prev.expr;
      const raw = (event.value ?? 0) / 127;
      if (ct === 7) vol = raw;
      else if (ct === 11) expr = raw;
      steps.push({ t, vol, expr });
    }
    steps.sort((a, b) => a.t - b.t);
    // Channel owns absolute SF2 vol/expr (see updateChannelVolume);
    // bake the absolute trajectory so dry-mix notes stay correct.
    // Item 4 block-rate: the curve is piecewise constant (one gain per
    // step), so fill each step's sample range instead of assigning
    // per sample. Same values; a step boundary may land one sample
    // either way when it is not sample-aligned (inaudible).
    const refGain = DEFAULT_SF2_VOLUME_EXPR_GAIN;
    let start = 0;
    for (let s = 0; s < steps.length; s++) {
      const gain = sf2VolumeExprGain(steps[s].vol, steps[s].expr) / refGain;
      const nextT = s + 1 < steps.length ? steps[s + 1].t : tMax;
      const end = Math.min(length, Math.ceil(nextT * sampleRate));
      if (end > start) curve.fill(gain, start, end);
      start = Math.max(start, end);
    }
    if (start < length) {
      const last = steps[steps.length - 1];
      curve.fill(
        sf2VolumeExprGain(last.vol, last.expr) / refGain,
        start,
        length,
      );
    }
    return curve;
  }

  // Build per-sample pan L/R gains for almost-simple pan notes.
  // Starts from onset pan (0..1), then steps to each in-interval CC10 event.
  // Uses the same panToGain mapping as updateChannelVolume / mix bake.
  protected computePanCurve(
    noteEvent: NoteOnEventEntry,
    pan0: number,
    length: number,
    sampleRate: number,
    tMax: number,
  ): { left: Float32Array; right: Float32Array } {
    const left = new Float32Array(length);
    const right = new Float32Array(length);
    type Step = { t: number; pan: number };
    const steps: Step[] = [{ t: 0, pan: pan0 }];
    const events = noteEvent.events;
    for (let i = 0; i < events.length; i++) {
      const event = events[i];
      if (event.type !== "controller") continue;
      const ct = event.controllerType ?? -1;
      if (ct !== Player.PAN_CONTROLLER_TYPE) continue;
      let t = this.relativeTimeInNote(event, noteEvent, noteEvent.startTime);
      if (t < -1e-4 || t > tMax) continue;
      if (t < 0) t = 0;
      const raw = (event.value ?? 64) / 127;
      steps.push({ t, pan: raw });
    }
    steps.sort((a, b) => a.t - b.t);
    // Item 4 block-rate: piecewise constant per step, fill each step's
    // sample range (same values as the per-sample loop).
    let start = 0;
    for (let s = 0; s < steps.length; s++) {
      const cur = this.panToGain(steps[s].pan);
      const nextT = s + 1 < steps.length ? steps[s + 1].t : tMax;
      const end = Math.min(length, Math.ceil(nextT * sampleRate));
      if (end > start) {
        left.fill(cur.gainLeft, start, end);
        right.fill(cur.gainRight, start, end);
      }
      start = Math.max(start, end);
    }
    if (start < length) {
      const cur = this.panToGain(steps[steps.length - 1].pan);
      left.fill(cur.gainLeft, start, length);
      right.fill(cur.gainRight, start, length);
    }
    return { left, right };
  }

  // Normalize midi-file / raw pitch-bend values to absolute [0, 16383].
  protected normalizePitchBendValue(value: number): number {
    // midi-file uses signed [-8192, 8191]; raw MIDI uses [0, 16383].
    if (value >= -8192 && value <= 8191) return value + 8192;
    return value;
  }

  /** ControllerState pitchWheelSensitivity; 0/NaN → GM default (±2 semitones). */
  protected readPitchWheelSensitivity(state: Float32Array | undefined): number {
    const s = state?.[16];
    if (typeof s === "number" && Number.isFinite(s) && s > 0) return s;
    return 2 / 128;
  }

  /** Absolute pitch-wheel 0..16383 from ControllerState norm storage. */
  protected readPitchWheelAbs(state: Float32Array | undefined): number {
    const norm = state?.[14] ?? (8192 / 16383);
    return Math.max(0, Math.min(16383, Math.round(norm * 16383)));
  }

  // Build a per-sample ABSOLUTE playback-rate multiplier for almost-simple
  // pitch bend (1.0 = center wheel). Callers must strip onset wheel cents
  // from channelDetune via detuneWithoutPitchWheel so the constant base
  // rate does not double-apply the wheel.
  //
  // Signed scale matches Channel.setPitchBend:
  //   signed = (absolute - 8192) / 8192   ∈ [-1, 1]
  //   cents  = signed * pitchWheelSensitivity * 12800
  // where pitchWheelSensitivity is ControllerState form (rangeCents/12800).
  protected computePitchBendRateCurve(
    noteEvent: NoteOnEventEntry,
    onsetPitchWheelNorm: number, // state.pitchWheel in [0,1] at note onset
    pitchWheelSensitivity: number, // state.pitchWheelSensitivity
    length: number,
    sampleRate: number,
    tMax: number,
    out?: Float32Array,
  ): Float32Array {
    // Item 4: fill a caller-provided scratch buffer instead of allocating.
    const rates = out && out.length >= length
      ? out.subarray(0, length)
      : new Float32Array(length);
    type Step = { t: number; abs: number };
    // Reconstruct absolute 0..16383 from normalized storage (value/16383).
    const onsetAbs = Math.max(
      0,
      Math.min(16383, Math.round(onsetPitchWheelNorm * 16383)),
    );
    const steps: Step[] = [{ t: 0, abs: onsetAbs }];
    const events = noteEvent.events;
    for (let i = 0; i < events.length; i++) {
      const event = events[i];
      if (event.type !== "pitchBend") continue;
      let t = this.relativeTimeInNote(event, noteEvent, noteEvent.startTime);
      if (t < -1e-4 || t > tMax) continue;
      if (t < 0) t = 0;
      const abs = this.normalizePitchBendValue(event.value ?? 8192);
      steps.push({ t, abs });
    }
    steps.sort((a, b) => a.t - b.t);
    // Collapse identical consecutive times (keep last abs).
    const compact: Step[] = [];
    for (let i = 0; i < steps.length; i++) {
      const s = steps[i];
      if (
        compact.length > 0 &&
        Math.abs(compact[compact.length - 1].t - s.t) < 1e-9
      ) {
        compact[compact.length - 1] = s;
      } else {
        compact.push(s);
      }
    }
    const centsPerUnit = pitchWheelSensitivity * 12800;
    const absRate = (abs: number): number => {
      const signed = (abs - 8192) / 8192;
      const cents = signed * centsPerUnit;
      const clamped = Math.max(-4800, Math.min(4800, cents));
      return Math.pow(2, clamped / 1200);
    };
    // Absolute rates (onset wheel is stripped from channelDetune via
    // detuneWithoutPitchWheel). Relative-to-onset was fragile when the
    // onset snapshot and channelDetune disagreed — mid-note returns to
    // center then stayed at the onset pitch (onset-bent chunk failure).
    // Item 4 block-rate: the curve is piecewise constant (one rate per
    // step), so fill each step's sample range instead of assigning
    // per sample. Same values; a step boundary may land one sample
    // either way when it is not sample-aligned (inaudible).
    let start = 0;
    for (let s = 0; s < compact.length; s++) {
      const rate = absRate(compact[s].abs);
      const nextT = s + 1 < compact.length ? compact[s + 1].t : tMax;
      const end = Math.min(length, Math.ceil(nextT * sampleRate));
      if (end > start) rates.fill(rate, start, end);
      start = Math.max(start, end);
    }
    if (start < length) {
      rates.fill(absRate(compact[compact.length - 1].abs), start, length);
    }
    return rates;
  }

  /** Pitch-wheel cents implied by a ControllerState snapshot.
   * Matches Channel.setPitchBend: signed = (abs - 8192) / 8192.
   */
  protected pitchWheelCentsFromState(state: Float32Array | undefined): number {
    if (!state) return 0;
    const abs = this.readPitchWheelAbs(state);
    const sensitivity = this.readPitchWheelSensitivity(state);
    const signed = (abs - 8192) / 8192;
    return signed * sensitivity * 12800;
  }

  /**
   * channelDetune includes pitch-wheel cents (via setPitchBend). When the
   * absolute rate curve carries the full wheel contribution, strip that
   * portion so it is not applied twice.
   */
  protected detuneWithoutPitchWheel(
    channelDetune: number,
    state: Float32Array | undefined,
  ): number {
    return channelDetune - this.pitchWheelCentsFromState(state);
  }

  /**
   * Effective vibrato (vib LFO) depth in cents for a simple-note bake
   * (item 6). Matches BasePlayer.setVibLfoToPitch: the resolved
   * voiceParams.vibLfoToPitch already includes the SF2 modulators at the
   * onset controller state (default CC1→vibLfoToPitch amount 50), so it is
   * the depth when non-zero. When it is 0 the bank has no CC1→vibLfoToPitch
   * modulator, and the realtime depth falls back to CC1 (channel state
   * index 129, modulationDepthMSB, normalized 0..1) times the modulation
   * depth range — default 50 cents. That fallback uses the default 50
   * here; a non-default RPN modulation-depth range is not honoured in the
   * TA path (rare). Returns 0 when there is no vibrato.
   */
  protected vibratoDepthCents(
    voiceParams: VoiceParams,
    channelStateArray: Float32Array | undefined,
  ): number {
    const gen = voiceParams.vibLfoToPitch ?? 0;
    if (gen !== 0) return gen;
    const cc1 = channelStateArray?.[128 + 1] ?? 0;
    if (cc1 <= 0) return 0;
    return cc1 * 50;
  }

  /**
   * Fold the vibrato LFO into a per-sample rate curve (item 6). The
   * realtime path runs a triangle OscillatorNode (PeriodicWave, see
   * getTriangleLfoWave) at centToHz(freqVibLFO), started after
   * delayVibLFO, into bufferSource.detune (cents); the TA path had no
   * LFO, so vibrato was silently dropped. This computes the same
   * triangle — 0 before the delay, depth * triWave(f(t − delay))
   * after — as a rate multiplier 2^(cents/1200), the same machinery
   * as the pitch-bend rate curve.
   *
   * When `rates` (e.g. the pitch-bend curve) is given, the vibrato is
   * multiplied into it in place and returned. When it is null, the curve
   * is built into `out` (a caller-provided scratch buffer, e.g. the
   * pooled "rates" buffer) or a fresh buffer, and returned. Returns
   * `rates` unchanged (possibly null) when there is no vibrato.
   */
  protected applyVibratoRate(
    rates: Float32Array | null,
    voiceParams: VoiceParams,
    channelStateArray: Float32Array | undefined,
    length: number,
    sampleRate: number,
    out?: Float32Array,
    noteOffTime: number = Number.POSITIVE_INFINITY,
  ): Float32Array | null {
    const depth = this.vibratoDepthCents(voiceParams, channelStateArray);
    const modDepth = voiceParams.modLfoToPitch ?? 0;
    const envDepth = voiceParams.modEnvToPitch ?? 0;
    if (depth === 0 && modDepth === 0 && envDepth === 0) return rates;
    const freqHz = this.centToHz(voiceParams.freqVibLFO ?? 0);
    const modFreqHz = this.centToHz(voiceParams.freqModLFO ?? 0);
    if (!(freqHz > 0) && !(modFreqHz > 0) && envDepth === 0) return rates;
    const delay = voiceParams.delayVibLFO ?? 0;
    const modDelay = voiceParams.delayModLFO ?? 0;
    // Modulation envelope pitch (SF2 modEnvToPitch): the TA bake used
    // to drop it, so baked modes played at the base pitch while the
    // worklet/none paths swept. Cents follow the same shape as
    // setPitchEnvelope (linear in cents = exponential in rate), with
    // an exponential return to zero during release.
    const envDelay = voiceParams.delayModEnv ?? 0;
    const envAttack = Math.max(voiceParams.attackModEnv ?? 0, 1e-4);
    const envHoldEnd = envDelay + envAttack + (voiceParams.holdModEnv ?? 0);
    const envDecay = Math.max(
      (voiceParams.decayModEnv ?? 0) *
        Math.max(0, Math.min(1, voiceParams.sustainModEnv ?? 0)),
      1e-4,
    );
    const envSustain = envDepth * (1 - (voiceParams.sustainModEnv ?? 0));
    const envReleaseTau = Math.max(
      (voiceParams.releaseModEnv ?? 0) * envelopeCurve,
      1e-4,
    );
    const envLevelAt = (t: number): number => {
      if (t < envDelay) return 0;
      if (t < envDelay + envAttack) {
        return envDepth * ((t - envDelay) / envAttack);
      }
      if (t < envHoldEnd) return envDepth;
      if (t < envHoldEnd + envDecay) {
        const frac = (t - envHoldEnd) / envDecay;
        return envDepth + (envSustain - envDepth) * frac;
      }
      return envSustain;
    };
    const envCentsAt = (t: number): number => {
      if (envDepth === 0) return 0;
      if (t >= noteOffTime) {
        return envLevelAt(noteOffTime) *
          Math.exp(-(t - noteOffTime) / envReleaseTau);
      }
      return envLevelAt(t);
    };
    const centsAt = (t: number): number =>
      (depth !== 0 && t >= delay ? depth * triWave(freqHz * (t - delay)) : 0) +
      (modDepth !== 0 && t >= modDelay
        ? modDepth * triWave(modFreqHz * (t - modDelay))
        : 0) +
      envCentsAt(t);
    if (envDepth === 0) {
      // Triangle-only cents are piecewise linear in the sample index,
      // so the rate factor 2^(cents/1200) is geometric between kinks
      // (and LFO delay starts). Resync with the direct formula at each
      // segment boundary; one multiply per sample inside a segment.
      const curve = rates ??
        (out && out.length >= length
          ? out.subarray(0, length)
          : new Float32Array(length));
      if (!rates) curve.fill(1);
      const lfos = [
        { depth, freqHz, delay },
        { depth: modDepth, freqHz: modFreqHz, delay: modDelay },
      ].filter((l) => l.depth !== 0 && l.freqHz > 0);
      let i = Math.max(
        0,
        Math.min(
          length,
          Math.ceil(Math.min(...lfos.map((l) => l.delay)) * sampleRate),
        ),
      );
      while (i < length) {
        const t = i / sampleRate;
        let slopePerSample = 0; // d(cents)/di inside this segment
        let segEnd = length;
        for (const l of lfos) {
          if (t < l.delay) {
            segEnd = Math.min(segEnd, Math.ceil(l.delay * sampleRate));
            continue;
          }
          const phase = l.freqHz * (t - l.delay);
          const p = phase - Math.floor(phase);
          const rising = p < 0.25 || p >= 0.75;
          slopePerSample += l.depth * (rising ? 1 : -1) * 4 * l.freqHz /
            sampleRate;
          const kinkPhase = 0.25 +
            0.5 * (Math.floor((phase - 0.25) / 0.5) + 1);
          segEnd = Math.min(
            segEnd,
            Math.ceil((l.delay + kinkPhase / l.freqHz) * sampleRate),
          );
        }
        if (segEnd <= i) segEnd = i + 1;
        let v = Math.pow(2, centsAt(t) / 1200);
        const ratio = Math.exp(Math.LN2 / 1200 * slopePerSample);
        for (; i < segEnd; i++) {
          curve[i] *= v;
          v *= ratio;
        }
      }
      return curve;
    }
    if (rates) {
      for (let i = 0; i < length; i++) {
        const cents = centsAt(i / sampleRate);
        if (cents !== 0) rates[i] *= Math.pow(2, cents / 1200);
      }
      return rates;
    }
    const curve = out && out.length >= length
      ? out.subarray(0, length)
      : new Float32Array(length);
    for (let i = 0; i < length; i++) {
      curve[i] = Math.pow(2, centsAt(i / sampleRate) / 1200);
    }
    return curve;
  }

  /**
   * Schedule absolute pitch-wheel playbackRate on all active layers of a key
   * inside an OfflineAudioContext. Preferred over setPitchBend detune-deltas
   * which can leave onset-bent notes stuck at the onset pitch offline.
   */
  protected scheduleOfflinePitchBendAbsolute(
    channel: TChannel,
    noteNumber: number,
    wheelAbs: number,
    t: number,
    voiceBaseRate: number,
    otherDetuneCents: number,
    sensitivity: number,
  ): void {
    const signed = (wheelAbs - 8192) / 8192;
    const cents = signed * sensitivity * 12800 + otherDetuneCents;
    const clamped = Math.max(-4800, Math.min(4800, cents));
    const rate = voiceBaseRate * Math.pow(2, clamped / 1200);
    const stack = channel.activeNotes[noteNumber];
    if (!stack) return;
    for (let si = 0; si < stack.length; si++) {
      const n = stack[si];
      if (!n || n.ending || n.isTiledGhost || !n.bufferSource) continue;
      n.bufferSource.playbackRate
        .cancelScheduledValues(t)
        .setValueAtTime(rate, t);
    }
  }

  // Precompute full ADSR volume envelope gains including release.
  // Matches ADSR volume release ramp (setTargetAtTime).
  protected computeAdsrVolumeGains(
    voiceParams: VoiceParams,
    noteOffTime: number,
    length: number,
    sampleRate: number,
    attenuationScale = 1,
    out?: Float32Array,
  ): Float32Array {
    // Item 4: fill a caller-provided scratch buffer instead of allocating.
    const gains = out && out.length >= length
      ? out.subarray(0, length)
      : new Float32Array(length);
    const attackVolume = cbToRatio(-voiceParams.initialAttenuation) *
      attenuationScale;
    const sustainVolume = attackVolume *
      cbToRatio(-960 * voiceParams.sustainVolEnv);
    const delay = voiceParams.delayVolEnv;
    const attackEnd = delay + voiceParams.attackVolEnv;
    const holdEnd = attackEnd + voiceParams.holdVolEnv;
    // SF2: decayVolEnv is the time for a 96 dB fall (EMU 960cB), so the sustain
    // level is reached after decay * (sustain dB / 96).
    const decayDur = voiceParams.decayVolEnv *
      Math.max(0, voiceParams.sustainVolEnv);
    const decayEnd = holdEnd + decayDur;
    const attackDur = voiceParams.attackVolEnv;
    const releaseDur = voiceParams.releaseVolEnv;
    const invSr = 1 / sampleRate;
    // Reconstruct envelope level at note-off with the same curve used in the
    // sample loop (linear attack per SF2, exponential decay), so release
    // starts from the true held amplitude.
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
    // playReleaseCap: follow the natural exponential until maxReleaseTailSec
    // (or until releaseFloorDb), then linear-kill over releaseKillMs.
    const capPlay = this.playReleaseCap && this.maxReleaseTailSec > 0;
    const killSec = Math.max(0, this.releaseKillMs) / 1000;
    const floorRatio = Math.pow(10, this.releaseFloorDb / 20);
    const floorGain = Math.max(1e-7, floorRatio); // absolute-ish floor
    let capEnd = noteOffTime + this.maxReleaseTailSec;
    if (capPlay && timeConstant > 0 && gainAtNoteOff > 0) {
      // Early kill if natural curve already below floor before the time cap.
      const tFloor = noteOffTime +
        timeConstant * Math.log(Math.max(gainAtNoteOff, 1e-12) / floorGain);
      if (tFloor < capEnd) capEnd = tFloor;
    }
    // sampleModes=3: after note-off the sample leaves the loop and plays
    // its tail once, then ends — regardless of releaseVolEnv. Cap gains
    // at noteOff + tail duration (Ocarina program 79 rang for seconds).
    let mode3End = Infinity;
    if (voiceParams.sampleModes === 3) {
      const hdr = voiceParams.sample?.sampleHeader;
      if (hdr) {
        const tailSamples = Math.max(
          0,
          (hdr.end - hdr.start) - voiceParams.loopEnd,
        );
        mode3End = noteOffTime +
          tailSamples / voiceParams.sampleRate /
            Math.max(voiceParams.playbackRate, 1e-6);
      }
    }
    const killStart = capPlay ? Math.max(noteOffTime, capEnd) : Infinity;
    const killEnd = killStart + killSec;
    // Item 4 block-rate: the envelope is constant over delay / hold /
    // sustain (and over the killed tail), so fill those stretches; the
    // decay / release ramps are geometric progressions filled by
    // recurrence (fillGeometricRamp) with the same formulas. Segment
    // boundaries are sample indices of the same time comparisons, so a
    // boundary sample may land one index either way when it is not
    // sample-aligned; the ramp formulas are continuous there, so the
    // value difference is at most one ramp step (inaudible).
    const idx = (t: number): number =>
      Math.max(0, Math.min(length, Math.ceil(t * sampleRate)));
    const relStart = idx(noteOffTime);
    // Pre-release: delay (0) / attack (ramp) / hold / decay (ramp) / sustain.
    const d1 = Math.min(relStart, idx(delay));
    const a1 = Math.min(relStart, idx(attackEnd));
    const h1 = Math.min(relStart, idx(holdEnd));
    const dec1 = Math.min(relStart, idx(decayEnd));
    if (d1 > 0) gains.fill(0, 0, d1);
    for (let i = d1; i < a1; i++) {
      const t = i * invSr;
      const frac = attackDur > 0 ? (t - delay) / attackDur : 1;
      gains[i] = attackVolume * frac;
    }
    if (h1 > a1) gains.fill(attackVolume, a1, h1);
    if (dec1 > h1) {
      // Geometric ramp (see fillGeometricRamp): the decay formula is
      // attackVolume * R^((t - holdEnd) / decayDur), t = i / sampleRate.
      const ratio = sustainVolume / attackVolume;
      fillGeometricRamp(
        gains,
        h1,
        dec1,
        attackVolume *
          Math.pow(ratio, (h1 * invSr - holdEnd) / decayDur),
        Math.pow(ratio, invSr / decayDur),
      );
    }
    if (relStart > dec1) gains.fill(sustainVolume, dec1, relStart);
    // Release: exponential decay, then (when capped) a linear kill to 0.
    if (relStart < length) {
      if (timeConstant <= 0 || gainAtNoteOff === 0) {
        gains.fill(0, relStart, length);
      } else if (!capPlay) {
        fillGeometricRamp(
          gains,
          relStart,
          length,
          gainAtNoteOff *
            Math.exp(-(relStart * invSr - noteOffTime) / timeConstant),
          Math.exp(-invSr / timeConstant),
        );
      } else {
        const k1 = Math.max(relStart, idx(killStart));
        const k2 = Math.max(k1, idx(killEnd));
        fillGeometricRamp(
          gains,
          relStart,
          k1,
          gainAtNoteOff *
            Math.exp(-(relStart * invSr - noteOffTime) / timeConstant),
          Math.exp(-invSr / timeConstant),
        );
        const g0 = gainAtNoteOff *
          Math.exp(-(killStart - noteOffTime) / timeConstant);
        for (let i = k1; i < k2; i++) {
          const t = i * invSr;
          gains[i] = g0 * (1 - (t - killStart) / killSec);
        }
        if (length > k2) gains.fill(0, k2, length);
      }
    }
    if ((voiceParams.modLfoToVolume ?? 0) !== 0) {
      const f = this.centToHz(voiceParams.freqModLFO ?? 0);
      const d = voiceParams.delayModLFO ?? 0;
      if (f > 0) {
        // 10^(-cb/200) with cb = depth * triWave(...) is
        // exp(-depth * triWave * ln(10)/200): geometric between kinks.
        multiplyTriWaveExpFactor(
          gains,
          Math.max(0, Math.ceil(d * sampleRate)),
          length,
          voiceParams.modLfoToVolume ?? 0,
          f,
          d,
          sampleRate,
          -Math.LN10 / 200,
        );
      }
    }
    if (mode3End !== Infinity) {
      const z = idx(mode3End);
      if (z < length) gains.fill(0, z, length);
    }
    return gains;
  }

  // Filter cutoff Hz curve matching setFilterEnvelope (+ ADSR release ramp).
  // Returns null when filter is not audible (caller skips biquad).
  protected computeFilterFreqCurve(
    voiceParams: VoiceParams,
    length: number,
    sampleRate: number,
    noteOffTime: number | null,
    out?: Float32Array,
  ): Float32Array | null {
    if (
      !isFilterAudible(
        voiceParams.initialFilterFc,
        voiceParams.initialFilterQ,
        voiceParams.modEnvToFilterFc,
      ) && (voiceParams.modLfoToFilterFc ?? 0) === 0
    ) {
      return null;
    }
    const modEnvToFilterFc = voiceParams.modEnvToFilterFc;
    const baseCent = voiceParams.initialFilterFc;
    const peekCent = baseCent + modEnvToFilterFc;
    const sustainCent = baseCent +
      modEnvToFilterFc * (1 - voiceParams.sustainModEnv);
    const baseFreq = this.clampCutoffFrequency(this.centToHz(baseCent));
    const peekFreq = this.clampCutoffFrequency(this.centToHz(peekCent));
    const sustainFreq = this.clampCutoffFrequency(this.centToHz(sustainCent));
    const delay = voiceParams.delayModEnv;
    const attackEnd = delay + voiceParams.attackModEnv;
    const holdEnd = attackEnd + voiceParams.holdModEnv;
    // Modenv level falls 1 -> (1 - sustainModEnv), so the decay
    // segment spans decayModEnv * sustainModEnv (full decay time
    // covers a fall to 0). Using (1 - sustainModEnv) inverted this:
    // sustainModEnv=1 (e.g. piano) jumped to base instantly.
    const decayDur = voiceParams.decayModEnv *
      Math.max(0, Math.min(1, voiceParams.sustainModEnv));
    const decayEnd = holdEnd + decayDur;
    const attackDur = voiceParams.attackModEnv;
    const releaseDur = voiceParams.releaseModEnv;
    const invSr = 1 / sampleRate;
    // Item 4: fill a caller-provided scratch buffer instead of allocating.
    const freqs = out && out.length >= length
      ? out.subarray(0, length)
      : new Float32Array(length);

    const freqAt = (t: number): number => {
      if (t < delay) return baseFreq;
      if (t < attackEnd) {
        const frac = attackDur > 0 ? (t - delay) / attackDur : 1;
        // exponentialRamp base -> peek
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

    let freqAtNoteOff = 0;
    if (noteOffTime != null) {
      freqAtNoteOff = freqAt(noteOffTime);
    }

    // Item 4 block-rate: fill the constant stretches (delay / hold /
    // sustain / settled release); attack / decay / release ramps are
    // geometric progressions filled by recurrence (fillGeometricRamp).
    // Segment boundaries are sample indices of the same time comparisons
    // (see computeAdsrVolumeGains); the ramps are continuous there.
    const idx = (t: number): number =>
      Math.max(0, Math.min(length, Math.ceil(t * sampleRate)));
    const relStart = noteOffTime != null ? idx(noteOffTime) : length;
    const d1 = Math.min(relStart, idx(delay));
    const a1 = Math.min(relStart, idx(attackEnd));
    const h1 = Math.min(relStart, idx(holdEnd));
    const dec1 = Math.min(relStart, idx(decayEnd));
    if (d1 > 0) freqs.fill(baseFreq, 0, d1);
    if (a1 > d1) {
      if (baseFreq <= 0) {
        freqs.fill(peekFreq, d1, a1);
      } else {
        // Geometric ramp: baseFreq * R^((t - delay) / attackDur).
        const ratio = peekFreq / baseFreq;
        fillGeometricRamp(
          freqs,
          d1,
          a1,
          baseFreq * Math.pow(ratio, (d1 * invSr - delay) / attackDur),
          Math.pow(ratio, invSr / attackDur),
        );
      }
    }
    if (h1 > a1) freqs.fill(peekFreq, a1, h1);
    if (dec1 > h1) {
      if (peekFreq <= 0) {
        freqs.fill(sustainFreq, h1, dec1);
      } else {
        const ratio = sustainFreq / peekFreq;
        fillGeometricRamp(
          freqs,
          h1,
          dec1,
          peekFreq * Math.pow(ratio, (h1 * invSr - holdEnd) / decayDur),
          Math.pow(ratio, invSr / decayDur),
        );
      }
    }
    if (relStart > dec1) freqs.fill(sustainFreq, dec1, relStart);
    if (relStart < length && noteOffTime != null) {
      // exponentialRamp freqAtNoteOff -> baseFreq over releaseModEnv
      if (releaseDur <= 0 || freqAtNoteOff <= 0) {
        freqs.fill(baseFreq, relStart, length);
      } else {
        const r1 = Math.max(
          relStart,
          Math.min(length, idx(noteOffTime + releaseDur)),
        );
        if (r1 > relStart) {
          const ratio = baseFreq / freqAtNoteOff;
          fillGeometricRamp(
            freqs,
            relStart,
            r1,
            freqAtNoteOff *
              Math.pow(ratio, (relStart * invSr - noteOffTime) / releaseDur),
            Math.pow(ratio, invSr / releaseDur),
          );
        }
        if (length > r1) freqs.fill(baseFreq, r1, length);
      }
    }
    // modLFO -> filter cutoff (cents), as in none/worklet. TA previously
    // dropped this destination entirely.
    if ((voiceParams.modLfoToFilterFc ?? 0) !== 0) {
      const f = this.centToHz(voiceParams.freqModLFO ?? 0);
      const d = voiceParams.delayModLFO ?? 0;
      if (f > 0) {
        // 2^(cents/1200), cents = depth * triWave(...): geometric
        // between kinks; clamp bounds match clampCutoffFrequency.
        multiplyTriWaveExpFactor(
          freqs,
          Math.max(0, Math.ceil(d * sampleRate)),
          length,
          voiceParams.modLfoToFilterFc ?? 0,
          f,
          d,
          sampleRate,
          Math.LN2 / 1200,
          20,
          20000,
        );
      }
    }
    return freqs;
  }

  // RBJ cookbook lowpass coefficients (normalized a0=1).
  protected biquadLowpassCoeffs(
    freq: number,
    q: number,
    sampleRate: number,
  ): { b0: number; b1: number; b2: number; a1: number; a2: number } {
    const nyquist = sampleRate * 0.5;
    let f = freq;
    if (f < 1) f = 1;
    if (f > nyquist - 1) f = nyquist - 1;
    const w0 = 2 * Math.PI * f / sampleRate;
    const cosw0 = Math.cos(w0);
    const sinw0 = Math.sin(w0);
    const alpha = sinw0 / (2 * Math.max(q, 0.001));
    const b0n = (1 - cosw0) * 0.5;
    const b1n = 1 - cosw0;
    const b2n = (1 - cosw0) * 0.5;
    const a0 = 1 + alpha;
    const a1n = -2 * cosw0;
    const a2n = 1 - alpha;
    const invA0 = 1 / a0;
    return {
      b0: b0n * invA0,
      b1: b1n * invA0,
      b2: b2n * invA0,
      a1: a1n * invA0,
      a2: a2n * invA0,
    };
  }

  // Lazily instantiate sc_render_sample on the main thread.
  // Fire-and-forget: callers check renderWasmReady and stay on the JS
  // loop until it is ready. Old embedded binaries without
  // sc_render_sample are detected once and never retried.
  protected warmupRenderWasm(): void {
    if (
      this.renderWasmReady || this.renderWasmInitStarted ||
      this.renderWasmUnavailable
    ) return;
    this.renderWasmInitStarted = true;
    if (
      !SYNTH_CORE_WASM_BASE64 ||
      SYNTH_CORE_WASM_BASE64.startsWith("PLACEHOLDER")
    ) {
      this.renderWasmUnavailable = true;
      return;
    }
    try {
      const bin = atob(SYNTH_CORE_WASM_BASE64);
      const bytes = new Uint8Array(bin.length);
      for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
      // NOTE: do not use `WebAssembly.instantiate(bytes, {})` here.
      // With a Uint8Array, Deno's overload resolution picks
      // Promise<Instance>, so `r.instance` fails type-check (TS2339);
      // compile + new Instance is unambiguous.
      WebAssembly.compile(bytes).then((module) => {
        const instance = new WebAssembly.Instance(module, {});
        const exp = instance.exports as unknown as {
          sc_render_sample?: (...args: number[]) => void;
          memory: WebAssembly.Memory;
        };
        if (typeof exp.sc_render_sample !== "function") {
          this.renderWasmUnavailable = true;
          return;
        }
        this.renderWasmExports = exp as {
          sc_render_sample: (...args: number[]) => void;
          memory: WebAssembly.Memory;
        };
        this.renderWasmReady = true;
      }).catch(() => {
        this.renderWasmUnavailable = true;
      });
    } catch {
      this.renderWasmUnavailable = true;
    }
  }

  // Single-note render via sc_render_sample. Returns true when WASM
  // rendered the whole note, false to fall back to the JS loop.
  // Layout mirrors the worker's wasmRenderSample (bake-worker-pool.ts):
  // dest channels, then source channels, then gains / filterFreqs /
  // rateMultipliers, starting at byte offset 65536.
  protected tryRenderSampleWasm(
    srcBuffer: AudioBuffer,
    dest: AudioBuffer,
    playbackRate: number,
    isLoop: boolean,
    loopStartSrc: number,
    loopEndSrc: number,
    startOffsetSrc: number,
    gains: Float32Array,
    filterFreqs: Float32Array | null,
    filterQ: number,
    rateMultipliers: Float32Array | null,
  ): boolean {
    const exp = this.renderWasmExports;
    if (!exp || !this.renderWasmReady) return false;
    try {
      const memory = exp.memory;
      const destLen = dest.length;
      const srcChCount = srcBuffer.numberOfChannels;
      const destChCount = dest.numberOfChannels;
      const f32Bytes = 4;
      let cursor = 65536;
      const destPtrs: number[] = [];
      const srcPtrs: number[] = [];
      for (let c = 0; c < destChCount; c++) {
        destPtrs.push(cursor);
        cursor += destLen * f32Bytes;
      }
      const srcChannels: Float32Array[] = new Array(srcChCount);
      for (let c = 0; c < srcChCount; c++) {
        srcChannels[c] = srcBuffer.getChannelData(c);
        srcPtrs.push(cursor);
        cursor += srcBuffer.length * f32Bytes;
      }
      const gainsPtr = cursor;
      cursor += gains.length * f32Bytes;
      let filterPtr = 0;
      if (filterFreqs) {
        filterPtr = cursor;
        cursor += filterFreqs.length * f32Bytes;
      }
      let ratePtr = 0;
      if (rateMultipliers) {
        ratePtr = cursor;
        cursor += rateMultipliers.length * f32Bytes;
      }
      const pagesNeeded = Math.ceil((cursor + 65536) / 65536);
      const curPages = memory.buffer.byteLength / 65536;
      if (pagesNeeded > curPages) memory.grow(pagesNeeded - curPages);
      // Grow may detach old buffer views — only create views after grow.
      for (let c = 0; c < srcChCount; c++) {
        new Float32Array(memory.buffer, srcPtrs[c], srcBuffer.length)
          .set(srcChannels[c]);
      }
      new Float32Array(memory.buffer, gainsPtr, gains.length).set(gains);
      if (filterFreqs) {
        new Float32Array(memory.buffer, filterPtr, filterFreqs.length)
          .set(filterFreqs);
      }
      if (rateMultipliers) {
        new Float32Array(memory.buffer, ratePtr, rateMultipliers.length)
          .set(rateMultipliers);
      }
      for (let c = 0; c < destChCount; c++) {
        const sc = Math.min(c, srcChCount - 1);
        exp.sc_render_sample(
          destPtrs[c],
          destLen,
          srcPtrs[sc],
          srcBuffer.length,
          srcBuffer.sampleRate,
          dest.sampleRate,
          playbackRate,
          isLoop ? 1 : 0,
          loopStartSrc,
          loopEndSrc,
          startOffsetSrc,
          gainsPtr,
          filterPtr,
          filterQ,
          ratePtr,
        );
      }
      for (let c = 0; c < destChCount; c++) {
        dest.getChannelData(c).set(
          new Float32Array(memory.buffer, destPtrs[c], destLen),
        );
      }
      return true;
    } catch {
      return false;
    }
  }

  // Render pitched + looped sample, optional time-varying lowpass, then volume.
  // Graph order matches WebAudio: source -> biquad -> gain.
  protected renderSampleTypedArray(
    srcBuffer: AudioBuffer,
    dest: AudioBuffer,
    playbackRate: number,
    isLoop: boolean,
    loopStartSrc: number,
    loopEndSrc: number,
    startOffsetSrc: number,
    gains: Float32Array,
    filterFreqs: Float32Array | null,
    filterQ: number,
    // Optional per-sample rate multiplier relative to the constant
    // playbackRate (almost-simple pitch bend). Values are relative to the
    // onset wheel (onset → 1.0); null → constant rate (legacy simple path).
    rateMultipliers: Float32Array | null = null,
  ): void {
    const srcRate = srcBuffer.sampleRate;
    const destRate = dest.sampleRate;
    const destLen = dest.length;
    // WASM render for longer notes (same 2048 threshold as the worker);
    // short notes stay on the JS loop, and anything WASM cannot do
    // (old binary, not yet instantiated) falls through below.
    this.warmupRenderWasm();
    if (
      this.renderWasmReady &&
      destLen >= BakeWorkerPool.MIN_SAMPLES_FOR_RENDER &&
      this.tryRenderSampleWasm(
        srcBuffer,
        dest,
        playbackRate,
        isLoop,
        loopStartSrc,
        loopEndSrc,
        startOffsetSrc,
        gains,
        filterFreqs,
        filterQ,
        rateMultipliers,
      )
    ) return;
    const srcChCount = srcBuffer.numberOfChannels;
    const destChCount = dest.numberOfChannels;
    const srcChannels: Float32Array[] = new Array(srcChCount);
    for (let c = 0; c < srcChCount; c++) {
      srcChannels[c] = srcBuffer.getChannelData(c);
    }
    const srcLen = srcBuffer.length;
    const loopStartSample = loopStartSrc * srcRate;
    const loopEndSample = loopEndSrc * srcRate;
    const loopLenSample = loopEndSample - loopStartSample;
    const startSample = startOffsetSrc * srcRate;
    const baseStep = playbackRate * (srcRate / destRate);
    const useFilter = filterFreqs != null;
    const useRateCurve = rateMultipliers != null &&
      rateMultipliers.length >= destLen;

    for (let c = 0; c < destChCount; c++) {
      const dst = dest.getChannelData(c);
      const srcData = srcChannels[Math.min(c, srcChCount - 1)];
      let srcPos = startSample;
      let z1 = 0;
      let z2 = 0;
      let b0 = 1, b1 = 0, b2 = 0, a1 = 0, a2 = 0;
      let lastFreq = -1;
      for (let i = 0; i < destLen; i++) {
        let pos = srcPos;
        if (isLoop && loopLenSample > 0 && pos >= loopEndSample) {
          const over = pos - loopStartSample;
          pos = loopStartSample + (over % loopLenSample);
          if (pos < loopStartSample) pos += loopLenSample;
        }
        let x = 0;
        if (pos >= 0 && pos < srcLen - 1) {
          const i0 = Math.floor(pos);
          const frac = pos - i0;
          const s0 = srcData[i0];
          const s1 = srcData[i0 + 1];
          x = s0 + (s1 - s0) * frac;
        } else if (pos >= 0 && pos < srcLen) {
          x = srcData[Math.floor(pos)];
        }

        if (useFilter) {
          const freq = filterFreqs![i];
          // Update coeffs when frequency moves ~1% (cheap, stable enough for bake)
          if (lastFreq < 0 || Math.abs(freq - lastFreq) > lastFreq * 0.01) {
            const coef = this.biquadLowpassCoeffs(freq, filterQ, destRate);
            b0 = coef.b0;
            b1 = coef.b1;
            b2 = coef.b2;
            a1 = coef.a1;
            a2 = coef.a2;
            lastFreq = freq;
          }
          // Transposed Direct Form II
          const y = b0 * x + z1;
          z1 = b1 * x - a1 * y + z2;
          z2 = b2 * x - a2 * y;
          dst[i] = y * gains[i];
        } else {
          dst[i] = x * gains[i];
        }
        const step = useRateCurve ? baseStep * rateMultipliers![i] : baseStep;
        srcPos += step;
      }
    }
  }

  /**
   * Same as renderSampleTypedArray, but optionally offloads the per-sample
   * loop to the worker pool when useWorkerSimpleNoteBake is enabled and the
   * destination is long enough that postMessage overhead is amortized.
   *
   * Enabled for all modes including segment/chunk: instrumentation showed
   * main-thread note bake (not postMessage) was starving the mix path
   * (residual ≫ worker). Worker note bake frees the main event loop so mix
   * onmessage can complete promptly; miss bakes also parallelise across the
   * pool. Curve computation stays on main. Short notes below
   * MIN_SAMPLES_FOR_RENDER stay on main to avoid message overhead.
   */
  protected async renderSampleTypedArrayMaybeWorker(
    srcBuffer: AudioBuffer,
    dest: AudioBuffer,
    playbackRate: number,
    isLoop: boolean,
    loopStartSrc: number,
    loopEndSrc: number,
    startOffsetSrc: number,
    gains: Float32Array | null,
    filterFreqs: Float32Array | null,
    filterQ: number,
    rateMultipliers: Float32Array | null = null,
    gainSpec?: RenderSampleParams["gainSpec"],
    filterSpec?: RenderSampleParams["filterSpec"],
    rateSpec?: RenderSampleParams["rateSpec"],
  ): Promise<void> {
    // Same live residual issue as tile mix: worker finishes in tens of ms but
    // main may not process onmessage for seconds → missBake multi-second.
    // Prefer main during live for short notes unless preferWorkerBakeDuringLive.
    // Exception: almost-simple pitch-bend rate curves on long notes — main
    // variable-rate loops can block 1–2s, so allow worker even while live.
    const liveRealtime = this.isPlaying && !this.chunkPrerollActive;
    const longBend = rateMultipliers != null &&
      dest.length >= BakeWorkerPool.MIN_SAMPLES_FOR_RENDER;
    const useWorker = (!liveRealtime || longBend ||
      this.preferWorkerBakeDuringLive) &&
      this.useWorkerSimpleNoteBake &&
      dest.length >= BakeWorkerPool.MIN_SAMPLES_FOR_RENDER &&
      typeof Worker !== "undefined";

    if (!useWorker) {
      this.renderSampleTypedArray(
        srcBuffer,
        dest,
        playbackRate,
        isLoop,
        loopStartSrc,
        loopEndSrc,
        startOffsetSrc,
        gains ??
          buildGainCurveFromSpec(gainSpec!, dest.length, dest.sampleRate),
        filterFreqs ??
          (filterSpec
            ? buildFilterCurveFromSpec(filterSpec, dest.length, dest.sampleRate)
            : null),
        filterQ,
        rateSpec
          ? buildRateCurveFromSpec(
            rateSpec,
            rateMultipliers,
            dest.length,
            dest.sampleRate,
          )
          : rateMultipliers,
      );
      return;
    }

    try {
      const srcChCount = srcBuffer.numberOfChannels;
      const srcChannels: Float32Array[] = new Array(srcChCount);
      for (let c = 0; c < srcChCount; c++) {
        // slice so transferable path does not detach live AudioBuffer channels
        // unless useWorkerTransferable is explicitly true *and* we accept that
        // the source AudioBuffer becomes unusable (we always slice here for
        // safety — sample tables are shared across many notes).
        srcChannels[c] = srcBuffer.getChannelData(c).slice();
      }
      // gains / filterFreqs are single-use curves; transferable is safe.
      const gainsCopy = gains
        ? (this.useWorkerTransferable ? gains : gains.slice())
        : undefined;
      const filterCopy = filterFreqs
        ? (this.useWorkerTransferable ? filterFreqs : filterFreqs.slice())
        : null;

      const pool = this.getBakeWorkerPool();
      const rateCopy = rateMultipliers
        ? (this.useWorkerTransferable
          ? rateMultipliers
          : rateMultipliers.slice())
        : null;
      const result = await pool.renderSample(
        {
          srcChannels,
          srcRate: srcBuffer.sampleRate,
          destRate: dest.sampleRate,
          destLen: dest.length,
          destChCount: dest.numberOfChannels as 1 | 2,
          playbackRate,
          isLoop,
          loopStartSrc,
          loopEndSrc,
          startOffsetSrc,
          gains: gainsCopy,
          gainSpec,
          filterSpec,
          filterFreqs: filterCopy,
          filterQ,
          rateMultipliers: rateCopy,
          rateSpec,
        },
        this.useWorkerTransferable,
      );

      this.rateCurveWorkerMsSum += result.rateMs ?? 0;
      for (let c = 0; c < dest.numberOfChannels; c++) {
        dest.getChannelData(c).set(result.channels[c]);
      }
    } catch (err) {
      if (this.debug) {
        console.warn(
          "[midy] worker simple-note render failed, falling back to main",
          err,
        );
      }
      this.renderSampleTypedArray(
        srcBuffer,
        dest,
        playbackRate,
        isLoop,
        loopStartSrc,
        loopEndSrc,
        startOffsetSrc,
        gains ??
          buildGainCurveFromSpec(gainSpec!, dest.length, dest.sampleRate),
        filterFreqs ??
          (filterSpec
            ? buildFilterCurveFromSpec(filterSpec, dest.length, dest.sampleRate)
            : null),
        filterQ,
        rateSpec
          ? buildRateCurveFromSpec(
            rateSpec,
            rateMultipliers,
            dest.length,
            dest.sampleRate,
          )
          : rateMultipliers,
      );
    }
  }

  // Create an empty AudioBuffer on the live context (for TypedArray mix dest).
  protected createEmptyBuffer(
    numberOfChannels: number,
    length: number,
    sampleRate: number,
  ): AudioBuffer {
    return this.audioContext.createBuffer(numberOfChannels, length, sampleRate);
  }

  // Peak-normalize an AudioBuffer in place so the absolute peak is at most
  // PEAK_TARGET (0.95). Used by audio (final mix) offline renders.
  // Linear gain only scales *down* when needed -- quiet material is unchanged.
  // Not used for realtime chunk windows (softClamp) or segment tiles
  // (polyphony pre-gain + softClamp) -- independent per-tile peakNormalize
  // would silence dense glissandi / chords.
  peakNormalizeBuffer(buffer: AudioBuffer, peakTarget = 0.95): void {
    const channels = buffer.numberOfChannels;
    const length = buffer.length;
    let peak = 0;
    for (let ch = 0; ch < channels; ch++) {
      const data = buffer.getChannelData(ch);
      for (let i = 0; i < length; i++) {
        const a = data[i] < 0 ? -data[i] : data[i];
        if (a > peak) peak = a;
      }
    }
    if (peak <= peakTarget || peak === 0) return;
    const scale = peakTarget / peak;
    for (let ch = 0; ch < channels; ch++) {
      const data = buffer.getChannelData(ch);
      for (let i = 0; i < length; i++) {
        data[i] *= scale;
      }
    }
  }

  async preloadSamples(): Promise<void> {
    // Start the main-thread WASM render instance early so it is ready
    // by the first bake; renderSampleTypedArray falls back to JS until then.
    this.warmupRenderWasm();
    if (this.voiceCounter.size === 0) this.cacheVoiceIds();
    const entries = this.preloadEntries;
    const cache = this.rawAudioBufferCache;
    const tasks = new Array<Promise<AudioBuffer>>(entries.length);
    let taskCount = 0;
    for (let i = 0; i < entries.length; i++) {
      const entry = entries[i];
      if (cache.has(entry.audioBufferId)) continue;
      tasks[taskCount++] = this.getRawAudioBuffer(
        entry.audioBufferId,
        entry.voiceParams,
      );
    }
    if (taskCount > 0) {
      tasks.length = taskCount;
      await Promise.all(tasks);
    }
    // Worklet: push PCM into the processor before play. Loading large samples
    // mid-song on the worklet thread starves process() and sounds like the
    // dense passages go silent until traffic thins out.
    // segment/chunk hybrid only needs uploads when classification left leftovers.
    // Skip entirely when AudioWorklet is unusable (OfflineAudioContext export).
    if (!isAudioWorkletUsable(this.audioContext)) return;
    if (this.cacheMode === "worklet") {
      await this.preloadWorkletSamples();
    } else if (
      isTiledCacheMode(this.cacheMode) && this.hasWorkletHybridCandidates()
    ) {
      await this.preloadWorkletSamples();
    }
  }

  /**
   * Upload every preload entry's PCM into WorkletEngine. Safe to call more
   * than once; already-loaded sampleIds are skipped.
   */
  async preloadWorkletSamples(): Promise<void> {
    if (!isAudioWorkletUsable(this.audioContext)) {
      if (this.debug) {
        console.log(
          "[worklet] preloadWorkletSamples skipped (AudioWorklet unusable)",
        );
      }
      return;
    }
    const entries = this.preloadEntries;
    if (entries.length === 0) {
      if (this.debug) {
        console.log("[worklet] preloadWorkletSamples: no preloadEntries");
      }
      return;
    }
    const engine = await this.ensureWorkletEngine();
    const t0 = performance.now();
    let uploaded = 0;
    let skipped = 0;
    // Sequential posts keep the worklet message queue from exploding with
    // multi-MB structured clones of every unique sample at once.
    for (let i = 0; i < entries.length; i++) {
      const entry = entries[i];
      if (engine.hasSample(entry.audioBufferId)) {
        skipped++;
        continue;
      }
      await this.uploadWorkletSample(
        engine,
        entry.audioBufferId,
        entry.voiceParams,
      );
      uploaded++;
      // Yield so decode + clone bursts do not freeze the main thread.
      if ((i & 7) === 7) {
        await new Promise<void>((r) => setTimeout(r, 0));
      }
    }
    const ms = performance.now() - t0;
    engine.log(
      `preloadWorkletSamples entries=${entries.length}` +
        ` uploaded=${uploaded} skipped=${skipped} ${ms.toFixed(1)}ms`,
    );
    if (this.debug) {
      console.log(
        `[worklet] preload done entries=${entries.length}` +
          ` uploaded=${uploaded} skipped=${skipped} ${ms.toFixed(1)}ms`,
      );
    }
  }

  /** In-flight worklet sample uploads (coalesce concurrent noteOns). */
  private workletSampleUploads = new Map<number, Promise<void>>();

  protected uploadWorkletSample(
    engine: WorkletEngine,
    sampleId: number,
    voiceParams: NonNullable<TNote["voiceParams"]>,
  ): Promise<void> {
    if (engine.hasSample(sampleId)) return Promise.resolve();
    let pending = this.workletSampleUploads.get(sampleId);
    if (pending) return pending;
    pending = (async () => {
      try {
        const audioBuffer = await this.getRawAudioBuffer(sampleId, voiceParams);
        if (!audioBuffer || engine.hasSample(sampleId)) return;
        const pcmL = audioBuffer.getChannelData(0);
        const pcmR = audioBuffer.numberOfChannels > 1
          ? audioBuffer.getChannelData(1)
          : null;
        const loop = (voiceParams.sampleModes & 1) === 1 &&
          voiceParams.loopEnd > voiceParams.loopStart;
        let loopStart = 0;
        let loopEnd = audioBuffer.length;
        if (loop) {
          loopStart = Math.max(
            0,
            Math.min(audioBuffer.length - 1, voiceParams.loopStart | 0),
          );
          loopEnd = Math.max(
            loopStart + 1,
            Math.min(audioBuffer.length, voiceParams.loopEnd | 0),
          );
        }
        engine.loadSample(
          sampleId,
          pcmL,
          pcmR,
          audioBuffer.sampleRate,
          loopStart,
          loopEnd,
          loop,
          voiceParams.sampleModes === 3,
        );
      } finally {
        this.workletSampleUploads.delete(sampleId);
      }
    })();
    this.workletSampleUploads.set(sampleId, pending);
    return pending;
  }

  // -------------------------------------------------------------------------
  // Offline note buffers (simple / complex) & entry bake
  // -------------------------------------------------------------------------

  // Reset hit/miss / peak counters. Called at the beginning of start() so
  // each play reports rates for that run only (including prewarm).
  resetNoteCacheHitStats(): void {
    this.simpleNoteCacheHits = 0;
    this.simpleNoteCacheMisses = 0;
    this.complexNoteCacheHits = 0;
    this.complexNoteCacheMisses = 0;
    this.complexNoteCacheUniqueBakes = 0;
    this.simpleNoteCachePeakSize = this.simpleNoteBufferCache.size;
    this.complexNoteCachePeakSize = this.complexNoteBufferCache.size;
    this.simpleNoteCachePrewarmMisses = 0;
    this.noteCacheStatsInPrewarm = false;
    this.resetChunkPipelineStats();
  }

  protected resetChunkPipelineStats(): void {
    this.chunkBakeCount = 0;
    this.chunkBakeSumMs = 0;
    this.chunkBakeMaxMs = 0;
    this.chunkBakeSamplesMs = [];
    this.chunkPureTaTiles = 0;
    this.chunkOacTiles = 0;
    this.chunkOacFromMiss = 0;
    this.chunkOacFromComplexLegacy = 0;
    this.chunkOacFromNoTa = 0;
    this.chunkStarts = 0;
    this.chunkLateStarts = 0;
    this.chunkLateSumMs = 0;
    this.chunkLateMaxMs = 0;
    this.chunkDroppedLate = 0;
    this.chunkLiveColdTiles = 0;
    this.chunkLiveColdMissNotes = 0;
    this.chunkLiveColdMissBakeMs = 0;
    this.chunkLiveColdMaxMissNotes = 0;
    this.chunkLiveColdMaxMissRatio = 0;
    this.chunkGateWaitSumMs = 0;
    this.chunkGateWaitMaxMs = 0;
    this.chunkWorkSumMs = 0;
    this.chunkGateWaitEnterCount = 0;
    this.chunkGateWaitDepthSum = 0;
    this.chunkGateWaitDepthMax = 0;
    this.chunkGateReasonActiveFull = 0;
    this.chunkGateReasonMixAwaiting = 0;
    this.chunkGateReasonHorizon = 0;
    this.chunkGateReasonPassBudget = 0;
    this.chunkGateReasonLiveOfflineHold = 0;
    this.chunkGateWaitSamplesMs = [];
    this.chunkMixOverheadSumMs = 0;
    this.chunkMixOverheadMaxMs = 0;
    this.chunkMixHighOverheadTiles = 0;
    // noteBake path* counters intentionally NOT cleared here: playNotes()
    // calls resetAllStates() before start() prints noteBake-summary.
    // They are reset once at the beginning of each start() instead.
    this.liveMixOnMainCount = 0;
    this.liveMixWorkerCount = 0;
    this.liveMixSkipNotRealtime = 0;
    this.chunkBakeSimpleSumMs = 0;
    this.chunkBakeComplexSumMs = 0;
    this.chunkBakeMixSumMs = 0;
    this.chunkBakeOacSumMs = 0;
    this.simpleBakeDetailNotes = 0;
    this.simpleBakeDetailSamples = 0;
    this.simpleBakeEnvSumMs = 0;
    this.simpleBakeAllocSumMs = 0;
    this.simpleBakeSampleSumMs = 0;
    this.simpleBakePanSumMs = 0;
    this.simpleBakeFilterNotes = 0;
    this.rateCurveWorkerMsSum = 0;
    this.simpleMissPathSyncNotes = 0;
    this.simpleMissPathWorkerBatchNotes = 0;
    this.simpleMissPathWorkerBatchJobs = 0;
    this.simpleMissPathSerialNotes = 0;
    this.simpleMissPathSerialMs = 0;
    this.simpleMissPathWorkerBatchMs = 0;
    this.simpleMissPathSyncMs = 0;
    this.chunkMixPrepareSumMs = 0;
    this.chunkMixAwaitSumMs = 0;
    this.chunkMixWorkerSumMs = 0;
    this.chunkMixCombineSumMs = 0;
    this.chunkMixParallelTiles = 0;
    this.chunkMixTimeSplitTiles = 0;
    this.chunkMixSharedTiles = 0;
    this.chunkMixPartsSum = 0;
    this.chunkMixDestSumParallel = 0;
    this.chunkMixDestSumSerial = 0;
    this.chunkMixSerialTiles = 0;
    this.chunkMixWorkerFallbackTiles = 0;
    this.chunkMixQueueSumMs = 0;
    this.chunkMixPostSumMs = 0;
    this.chunkMixResidualSumMs = 0;
    this.chunkMixResidualSamplesMs = [];
    this.chunkMixHighResidualTiles = 0;
    this.mixResidualWarnCount = 0;
    this.mixResClassPathWait = 0;
    this.mixResClassWorker = 0;
    this.mixResClassPrepare = 0;
    this.mixResClassMixed = 0;
    this.mixResHighDeferredSum = 0;
    this.mixResHighDeferredPeak = 0;
    this.mixResHighChunkBakeSum = 0;
    this.mixResHighChunkBakePeak = 0;
    this.mixResAfterAwaitSumMs = 0;
    this.mixResCorrN = 0;
    this.mixResCorrSumR = 0;
    this.mixResCorrSumE = 0;
    this.mixResCorrSumS = 0;
    this.mixResCorrSumRE = 0;
    this.mixResCorrSumRS = 0;
    this.mixResCorrSumE2 = 0;
    this.mixResCorrSumS2 = 0;
    this.mixResCorrSumR2 = 0;
    this.chunkMixCopyBackSumMs = 0;
    this.chunkMixMainSumMs = 0;
    this.chunkMixWorkerTiles = 0;
    this.chunkMixMainTiles = 0;
    this.chunkMixEntriesSum = 0;
    this.chunkMixPrepareSliceSumMs = 0;
    this.chunkMixPrepareAssemblySumMs = 0;
    this.chunkMixPrepareSliceEntries = 0;
    this.chunkMixPrepareViewEntries = 0;
    this.chunkMixPrepareSliceBytes = 0;
    this.chunkMixPrepareCopySamples = 0;
    this.chunkMixPrepareSrcSamplesFull = 0;
    this.chunkMixPrepareUniqueBufSum = 0;
    this.chunkMixPrepareDupEntries = 0;
    this.chunkMixSamplesMs = [];
    this.chunkMixEntryCountSum = 0;
    this.chunkMixDestSamplesSum = 0;
    this.chunkMixSrcSamplesSum = 0;
    this.chunkMixMaxMs = 0;
    // [diag] reset throttle counters each play
    this.tileBakeDetailCount = 0;
    this.complexOneLogCount = 0;
    this.lastBacklogLogMs = 0;
    this.simpleCacheEvictLogCount = 0;
    this.mixPathLogCount = 0;
    this.chunkBakeNoteCountSum = 0;
    this.chunkBakeComplexCountSum = 0;
    this.chunkBakeSumNoteDuration = 0;
    this.chunkBakeSumCost = 0;
  }

  /**
   * [diag B] Per-tile bake breakdown. Always logs when workMs is high, the
   * tile has complex notes, or mixMs >= mixDetailMinMs; otherwise every
   * tileBakeDetailEveryN-th tile.
   *
   * Mix appendix is intentionally minimal: pure add vs everything else, plus
   * sample volume (the only scaling that should matter for += loops).
   */
  protected maybeLogTileBakeDetail(d: {
    chunkStart: number;
    notes: number;
    simple: number;
    complex: number;
    missBakes: number;
    missDirect: number;
    bufSec: number;
    simpleMs: number;
    complexMs: number;
    mixMs: number;
    gateWaitMs: number;
    workMs: number;
    usedWorker: boolean;
    pureTa: boolean;
    cost: number;
    oacMs?: number;
    /** Pure multiply-add time (workerMs or mainMs). */
    mixAddMs?: number;
    mixEntryCount?: number;
    mixSrcSamplesSum?: number;
  }): void {
    // Play-time tile lines: debugDetail only.
    if (!this.debug || !this.debugDetail) return;
    this.tileBakeDetailCount++;
    const every = Math.max(1, this.tileBakeDetailEveryN | 0);
    const mixHeavy = d.mixMs >= this.mixDetailMinMs;
    const heavy = d.workMs >= this.tileBakeDetailMinMs || d.complex > 0 ||
      (d.oacMs != null && d.oacMs > 0) || mixHeavy;
    if (!heavy && (this.tileBakeDetailCount % every) !== 0) return;
    let line = `[midy] tile-bake-detail | start=${d.chunkStart.toFixed(2)}s ` +
      `notes=${d.notes} simple=${d.simple} complex=${d.complex} ` +
      `missBakes=${d.missBakes} missDirect=${d.missDirect} ` +
      `bufSec=${d.bufSec.toFixed(2)} cost=${d.cost.toFixed(1)} ` +
      `simpleMs=${d.simpleMs.toFixed(1)} complexMs=${d.complexMs.toFixed(1)} ` +
      `mixMs=${d.mixMs.toFixed(1)} oacMs=${(d.oacMs ?? 0).toFixed(1)} ` +
      `gateWait=${d.gateWaitMs.toFixed(1)} workMs=${d.workMs.toFixed(1)} ` +
      `workerMix=${d.usedWorker} path=${d.pureTa ? "pureTA" : "oac"} ` +
      `n=${this.tileBakeDetailCount}`;
    if (d.mixAddMs != null) {
      const add = d.mixAddMs;
      const overhead = Math.max(0, d.mixMs - add);
      const entries = d.mixEntryCount ?? 0;
      const src = d.mixSrcSamplesSum ?? 0;
      const msPerMSrc = src > 0 ? (add / src) * 1e6 : 0;
      line += ` | mix: add=${add.toFixed(1)} overhead=${overhead.toFixed(1)} ` +
        `entries=${entries} srcSum=${src} ms/Msrc=${msPerMSrc.toFixed(2)}`;
    }
    console.warn(line);
  }

  protected recordChunkBake(
    ms: number,
    pureTa: boolean,
    parts?: {
      simpleMs?: number;
      complexMs?: number;
      mixMs?: number;
      oacMs?: number;
      /** Ms waiting for maxConcurrentChunkBakes before work started. */
      gateWaitMs?: number;
      noteCount?: number;
      complexCount?: number;
      sumNoteDuration?: number;
      cost?: number;
      chunkStart?: number;
      bufferDuration?: number;
      simpleHits?: number;
      /** Cache misses baked via getSimpleNoteBuffer (TypedArray path). */
      simpleMissesBaked?: number;
      /** Simple notes still on the shared OAC miss path (not pre-baked). */
      simpleMissesDirect?: number;
      topNoteDuration?: number;
      topReleaseTail?: number;
      /** Per-tile complex automation multi-label counts. */
      cxBend?: number;
      cxPan?: number;
      cxMod?: number;
      cxGain?: number;
      cxOtherCc?: number;
      cxSysEx?: number;
      cxPc?: number;
      /**
       * Simple-phase breakdown (sum of per-note times; may exceed simpleMs
       * wall under Promise.all). lookup = cache get + optional inflight await;
       * awaitInflight = portion of lookup spent on in-flight bake Promise;
       * missBake = getSimpleNoteBuffer on cache miss.
       */
      simpleLookupMs?: number;
      simpleAwaitInflightMs?: number;
      simpleMissBakeMs?: number;
      /** Per-tile mix phase timings from mixEntriesToBuffer. */
      mixPrepareMs?: number;
      mixAwaitMs?: number;
      mixQueueMs?: number;
      mixPostMs?: number;
      mixWorkerMs?: number;
      mixResidualMs?: number;
      mixCopyBackMs?: number;
      mixMainMs?: number;
      mixUsedWorker?: boolean;
      mixEntryCount?: number;
      mixDestSamples?: number;
      mixSrcSamplesSum?: number;
      mixTransferable?: boolean;
      mixAfterAwaitMs?: number;
      mixChunkBakeActive?: number;
      mixOfflineRenderActive?: number;
      mixDeferredBakes?: number;
      mixCombineMs?: number;
      mixParts?: number;
      mixTimeSplit?: boolean;
      /** SAB in-place dest (MixResult.shared / MixTileDetail.shared). */
      mixShared?: boolean;
    },
  ): void {
    this.chunkBakeCount++;
    this.chunkBakeSumMs += ms;
    const prevMax = this.chunkBakeMaxMs;
    const isNewMax = ms > prevMax;
    if (isNewMax) this.chunkBakeMaxMs = ms;
    const gw = parts?.gateWaitMs ?? 0;
    this.chunkGateWaitSumMs += gw;
    if (gw > this.chunkGateWaitMaxMs) this.chunkGateWaitMaxMs = gw;
    this.chunkWorkSumMs += ms;
    if (pureTa) this.chunkPureTaTiles++;
    else this.chunkOacTiles++;
    if (parts) {
      this.chunkBakeSimpleSumMs += parts.simpleMs ?? 0;
      this.chunkBakeComplexSumMs += parts.complexMs ?? 0;
      this.chunkBakeMixSumMs += parts.mixMs ?? 0;
      this.chunkBakeOacSumMs += parts.oacMs ?? 0;
      this.chunkBakeNoteCountSum += parts.noteCount ?? 0;
      this.chunkBakeComplexCountSum += parts.complexCount ?? 0;
      this.chunkBakeSumNoteDuration += parts.sumNoteDuration ?? 0;
      this.chunkBakeSumCost += parts.cost ?? 0;
      // Mix cost-model samples (entries / dest / src → ms).
      const mixMs = parts.mixMs ?? 0;
      if (mixMs > this.chunkMixMaxMs) this.chunkMixMaxMs = mixMs;
      const mixSamples = this.chunkMixSamplesMs;
      if (mixSamples.length < Player.CHUNK_BAKE_SAMPLE_CAP) {
        mixSamples.push(mixMs);
      } else {
        const j = (Math.random() * this.chunkBakeCount) | 0;
        if (j < mixSamples.length) mixSamples[j] = mixMs;
      }
      if (parts.mixEntryCount != null) {
        this.chunkMixEntryCountSum += parts.mixEntryCount;
      }
      if (parts.mixDestSamples != null) {
        this.chunkMixDestSamplesSum += parts.mixDestSamples;
      }
      if (parts.mixSrcSamplesSum != null) {
        this.chunkMixSrcSamplesSum += parts.mixSrcSamplesSum;
      }
    }
    const samples = this.chunkBakeSamplesMs;
    if (samples.length < Player.CHUNK_BAKE_SAMPLE_CAP) {
      samples.push(ms);
    } else {
      const j = (Math.random() * this.chunkBakeCount) | 0;
      if (j < samples.length) samples[j] = ms;
    }

    // Live cold tile: schedule may be on-time (late=0) while simple notes
    // miss inside the tile — audible thin/silence without dropped counters.
    {
      const live = this.isPlaying && !this.chunkPrerollActive;
      const missBake = parts?.simpleMissesBaked ?? 0;
      if (live && missBake > 0) {
        const hits = parts?.simpleHits ?? 0;
        const missDirect = parts?.simpleMissesDirect ?? 0;
        const simpleTotal = hits + missBake + missDirect;
        const ratio = simpleTotal > 0 ? missBake / simpleTotal : 0;
        const sMissBake = parts?.simpleMissBakeMs ?? 0;
        this.chunkLiveColdTiles++;
        this.chunkLiveColdMissNotes += missBake;
        this.chunkLiveColdMissBakeMs += sMissBake;
        if (missBake > this.chunkLiveColdMaxMissNotes) {
          this.chunkLiveColdMaxMissNotes = missBake;
        }
        if (ratio > this.chunkLiveColdMaxMissRatio) {
          this.chunkLiveColdMaxMissRatio = ratio;
        }
        const logMiss = missBake >= this.liveColdTileLogMinMisses ||
          ratio >= this.liveColdTileLogMinRatio ||
          sMissBake >= this.liveColdTileLogMinMs;
        if (this.debug && logMiss) {
          console.warn(
            `[midy] live-cold-tile | start=${
              (parts?.chunkStart ?? 0).toFixed(2)
            }s ` +
              `notes=${parts?.noteCount ?? "?"} ` +
              `hits=${hits} missBake=${missBake} missDirect=${missDirect} ` +
              `missRatio=${(ratio * 100).toFixed(0)}% ` +
              `missBakeMs=${sMissBake.toFixed(0)} work=${ms.toFixed(1)}ms`,
          );
        }
      }
    }

    const thr = this.chunkBakeHeavyThresholdMs;
    if (thr > 0 && ms >= thr) {
      const p = parts ?? {};
      const simpleMs = p.simpleMs ?? 0;
      const complexMs = p.complexMs ?? 0;
      const mixMs = p.mixMs ?? 0;
      const oacMs = p.oacMs ?? 0;
      const gateWaitMs = p.gateWaitMs ?? 0;
      // workMs is renderChunkBuffer wall time (excludes gate queue wait).
      const workMs = ms;
      let dominant = "other";
      let domMs = 0;
      const phases: [string, number][] = [
        ["simple", simpleMs],
        ["complex", complexMs],
        ["mix", mixMs],
        ["oac", oacMs],
      ];
      for (let i = 0; i < phases.length; i++) {
        if (phases[i][1] > domMs) {
          domMs = phases[i][1];
          dominant = phases[i][0];
        }
      }
      // Call out queue delay when it exceeds the heaviest work phase.
      if (gateWaitMs > workMs && gateWaitMs > domMs) {
        dominant = "gateWait";
        domMs = gateWaitMs;
      }
      const hits = p.simpleHits ?? 0;
      const missBake = p.simpleMissesBaked ?? 0;
      const missDirect = p.simpleMissesDirect ?? 0;
      const simpleTotal = hits + missBake + missDirect;
      const sLookup = p.simpleLookupMs ?? 0;
      const sAwaitInf = p.simpleAwaitInflightMs ?? 0;
      const sMissBake = p.simpleMissBakeMs ?? 0;
      const mixWorker = p.mixUsedWorker === true;
      const mixLine = mixWorker
        ? `mixDetail: prepare=${(p.mixPrepareMs ?? 0).toFixed(0)}ms ` +
          `await=${(p.mixAwaitMs ?? 0).toFixed(0)}ms ` +
          `queue=${(p.mixQueueMs ?? 0).toFixed(0)}ms ` +
          `post=${(p.mixPostMs ?? 0).toFixed(0)}ms ` +
          `worker=${(p.mixWorkerMs ?? 0).toFixed(0)}ms ` +
          `combine=${(p.mixCombineMs ?? 0).toFixed(2)}ms ` +
          `residual=${(p.mixResidualMs ?? 0).toFixed(0)}ms ` +
          `afterAwait=${(p.mixAfterAwaitMs ?? 0).toFixed(1)}ms ` +
          `copyBack=${(p.mixCopyBackMs ?? 0).toFixed(0)}ms | ` +
          `entries=${p.mixEntryCount ?? "?"} destSamples=${
            p.mixDestSamples ?? "?"
          } ` +
          `srcSamplesSum=${p.mixSrcSamplesSum ?? "?"} ` +
          `parts=${p.mixParts ?? 1} timeSplit=${p.mixTimeSplit === true} ` +
          `shared=${p.mixShared === true} ` +
          `transferable=${p.mixTransferable ?? "?"} | ` +
          `concurrent: chunkBake=${p.mixChunkBakeActive ?? "?"} ` +
          `offline=${p.mixOfflineRenderActive ?? "?"} ` +
          `deferred=${p.mixDeferredBakes ?? "?"}`
        : p.mixUsedWorker === false
        ? `mixDetail: main=${(p.mixMainMs ?? 0).toFixed(0)}ms`
        : "";
      // debug alone (not debugDetail): bakeMax spike hunting in normal bench.
      if (this.debug) {
        console.warn(
          `[midy] chunk-heavy | work=${workMs.toFixed(1)}ms ` +
            `newMax=${isNewMax ? 1 : 0} ` +
            `e2e=${(gateWaitMs + workMs).toFixed(0)}ms ` +
            `gateWait=${gateWaitMs.toFixed(0)}ms ` +
            `dominant=${dominant} path=${pureTa ? "pureTA" : "oac"} ` +
            `start=${(p.chunkStart ?? 0).toFixed(2)}s ` +
            `notes=${p.noteCount ?? "?"} complex=${p.complexCount ?? "?"} | ` +
            `simple: hits=${hits} missBake=${missBake} missDirect=${missDirect} ` +
            `total=${simpleTotal} | ` +
            `cx: bend=${p.cxBend ?? 0} pan=${p.cxPan ?? 0} mod=${
              p.cxMod ?? 0
            } ` +
            `gain=${p.cxGain ?? 0} otherCc=${p.cxOtherCc ?? 0} ` +
            `sysEx=${p.cxSysEx ?? 0} pc=${p.cxPc ?? 0} | ` +
            `sumDur=${(p.sumNoteDuration ?? 0).toFixed(2)}s ` +
            `bufDur=${(p.bufferDuration ?? 0).toFixed(2)}s ` +
            `cost=${(p.cost ?? 0).toFixed(2)} ` +
            `topNote=${(p.topNoteDuration ?? 0).toFixed(2)}s ` +
            `topRel=${(p.topReleaseTail ?? 0).toFixed(2)}s | ` +
            `parts: simple=${simpleMs.toFixed(0)}ms ` +
            `complex=${complexMs.toFixed(0)}ms ` +
            `mix=${mixMs.toFixed(0)}ms oac=${oacMs.toFixed(0)}ms | ` +
            `simpleDetail: lookup=${sLookup.toFixed(0)}ms ` +
            `awaitInflight=${sAwaitInf.toFixed(0)}ms ` +
            `missBake=${sMissBake.toFixed(0)}ms` +
            (mixLine ? ` | ${mixLine}` : ""),
        );
      }
    }
  }

  protected chunkBakePercentile(p: number): number {
    return this.percentileOf(this.chunkBakeSamplesMs, p);
  }

  protected chunkMixPercentile(p: number): number {
    return this.percentileOf(this.chunkMixSamplesMs, p);
  }

  private percentileOf(samples: number[], p: number): number {
    if (samples.length === 0) return 0;
    const sorted = samples.slice().sort((a, b) => a - b);
    const idx = Math.min(
      sorted.length - 1,
      Math.max(0, Math.ceil((p / 100) * sorted.length) - 1),
    );
    return sorted[idx];
  }

  protected noteCacheRecordSimpleHit(): void {
    this.simpleNoteCacheHits++;
  }

  protected noteCacheRecordSimpleMiss(): void {
    this.simpleNoteCacheMisses++;
    if (this.noteCacheStatsInPrewarm) this.simpleNoteCachePrewarmMisses++;
  }

  protected noteCacheRecordComplexHit(): void {
    this.complexNoteCacheHits++;
  }

  protected noteCacheRecordComplexMiss(): void {
    this.complexNoteCacheMisses++;
  }

  /**
   * Decrement remaining uses for a simple-note key. Does not free buffers
   * here — mix may still need the AudioBuffer / MixPcmCache entry in the
   * same turn. Actual free is {@link releasePastSimpleNoteCaches} (playhead)
   * and {@link cleanupMixPcmAfterTile} (one-shot PCM left in mixPcmCache).
   */
  protected releaseSimpleNoteIfExhausted(key: string): void {
    if (this.noteCacheStatsInPrewarm) return;
    if (this.loop) return;
    const rem = this.simpleNoteRemaining.get(key);
    if (rem === undefined) return;
    const next = rem - 1;
    if (next > 0) {
      this.simpleNoteRemaining.set(key, next);
      return;
    }
    this.simpleNoteRemaining.delete(key);
  }

  /** Decrement remaining uses for a complex-note key (buffer free is deferred). */
  protected releaseComplexNoteIfExhausted(key: string): void {
    if (this.noteCacheStatsInPrewarm) return;
    if (this.loop) return;
    const rem = this.complexNoteRemaining.get(key);
    if (rem === undefined) return;
    const next = rem - 1;
    if (next > 0) {
      this.complexNoteRemaining.set(key, next);
      return;
    }
    this.complexNoteRemaining.delete(key);
    // Complex keys are not re-sliced into mixPcmCache the same way; drop
    // settled buffers once remaining hits 0.
    const buf = this.complexNoteBufferCache.get(key);
    if (!(buf instanceof Promise)) {
      this.complexNoteBufferCache.delete(key);
    }
  }

  /** Settled AudioBuffers still retained by the simple-note cache. */
  protected retainedSimpleNoteBuffers(): Set<AudioBuffer> {
    const set = new Set<AudioBuffer>();
    for (const v of this.simpleNoteBufferCache.values()) {
      if (v instanceof AudioBuffer) set.add(v);
    }
    return set;
  }

  /**
   * Drop MixPcmCache entries for sources that are no longer in
   * simpleNoteBufferCache. Tile mix calls ensure()/takeForTransfer on every
   * source — including one-shot (count≤1) buffers that never enter the
   * simple-note Map. Without this, mixPcmCache grows by one full PCM copy
   * per unique note for the whole song.
   */
  protected cleanupMixPcmAfterTile(sources: Iterable<AudioBuffer>): void {
    const retained = this.retainedSimpleNoteBuffers();
    for (const src of sources) {
      if (!retained.has(src)) this.mixPcmCache.delete(src);
    }
  }

  /**
   * Free simple-note buffers that have no remaining reuse.
   *
   * Only drop when we can *prove* the key is done:
   * - remaining uses exhausted (or never tracked), AND
   * - onset list exists and last onset is older than retainPastSec.
   *
   * Critical: keys with no onset metadata must NOT be dropped here.
   * Cache keys at mix time can differ from buildSimpleNoteCounts keys
   * (channel-state / bakeMix snapshot). Dropping "unknown" keys on every
   * playhead pass was re-baking them (hit rate stuck ~78% regardless of
   * margin; playheadRelease=false restored 86%).
   * Untracked keys are left to maxSize eviction / end-of-play clear.
   */
  protected releasePastSimpleNoteCaches(songT: number): void {
    if (this.loop) return;
    if (!this.simpleNoteCachePlayheadRelease) return;
    const cache = this.simpleNoteBufferCache;
    if (cache.size === 0) return;
    let retainPastSec = this.simpleNoteCacheRetainPastSec;
    if (retainPastSec < 0) {
      // Sounding tail only. lookAhead/maxTiledNoteDuration are *ahead* of the
      // playhead (future onsets stay via the onset list); folding them into
      // the past margin only delayed free and kept RSS climbing to the end.
      // remaining-count is NOT consulted: hit paths do not always decrement
      // it, so rem>0 blocked free for the whole song while peak never fell.
      retainPastSec = Math.max(this.tileDuration, 1) +
        Math.max(this.maxReleaseTailSec, 0);
    }
    const retainThreshold = songT - retainPastSec;
    const onsetsMap = this.simpleNoteOnsets;
    const releaseOnsets = this.simpleNoteReleaseOnsets;
    const cacheToRelease = this.simpleNoteCacheReleaseKey;
    const remaining = this.simpleNoteRemaining;
    const toDrop: string[] = [];
    for (const key of cache.keys()) {
      // Prefer stable release-key onsets (match count-walk vs live mix).
      const rKey = cacheToRelease.get(key);
      let onsets = rKey ? releaseOnsets.get(rKey) : undefined;
      if (!onsets || onsets.length === 0) {
        onsets = onsetsMap.get(key);
      }
      if (!onsets || onsets.length === 0) continue;
      // Still needed if any onset is in [retainThreshold, ∞).
      if (this.nextSimpleOnsetAtOrAfter(onsets, retainThreshold) !== null) {
        continue;
      }
      toDrop.push(key);
    }
    for (let i = 0; i < toDrop.length; i++) {
      const key = toDrop[i];
      const buf = cache.get(key);
      if (buf instanceof Promise) continue;
      if (buf instanceof AudioBuffer) this.mixPcmCache.delete(buf);
      cache.delete(key);
      this.purgeSimpleNoteDerivedForPrimary(key);
      remaining.delete(key);
      cacheToRelease.delete(key);
    }
  }

  protected noteCacheRecordComplexUnique(): void {
    this.complexNoteCacheUniqueBakes++;
  }

  protected noteCacheTouchPeakSizes(): void {
    const s = this.simpleNoteBufferCache.size;
    if (s > this.simpleNoteCachePeakSize) this.simpleNoteCachePeakSize = s;
    const c = this.complexNoteBufferCache.size;
    if (c > this.complexNoteCachePeakSize) this.complexNoteCachePeakSize = c;
    this.evictSimpleNoteCacheIfNeeded();
  }

  /**
   * First song-time onset at or after `songT` in an ascending onset list.
   * Returns null when the key has no further uses after the playhead.
   */
  protected nextSimpleOnsetAtOrAfter(
    onsets: number[],
    songT: number,
  ): number | null {
    const n = onsets.length;
    if (n === 0) return null;
    // Binary search for lower_bound.
    let lo = 0;
    let hi = n;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (onsets[mid] < songT) lo = mid + 1;
      else hi = mid;
    }
    return lo < n ? onsets[lo] : null;
  }

  /**
   * Drop simple-note cache entries when over simpleNoteCacheMaxSize.
   * Only evicts settled AudioBuffers — in-flight Promises are skipped so
   * concurrent bakers are not orphaned.
   *
   * Policy (playhead-aware, not Map insertion order):
   * prefer keeping keys whose *next* onset is nearest the current song time.
   * Victims are keys with no remaining onset after the playhead, then keys
   * whose next onset is furthest in the future. This stops thrashing when
   * unique keys exceed maxSize but the working set near the playhead fits.
   */
  protected evictSimpleNoteCacheIfNeeded(): void {
    const max = this.simpleNoteCacheMaxSize | 0;
    if (max <= 0) return;
    const cache = this.simpleNoteBufferCache;
    if (cache.size <= max) return;

    const need = cache.size - max;
    const songT = this.internalTime();
    const onsetsMap = this.simpleNoteOnsets;

    type Cand = { key: string; score: number };
    const cands: Cand[] = [];
    for (const [key, val] of cache) {
      if (val instanceof Promise) continue;
      const onsets = onsetsMap.get(key);
      let score = Number.POSITIVE_INFINITY; // no future use → evict first
      if (onsets && onsets.length > 0) {
        const next = this.nextSimpleOnsetAtOrAfter(onsets, songT);
        if (next !== null) score = next;
      }
      cands.push({ key, score });
    }
    // Furthest next use (or never) first.
    cands.sort((a, b) => b.score - a.score);

    let evicted = 0;
    for (let i = 0; i < cands.length && evicted < need; i++) {
      const key = cands[i].key;
      const val = cache.get(key);
      if (!(val instanceof AudioBuffer)) continue;
      if (
        this.debug && this.debugDetail &&
        this.simpleCacheEvictLogCount < this.simpleCacheEvictLogMax
      ) {
        this.simpleCacheEvictLogCount++;
        const keyPreview = key.length > 48 ? key.slice(0, 48) + "…" : key;
        const score = cands[i].score;
        const scoreStr = Number.isFinite(score) ? score.toFixed(2) : "none";
        console.warn(
          `[midy] simple-cache-evict | size=${cache.size} max=${max} ` +
            `songT=${songT.toFixed(2)} next=${scoreStr} ` +
            `n=${this.simpleCacheEvictLogCount} key=${keyPreview}`,
        );
      }
      this.mixPcmCache.delete(val);
      cache.delete(key);
      this.purgeSimpleNoteDerivedForPrimary(key);
      evicted++;
    }
  }

  async lookupComplexNoteBuffer(
    n: {
      audioBufferId?: number;
      noteNumber: number;
      velocity: number;
      noteDuration: number;
      noteEvent?: NoteOnEventEntry;
      channelDetune: number;
      channelStateArray: Float32Array;
      programNumber: number;
      isDrum: boolean;
      voiceParams: VoiceParams;
    },
    bakeChannelMix: boolean,
  ): Promise<AudioBuffer | null> {
    if (!this.complexNoteCache) return null;
    const key = this.makeComplexNoteKey(n, bakeChannelMix);
    // Only multi-use keys participate in the cache.
    if ((this.complexNoteCounts.get(key) ?? 0) <= 1) return null;
    const cached = this.complexNoteBufferCache.get(key);
    if (cached instanceof AudioBuffer) {
      this.noteCacheRecordComplexHit();
      this.releaseComplexNoteIfExhausted(key);
      return cached;
    }
    if (cached instanceof Promise) {
      try {
        const buf = await cached;
        this.noteCacheRecordComplexHit();
        this.releaseComplexNoteIfExhausted(key);
        return buf;
      } catch {
        return null;
      }
    }
    return null;
  }

  // Bake a complex note (with in-interval automation) and cache it when the
  // key appears more than once. Single-use keys call renderEntryAudioBuffer
  // without touching complexNoteBufferCache.
  async getComplexNoteBuffer(
    entry: BakeNoteEntry,
    bakeChannelMix: boolean,
    fromOuterSlot = false,
  ): Promise<AudioBuffer> {
    const key = this.makeComplexNoteKey(entry, bakeChannelMix);
    const count = this.complexNoteCounts.get(key) ?? 0;
    const bake = () =>
      fromOuterSlot
        ? this.renderEntryAudioBufferUngated(entry, bakeChannelMix)
        : this.renderEntryAudioBuffer(entry, bakeChannelMix);
    // [diag C] complex-one timing wrapper
    const shouldLogComplex = this.debug && (() => {
      this.complexOneLogCount++;
      return this.complexOneLogEveryN <= 1 ||
        (this.complexOneLogCount % this.complexOneLogEveryN) === 0;
    })();
    const tComplexOne0 = shouldLogComplex ? performance.now() : 0;
    const logComplexOne = (fromCache: boolean, path: string) => {
      if (!shouldLogComplex) return;
      const noteEvents = entry.noteEvent?.events ?? [];
      const events = noteEvents.length;
      // Event type summary so we can see why the note stayed complex even
      // with useAlmostSimplePitchBend / pan / gain enabled.
      const typeParts: string[] = [];
      for (let ei = 0; ei < noteEvents.length; ei++) {
        const e = noteEvents[ei];
        if (e.type === "pitchBend") typeParts.push("bend");
        else if (e.type === "sysEx") typeParts.push("sysEx");
        else if (e.type === "programChange") typeParts.push("pc");
        else if (e.type === "controller") {
          typeParts.push(`cc${e.controllerType ?? "?"}`);
        } else typeParts.push(String(e.type));
      }
      const types = typeParts.length > 0 ? typeParts.join(",") : "-";
      const modEnv = entry.voiceParams?.modEnvToPitch ?? 0;
      const modLfo = entry.voiceParams?.modLfoToPitch ?? 0;
      const bendNeedsCx = this.pitchBendNeedsComplexPath(
        entry.noteEvent,
        entry.voiceParams,
      );
      const hasWf = entry.noteEvent
        ? this.hasWaveformAutomation(entry.noteEvent)
        : false;
      if (this.debug && this.debugDetail) {
        console.warn(
          `[midy] complex-one | ch=${entry.channelNumber} note=${entry.noteNumber} ` +
            `dur=${entry.noteDuration.toFixed(3)}s ms=${
              (performance.now() - tComplexOne0).toFixed(1)
            } ` +
            `events=${events} types=${types} count=${count} ` +
            `fromCache=${fromCache} path=${path} ` +
            `mix=${bakeChannelMix ? "stereo" : "dry"} | ` +
            `almostBend=${this.useAlmostSimplePitchBend} ` +
            `almostPan=${this.useAlmostSimplePan} ` +
            `hasWaveform=${hasWf} bendNeedsCx=${bendNeedsCx} ` +
            `modEnvToPitch=${modEnv} modLfoToPitch=${modLfo}`,
        );
      }
    };
    if (count <= 1) {
      this.noteCacheRecordComplexUnique();
      const buf = await bake();
      logComplexOne(false, "unique");
      return buf;
    }
    const cached = this.complexNoteBufferCache.get(key);
    if (cached instanceof AudioBuffer) {
      this.noteCacheRecordComplexHit();
      logComplexOne(true, "hit-buffer");
      return cached;
    }
    if (cached instanceof Promise) {
      this.noteCacheRecordComplexHit();
      const buf = await cached;
      logComplexOne(true, "hit-inflight");
      return buf;
    }

    this.noteCacheRecordComplexMiss();
    const renderPromise = (async () => {
      try {
        const buffer = await bake();
        this.complexNoteBufferCache.set(key, buffer);
        this.noteCacheTouchPeakSizes();
        return buffer;
      } catch (err) {
        this.complexNoteBufferCache.delete(key);
        throw err;
      }
    })();
    this.complexNoteBufferCache.set(key, renderPromise);
    this.noteCacheTouchPeakSizes();
    const buf = await renderPromise;
    logComplexOne(false, "miss-bake");
    return buf;
  }

  // Resolve a cached simple-note buffer without starting a new bake.
  // Returns null on miss (caller should schedule into the shared mix OAC).
  // In-flight Promise from note-mode / other paths is awaited.
  // Counts a hit when a buffer (or in-flight Promise) is returned; does not
  // count a miss (caller may bake via getSimpleNoteBuffer or direct OAC).
  async lookupSimpleNoteBuffer(
    n: BakeNoteEntry,
    bakeChannelMix: boolean,
  ): Promise<AudioBuffer | null> {
    if (!this.simpleNoteCache) return null;
    const key = this.makeSimpleNoteKey(n, bakeChannelMix);
    this.bindSimpleNoteReleaseKey(key, n, bakeChannelMix);
    const cached = this.simpleNoteBufferCache.get(key);
    if (cached instanceof AudioBuffer) {
      this.noteCacheRecordSimpleHit();
      this.releaseSimpleNoteIfExhausted(key);
      return cached;
    }
    if (cached instanceof Promise) {
      try {
        const buf = await cached;
        this.noteCacheRecordSimpleHit();
        this.releaseSimpleNoteIfExhausted(key);
        return buf;
      } catch {
        return null;
      }
    }
    return null;
  }

  // Seed an offline channel from a BakeNoteEntry snapshot (state array,
  // program, detune, drum flag, modulation depth). Optionally applies
  // channel volume/pan for mix-baked paths.
  protected prepareOfflineChannel(
    offlinePlayer: Player<TNote, TChannel>,
    entry: Pick<
      BakeNoteEntry,
      | "channelNumber"
      | "channelStateArray"
      | "isDrum"
      | "programNumber"
      | "channelDetune"
    >,
    bakeChannelMix: boolean,
    volumeTime = 0,
  ): TChannel | undefined {
    const dstChannel = offlinePlayer.channels[entry.channelNumber];
    if (!dstChannel) return;
    dstChannel.state.array.set(entry.channelStateArray);
    dstChannel.isDrum = entry.isDrum;
    dstChannel.programNumber = entry.programNumber;
    dstChannel.modulationDepthRange =
      this.channels[entry.channelNumber]?.modulationDepthRange ?? 50;
    dstChannel.detune = entry.channelDetune;
    if (bakeChannelMix) {
      offlinePlayer.updateChannelVolume(dstChannel, volumeTime);
    }
    return dstChannel;
  }

  // noteOn into an offline player: preload sample, attach voiceParams.
  // bakeChannelMix=false (dry): after noteOn, disconnect volumeNode from the
  // channel bus (and any mix-level sends hung off it -- delay, etc.) and
  // connect it straight to the offline destination. That keeps the baked
  // buffer free of channel vol/pan and effect sends so segment mode can
  // apply them live.
  // bakeChannelMix=true (mix): leave the graph as noteOn built it so vol/pan
  // and sends are inside the buffer.
  protected async scheduleOfflineNoteOn(
    offlinePlayer: Player<TNote, TChannel>,
    offlineContext: OfflineAudioContext,
    dstChannel: TChannel,
    entry: Pick<
      BakeNoteEntry,
      | "noteNumber"
      | "velocity"
      | "voiceParams"
      | "audioBufferId"
      | "voice"
    >,
    startTime: number,
    bakeChannelMix: boolean,
  ): Promise<TNote | undefined> {
    if (entry.audioBufferId !== undefined) {
      await offlinePlayer.getRawAudioBuffer(
        entry.audioBufferId,
        entry.voiceParams,
      );
    }
    const preNote = offlinePlayer.createNoteInstance(
      entry.noteNumber,
      entry.velocity,
      startTime,
    );
    preNote.voiceParams = entry.voiceParams;
    preNote.voice = entry.voice ?? null;
    preNote.audioBufferId = entry.audioBufferId;
    // Ensure offline bakers expand only the bound zone (see noteOnChannel
    // singleZoneBake). offlineRenderOnly also drives leaner node graphs.
    offlinePlayer.offlineRenderOnly = true;
    const offlineNote = await offlinePlayer.noteOnChannel(
      dstChannel,
      entry.noteNumber,
      entry.velocity,
      startTime,
      preNote,
    ) as TNote | undefined;
    // Dry: rewire *every* sounding volumeNode for this key to the offline
    // destination. noteOnChannel may still create multiple layers when the
    // entry did not bind a single zone; only reconnecting the primary left
    // secondary zones on a channel bus that never reaches the destination.
    if (!bakeChannelMix) {
      const stack = dstChannel.activeNotes[entry.noteNumber];
      if (stack) {
        for (let si = 0; si < stack.length; si++) {
          const n = stack[si];
          if (n.ending || n.isTiledGhost) continue;
          const vn = n.volumeNode;
          if (!vn) continue;
          try {
            vn.disconnect();
          } catch { /* ignore */ }
          try {
            n.panGainL?.disconnect();
            n.panGainR?.disconnect();
          } catch { /* ignore */ }
          n.panGainL = null;
          n.panGainR = null;
          vn.connect(offlineContext.destination);
        }
      } else {
        const volumeNode = offlineNote?.volumeNode ?? preNote.volumeNode;
        if (volumeNode) {
          volumeNode.disconnect();
          volumeNode.connect(offlineContext.destination);
        }
      }
    }
    return offlineNote;
  }

  // Schedule simple notes (no in-interval automation) into an existing
  // OfflineAudioContext via a lightweight offline Player -- used on cache
  // miss so segment/chunk/audio mix pays one startRendering instead of
  // one per note + one mix. Does not populate simpleNoteBufferCache
  // (approach: critical path first; cache remains for note mode / hits
  // filled by getSimpleNoteBuffer elsewhere).
  async scheduleSimpleNotesDirect(
    offlineContext: OfflineAudioContext,
    offlinePlayer: Player<TNote, TChannel>,
    notes: (BakeNoteEntry & { offset: number })[],
    bakeChannelMix: boolean,
  ): Promise<void> {
    const sorted = notes.slice().sort((a, b) => a.offset - b.offset);
    for (let i = 0; i < sorted.length; i++) {
      const n = sorted[i];
      const dstChannel = this.prepareOfflineChannel(
        offlinePlayer,
        n,
        bakeChannelMix,
        n.offset,
      );
      if (!dstChannel) continue;
      await this.scheduleOfflineNoteOn(
        offlinePlayer,
        offlineContext,
        dstChannel,
        n,
        n.offset,
        bakeChannelMix,
      );
      // Replay in-note automation (pitch bend / CC). Without this, almost-
      // simple pitch-bend notes that fall through to the OAC miss path keep
      // only the onset detune and silently drop the bend trajectory — the
      // main cause of wrong pitch in live chunk playback when TypedArray
      // sync bake returns null (long notes → worker deferral).
      const noteEvent = n.noteEvent;
      if (noteEvent && noteEvent.events.length > 0) {
        const releaseEnd = noteEvent.soundOff
          ? 0
          : (n.voiceParams.releaseVolEnv * envelopeCurve * 5);
        const tMax = n.noteDuration + releaseEnd;
        const stateArr = n.channelStateArray;
        const sens = this.readPitchWheelSensitivity(stateArr);
        const otherDetune = this.detuneWithoutPitchWheel(
          n.channelDetune,
          stateArr,
        ) + (n.voiceParams.detune || 0);
        const voiceBase = n.voiceParams.playbackRate || 1;
        this.scheduleOfflinePitchBendAbsolute(
          dstChannel,
          n.noteNumber,
          this.readPitchWheelAbs(stateArr),
          n.offset,
          voiceBase,
          otherDetune,
          sens,
        );
        const events = noteEvent.events;
        for (let ei = 0; ei < events.length; ei++) {
          const event = events[ei];
          if (event.type === "programChange") continue;
          let t = this.relativeTimeInNote(
            event,
            noteEvent,
            noteEvent.startTime,
          );
          if (t < -1e-4 || t > tMax) continue;
          if (t < 0) t = 0;
          if (event.type === "pitchBend") {
            const abs = this.normalizePitchBendValue(event.value ?? 8192);
            this.scheduleOfflinePitchBendAbsolute(
              dstChannel,
              n.noteNumber,
              abs,
              n.offset + t,
              voiceBase,
              otherDetune,
              sens,
            );
            dstChannel.state.pitchWheel = abs / 16383;
            dstChannel.detune = otherDetune +
              ((abs - 8192) / 8192) * sens * 12800;
            continue;
          }
          offlinePlayer.processTimelineEvent(event, n.offset + t, {
            channels: offlinePlayer.channels,
          });
        }
      }
      const offTime = n.offset + n.noteDuration;
      if (n.noteEvent?.soundOff) {
        const note = offlinePlayer.findNoteForOff(dstChannel, n.noteNumber);
        if (note) {
          offlinePlayer.removeFromActiveNotes(dstChannel, n.noteNumber);
          void offlinePlayer.soundOffNote(note, offTime);
        }
      } else {
        offlinePlayer.noteOffChannel(
          dstChannel,
          n.noteNumber,
          0,
          offTime,
          true,
        );
      }
    }
  }

  // Schedule automated notes directly into the chunk's OfflineAudioContext.
  //
  // Complex notes are grouped by MIDI channel: one offline Player / Channel
  // per channel, with CC / pitch-bend applied once in absolute time order.
  // Overlapping notes on the same channel (common dense passages) used to
  // rebuild an isolated graph + replay the same expression/bend column for
  // every note; channel-level bake matches MIDI semantics and cuts duplicate
  // work dramatically.
  protected async scheduleComplexNotesDirect(
    offlineContext: OfflineAudioContext,
    notes: (BakeNoteEntry & { offset: number })[],
    bakeChannelMix: boolean,
  ): Promise<void> {
    if (notes.length === 0) return;
    const byChannel = new Map<number, (BakeNoteEntry & { offset: number })[]>();
    for (let i = 0; i < notes.length; i++) {
      const n = notes[i];
      let list = byChannel.get(n.channelNumber);
      if (!list) {
        list = [];
        byChannel.set(n.channelNumber, list);
      }
      list.push(n);
    }

    for (const [channelNumber, channelNotes] of byChannel) {
      channelNotes.sort((a, b) => a.offset - b.offset);
      const offlinePlayer = this.createOfflineRenderPlayer(
        offlineContext,
        [channelNumber],
        true,
      );
      const seed = channelNotes[0];
      const channel = this.prepareOfflineChannel(
        offlinePlayer,
        seed,
        bakeChannelMix,
        seed.offset,
      );
      if (!channel) continue;

      // Build a single chronological action list for this channel:
      // noteOn / noteOff / automation. Overlapping notes share the same CC
      // column; dedupe so each MIDI event is applied once.
      type Action =
        | { kind: "on"; t: number; entry: BakeNoteEntry & { offset: number } }
        | {
          kind: "off";
          t: number;
          noteNumber: number;
          entry: BakeNoteEntry & { offset: number };
        }
        | { kind: "ev"; t: number; event: TimelineEvent; key: string };

      const actions: Action[] = [];
      const seenKeys = new Set<string>();

      for (let ni = 0; ni < channelNotes.length; ni++) {
        const entry = channelNotes[ni];
        actions.push({ kind: "on", t: entry.offset, entry });
        actions.push({
          kind: "off",
          t: entry.offset + entry.noteDuration,
          noteNumber: entry.noteNumber,
          entry,
        });

        const noteEvents = entry.noteEvent?.events ?? [];
        const noteStartTime = entry.noteEvent?.startTime ?? 0;
        const releaseEnd = entry.noteEvent?.soundOff
          ? 0
          : entry.voiceParams.releaseVolEnv * envelopeCurve * 5;
        const tMax = entry.noteDuration + releaseEnd;
        for (let ei = 0; ei < noteEvents.length; ei++) {
          const event = noteEvents[ei];
          if (event.type === "programChange") continue;
          let rel = this.relativeTimeInNote(
            event,
            entry.noteEvent,
            noteStartTime,
          );
          if (rel < -1e-4 || rel > tMax) continue;
          if (rel < 0) rel = 0;
          const absT = entry.offset + rel;
          const key = event.ticks != null
            ? `${event.ticks}|${event.type}|${event.controllerType ?? ""}|${
              event.value ?? ""
            }|${event.programNumber ?? ""}`
            : `${absT.toFixed(5)}|${event.type}|${event.controllerType ?? ""}|${
              event.value ?? ""
            }|${event.programNumber ?? ""}`;
          if (seenKeys.has(key)) continue;
          seenKeys.add(key);
          actions.push({ kind: "ev", t: absT, event, key });
        }
      }

      // Order: time ascending; at equal time: events → noteOn → noteOff so
      // onset state already reflects same-tick automation.
      const kindOrder = { ev: 0, on: 1, off: 2 } as const;
      actions.sort((a, b) => {
        if (a.t !== b.t) return a.t - b.t;
        return kindOrder[a.kind] - kindOrder[b.kind];
      });

      for (let ai = 0; ai < actions.length; ai++) {
        const action = actions[ai];
        if (action.kind === "ev") {
          offlinePlayer.processTimelineEvent(action.event, action.t, {
            channels: offlinePlayer.channels,
          });
        } else if (action.kind === "on") {
          const entry = action.entry;
          if (channel.programNumber !== entry.programNumber) {
            channel.programNumber = entry.programNumber;
          }
          await this.scheduleOfflineNoteOn(
            offlinePlayer,
            offlineContext,
            channel,
            entry,
            entry.offset,
            bakeChannelMix,
          );
        } else {
          if (action.entry.noteEvent?.soundOff) {
            const note = offlinePlayer.findNoteForOff(
              channel,
              action.noteNumber,
            );
            if (note) {
              offlinePlayer.removeFromActiveNotes(channel, action.noteNumber);
              void offlinePlayer.soundOffNote(note, action.t);
            }
          } else {
            offlinePlayer.noteOffChannel(
              channel,
              action.noteNumber,
              0,
              action.t,
              true,
            );
          }
        }
      }
    }
  }

  // Bake a simple note and cache it.
  // bakeChannelMix=true: stereo with channel vol/pan (chunk/audio).
  // bakeChannelMix=false: mono dry signal (segment; vol/pan live).
  // fromOuterSlot=true: already inside runWithOfflineRenderGate (segment /
  //   audio-chunk mix). Skip the gate and bake ungated so maxConcurrent=1
  //   does not deadlock. Never pass true from a sibling / fire-and-forget
  //   caller — that is the closeChunk storm the gate exists to serialize.
  // Still used by "note" mode. Segment/chunk/audio prefer lookup + direct
  // schedule on miss so the mix OAC does not wait on a second startRendering.
  // Implementation is renderEntryAudioBuffer + cache (simple notes have no
  // in-interval automation, so the event replay loop is a no-op).
  async getSimpleNoteBuffer(
    n: BakeNoteEntry,
    bakeChannelMix = true,
    fromOuterSlot = false,
  ): Promise<AudioBuffer> {
    // Always look up / bake under the canonical max-duration key, then
    // derive a shorter buffer for the caller's requested duration.
    const requestedDur = n.noteDuration;
    // Item 5: bake at the quantized velocity so the buffer matches its
    // (quantized) cache key — covers both the TypedArray and the OAC
    // fallback renders below. Fresh object; never mutate the caller's
    // entry. Re-resolves through the soundfont library so bank-specific
    // velocity modulators are honoured (see quantizedBakeVoiceParams).
    const bakeN: BakeNoteEntry = {
      ...this.withSimpleBakeMaxDuration(n, bakeChannelMix),
      voiceParams: this.quantizedBakeVoiceParams(n),
    };
    const key = this.makeSimpleNoteKey(bakeN, bakeChannelMix);
    this.bindSimpleNoteReleaseKey(key, bakeN, bakeChannelMix);
    const sampleRate = this.audioContext.sampleRate;
    const finish = (buf: AudioBuffer): AudioBuffer =>
      this.maybeDeriveShorterSimple(
        buf,
        requestedDur,
        n.voiceParams,
        sampleRate,
        !!n.noteEvent?.soundOff,
        key,
      );
    const cached = this.simpleNoteBufferCache.get(key);
    if (cached instanceof AudioBuffer) {
      this.noteCacheRecordSimpleHit();
      return finish(cached);
    }
    if (cached instanceof Promise) {
      this.noteCacheRecordSimpleHit();
      return finish(await cached);
    }

    this.noteCacheRecordSimpleMiss();
    const renderPromise = (async () => {
      const buffer = fromOuterSlot
        ? await this.renderEntryAudioBufferUngated(bakeN, bakeChannelMix)
        : await this.renderEntryAudioBuffer(bakeN, bakeChannelMix);
      this.simpleNoteBufferCache.set(key, buffer);
      // mix PCM is ensured lazily at worker-mix prepare;
      // eager ensure copied ~1GB on main for main-mix tiles.
      this.noteCacheTouchPeakSizes();
      return buffer;
    })();

    this.simpleNoteBufferCache.set(key, renderPromise);
    this.noteCacheTouchPeakSizes();
    try {
      return finish(await renderPromise);
    } catch (err) {
      this.simpleNoteBufferCache.delete(key);
      this.purgeSimpleNoteDerivedForPrimary(key);
      this.simpleNoteCacheReleaseKey.delete(key);
      throw err;
    }
  }

  /**
   * Batch-bake simple notes for one tile.
   *
   * - Dedupes by cache key within the batch (and across concurrent tiles via
   *   the shared promise map).
   * - Never awaits a Promise we ourselves just registered (that deadlocked
   *   the previous version when the same key appeared twice in one tile).
   * - Worker work is serial chunks of ≤ MAX_NOTES_PER_BATCH notes (same
   *   spirit as serial mix — parallel fan-out monopolised the pool and
   *   drove residual/late up). Oversized one-shot batches missed deadlines.
   */
  async bakeSimpleNotesBatch(
    entries: BakeNoteEntry[],
    bakeChannelMix = true,
  ): Promise<AudioBuffer[]> {
    if (entries.length === 0) return [];
    if (entries.length === 1) {
      const tOne0 = performance.now();
      const one = await this.getSimpleNoteBuffer(
        entries[0],
        bakeChannelMix,
        false,
      );
      // Single-note batch degenerates to getSimpleNoteBuffer (sample loop may
      // still use a worker internally via renderSampleTypedArrayMaybeWorker).
      this.simpleMissPathSerialNotes++;
      this.simpleMissPathSerialMs += performance.now() - tOne0;
      return [one];
    }

    const out: (AudioBuffer | null)[] = new Array(entries.length).fill(null);

    // --- Phase 1: resolve hits + collect unique misses; await only *external* inflight ---
    type MissSlot = { entryIdx: number; entry: BakeNoteEntry; key: string };
    const misses: MissSlot[] = [];
    // key → first miss index in `misses` (dedupe within this batch)
    const missKeyToSlot = new Map<string, number>();
    // entry indices that share a key with a miss we will bake (aliases)
    const aliasByKey = new Map<string, number[]>();
    const externalInflight: {
      idx: number;
      key: string;
      promise: Promise<AudioBuffer>;
    }[] = [];

    // Per-entry requested duration (before max-duration rewrite) so we can
    // derive shorter buffers after baking the canonical long form.
    const requestedDurs = entries.map((e) => e.noteDuration);
    for (let i = 0; i < entries.length; i++) {
      const entry = this.withSimpleBakeMaxDuration(entries[i], bakeChannelMix);
      // Use the batch-wide bakeChannelMix so key matches cache writes below.
      const key = this.makeSimpleNoteKey(entry, bakeChannelMix);
      this.bindSimpleNoteReleaseKey(key, entry, bakeChannelMix);
      const cached = this.simpleNoteBufferCache.get(key);
      if (cached instanceof AudioBuffer) {
        this.noteCacheRecordSimpleHit();
        out[i] = this.maybeDeriveShorterSimple(
          cached,
          requestedDurs[i],
          entries[i].voiceParams,
          this.audioContext.sampleRate,
          !!entries[i].noteEvent?.soundOff,
          key,
        );
        continue;
      }
      if (cached instanceof Promise) {
        // External (or prior) in-flight — safe to await; we did not create it.
        this.noteCacheRecordSimpleHit();
        externalInflight.push({ idx: i, key, promise: cached });
        continue;
      }
      this.noteCacheRecordSimpleMiss();
      const existingSlot = missKeyToSlot.get(key);
      if (existingSlot !== undefined) {
        const list = aliasByKey.get(key);
        if (list) list.push(i);
        else aliasByKey.set(key, [i]);
        continue;
      }
      missKeyToSlot.set(key, misses.length);
      misses.push({ entryIdx: i, entry, key });
    }

    if (externalInflight.length > 0) {
      const resolved = await Promise.all(
        externalInflight.map((x) => x.promise),
      );
      for (let k = 0; k < externalInflight.length; k++) {
        const idx = externalInflight[k].idx;
        out[idx] = this.maybeDeriveShorterSimple(
          resolved[k],
          requestedDurs[idx],
          entries[idx].voiceParams,
          this.audioContext.sampleRate,
          !!entries[idx].noteEvent?.soundOff,
          externalInflight[k].key,
        );
      }
    }

    if (misses.length === 0) {
      return out as AudioBuffer[];
    }

    // --- Phase 2: TypedArray eligibility ---
    const canBatch = this.useTypedArraySimpleNoteBake &&
      misses.every((m) => {
        const ne = m.entry.noteEvent;
        // Finite duration (seconds) is enough; Infinity ticks must not
        // block the worker/TypedArray batch (same as isSimpleNote).
        const isSimple = !!ne &&
          ne.duration > 0 &&
          !this.hasWaveformAutomation(ne);
        const modDepth = m.entry.channelStateArray[128 + 1] ?? 0;
        if (!isSimple || modDepth > 0) return false;
        if (this.pitchBendNeedsComplexPath(ne, m.entry.voiceParams)) {
          return false;
        }
        return true;
      });

    if (!canBatch) {
      const tSerial0 = performance.now();
      for (const m of misses) {
        const buf = await this.getSimpleNoteBuffer(
          m.entry,
          bakeChannelMix,
          false,
        );
        out[m.entryIdx] = buf;
        const aliases = aliasByKey.get(m.key);
        if (aliases) {
          for (let a = 0; a < aliases.length; a++) out[aliases[a]] = buf;
        }
      }
      this.simpleMissPathSerialNotes += misses.length;
      this.simpleMissPathSerialMs += performance.now() - tSerial0;
      return out as AudioBuffer[];
    }

    // --- Phase 3: interleaved prepare → bake in chunks of ≤ MAX_NOTES_PER_BATCH ---
    // Critical for residual: do NOT prepare all misses first. Concentrated
    // curve/PCM prep on main delayed mix onmessage (residual 180ms+ with
    // queue≈0). Pipeline: prepare up to 4 → post one batch → finish → yield
    // so concurrent tiles' mix replies can run on main.
    type Job = {
      miss: MissSlot;
      length: number;
      sampleRate: number;
      params: RenderSampleParams;
      panLeft: number;
      panRight: number;
      panCurveLeft: Float32Array | null;
      panCurveRight: Float32Array | null;
    };
    const sampleRate = this.audioContext.sampleRate;
    const maxPer = BakeWorkerPool.MAX_NOTES_PER_BATCH;
    // Item 4: batch-owned curve scratch. One slot per chunk position
    // (1..maxPer); chunks render before the next chunk's prepares begin,
    // so slots are safe to reuse across chunks. A record per call (not
    // the shared single-note pool) keeps concurrent tile bakes apart.
    const batchScratch: CurveScratch = { gains: [], freqs: [], rates: [] };
    // Live default: main-thread note bake (avoid multi-second residual).
    // preferWorkerBakeDuringLive opts into worker batches during live.
    const liveRealtime = this.isPlaying && !this.chunkPrerollActive;
    const useWorker = (!liveRealtime || this.preferWorkerBakeDuringLive) &&
      this.useWorkerSimpleNoteBake &&
      typeof Worker !== "undefined";
    const resolveMap = new Map<string, {
      resolve: (b: AudioBuffer) => void;
      reject: (e: unknown) => void;
    }>();

    const assignOut = (key: string, entryIdx: number, buffer: AudioBuffer) => {
      // Cache holds the canonical max-duration buffer; callers get a
      // derived prefix matching the original requested duration.
      const sr = this.audioContext.sampleRate;
      out[entryIdx] = this.maybeDeriveShorterSimple(
        buffer,
        requestedDurs[entryIdx],
        entries[entryIdx].voiceParams,
        sr,
        !!entries[entryIdx].noteEvent?.soundOff,
        key,
      );
      const aliases = aliasByKey.get(key);
      if (aliases) {
        for (let a = 0; a < aliases.length; a++) {
          const ai = aliases[a];
          out[ai] = this.maybeDeriveShorterSimple(
            buffer,
            requestedDurs[ai],
            entries[ai].voiceParams,
            sr,
            !!entries[ai].noteEvent?.soundOff,
            key,
          );
        }
      }
    };

    const finishJob = (job: Job, buffer: AudioBuffer) => {
      this.simpleNoteBufferCache.set(job.miss.key, buffer);
      // mix PCM is ensured lazily at worker-mix prepare;
      // eager ensure copied ~1GB on main for main-mix tiles.
      this.noteCacheTouchPeakSizes();
      const waiters = resolveMap.get(job.miss.key);
      if (waiters) waiters.resolve(buffer);
      assignOut(job.miss.key, job.miss.entryIdx, buffer);
    };

    const failJob = (job: Job, err: unknown) => {
      this.simpleNoteBufferCache.delete(job.miss.key);
      this.purgeSimpleNoteDerivedForPrimary(job.miss.key);
      const waiters = resolveMap.get(job.miss.key);
      if (waiters) waiters.reject(err);
    };

    const expandToBuffer = (job: Job, mono: Float32Array): AudioBuffer => {
      const tPan0 = performance.now();
      let buffer: AudioBuffer;
      if (!bakeChannelMix) {
        buffer = this.createEmptyBuffer(1, job.length, job.sampleRate);
        buffer.getChannelData(0).set(mono);
        // Worker dest is SAB-backed: adopt as mix PCM, no ensure copy.
        if (
          this.useSharedSourcePcm &&
          typeof SharedArrayBuffer !== "undefined" &&
          mono.buffer instanceof SharedArrayBuffer
        ) {
          this.mixPcmCache.setOwned(buffer, mono);
        }
      } else {
        buffer = this.createEmptyBuffer(2, job.length, job.sampleRate);
        const left = buffer.getChannelData(0);
        const right = buffer.getChannelData(1);
        if (job.panCurveLeft && job.panCurveRight) {
          for (let i = 0; i < job.length; i++) {
            const s = mono[i];
            left[i] = s * job.panCurveLeft[i];
            right[i] = s * job.panCurveRight[i];
          }
        } else {
          const pl = job.panLeft;
          const pr = job.panRight;
          for (let i = 0; i < job.length; i++) {
            const s = mono[i];
            left[i] = s * pl;
            right[i] = s * pr;
          }
        }
      }
      const panMs = performance.now() - tPan0;
      const entryAny = job.miss.entry as BakeNoteEntry & {
        _bakeEnvMs?: number;
        _bakeAllocMs?: number;
        _bakeFilter?: boolean;
        _bakeSampleMs?: number;
      };
      this.recordSimpleBakeDetail(
        job.length,
        buffer.numberOfChannels,
        entryAny._bakeEnvMs ?? 0,
        entryAny._bakeAllocMs ?? 0,
        entryAny._bakeSampleMs ?? 0,
        panMs,
        !!entryAny._bakeFilter,
      );
      return buffer;
    };

    const renderChunkOnMain = (chunk: Job[]): Float32Array[] => {
      const monos: Float32Array[] = new Array(chunk.length);
      for (let k = 0; k < chunk.length; k++) {
        const job = chunk[k];
        const body = this.createEmptyBuffer(1, job.length, job.sampleRate);
        const srcCh = job.params.srcChannels;
        const fakeSrc = this.createEmptyBuffer(
          srcCh.length,
          srcCh[0].length,
          job.params.srcRate,
        );
        for (let c = 0; c < srcCh.length; c++) {
          fakeSrc.getChannelData(c).set(srcCh[c]);
        }
        this.renderSampleTypedArray(
          fakeSrc,
          body,
          job.params.playbackRate,
          job.params.isLoop,
          job.params.loopStartSrc,
          job.params.loopEndSrc,
          job.params.startOffsetSrc,
          job.params.gains ??
            buildGainCurveFromSpec(
              job.params.gainSpec!,
              job.length,
              job.sampleRate,
            ),
          job.params.filterFreqs ??
            (job.params.filterSpec
              ? buildFilterCurveFromSpec(
                job.params.filterSpec,
                job.length,
                job.sampleRate,
              )
              : null),
          job.params.filterQ,
          job.params.rateSpec
            ? buildRateCurveFromSpec(
              job.params.rateSpec,
              job.params.rateMultipliers ?? null,
              job.length,
              job.sampleRate,
            )
            : job.params.rateMultipliers,
        );
        const rendered = body.getChannelData(0);
        if (
          this.useSharedSourcePcm &&
          typeof SharedArrayBuffer !== "undefined"
        ) {
          const shared = new Float32Array(
            new SharedArrayBuffer(rendered.byteLength),
          );
          shared.set(rendered);
          monos[k] = shared;
        } else {
          monos[k] = rendered.slice();
        }
      }
      return monos;
    };

    // Process misses in serial chunks. Each iteration:
    //   1) prepare ≤4 notes (yield after each so mix onmessage can run)
    //   2) register in-flight promises for owned keys
    //   3) one worker batch (or main TypedArray)
    //   4) finish immediately
    for (let mi = 0; mi < misses.length;) {
      const chunk: Job[] = [];
      while (mi < misses.length && chunk.length < maxPer) {
        const m = misses[mi++];
        if (out[m.entryIdx] !== null) continue;

        const existing = this.simpleNoteBufferCache.get(m.key);
        if (existing instanceof AudioBuffer) {
          assignOut(m.key, m.entryIdx, existing);
          continue;
        }
        if (existing instanceof Promise) {
          // External owner — await without registering our own promise.
          try {
            const buf = await existing;
            assignOut(m.key, m.entryIdx, buf);
          } catch {
            // fall through to local bake below
          }
          if (out[m.entryIdx] !== null) continue;
        }

        // Item 4: slot = position in this chunk (0..maxPer-1). If this
        // note is skipped after prepare (cache hit found meanwhile),
        // the slot is reused by the next note — its params were discarded.
        const prepared = await this.prepareSimpleNoteRenderParams(
          m.entry,
          bakeChannelMix,
          batchScratch,
          chunk.length,
        );
        // Yield: let pending mix onmessage / other tile work run.
        // Message events are macrotasks; a microtask yield starves them.
        if (this.prepareMacrotaskYield) {
          await new Promise<void>((r) => setTimeout(r, 0));
        } else {
          await Promise.resolve();
        }

        const after = this.simpleNoteBufferCache.get(m.key);
        if (after instanceof AudioBuffer) {
          assignOut(m.key, m.entryIdx, after);
          continue;
        }
        if (after instanceof Promise) {
          try {
            const buf = await after;
            assignOut(m.key, m.entryIdx, buf);
          } catch {
            /* bake locally */
          }
          if (out[m.entryIdx] !== null) continue;
        }

        chunk.push({
          miss: m,
          length: prepared.length,
          sampleRate,
          params: prepared.params,
          panLeft: prepared.panLeft,
          panRight: prepared.panRight,
          panCurveLeft: prepared.panCurveLeft,
          panCurveRight: prepared.panCurveRight,
        });
      }

      if (chunk.length === 0) continue;

      // Register in-flight for keys we own (no self-await on these).
      const owned: Job[] = [];
      for (const job of chunk) {
        const key = job.miss.key;
        const existing = this.simpleNoteBufferCache.get(key);
        if (existing instanceof AudioBuffer) {
          assignOut(key, job.miss.entryIdx, existing);
          continue;
        }
        if (existing instanceof Promise) {
          try {
            const buf = await existing;
            assignOut(key, job.miss.entryIdx, buf);
          } catch {
            /* bake */
          }
          if (out[job.miss.entryIdx] !== null) continue;
        }
        if (!this.simpleNoteBufferCache.has(key)) {
          const p = new Promise<AudioBuffer>((resolve, reject) => {
            resolveMap.set(key, { resolve, reject });
          });
          this.simpleNoteBufferCache.set(key, p);
          this.noteCacheTouchPeakSizes();
        }
        owned.push(job);
      }

      if (owned.length === 0) continue;

      try {
        let monos: Float32Array[];
        const tChunk0 = performance.now();
        if (useWorker) {
          const pool = this.getBakeWorkerPool();
          const batch = await pool.renderSamplesBatch(
            owned.map((j) => j.params),
            this.useWorkerTransferable,
          );
          monos = batch.results.map((r) => r.channels[0]);
          for (const r of batch.results) {
            this.rateCurveWorkerMsSum += r.rateMs ?? 0;
          }
          this.simpleMissPathWorkerBatchJobs++;
          this.simpleMissPathWorkerBatchNotes += owned.length;
          this.simpleMissPathWorkerBatchMs += performance.now() - tChunk0;
        } else {
          monos = renderChunkOnMain(owned);
          // Main TypedArray batch still serial across notes inside renderChunkOnMain.
          this.simpleMissPathSerialNotes += owned.length;
          this.simpleMissPathSerialMs += performance.now() - tChunk0;
        }
        // Attribute sample-loop wall time evenly across notes in this chunk
        // (worker batch is one postMessage; main path is serial inside).
        {
          const sampleChunkMs = performance.now() - tChunk0;
          const per = owned.length > 0 ? sampleChunkMs / owned.length : 0;
          for (let k = 0; k < owned.length; k++) {
            (owned[k].miss.entry as BakeNoteEntry & {
              _bakeSampleMs?: number;
            })._bakeSampleMs = per;
          }
        }
        for (let k = 0; k < owned.length; k++) {
          finishJob(owned[k], expandToBuffer(owned[k], monos[k]));
        }
      } catch (err) {
        for (const job of owned) {
          failJob(job, err);
        }
        // Sequential fallback for this chunk only.
        const tFb0 = performance.now();
        let fbN = 0;
        for (const job of owned) {
          if (out[job.miss.entryIdx] !== null) continue;
          try {
            const buf = await this.getSimpleNoteBuffer(
              job.miss.entry,
              bakeChannelMix,
              false,
            );
            assignOut(job.miss.key, job.miss.entryIdx, buf);
            fbN++;
          } catch {
            /* leave null */
          }
        }
        if (fbN > 0) {
          this.simpleMissPathSerialNotes += fbN;
          this.simpleMissPathSerialMs += performance.now() - tFb0;
        }
      }

      // Yield between chunks so concurrent mix replies land promptly.
      await Promise.resolve();
    }

    // Safety: never return unresolved slots (would hang downstream).
    for (let i = 0; i < out.length; i++) {
      if (out[i] === null) {
        out[i] = await this.getSimpleNoteBuffer(
          entries[i],
          bakeChannelMix,
          false,
        );
      }
    }
    return out as AudioBuffer[];
  }

  /**
   * Build RenderSampleParams + pan expand metadata for a simple note.
   * Curves stay on main; only the resample/filter loop is worker-eligible.
   *
   * Item 4: `scratch` is the caller-owned batch scratch record and
   * `curveSlot` is this note's position within the current chunk. The
   * returned params hold scratch views, so the caller must render (or
   * post, which copies/transfers synchronously) the chunk before the
   * next chunk reuses those slots.
   */

  protected makeRateSpec(
    voiceParams: VoiceParams,
    channelStateArray: Float32Array | undefined,
    noteOffTime: number,
  ): RenderSampleParams["rateSpec"] {
    const depth = this.vibratoDepthCents(voiceParams, channelStateArray);
    const modDepth = voiceParams.modLfoToPitch ?? 0;
    const envDepth = voiceParams.modEnvToPitch ?? 0;
    if (depth === 0 && modDepth === 0 && envDepth === 0) return undefined;
    const freqHz = this.centToHz(voiceParams.freqVibLFO ?? 0);
    const modFreqHz = this.centToHz(voiceParams.freqModLFO ?? 0);
    if (!(freqHz > 0) && !(modFreqHz > 0) && envDepth === 0) return undefined;
    const envDelay = voiceParams.delayModEnv ?? 0;
    const envAttack = Math.max(voiceParams.attackModEnv ?? 0, 1e-4);
    return {
      depth,
      freqHz,
      delay: voiceParams.delayVibLFO ?? 0,
      modDepth,
      modFreqHz,
      modDelay: voiceParams.delayModLFO ?? 0,
      envDepth,
      envDelay,
      envAttack,
      envHoldEnd: envDelay + envAttack + (voiceParams.holdModEnv ?? 0),
      envDecay: Math.max(
        (voiceParams.decayModEnv ?? 0) *
          Math.max(0, Math.min(1, voiceParams.sustainModEnv ?? 0)),
        1e-4,
      ),
      envSustain: envDepth * (1 - (voiceParams.sustainModEnv ?? 0)),
      envReleaseTau: Math.max(
        (voiceParams.releaseModEnv ?? 0) * envelopeCurve,
        1e-4,
      ),
      noteOffTime,
    };
  }

  protected makeGainSpec(
    voiceParams: VoiceParams,
    noteOffTime: number,
    attenuationScale: number,
  ): RenderSampleParams["gainSpec"] {
    const attackVolume = cbToRatio(-voiceParams.initialAttenuation) *
      attenuationScale;
    const sustainVolume = attackVolume *
      cbToRatio(-960 * voiceParams.sustainVolEnv);
    const delay = voiceParams.delayVolEnv;
    const attackEnd = delay + voiceParams.attackVolEnv;
    const holdEnd = attackEnd + voiceParams.holdVolEnv;
    const decayDur = voiceParams.decayVolEnv *
      Math.max(0, voiceParams.sustainVolEnv);
    const decayEnd = holdEnd + decayDur;
    let gainAtNoteOff: number;
    if (noteOffTime <= delay) gainAtNoteOff = 0;
    else if (noteOffTime <= attackEnd) {
      gainAtNoteOff = attackVolume *
        (voiceParams.attackVolEnv > 0
          ? (noteOffTime - delay) / voiceParams.attackVolEnv
          : 1);
    } else if (noteOffTime <= holdEnd) gainAtNoteOff = attackVolume;
    else if (noteOffTime <= decayEnd) {
      gainAtNoteOff = attackVolume * Math.pow(
        sustainVolume / attackVolume,
        decayDur > 0 ? (noteOffTime - holdEnd) / decayDur : 1,
      );
    } else gainAtNoteOff = sustainVolume;
    return {
      attackVolume,
      sustainVolume,
      delay,
      attackEnd,
      holdEnd,
      decayEnd,
      decayDur,
      attackDur: voiceParams.attackVolEnv,
      noteOffTime,
      timeConstant: voiceParams.releaseVolEnv * envelopeCurve,
      gainAtNoteOff,
    };
  }

  protected makeFilterSpec(
    voiceParams: VoiceParams,
    noteOffTime: number,
  ): RenderSampleParams["filterSpec"] {
    const baseCent = voiceParams.initialFilterFc;
    const peekCent = baseCent + voiceParams.modEnvToFilterFc;
    const sustainCent = baseCent +
      voiceParams.modEnvToFilterFc * (1 - voiceParams.sustainModEnv);
    const baseFreq = this.clampCutoffFrequency(this.centToHz(baseCent));
    const peekFreq = this.clampCutoffFrequency(this.centToHz(peekCent));
    const sustainFreq = this.clampCutoffFrequency(this.centToHz(sustainCent));
    const delay = voiceParams.delayModEnv;
    const attackEnd = delay + voiceParams.attackModEnv;
    const holdEnd = attackEnd + voiceParams.holdModEnv;
    const decayDur = voiceParams.decayModEnv *
      Math.max(0, Math.min(1, voiceParams.sustainModEnv));
    const decayEnd = holdEnd + decayDur;
    let freqAtNoteOff: number;
    if (noteOffTime < delay) freqAtNoteOff = baseFreq;
    else if (noteOffTime < attackEnd) {
      const frac = voiceParams.attackModEnv > 0
        ? (noteOffTime - delay) / voiceParams.attackModEnv
        : 1;
      freqAtNoteOff = baseFreq <= 0
        ? peekFreq
        : baseFreq * Math.pow(peekFreq / baseFreq, frac);
    } else if (noteOffTime < holdEnd) freqAtNoteOff = peekFreq;
    else if (noteOffTime < decayEnd) {
      const frac = decayDur > 0 ? (noteOffTime - holdEnd) / decayDur : 1;
      freqAtNoteOff = peekFreq <= 0
        ? sustainFreq
        : peekFreq * Math.pow(sustainFreq / peekFreq, frac);
    } else freqAtNoteOff = sustainFreq;
    return {
      baseFreq,
      peekFreq,
      sustainFreq,
      delay,
      attackEnd,
      holdEnd,
      decayEnd,
      decayDur,
      attackDur: voiceParams.attackModEnv,
      releaseDur: voiceParams.releaseModEnv,
      noteOffTime,
      freqAtNoteOff,
    };
  }

  private async prepareSimpleNoteRenderParams(
    entry: BakeNoteEntry,
    bakeChannelMix: boolean,
    scratch: CurveScratch,
    curveSlot: number,
  ): Promise<{
    length: number;
    params: RenderSampleParams;
    panLeft: number;
    panRight: number;
    panCurveLeft: Float32Array | null;
    panCurveRight: Float32Array | null;
  }> {
    // Item 5: bake at the quantized velocity so the buffer matches its
    // (quantized) cache key. Re-resolves through the soundfont library
    // so bank-specific velocity modulators are honoured (see
    // quantizedBakeVoiceParams).
    const voiceParams = this.quantizedBakeVoiceParams(entry);
    const releaseEndDuration = entry.noteEvent?.soundOff
      ? 0
      : voiceParams.releaseVolEnv * envelopeCurve * 5;
    const noteOffTime = Math.max(0, entry.noteDuration);
    const totalDuration = Math.max(0.001, noteOffTime + releaseEndDuration);
    const sampleRate = this.audioContext.sampleRate;
    const length = Math.ceil(totalDuration * sampleRate);

    let audioBuffer: AudioBuffer;
    if (entry.audioBufferId !== undefined) {
      audioBuffer = await this.getRawAudioBuffer(
        entry.audioBufferId,
        voiceParams,
      );
    } else {
      audioBuffer = await this.createAudioBuffer(voiceParams);
    }

    const isLoop = entry.isDrum
      ? (this.isLoopDrum(
        { programNumber: entry.programNumber } as TChannel,
        entry.noteNumber,
        voiceParams,
      ) && voiceParams.sampleModes % 2 !== 0)
      : (voiceParams.sampleModes % 2 !== 0);
    const loopStartTime = voiceParams.loopStart / voiceParams.sampleRate;
    const loopDuration = isLoop
      ? (voiceParams.loopEnd - voiceParams.loopStart) / voiceParams.sampleRate
      : 0;

    const onlyBend = !!(entry.noteEvent &&
      this.hasPitchBendOnlyAutomation(entry.noteEvent) &&
      (voiceParams.modEnvToPitch ?? 0) === 0 &&
      (voiceParams.modLfoToPitch ?? 0) === 0);
    // Strip onset wheel from base rate when the absolute rate curve carries it.
    const detune = (
      onlyBend
        ? this.detuneWithoutPitchWheel(
          entry.channelDetune,
          entry.channelStateArray,
        )
        : entry.channelDetune
    ) + (voiceParams.detune || 0);
    const playbackRate = voiceParams.playbackRate *
      Math.pow(2, detune / 1200);

    const filterAudible = isFilterAudible(
      voiceParams.initialFilterFc,
      voiceParams.initialFilterQ,
      voiceParams.modEnvToFilterFc,
    );
    // The SF2 p.59 filter gain (1/sqrt(q)) applies even when the
    // filter coefficients are skipped as fully open: EMU/FluidSynth
    // keep it in the filter at any Fc, so fully-open notes would
    // otherwise lose ~1.5 dB at Q=0.
    const qDc = sf2FilterQ(voiceParams.initialFilterQ);
    const filterDcGain = qDc.dcGain;
    let filterQ = Math.SQRT1_2;
    if (filterAudible) {
      filterQ = qDc.q;
    }

    let channelGain = 1;
    let panLeft = 1;
    let panRight = 1;
    let channelGainCurve: Float32Array | null = null;
    let panCurveLeft: Float32Array | null = null;
    let panCurveRight: Float32Array | null = null;
    if (bakeChannelMix) {
      const state = entry.channelStateArray;
      const vol0 = state[128 + 7] ?? DEFAULT_VOLUME_MSB;
      const pan0 = this.combinedPanNorm(state, voiceParams.pan ?? 0);
      const expr0 = state[128 + 11] ?? DEFAULT_EXPRESSION_MSB;
      channelGain = sf2VolumeExprGain(vol0, expr0) /
        DEFAULT_SF2_VOLUME_EXPR_GAIN;
      const { gainLeft, gainRight } = this.panToGain(pan0);
      panLeft = gainLeft;
      panRight = gainRight;
      if (entry.noteEvent && this.hasGainOnlyAutomation(entry.noteEvent)) {
        channelGainCurve = this.computeGainOnlyChannelCurve(
          entry.noteEvent,
          vol0,
          expr0,
          length,
          sampleRate,
          totalDuration,
        );
      }
      if (entry.noteEvent && this.hasPanOnlyAutomation(entry.noteEvent)) {
        const pc = this.computePanCurve(
          entry.noteEvent,
          pan0,
          length,
          sampleRate,
          totalDuration,
        );
        panCurveLeft = pc.left;
        panCurveRight = pc.right;
      }
    }

    const tEnv0 = performance.now();
    const curveSpecEligible = this.useWorkerCurveGen &&
      !channelGainCurve &&
      (voiceParams.modLfoToVolume ?? 0) === 0 &&
      voiceParams.sampleModes !== 3 &&
      !this.playReleaseCap;
    let gainSpec: RenderSampleParams["gainSpec"];
    if (curveSpecEligible) {
      const attackVolume = cbToRatio(-voiceParams.initialAttenuation) *
        filterDcGain * channelGain;
      const sustainVolume = attackVolume *
        cbToRatio(-960 * voiceParams.sustainVolEnv);
      const delay = voiceParams.delayVolEnv;
      const attackEnd = delay + voiceParams.attackVolEnv;
      const holdEnd = attackEnd + voiceParams.holdVolEnv;
      const decayDur = voiceParams.decayVolEnv *
        Math.max(0, voiceParams.sustainVolEnv);
      const decayEnd = holdEnd + decayDur;
      let gainAtNoteOff: number;
      if (noteOffTime <= delay) gainAtNoteOff = 0;
      else if (noteOffTime <= attackEnd) {
        gainAtNoteOff = attackVolume *
          (voiceParams.attackVolEnv > 0
            ? (noteOffTime - delay) / voiceParams.attackVolEnv
            : 1);
      } else if (noteOffTime <= holdEnd) gainAtNoteOff = attackVolume;
      else if (noteOffTime <= decayEnd) {
        gainAtNoteOff = attackVolume * Math.pow(
          sustainVolume / attackVolume,
          decayDur > 0 ? (noteOffTime - holdEnd) / decayDur : 1,
        );
      } else gainAtNoteOff = sustainVolume;
      gainSpec = {
        attackVolume,
        sustainVolume,
        delay,
        attackEnd,
        holdEnd,
        decayEnd,
        decayDur,
        attackDur: voiceParams.attackVolEnv,
        noteOffTime,
        timeConstant: voiceParams.releaseVolEnv * envelopeCurve,
        gainAtNoteOff,
      };
    }
    const gains = gainSpec ? undefined : this.computeAdsrVolumeGains(
      voiceParams,
      noteOffTime,
      length,
      sampleRate,
      filterDcGain * (channelGainCurve ? 1 : channelGain),
      // Item 4: batch scratch view (slot = chunk position).
      acquireCurveScratch(scratch, "gains", curveSlot, length),
    );
    if (channelGainCurve && gains) {
      for (let i = 0; i < length; i++) {
        gains[i] *= channelGainCurve[i];
      }
    }
    let filterSpec: RenderSampleParams["filterSpec"];
    if (
      this.useWorkerCurveGen && filterAudible &&
      (voiceParams.modLfoToFilterFc ?? 0) === 0
    ) {
      const baseCent = voiceParams.initialFilterFc;
      const peekCent = baseCent + voiceParams.modEnvToFilterFc;
      const sustainCent = baseCent +
        voiceParams.modEnvToFilterFc * (1 - voiceParams.sustainModEnv);
      const baseFreq = this.clampCutoffFrequency(this.centToHz(baseCent));
      const peekFreq = this.clampCutoffFrequency(this.centToHz(peekCent));
      const sustainFreq = this.clampCutoffFrequency(
        this.centToHz(sustainCent),
      );
      const fDelay = voiceParams.delayModEnv;
      const fAttackEnd = fDelay + voiceParams.attackModEnv;
      const fHoldEnd = fAttackEnd + voiceParams.holdModEnv;
      const fDecayDur = voiceParams.decayModEnv *
        Math.max(0, Math.min(1, voiceParams.sustainModEnv));
      const fDecayEnd = fHoldEnd + fDecayDur;
      let freqAtNoteOff: number;
      if (noteOffTime < fDelay) freqAtNoteOff = baseFreq;
      else if (noteOffTime < fAttackEnd) {
        const frac = voiceParams.attackModEnv > 0
          ? (noteOffTime - fDelay) / voiceParams.attackModEnv
          : 1;
        freqAtNoteOff = baseFreq <= 0
          ? peekFreq
          : baseFreq * Math.pow(peekFreq / baseFreq, frac);
      } else if (noteOffTime < fHoldEnd) freqAtNoteOff = peekFreq;
      else if (noteOffTime < fDecayEnd) {
        const frac = fDecayDur > 0 ? (noteOffTime - fHoldEnd) / fDecayDur : 1;
        freqAtNoteOff = peekFreq <= 0
          ? sustainFreq
          : peekFreq * Math.pow(sustainFreq / peekFreq, frac);
      } else freqAtNoteOff = sustainFreq;
      filterSpec = {
        baseFreq,
        peekFreq,
        sustainFreq,
        delay: fDelay,
        attackEnd: fAttackEnd,
        holdEnd: fHoldEnd,
        decayEnd: fDecayEnd,
        decayDur: fDecayDur,
        attackDur: voiceParams.attackModEnv,
        releaseDur: voiceParams.releaseModEnv,
        noteOffTime,
        freqAtNoteOff,
      };
    }
    const filterFreqs = filterSpec ? null : this.computeFilterFreqCurve(
      voiceParams,
      length,
      sampleRate,
      noteOffTime,
      // Item 4: batch scratch view; only when audible.
      filterAudible
        ? acquireCurveScratch(scratch, "freqs", curveSlot, length)
        : undefined,
    );
    const startOffsetSrc = voiceParams.sample.type === "compressed"
      ? voiceParams.start / audioBuffer.sampleRate
      : 0;

    let rateMultipliers: Float32Array | null = null;
    if (onlyBend && entry.noteEvent) {
      // Must match tryBakeSimpleNoteSync / renderSimpleNoteTypedArray:
      //   (noteEvent, onsetWheelNorm, sensitivity, length, sampleRate, tMax)
      // sensitivity is ControllerState form (rangeCents/12800), NOT semis.
      const onsetWheel = this.readPitchWheelAbs(entry.channelStateArray) /
        16383;
      const sensitivity = this.readPitchWheelSensitivity(
        entry.channelStateArray,
      );
      rateMultipliers = this.computePitchBendRateCurve(
        entry.noteEvent,
        onsetWheel,
        sensitivity,
        length,
        sampleRate,
        totalDuration,
        // Item 4: batch scratch view (slot = chunk position).
        acquireCurveScratch(scratch, "rates", curveSlot, length),
      );
    }
    // Item 6: vibrato LFO (pitch-only). The TA path had no LFO, so
    // vibrato was silently dropped; fold the triangle LFO into the rate curve
    // (multiplied into the bend curve when present, otherwise the
    // vibrato curve itself). The pooled "rates" scratch is used only
    // when there is no bend curve to multiply into.
    const rateSpec = this.useWorkerRateCurveGen
      ? this.makeRateSpec(voiceParams, entry.channelStateArray, noteOffTime)
      : undefined;
    if (!rateSpec) {
      rateMultipliers = this.applyVibratoRate(
        rateMultipliers,
        voiceParams,
        entry.channelStateArray,
        length,
        sampleRate,
        rateMultipliers
          ? undefined
          : acquireCurveScratch(scratch, "rates", curveSlot, length),
        noteOffTime,
      );
    }
    const envMs = performance.now() - tEnv0;

    const tAlloc0 = performance.now();
    const srcChCount = audioBuffer.numberOfChannels;
    const srcChannels: Float32Array[] = new Array(srcChCount);
    for (let c = 0; c < srcChCount; c++) {
      // Always slice: sample tables are shared across notes.
      srcChannels[c] = audioBuffer.getChannelData(c).slice();
    }
    const allocMs = performance.now() - tAlloc0;
    // Stash for batch path to record after sample/pan complete.
    (entry as BakeNoteEntry & {
      _bakeEnvMs?: number;
      _bakeAllocMs?: number;
      _bakeFilter?: boolean;
    })._bakeEnvMs = envMs;
    (entry as BakeNoteEntry & { _bakeAllocMs?: number })._bakeAllocMs = allocMs;
    (entry as BakeNoteEntry & { _bakeFilter?: boolean })._bakeFilter =
      filterFreqs != null || filterSpec != null;

    const params: RenderSampleParams = {
      srcChannels,
      srcRate: audioBuffer.sampleRate,
      destRate: sampleRate,
      destLen: length,
      destChCount: 1,
      playbackRate,
      isLoop,
      loopStartSrc: loopStartTime,
      loopEndSrc: loopStartTime + loopDuration,
      startOffsetSrc,
      gains,
      gainSpec,
      filterSpec,
      filterFreqs,
      filterQ,
      rateMultipliers,
      rateSpec,
    };

    return {
      length,
      params,
      panLeft,
      panRight,
      panCurveLeft,
      panCurveRight,
    };
  }

  // Bakes an entire segment (all notes queued for one channel within
  // tileDuration seconds) into a single AudioBuffer using exactly one
  // OfflineAudioContext / startRendering() call, instead of one offline
  // context per note followed by a manual JS mixdown. Each note still gets
  // its own full envelope/pitch-bend/LFO/CC#1 bake (same fidelity as
  // "note" mode), but all notes share one offline render graph and are
  // simply scheduled at their respective offsets within it -- the audio
  // graph itself does the mixing instead of a JS sample-accumulation loop.
  // TChannel volume/pan/expression are intentionally NOT baked in (same as
  // before): each note's volumeNode is rewired to bypass the channel bus
  // and connect straight to the offline destination, so the combined
  // segment buffer stays mixable through the real channel.gainL/gainR in
  // real time.
  //
  // Simple-note optimization: cache hits → BufferSource; cache misses are
  // scheduled directly into this offline context (no per-note startRendering).
  async renderSegmentBuffer(
    channel: TChannel,
    segment: OpenSegment,
  ): Promise<AudioBuffer | null> {
    const notes = segment.notes;
    if (notes.length === 0) return null;
    let totalDuration = 0;
    for (let i = 0; i < notes.length; i++) {
      const n = notes[i];
      const releaseEndDuration = n.noteEvent?.soundOff
        ? 0
        : n.voiceParams.releaseVolEnv * envelopeCurve * 5;
      const end = n.offset + n.noteDuration + releaseEndDuration;
      if (end > totalDuration) totalDuration = end;
    }
    if (totalDuration <= 0) return null;

    // simple = no automation → cacheable dry mono / complex = full noteOn
    const notesLen = notes.length;
    const simpleNotes = new Array<SegmentNoteEntry>(notesLen);
    const complexNotes = new Array<SegmentNoteEntry>(notesLen);
    let simpleCount = 0;
    let complexCount = 0;
    for (let i = 0; i < notesLen; i++) {
      const n = notes[i];
      if (this.isSimpleNote(n)) simpleNotes[simpleCount++] = n;
      else complexNotes[complexCount++] = n;
    }
    simpleNotes.length = simpleCount;
    complexNotes.length = complexCount;

    const ch = channel.channelNumber;
    return await this.runWithOfflineRenderGate(async () => {
      const sampleRate = this.audioContext.sampleRate;
      const bufferLength = Math.ceil(totalDuration * sampleRate);
      const useTA = this.useTypedArraySimpleMix;

      // Headroom for dense tiles (glissandi / big chords): scale the *mix*
      // by 1/sqrt(maxConcurrent) so expected level stays stable without
      // waveshaping. peakNormalize would crush the whole tile; tanh would
      // distort the waveform; hard softClamp alone would grit on peaks.
      // Count concurrent notes over the sustained interval only (not the
      // long release tail) so a few long-decaying notes don't over-attenuate.
      const maxConcurrent = this.estimateMaxConcurrentNotes(notes);
      const mixGainValue = maxConcurrent > 1 ? 1 / Math.sqrt(maxConcurrent) : 1;

      const isDrum = channel.isDrum;
      const simpleHits: {
        buffer: AudioBuffer;
        offset: number;
        gainL?: number;
        gainR?: number;
      }[] = [];

      // --- simple: resolve buffers (cache hit or bake) ---
      // Important: do NOT route segment simple-misses through
      // scheduleSimpleNotesDirect on a shared offline channel. That path
      // shares activeNotes / exclusive-class / polyphony state across
      // overlapping onsets on the same channel, so dense runs (glissandi)
      // could steal or choke earlier notes and drop them from the bake.
      // Baking each miss independently keeps every onset.
      if (simpleCount > 0) {
        for (let i = 0; i < simpleCount; i++) {
          const n = simpleNotes[i];
          const bakeInput = {
            channelNumber: ch,
            audioBufferId: n.audioBufferId,
            noteNumber: n.noteNumber,
            velocity: n.velocity,
            noteDuration: n.noteDuration,
            noteEvent: n.noteEvent,
            channelDetune: n.channelDetune,
            channelStateArray: n.channelStateArray,
            programNumber: n.programNumber,
            isDrum,
            voiceParams: n.voiceParams,
            voice: n.voice,
          };
          let buf = await this.lookupSimpleNoteBuffer(bakeInput, false);
          if (!buf) {
            // getSimpleNoteBuffer always caches; even one-shot keys are safe
            // here because segment tiles are short and the alternate
            // scheduleSimpleNotesDirect path is unsafe for same-channel polyphony.
            // Also derives shorter buffers when max-duration sharing is on.
            buf = await this.getSimpleNoteBuffer(bakeInput, false, true); // gate slot held
          } else {
            buf = this.maybeDeriveShorterSimple(
              buf,
              n.noteDuration,
              n.voiceParams,
              this.audioContext.sampleRate,
              !!n.noteEvent?.soundOff,
              this.makeSimpleNoteKey(bakeInput, false),
            );
          }
          // SF2 zone pan so stereo L/R layers mix with correct balance.
          const vp = n.voiceParams?.pan ?? 0;
          const voiceNorm = Math.max(0, Math.min(1, vp + 0.5));
          const { gainLeft, gainRight } = this.panToGain(voiceNorm);
          simpleHits.push({
            buffer: buf,
            offset: n.offset,
            gainL: gainLeft,
            gainR: gainRight,
          });
        }
      }

      // Complex: still need individual bakes (automation)
      const complexBufs: { buffer: AudioBuffer; offset: number }[] = [];
      if (complexCount > 0) {
        for (let i = 0; i < complexCount; i++) {
          const n = complexNotes[i];
          const entry = {
            channelNumber: ch,
            noteNumber: n.noteNumber,
            velocity: n.velocity,
            voiceParams: n.voiceParams,
            noteDuration: n.noteDuration,
            noteEvent: n.noteEvent,
            channelDetune: n.channelDetune,
            channelStateArray: n.channelStateArray,
            programNumber: n.programNumber,
            isDrum,
            audioBufferId: n.audioBufferId,
            voice: n.voice,
          };
          let buf = await this.lookupComplexNoteBuffer(entry, false);
          if (!buf) {
            buf = await this.getComplexNoteBuffer(entry, false, true); // gate slot held
          }
          complexBufs.push({ buffer: buf, offset: n.offset });
        }
      }

      if (
        this.segmentNoteWorklet && this.segmentWorkletReady &&
        this.segmentWorkletNode
      ) {
        const timeOffset = this.resumeTime - this.startTime;
        const schedulingOffset = this.startDelay - timeOffset;
        const base = segment.segmentStart + schedulingOffset;
        const queue = (
          buffer: AudioBuffer,
          offset: number,
          gain: number,
        ) => {
          const src = buffer.getChannelData(0);
          const data = new Float32Array(src.length);
          const g = mixGainValue * gain;
          for (let i = 0; i < src.length; i++) data[i] = src[i] * g;
          this.segmentWorkletNode!.port.postMessage(
            {
              type: "tile",
              channel: ch,
              data,
              startFrame: Math.round((base + offset) * sampleRate),
            },
            [data.buffer],
          );
          this.segmentWorkletTiles++;
        };
        for (const h of simpleHits) {
          queue(h.buffer, h.offset, Math.hypot(h.gainL ?? 1, h.gainR ?? 1));
        }
        for (const h of complexBufs) queue(h.buffer, h.offset, 1);
        return null;
      }

      if (useTA) {
        // Pure TypedArray mix: no OfflineAudioContext for the tile mix.
        // Worker pool when entry count is high enough.
        const allEntries = simpleHits.length > 0 && complexBufs.length > 0
          ? simpleHits.concat(complexBufs)
          : simpleHits.length > 0
          ? simpleHits
          : complexBufs;
        const buffer = await this.mixEntriesToBuffer(
          allEntries,
          1,
          bufferLength,
          sampleRate,
          mixGainValue,
        );
        this.softClampBuffer(buffer);
        return buffer;
      }

      // Legacy OAC path
      const offlineContext = new OfflineAudioContext(
        1,
        bufferLength,
        sampleRate,
      );
      const mixGain = new GainNode(offlineContext, {
        gain: mixGainValue,
      });
      mixGain.connect(offlineContext.destination);

      for (let i = 0; i < simpleHits.length; i++) {
        const h = simpleHits[i];
        const src = new AudioBufferSourceNode(offlineContext, {
          buffer: h.buffer,
        });
        src.connect(mixGain);
        src.start(h.offset);
      }
      for (let i = 0; i < complexBufs.length; i++) {
        const h = complexBufs[i];
        const src = new AudioBufferSourceNode(offlineContext, {
          buffer: h.buffer,
        });
        src.connect(mixGain);
        src.start(h.offset);
      }

      const rendered = await offlineContext.startRendering();
      const buffer = this.detachAudioBuffer(rendered);
      this.softClampBuffer(buffer);
      return buffer;
    });
  }

  // Max number of notes whose sustain intervals overlap in a segment.
  // Release tails are ignored so a few long decays do not inflate the count
  // and over-attenuate the mix gain.
  estimateMaxConcurrentNotes(
    notes: {
      offset: number;
      noteDuration: number;
      timelineIndex?: number | null;
    }[],
  ): number {
    const n = notes.length;
    if (n <= 1) return n;
    // Collapse SF2 multi-layer zones that share the same MIDI onset into one
    // polyphony unit. Counting each zone as concurrent applied 1/sqrt(N)
    // headroom and left multi-layer tiles ~3 dB quieter than note/ads.
    type Unit = { offset: number; noteDuration: number };
    const byKey = new Map<string | number, Unit>();
    for (let i = 0; i < n; i++) {
      const note = notes[i];
      const key = note.timelineIndex != null
        ? note.timelineIndex
        : `o:${note.offset}`;
      const prev = byKey.get(key);
      if (!prev) {
        byKey.set(key, {
          offset: note.offset,
          noteDuration: note.noteDuration,
        });
      } else if (note.noteDuration > prev.noteDuration) {
        prev.noteDuration = note.noteDuration;
      }
    }
    const units = Array.from(byKey.values());
    const u = units.length;
    if (u <= 1) return u;
    const events = new Array<{ t: number; d: number }>(u * 2);
    for (let i = 0; i < u; i++) {
      const note = units[i];
      const start = note.offset;
      const end = note.offset + Math.max(0, note.noteDuration);
      events[i * 2] = { t: start, d: 1 };
      events[i * 2 + 1] = { t: end, d: -1 };
    }
    events.sort((a, b) => a.t - b.t || b.d - a.d);
    let active = 0;
    let max = 0;
    for (let i = 0; i < events.length; i++) {
      active += events[i].d;
      if (active > max) max = active;
    }
    return max > 0 ? max : 1;
  }

  // Bake one note (with its in-note automation) into an AudioBuffer.
  // bakeChannelMix=true  → stereo mix bake (channel vol/pan/expression and
  //                       mix-level sends such as Midy delay stay in-graph)
  // bakeChannelMix=false → mono dry bake (volumeNode rewired to destination;
  //                       segment keeps gainL/gainR and delay live)
  // Relative seconds of a timeline event within a note, for offline replay.
  // Primary: tick span scaled by duration/durationTicks (tempo-stable).
  // Fallback: startTime/tempo − noteStartTime (historical formula).
  relativeTimeInNote(
    event: TimelineEvent,
    noteEvent: NoteOnEventEntry | undefined,
    noteStartTime: number,
  ): number {
    if (noteEvent) {
      const startTicks = noteEvent.startTicks;
      const eventTicks = event.ticks;
      const durationTicks = noteEvent.durationTicks;
      if (
        startTicks != null &&
        eventTicks != null &&
        durationTicks != null &&
        durationTicks > 0 &&
        durationTicks !== Infinity &&
        noteEvent.duration > 0
      ) {
        return (eventTicks - startTicks) *
          (noteEvent.duration / durationTicks);
      }
    }
    return (event.startTime as number) / this.tempo - noteStartTime;
  }

  // Bake one note (with its in-note automation) into an AudioBuffer.
  // bakeChannelMix=true  → stereo mix bake (channel vol/pan/expression and
  //                       mix-level sends such as Midy delay stay in-graph)
  // bakeChannelMix=false → mono dry bake (volumeNode rewired to destination;
  //                       segment keeps gainL/gainR and delay live)
  // Complex notes in segment/chunk/audio all go through this path so pitch
  // bend is applied exactly like "note" mode's createFullRenderedBuffer --
  // one offline graph per note, no shared-channel event replay.
  // Simple-note caches (getSimpleNoteBuffer) also land here: with no
  // in-interval automation the event loop is a no-op.
  async renderEntryAudioBuffer(
    entry: BakeNoteEntry,
    bakeChannelMix: boolean,
  ): Promise<AudioBuffer> {
    return await this.runWithOfflineRenderGate(() =>
      this.renderEntryAudioBufferUngated(entry, bakeChannelMix)
    );
  }

  // Pure TypedArray full-note bake for simple notes (no waveform-changing
  // in-interval automation) when modulation wheel is unused. Also covers
  // "almost simple" notes whose only automation is volume/expression and/or
  // pan: gain curves (computeGainOnlyChannelCurve) multiply into ADSR gains;
  // pan curves (computePanCurve) scale L/R on stereo expand. Mirrors ADS bake
  // (resample + loop + time-varying lowpass + ADSR gains) and optionally
  // bakes channel volume/pan into stereo for mix modes. Avoids OfflineAudioContext,
  // offline Player construction, node graph build, and startRendering.
  // Limitations (intentionally deferred): LFO vibrato (modDepth > 0) and
  // time-varying pitch from modEnvToPitch still need the OAC path.
  private async renderSimpleNoteTypedArray(
    entry: BakeNoteEntry,
    bakeChannelMix: boolean,
  ): Promise<AudioBuffer> {
    const voiceParams = entry.voiceParams;
    const releaseEndDuration = entry.noteEvent?.soundOff
      ? 0
      : voiceParams.releaseVolEnv * envelopeCurve * 5;
    const noteOffTime = Math.max(0, entry.noteDuration);
    const totalDuration = Math.max(0.001, noteOffTime + releaseEndDuration);
    const sampleRate = this.audioContext.sampleRate;
    const length = Math.ceil(totalDuration * sampleRate);

    let audioBuffer: AudioBuffer;
    if (entry.audioBufferId !== undefined) {
      audioBuffer = await this.getRawAudioBuffer(
        entry.audioBufferId,
        voiceParams,
      );
    } else {
      audioBuffer = await this.createAudioBuffer(voiceParams);
    }

    const isLoop = entry.isDrum
      ? (this.isLoopDrum(
        { programNumber: entry.programNumber } as TChannel,
        entry.noteNumber,
        voiceParams,
      ) && voiceParams.sampleModes % 2 !== 0)
      : (voiceParams.sampleModes % 2 !== 0);
    const loopStartTime = voiceParams.loopStart / voiceParams.sampleRate;
    const loopDuration = isLoop
      ? (voiceParams.loopEnd - voiceParams.loopStart) / voiceParams.sampleRate
      : 0;

    // Match offline setDetune: fold channel + voice cents into playbackRate.
    // In-note pitch-wheel *changes* ride on the relative rate curve when
    // onlyBend; onset wheel stays in channelDetune / base playbackRate so
    // it is never double-applied or dropped. Also force complex when the
    // instrument has modLfoToPitch (TypedArray path has no LFO → pitch drift).
    const onlyBend = !!(entry.noteEvent &&
      this.hasPitchBendOnlyAutomation(entry.noteEvent) &&
      (voiceParams.modEnvToPitch ?? 0) === 0 &&
      (voiceParams.modLfoToPitch ?? 0) === 0);
    // Strip onset wheel from base rate when the absolute rate curve carries it.
    const detune = (
      onlyBend
        ? this.detuneWithoutPitchWheel(
          entry.channelDetune,
          entry.channelStateArray,
        )
        : entry.channelDetune
    ) + (voiceParams.detune || 0);
    const playbackRate = voiceParams.playbackRate *
      Math.pow(2, detune / 1200);

    const filterAudible = isFilterAudible(
      voiceParams.initialFilterFc,
      voiceParams.initialFilterQ,
      voiceParams.modEnvToFilterFc,
    );
    // The SF2 p.59 filter gain (1/sqrt(q)) applies even when the
    // filter coefficients are skipped as fully open: EMU/FluidSynth
    // keep it in the filter at any Fc, so fully-open notes would
    // otherwise lose ~1.5 dB at Q=0.
    const qDc = sf2FilterQ(voiceParams.initialFilterQ);
    const filterDcGain = qDc.dcGain;
    let filterQ = Math.SQRT1_2;
    if (filterAudible) {
      filterQ = qDc.q;
    }

    // Channel pan when baking mix (volume/expression via SF2 modulators).
    // Almost-simple notes (in-interval volume/expression and/or pan only) get
    // time-varying curves so the full note stays on the TypedArray path with
    // no OfflineAudioContext.
    let channelGain = 1;
    let panLeft = 1;
    let panRight = 1;
    let channelGainCurve: Float32Array | null = null;
    let panCurveLeft: Float32Array | null = null;
    let panCurveRight: Float32Array | null = null;
    if (bakeChannelMix) {
      const state = entry.channelStateArray;
      const vol0 = state[128 + 7] ?? DEFAULT_VOLUME_MSB;
      const pan0 = this.combinedPanNorm(state, voiceParams.pan ?? 0);
      const expr0 = state[128 + 11] ?? DEFAULT_EXPRESSION_MSB;
      channelGain = sf2VolumeExprGain(vol0, expr0) /
        DEFAULT_SF2_VOLUME_EXPR_GAIN;
      const { gainLeft, gainRight } = this.panToGain(pan0);
      panLeft = gainLeft;
      panRight = gainRight;
      if (entry.noteEvent && this.hasGainOnlyAutomation(entry.noteEvent)) {
        channelGainCurve = this.computeGainOnlyChannelCurve(
          entry.noteEvent,
          vol0,
          expr0,
          length,
          sampleRate,
          totalDuration,
        );
      }
      if (entry.noteEvent && this.hasPanOnlyAutomation(entry.noteEvent)) {
        const pc = this.computePanCurve(
          entry.noteEvent,
          pan0,
          length,
          sampleRate,
          totalDuration,
        );
        panCurveLeft = pc.left;
        panCurveRight = pc.right;
      }
    }

    const tEnv0 = performance.now();
    let rateMultipliers: Float32Array | null = null;
    if (onlyBend && entry.noteEvent) {
      const state = entry.channelStateArray;
      const onsetWheel = this.readPitchWheelAbs(state) / 16383;
      const sensitivity = this.readPitchWheelSensitivity(state);
      rateMultipliers = this.computePitchBendRateCurve(
        entry.noteEvent,
        onsetWheel,
        sensitivity,
        length,
        sampleRate,
        totalDuration,
        // Item 4: pooled scratch (slot 0, single-note path).
        this.acquireCurveBuffer("rates", 0, length),
      );
    }
    // Item 6: vibrato LFO (pitch-only). The TA path had no LFO, so
    // vibrato was silently dropped; fold the triangle LFO into the rate curve
    // (multiplied into the bend curve when present, otherwise the
    // vibrato curve itself). The pooled "rates" scratch is used only
    // when there is no bend curve to multiply into.
    const rateSpec = this.useWorkerRateCurveGen
      ? this.makeRateSpec(voiceParams, entry.channelStateArray, noteOffTime)
      : undefined;
    if (!rateSpec) {
      rateMultipliers = this.applyVibratoRate(
        rateMultipliers,
        voiceParams,
        entry.channelStateArray,
        length,
        sampleRate,
        rateMultipliers
          ? undefined
          : this.acquireCurveBuffer("rates", 0, length),
        noteOffTime,
      );
    }

    const gainSpecEligible = this.useWorkerCurveGen &&
      !channelGainCurve &&
      (voiceParams.modLfoToVolume ?? 0) === 0 &&
      voiceParams.sampleModes !== 3 &&
      !this.playReleaseCap;
    const gainSpec = gainSpecEligible
      ? this.makeGainSpec(
        voiceParams,
        noteOffTime,
        filterDcGain * channelGain,
      )
      : undefined;
    const gains = gainSpec ? null : this.computeAdsrVolumeGains(
      voiceParams,
      noteOffTime,
      length,
      sampleRate,
      filterDcGain * (channelGainCurve ? 1 : channelGain),
      // Item 4: pooled scratch (slot 0, single-note path).
      this.acquireCurveBuffer("gains", 0, length),
    );
    if (channelGainCurve && gains) {
      for (let i = 0; i < length; i++) {
        gains[i] *= channelGainCurve[i];
      }
    }
    const filterSpec = this.useWorkerCurveGen && filterAudible &&
        (voiceParams.modLfoToFilterFc ?? 0) === 0
      ? this.makeFilterSpec(voiceParams, noteOffTime)
      : undefined;
    const filterFreqs = filterSpec ? null : this.computeFilterFreqCurve(
      voiceParams,
      length,
      sampleRate,
      noteOffTime,
      // Item 4: pooled scratch (slot 0); only when audible.
      filterAudible ? this.acquireCurveBuffer("freqs", 0, length) : undefined,
    );
    const startOffsetSrc = voiceParams.sample.type === "compressed"
      ? voiceParams.start / audioBuffer.sampleRate
      : 0;
    // channelGain / pan curves above are part of envelope prep; fold any
    // residual by measuring from rate/gains only (curves already built).
    const envMs = performance.now() - tEnv0;

    // Match OAC: dry = 1ch destination, mix = stereo after pan expand.
    // Render body as mono then expand when bakeChannelMix.
    // When useWorkerSimpleNoteBake is on and the note is long enough, the
    // per-sample resample/filter loop runs on a worker; curves stay here.
    // Rate-curve (almost-simple bend) is also worker-capable: long onlyBend
    // notes were starving the main event loop when forced on-thread.
    const tAlloc0 = performance.now();
    const body = this.createEmptyBuffer(
      audioBuffer.numberOfChannels,
      length,
      sampleRate,
    );
    const allocMs = performance.now() - tAlloc0;
    const tSample0 = performance.now();
    await this.renderSampleTypedArrayMaybeWorker(
      audioBuffer,
      body,
      playbackRate,
      isLoop,
      loopStartTime,
      loopStartTime + loopDuration,
      startOffsetSrc,
      gains,
      filterFreqs,
      filterQ,
      rateMultipliers,
      gainSpec,
      filterSpec,
      rateSpec,
    );
    const sampleMs = performance.now() - tSample0;

    if (!bakeChannelMix) {
      this.recordSimpleBakeDetail(
        length,
        body.numberOfChannels,
        envMs,
        allocMs,
        sampleMs,
        0,
        filterFreqs != null || filterSpec != null,
      );
      return body;
    }

    const tPan0 = performance.now();
    const stereo = this.createEmptyBuffer(2, length, sampleRate);
    const srcL = body.getChannelData(0);
    const srcR = body.numberOfChannels > 1 ? body.getChannelData(1) : srcL;
    const left = stereo.getChannelData(0);
    const right = stereo.getChannelData(1);
    if (panCurveLeft && panCurveRight) {
      for (let i = 0; i < length; i++) {
        left[i] = srcL[i] * panCurveLeft[i];
        right[i] = srcR[i] * panCurveRight[i];
      }
    } else {
      for (let i = 0; i < length; i++) {
        left[i] = srcL[i] * panLeft;
        right[i] = srcR[i] * panRight;
      }
    }
    const panMs = performance.now() - tPan0;
    this.recordSimpleBakeDetail(
      length,
      stereo.numberOfChannels,
      envMs,
      allocMs,
      sampleMs,
      panMs,
      filterFreqs != null,
    );
    return stereo;
  }

  // Per-note OAC bake with no gate. Callers that already hold a slot
  // (segment / audio-chunk mix) must use this (via fromOuterSlot) so
  // maxConcurrentOfflineRenders === 1 does not deadlock. Everyone else
  // goes through renderEntryAudioBuffer.
  // Simple notes with modulationDepthMSB === 0 take the TypedArray fast path.
  private async renderEntryAudioBufferUngated(
    entry: BakeNoteEntry,
    bakeChannelMix: boolean,
  ): Promise<AudioBuffer> {
    // Fast path: simple note (no waveform automation) + modulation wheel
    // unused → pure TypedArray bake (no OAC / offline Player / startRendering).
    // durationTicks === Infinity is OK when duration (seconds) is finite —
    // song-end / sustain-held notes must not fall into the OAC path solely
    // because ticks were left at Infinity by buildNoteOnDurations.
    const noteEvent = entry.noteEvent;
    const isSimple = !!noteEvent &&
      noteEvent.duration > 0 &&
      !this.hasWaveformAutomation(noteEvent);
    // ControllerState index: modulationDepthMSB = 128 + 1
    const modDepth = entry.channelStateArray[128 + 1] ?? 0;
    // Pitch bend with modEnvToPitch must use OAC (rate curve omits mod env).
    const bendNeedsComplex = this.pitchBendNeedsComplexPath(
      noteEvent,
      entry.voiceParams,
    );
    if (
      this.useTypedArraySimpleNoteBake &&
      isSimple &&
      modDepth === 0 &&
      !bendNeedsComplex
    ) {
      return await this.renderSimpleNoteTypedArray(
        entry,
        bakeChannelMix,
      );
    }

    const { startTime: noteStartTime = 0, events: noteEvents = [] } =
      entry.noteEvent ?? {};
    // All Sound Off (CC120): mute instantly — no volEnv release tail.
    const releaseEndDuration = entry.noteEvent?.soundOff
      ? 0
      : entry.voiceParams.releaseVolEnv * envelopeCurve * 5;
    const totalDuration = Math.max(
      0.001,
      entry.noteDuration + releaseEndDuration,
    );
    const sampleRate = this.audioContext.sampleRate;
    const offlineContext = new OfflineAudioContext(
      bakeChannelMix ? 2 : 1,
      Math.ceil(totalDuration * sampleRate),
      sampleRate,
    );
    const offlinePlayer = this.createOfflineRenderPlayer(
      offlineContext,
      [entry.channelNumber],
      true,
    );
    const dstChannel = this.prepareOfflineChannel(
      offlinePlayer,
      entry,
      bakeChannelMix,
      0,
    );
    if (!dstChannel) {
      const empty = await offlineContext.startRendering();
      return this.detachAudioBuffer(empty);
    }
    await this.scheduleOfflineNoteOn(
      offlinePlayer,
      offlineContext,
      dstChannel,
      entry,
      0,
      bakeChannelMix,
    );
    // Replay in-note automation relative to note-on.
    // Prefer ticks→seconds via this note's duration/durationTicks so the
    // curve stays aligned with the baked note length even when startTime
    // units and tempo interact poorly. Fallback keeps the historical
    // startTime/tempo formula.
    //
    // Allow events through the release tail (not only up to noteDuration):
    // realtime playback still applies pitch bend after note-off while the
    // voice is releasing; skipping those made bends sound early/shifted.
    //
    // Pitch bend is applied as absolute playbackRate on each active layer.
    // Relying on setPitchBend detune-deltas + updateChannelDetune was not
    // reliable for OfflineAudioContext when the note started already bent
    // (onset-bent chunk/note measured afterCenter still at +200c).
    const tMax = entry.noteDuration + releaseEndDuration;
    const noteOnEvent = entry.noteEvent;
    const stateArr = entry.channelStateArray;
    const sens = this.readPitchWheelSensitivity(stateArr);
    const otherDetune = this.detuneWithoutPitchWheel(
      entry.channelDetune,
      stateArr,
    ) + (entry.voiceParams.detune || 0);
    const voiceBase = entry.voiceParams.playbackRate || 1;
    // Ensure onset rate matches the absolute wheel (setDetune already ran;
    // re-latch so later pitch-bend steps are relative to a known baseline).
    this.scheduleOfflinePitchBendAbsolute(
      dstChannel,
      entry.noteNumber,
      this.readPitchWheelAbs(stateArr),
      0,
      voiceBase,
      otherDetune,
      sens,
    );
    for (let i = 0; i < noteEvents.length; i++) {
      const event = noteEvents[i];
      if (event.type === "programChange") continue;
      let t = this.relativeTimeInNote(event, noteOnEvent, noteStartTime);
      if (t < -1e-4 || t > tMax) continue;
      if (t < 0) t = 0;
      if (event.type === "pitchBend") {
        const abs = this.normalizePitchBendValue(event.value ?? 8192);
        this.scheduleOfflinePitchBendAbsolute(
          dstChannel,
          entry.noteNumber,
          abs,
          t,
          voiceBase,
          otherDetune,
          sens,
        );
        // Keep channel state in sync for any subsequent non-bend handlers.
        dstChannel.state.pitchWheel = abs / 16383;
        dstChannel.detune = otherDetune +
          ((abs - 8192) / 8192) * sens * 12800;
        continue;
      }
      offlinePlayer.processTimelineEvent(event, t, {
        channels: offlinePlayer.channels,
      });
    }
    if (entry.noteEvent?.soundOff) {
      // Instant mute (CC120 All Sound Off) — match realtime soundOffNote.
      const note = offlinePlayer.findNoteForOff(dstChannel, entry.noteNumber);
      if (note) {
        offlinePlayer.removeFromActiveNotes(dstChannel, entry.noteNumber);
        await offlinePlayer.soundOffNote(note, entry.noteDuration);
      }
    } else {
      offlinePlayer.noteOffChannel(
        dstChannel,
        entry.noteNumber,
        0,
        entry.noteDuration,
        true,
      );
    }
    await Promise.resolve();
    const rendered = await offlineContext.startRendering();
    // Detach from OfflineAudioContext so iOS can reclaim the OAC graph.
    return this.detachAudioBuffer(rendered);
  }

  async createFullRenderedBuffer(
    channel: TChannel,
    note: { noteNumber: number; velocity: number },
    voiceParams: VoiceParams,
    noteDuration: number,
    noteEvent: NoteOnEventEntry | undefined = undefined,
  ): Promise<RenderedBuffer> {
    // releaseEndDuration is unused for allocation (renderEntry handles it);
    // keep local only for any future callers that need the span.
    const releaseEndDuration = noteEvent?.soundOff
      ? 0
      : voiceParams.releaseVolEnv * envelopeCurve * 5;
    const buffer = await this.renderEntryAudioBuffer({
      channelNumber: channel.channelNumber,
      noteNumber: note.noteNumber,
      velocity: note.velocity,
      voiceParams,
      noteDuration,
      noteEvent,
      channelDetune: channel.detune,
      channelStateArray: channel.state.array.slice(),
      programNumber: channel.programNumber,
      isDrum: channel.isDrum,
    }, true);
    return new RenderedBuffer(buffer, {
      isLoop: false,
      isFull: true,
      noteDuration,
      releaseDuration: releaseEndDuration,
    });
  }

  async getAudioBuffer(
    channel: TChannel,
    note: TNote,
    realtime: boolean,
  ): Promise<RenderedBuffer | AudioBuffer | undefined> {
    const cacheMode = this.cacheMode;
    const { noteNumber, velocity } = note;
    const audioBufferId = note.audioBufferId !== undefined
      ? note.audioBufferId
      : this.getVoiceId(channel, noteNumber, velocity);
    if (!realtime) {
      if (cacheMode === "note") {
        // Scheduled note mode: non-exclusive always full-bake; exclusive
        // only when choke time was precomputed into longNoteBakedSet.
        const exclusiveClass = note.voiceParams?.exclusiveClass ?? 0;
        const isExclDrum = this.isSegmentExcludedDrum(channel, noteNumber);
        const isExcl = exclusiveClass !== 0 || isExclDrum;
        if (
          !isExcl ||
          (note.timelineIndex != null &&
            this.longNoteBakedSet.has(note.timelineIndex))
        ) {
          return await this.getNoteModeBuffer(channel, note, audioBufferId);
        }
      } else if (
        isTiledCacheMode(cacheMode) &&
        note.timelineIndex != null &&
        this.longNoteBakedSet.has(note.timelineIndex)
      ) {
        // Long non-exclusive notes and exclusive notes with precomputed
        // choke duration: full-note offline bake (not tiles).
        return await this.getNoteModeBuffer(channel, note, audioBufferId);
      }
    }
    if (cacheMode === "none") {
      if (!audioBufferId) {
        return await this.createAudioBuffer(note.voiceParams as VoiceParams);
      }
      return await this.getRawAudioBuffer(
        audioBufferId,
        note.voiceParams as VoiceParams,
      );
    }
    // Residual main-thread path (worklet unavailable, or unclassified live
    // note). Raw sample + realtime envelope in setNoteAudioNode — no ADS lean.
    if (!audioBufferId) {
      return await this.createAudioBuffer(note.voiceParams as VoiceParams);
    }
    return await this.getRawAudioBuffer(
      audioBufferId,
      note.voiceParams as VoiceParams,
    );
  }

  // "note" mode buffer: simple notes share simpleNoteBufferCache; complex
  // notes (in-note automation) are fully baked once per onset with no
  // secondary cache -- the old per-timelineIndex fullVoiceCache rarely hit.
  async getNoteModeBuffer(
    channel: TChannel,
    note: TNote,
    audioBufferId: number | undefined,
  ): Promise<RenderedBuffer | AudioBuffer | undefined> {
    const voiceParams = note.voiceParams;
    if (!voiceParams) return undefined;
    const timelineIndex = note.timelineIndex;
    const noteEvent = timelineIndex != null
      ? this.noteOnEvents[timelineIndex]
      : undefined;
    const naturalDuration = noteEvent?.duration ?? 0;
    const bakeOverride = timelineIndex != null
      ? this.noteBakeDurations[timelineIndex]
      : undefined;
    // Exclusive choke: hold until next same-class onset (override), then a
    // short fade instead of the natural long open-hat release.
    const choked = bakeOverride != null &&
      (bakeOverride < naturalDuration - 1e-4 ||
        (timelineIndex != null && this.exclusiveChokeSet.has(timelineIndex)));
    const noteDuration = bakeOverride ?? naturalDuration;
    const releaseEndDuration = noteEvent?.soundOff
      ? 0
      : choked
      ? Player.EXCLUSIVE_CHOKE_FADE_SEC
      : voiceParams.releaseVolEnv * envelopeCurve * 5;

    // Choked exclusive: end like All Sound Off so the buffer does not keep
    // the natural open-hat release past the next exclusive onset.
    const bakeNoteEvent = choked && noteEvent
      ? { ...noteEvent, duration: noteDuration, soundOff: true }
      : noteEvent;

    if (
      this.isSimpleNote({
        timelineIndex: timelineIndex ?? undefined,
        noteEvent,
      }) ||
      (choked && noteEvent && !this.hasWaveformAutomation(noteEvent))
    ) {
      const buffer = await this.getSimpleNoteBuffer({
        channelNumber: channel.channelNumber,
        audioBufferId,
        noteNumber: note.noteNumber,
        velocity: note.velocity,
        noteDuration,
        noteEvent: bakeNoteEvent,
        channelDetune: channel.detune,
        channelStateArray: channel.state.array.slice(),
        programNumber: channel.programNumber,
        isDrum: channel.isDrum,
        voiceParams,
        voice: note.voice ?? undefined,
      }, true);
      return new RenderedBuffer(buffer, {
        isLoop: false,
        isFull: true,
        noteDuration,
        releaseDuration: releaseEndDuration,
      });
    }

    // Complex: reuse identical automation patterns when count > 1.
    const complexEntry = {
      channelNumber: channel.channelNumber,
      audioBufferId,
      noteNumber: note.noteNumber,
      velocity: note.velocity,
      noteDuration,
      noteEvent: bakeNoteEvent,
      channelDetune: channel.detune,
      channelStateArray: channel.state.array.slice(),
      programNumber: channel.programNumber,
      isDrum: channel.isDrum,
      voiceParams,
      voice: note.voice ?? undefined,
    };
    const cachedComplex = await this.lookupComplexNoteBuffer(
      complexEntry,
      true,
    );
    if (cachedComplex) {
      return new RenderedBuffer(cachedComplex, {
        isLoop: false,
        isFull: true,
        noteDuration,
        releaseDuration: releaseEndDuration,
      });
    }
    const complexBuffer = await this.getComplexNoteBuffer(complexEntry, true);
    return new RenderedBuffer(complexBuffer, {
      isLoop: false,
      isFull: true,
      noteDuration,
      releaseDuration: releaseEndDuration,
    });
  }

  override async setNoteAudioNode(
    channel: TChannel,
    note: TNote,
    realtime: boolean,
  ): Promise<void> {
    const audioContext = this.audioContext;
    const now = audioContext.currentTime;
    const { noteNumber, velocity, startTime } = note;
    const state = channel.state;
    const controllerState = this.getControllerState(
      channel,
      noteNumber,
      velocity,
      note.pressure,
    );
    const voiceParams = note.voiceParams ??
      (note.voice ? getVoiceParams(note.voice, controllerState) : null);
    note.voiceParams = voiceParams;
    if (!voiceParams) return;
    if (this.cacheMode === "worklet") {
      if (isAudioWorkletUsable(this.audioContext)) {
        try {
          await this.setNoteAudioNodeWorklet(channel, note, realtime);
          return;
        } catch (err) {
          if (this.debug) {
            console.warn(
              "[midy] worklet note path failed; residual graph:",
              err instanceof Error ? err.message : err,
            );
          }
          // Fall through to main-thread residual.
        }
      }
      // Offline / no-AudioWorklet: main-thread residual (raw + envelope).
    }
    if (note.isTiledGhost) {
      // No real bufferSource/volumeNode is created: this note's sound
      // comes from the combined segment buffer, baked and scheduled
      // separately by the segment pipeline (appendToSegmentQueue /
      // closeSegment / renderSegmentBuffer). This note object only exists
      // so activeNotes/FIFO noteOff matching stays correct relative to
      // any fallback (non-segment) notes on the same channel.
      return;
    }

    // Live MIDI (no timeline index) residual path:
    // - worklet / segment / chunk → worklet (lightweight realtime; pitch via
    //   setVoiceParams). segment/chunk tiles only apply to timeline notes.
    // - none / note → main-thread bufferSource + setDetune.
    if (
      note.timelineIndex == null &&
      (this.cacheMode === "worklet" || isTiledCacheMode(this.cacheMode)) &&
      !(this.audioContext instanceof OfflineAudioContext) &&
      isAudioWorkletUsable(this.audioContext)
    ) {
      await this.setNoteAudioNodeWorklet(channel, note, realtime);
      return;
    }

    // segment/chunk hybrid leftovers → worklet when usable (live + OAC export).
    if (
      this.shouldRouteNoteToWorkletHybrid(note) &&
      isAudioWorkletUsable(this.audioContext)
    ) {
      this.noteBakeWorkletHybridCount++;
      await this.setNoteAudioNodeWorklet(channel, note, realtime);
      return;
    }

    const audioBuffer = await this.getAudioBuffer(channel, note, realtime);
    // If pause()/stop() interrupts during preparation, abort without creating a node.
    // A scheduled note-off (releaseScheduled) sets ending before this async
    // setup finishes when the lookahead processes noteOff in the same pass;
    // its release is deferred via note.ready, so still build the source.
    // Hard stops (ending without releaseScheduled) abort as before.
    if ((note.ending && !note.releaseScheduled) || !audioBuffer) return;
    const isRendered = audioBuffer instanceof RenderedBuffer;
    note.renderedBuffer = isRendered ? audioBuffer : null;
    note.bufferSource = this.createBufferSource(
      channel,
      note.noteNumber,
      voiceParams,
      audioBuffer as RenderedBuffer | AudioBuffer,
    );
    note.volumeNode = new GainNode(audioContext);

    const cacheMode = this.cacheMode;
    const isFullCached = isRendered &&
      (audioBuffer as RenderedBuffer).isFull === true;
    // Offline mix bakers (segment/chunk/audio simple path): leaner graph.
    // Detect via flag (preferred) or OfflineAudioContext (renderEntry etc.).
    const isOfflineBake = this.offlineRenderOnly ||
      this.audioContext instanceof OfflineAudioContext;
    // Full realtime graph when:
    // - cacheMode is "none", or
    // - the buffer is raw (not a RenderedBuffer) — e.g. ADS bake skipped by
    //   noteBake path assumes pitch+volume are
    //   already baked into PCM; applying it to a raw sample leaves notes at
    //   root-key pitch (broken intervals).
    const useRealtimeEnvelope = cacheMode === "none" || !isRendered;
    if (useRealtimeEnvelope) {
      // Offline: drive envelope on volumeNode itself (one fewer GainNode per
      // note). Realtime keeps a separate envelope gain so channel bus /
      // modulation can still tap volumeNode independently.
      if (isOfflineBake) {
        note.volumeEnvelopeNode = note.volumeNode;
      } else {
        note.volumeEnvelopeNode = new GainNode(audioContext);
      }
      // Skip Biquad when filter is fully open, Q is zero, and mod env is idle.
      const filterAudible = isFilterAudible(
        voiceParams.initialFilterFc,
        voiceParams.initialFilterQ,
        voiceParams.modEnvToFilterFc,
      );
      if (filterAudible) {
        const { resonanceDb, dcGain } = sf2FilterQ(voiceParams.initialFilterQ);
        note.filterDcGain = dcGain;
        // Lowpass Q AudioParam is resonance in dB (Chromium SetLowpassParams).
        note.filterEnvelopeNode = new BiquadFilterNode(audioContext, {
          type: "lowpass",
          Q: resonanceDb,
        });
      } else {
        // Keep the SF2 p.59 filter gain even when bypassing the filter
        // (see base-player): fully-open notes would otherwise lose
        // ~1.5 dB at Q=0 vs EMU/FluidSynth.
        note.filterDcGain = sf2FilterQ(voiceParams.initialFilterQ).dcGain;
        note.filterEnvelopeNode = null;
      }
      this.setVolumeEnvelope(channel, note, now);
      if (note.filterEnvelopeNode) this.setFilterEnvelope(channel, note, now);
      // Pitch env only when modEnv actually sweeps rate; otherwise a single
      // playbackRate value is enough (avoids cancel/ramp scheduling).
      if (voiceParams.modEnvToPitch !== 0) {
        this.setPitchEnvelope(note, now);
      } else {
        note.bufferSource.playbackRate.value = voiceParams.playbackRate;
      }
      // Keep setDetune (smoothed setTarget) for offline too -- static
      // .value assignment can sound slightly different at the attack.
      this.setDetune(channel, note, now);
      // LFO nodes only when the voice routes LFO somewhere and mod wheel > 0.
      const modLfoIsAudible = voiceParams.modLfoToPitch !== 0 ||
        voiceParams.modLfoToFilterFc !== 0 ||
        voiceParams.modLfoToVolume !== 0;
      if (modLfoIsAudible) {
        this.startModulation(channel, note, now);
      }
      const vibDepth = (voiceParams.vibLfoToPitch ?? 0) +
        state.modulationDepthMSB * channel.modulationDepthRange;
      if (vibDepth !== 0 || state.modulationDepthMSB > 0) {
        this.startVibrato(channel, note, now);
      }
      if (note.filterEnvelopeNode) {
        note.bufferSource.connect(note.filterEnvelopeNode);
        note.filterEnvelopeNode.connect(note.volumeEnvelopeNode);
      } else {
        note.bufferSource.connect(note.volumeEnvelopeNode);
      }
      if (!isOfflineBake) {
        note.volumeEnvelopeNode.connect(note.volumeNode);
      }
    } else if (isFullCached) { // "note" mode
      note.volumeEnvelopeNode = null;
      note.filterEnvelopeNode = null;
      note.bufferSource.connect(note.volumeNode);
    } else { // RenderedBuffer (noteBake / residual), pitch already baked
      // Lean graph: ADS/ADSR PCM already has pitched sample + volume curve.
      // Only reached when isRendered && !isFull. Raw-buffer ADS fallbacks
      // take useRealtimeEnvelope above so root-key pitch is never left bare.
      // No per-note filter / envelope GainNode. Detune is a single static
      // write (channel pitch wheel / coarse tune at onset). LFO nodes only
      // when the voice actually routes mod LFO and the wheel is up — avoids
      // OscillatorNode+GainNode*3 per sustained pad under polyphony.
      note.volumeEnvelopeNode = null;
      note.filterEnvelopeNode = null;
      const src = note.bufferSource;
      if (src) {
        if (this.audioContext instanceof OfflineAudioContext) {
          // Offline: keep setDetune (playbackRate fold; detune param unreliable).
          this.setDetune(channel, note, now);
        } else {
          // Realtime: static .value — no cancelAndHold/setTarget chain.
          src.detune.value = this.calcNoteDetune(channel, note);
        }
      }
      const modLfoIsAudible = voiceParams.modLfoToPitch !== 0 ||
        voiceParams.modLfoToFilterFc !== 0 ||
        voiceParams.modLfoToVolume !== 0;
      if (modLfoIsAudible) {
        this.startModulation(channel, note, now);
      }
      const vibDepth2 = (voiceParams.vibLfoToPitch ?? 0) +
        state.modulationDepthMSB * channel.modulationDepthRange;
      if (vibDepth2 !== 0 || state.modulationDepthMSB > 0) {
        this.startVibrato(channel, note, now);
      }
      note.bufferSource!.connect(note.volumeNode);
    }
    // Offline bake has no realtime deadline; skip the miss warning noise.
    if (!realtime && !isOfflineBake) {
      this.warnIfStartTimeMissed(
        `note (channel ${channel.channelNumber}, note ${note.noteNumber})`,
        startTime,
      );
    }
    if (!isRendered && voiceParams.sample.type === "compressed") {
      note.bufferSource.start(
        startTime,
        voiceParams.start / (audioBuffer as AudioBuffer).sampleRate,
      );
    } else {
      note.bufferSource.start(startTime);
    }
  }

  override soundOffNote(note: TNote, scheduleTime: number): Promise<void> {
    if (note.workletVoiceId != null) {
      note.ending = true;
      const engine = this.workletEngine;
      const voiceId = note.workletVoiceId;
      if (engine) engine.stop(voiceId);
      this.soundingNotes.delete(note);
      note.workletVoiceId = null;
      return Promise.resolve();
    }
    return super.soundOffNote(note, scheduleTime);
  }

  /**
   * After channel/residual stops, force-silence any worklet/WASM voices that
   * were started by an in-flight sample upload after stopChannelNotes ran
   * (upload completed with workletVoiceId allocated only after the stop
   * pass). Without this, hybrid/worklet voices can keep sounding past
   * song-end / stop.
   */
  override async stopNotes(scheduleTime: number): Promise<void[]> {
    const result = await super.stopNotes(scheduleTime);
    const engine = this.workletEngine;
    if (engine) {
      engine.allSoundOff();
      this.workletPendingGroups.clear();
    }
    return result;
  }

  // ---------------------------------------------------------------------------
  // Worklet mode (cacheMode === "worklet")
  // ---------------------------------------------------------------------------

  /**
   * Worklet polyphony counts MIDI note groups (one noteOn), not SF2 layers.
   * Multi-zone stacks share noteGroupId and count as 1 toward maxVoices —
   * same musical budget users expect from non-worklet modes.
   */
  protected override countSoundingVoices(): number {
    if (this.cacheMode !== "worklet") return super.countSoundingVoices();
    const seen = new Set<number>();
    let groups = 0;
    let layers = 0;
    for (const note of this.soundingNotes) {
      if (note.ending || note.isTiledGhost) continue;
      layers++;
      const g = note.noteGroupId;
      if (typeof g === "number") {
        if (seen.has(g)) continue;
        seen.add(g);
      }
      groups++;
    }
    groups += this.workletPendingGroups.size;
    if (groups > this.workletPeakGroups) this.workletPeakGroups = groups;
    if (layers > this.workletPeakLayers) this.workletPeakLayers = layers;
    return groups;
  }

  /**
   * Steal a whole note group (all SF2 layers of one noteOn) so layer stacks
   * do not leave orphan voices after polyphony pressure.
   */
  protected override stealOldestVoice(
    scheduleTime: number,
    pedalOnly = false,
  ): boolean {
    if (this.cacheMode !== "worklet") {
      return super.stealOldestVoice(scheduleTime, pedalOnly);
    }
    let target: TNote | null = null;
    for (const note of this.soundingNotes) {
      if (note.ending || note.isTiledGhost) continue;
      if (pedalOnly && !note.heldByPedal) continue;
      target = note;
      break;
    }
    if (!target) return false;
    const groupId = target.noteGroupId;
    const toStop: TNote[] = [];
    for (const note of this.soundingNotes) {
      if (note.ending || note.isTiledGhost) continue;
      if (typeof groupId === "number") {
        if (note.noteGroupId === groupId) toStop.push(note);
      } else if (note === target) {
        toStop.push(note);
      }
    }
    for (let i = 0; i < toStop.length; i++) {
      this.forceStopVoice(toStop[i], scheduleTime);
    }
    if (toStop.length > 0) this.workletMainSteal++;
    return toStop.length > 0;
  }

  /**
   * Main-thread maxVoices is authoritative (same policy as other cache modes).
   * Processor soft-cap stays off so multi-layer groups are not double-limited
   * by raw slot count; WORKLET_MAX_VOICES remains the safety ceiling.
   */
  protected syncWorkletVoiceLimit(engine: WorkletEngine): void {
    engine.setVoiceLimit(0);
  }

  /** Update peakGroups / peakLayers for worklet-perf (call on noteOn path). */
  protected sampleWorkletPolyPeaks(): void {
    if (this.cacheMode !== "worklet") return;
    const seen = new Set<number>();
    let groups = 0;
    let layers = 0;
    for (const note of this.soundingNotes) {
      if (note.ending || note.isTiledGhost) continue;
      layers++;
      const g = note.noteGroupId;
      if (typeof g === "number") {
        if (seen.has(g)) continue;
        seen.add(g);
      }
      groups++;
    }
    groups += this.workletPendingGroups.size;
    if (groups > this.workletPeakGroups) this.workletPeakGroups = groups;
    if (layers > this.workletPeakLayers) this.workletPeakLayers = layers;
  }

  /**
   * Effective main-thread maxVoices while in worklet mode.
   * <= 0 means unlimited (processor hard ceiling only).
   */
  protected resolveWorkletMainMaxVoices(): number {
    const lim = this.workletVoiceLimit;
    if (lim === "unlimited") return 0;
    if (lim === "match") {
      const m = this.maxVoices | 0;
      return m <= 0 ? 0 : m;
    }
    if (typeof lim === "number" && Number.isFinite(lim)) {
      const n = lim | 0;
      return n <= 0 ? 0 : n;
    }
    return 0;
  }

  /**
   * Effective main-thread maxPedalVoices while in worklet mode.
   * "match" uses Player.maxPedalVoices; otherwise unlimited on main
   * (pedal pile is only cut by the worklet hard ceiling / note ends).
   */
  protected resolveWorkletMainMaxPedalVoices(): number {
    const lim = this.workletVoiceLimit;
    if (lim === "match") {
      const m = this.maxPedalVoices | 0;
      return m <= 0 ? 0 : m;
    }
    // unlimited | number: do not apply a separate pedal cap on main unless
    // matching other modes. Numeric workletVoiceLimit already bounds total
    // sounding notes via enforceMaxVoices.
    return 0;
  }

  /**
   * Apply workletVoiceLimit on the main thread (same idea as other modes):
   * - unlimited: no main steal
   * - match | number: enforceMaxVoices with effective cap; steal whole groups
   * Processor soft-cap stays disabled; hard ceiling is WORKLET_MAX_VOICES.
   *
   * reserve is layer count from noteOnChannel — for group-based counting,
   * clamp to 1 so a multi-zone noteOn does not over-steal before it joins.
   */
  /**
   * segment/chunk leftovers play on WorkletEngine. Continuous-sustain SMFs
   * previously either (a) got chopped by maxPedalVoices=32, or (b) with a
   * full unlimited main-thread policy, piled hundreds of worklet voices
   * until the audio graph stalled. Policy:
   * - Always enforce maxVoices (or workletVoiceLimit numeric/match).
   * - Raise effective maxPedalVoices to maxVoices so pedal residuals can
   *   fill the polyphony budget without a separate tighter pedal knife.
   * Pedal steals use graceful release (see stealOldestVoice).
   */
  protected isWorkletHybridPath(): boolean {
    return isTiledCacheMode(this.cacheMode);
  }

  protected resolveHybridMainMaxVoices(): number {
    // Prefer explicit workletVoiceLimit when set to a number or "match".
    const lim = this.workletVoiceLimit;
    if (lim === "match") {
      const m = this.maxVoices | 0;
      return m <= 0 ? 64 : m;
    }
    if (typeof lim === "number" && Number.isFinite(lim)) {
      const n = lim | 0;
      return n <= 0 ? 64 : n;
    }
    // "unlimited": still cap hybrid on main to prevent worklet overload.
    // Processor hard ceiling is 1024; main uses maxVoices (default 64).
    const m = this.maxVoices | 0;
    return m <= 0 ? 64 : m;
  }

  protected resolveHybridMainMaxPedalVoices(): number {
    // Allow pedal residuals up to the same ceiling as total voices so
    // continuous sustain is not double-limited by maxPedalVoices=32.
    return this.resolveHybridMainMaxVoices();
  }

  protected override enforceMaxVoices(
    scheduleTime: number,
    reserve = 1,
  ): void {
    if (this.cacheMode === "worklet") {
      const effective = this.resolveWorkletMainMaxVoices();
      if (this.workletEngine) {
        this.syncWorkletVoiceLimit(this.workletEngine);
      }
      if (effective <= 0) return;
      const prev = this.maxVoices;
      this.maxVoices = effective;
      const groupReserve = Math.min(1, Math.max(0, reserve | 0));
      try {
        super.enforceMaxVoices(scheduleTime, groupReserve);
      } finally {
        this.maxVoices = prev;
      }
      return;
    }
    if (this.isWorkletHybridPath()) {
      const effective = this.resolveHybridMainMaxVoices();
      if (this.workletEngine) {
        this.syncWorkletVoiceLimit(this.workletEngine);
      }
      const prev = this.maxVoices;
      this.maxVoices = effective;
      const groupReserve = Math.min(1, Math.max(0, reserve | 0));
      try {
        super.enforceMaxVoices(scheduleTime, groupReserve);
      } finally {
        this.maxVoices = prev;
      }
      return;
    }
    super.enforceMaxVoices(scheduleTime, reserve);
  }

  protected override enforceMaxPedalVoices(scheduleTime: number): void {
    if (this.cacheMode === "worklet") {
      const effective = this.resolveWorkletMainMaxPedalVoices();
      if (effective <= 0) return;
      const prev = this.maxPedalVoices;
      this.maxPedalVoices = effective;
      try {
        super.enforceMaxPedalVoices(scheduleTime);
      } finally {
        this.maxPedalVoices = prev;
      }
      return;
    }
    if (this.isWorkletHybridPath()) {
      const effective = this.resolveHybridMainMaxPedalVoices();
      const prev = this.maxPedalVoices;
      this.maxPedalVoices = effective;
      try {
        super.enforceMaxPedalVoices(scheduleTime);
      } finally {
        this.maxPedalVoices = prev;
      }
      return;
    }
    super.enforceMaxPedalVoices(scheduleTime);
  }

  /**
   * segment/chunk hybrid: route classification leftovers (timeline notes
   * that were neither tiled nor note-baked) to the worklet synth.
   * Live MIDI (no timelineIndex) is handled in setNoteAudioNode (worklet).
   * Tiled ghosts and longNoteBakedSet notes stay on BufferSource paths.
   */
  shouldRouteNoteToWorkletHybrid(note: TNote): boolean {
    if (!isTiledCacheMode(this.cacheMode)) return false;
    if (note.isTiledGhost) return false;
    if (!isAudioWorkletUsable(this.audioContext)) return false;
    // Live notes are routed in setNoteAudioNode; hybrid is timeline-only.
    if (note.timelineIndex == null) return false;
    const i = note.timelineIndex;
    // noteBake (moderate long / exclusive choke) stays offline buffer.
    if (this.longNoteBakedSet.has(i)) return false;
    // Tiled notes should already be ghosts; belt-and-suspenders.
    if (this.tiledBakedSet.has(i)) return false;
    return true;
  }

  /** True when segment/chunk classification left any non-tile, non-noteBake notes. */
  hasWorkletHybridCandidates(): boolean {
    if (!isTiledCacheMode(this.cacheMode)) return false;
    const n = this.tiledVoiceParams.length;
    if (n === 0) return false;
    const tiled = this.tiledBakedSet;
    const long = this.longNoteBakedSet;
    for (let i = 0; i < n; i++) {
      if (!this.tiledVoiceParams[i]) continue;
      if (tiled.has(i) || long.has(i)) continue;
      return true;
    }
    // Exclusive drums may lack tiledVoiceParams but still need hybrid.
    // Safer to preload when any timeline note exists outside both sets.
    const total = this.noteOnDurations.length;
    for (let i = 0; i < total; i++) {
      if (tiled.has(i) || long.has(i)) continue;
      // Skip indices never used as note-ons (duration unset / 0 with no params).
      if (this.noteOnDurations[i] == null && !this.tiledVoiceParams[i]) {
        continue;
      }
      return true;
    }
    return false;
  }

  /**
   * Lazily create WorkletEngine and connect to masterVolume (dry) plus
   * post-stage effect inputs when available (GM2 reverb/chorus, Midy delay).
   */
  async ensureWorkletEngine(): Promise<WorkletEngine> {
    const effects = this.getWorkletEffectInputs();
    if (this.workletEngine) {
      // Effect graph may have been rebuilt (setReverbEffect etc.).
      this.workletEngine.setEffectInputs(effects);
      if (this.debug !== this.workletEngine.debug) {
        this.workletEngine.setDebug(this.debug);
      }
      this.syncWorkletVoiceLimit(this.workletEngine);
      return this.workletEngine;
    }
    const ctx = this.audioContext;
    if (!isAudioWorkletUsable(ctx)) {
      throw new Error("AudioWorklet is not supported in this environment");
    }
    const engine = new WorkletEngine(ctx);
    await engine.ensureStarted(this.masterVolume, effects);
    if (this.debug) engine.setDebug(true);
    this.syncWorkletVoiceLimit(engine);
    engine.log(
      `ensureWorkletEngine ok hardMax=${WORKLET_MAX_VOICES}` +
        ` workletVoiceLimit=${JSON.stringify(this.workletVoiceLimit)}` +
        ` mainMax=${this.resolveWorkletMainMaxVoices()}` +
        ` lookAhead=${this.lookAhead} cacheMode=${this.cacheMode}`,
    );
    this.workletEngine = engine;
    return engine;
  }

  /**
   * Resolve post-stage effect inputs via duck typing so Player stays free of
   * GM2/Midy imports. Subclasses that own reverbEffect / chorusEffect /
   * delayEffect are picked up automatically.
   */
  protected getWorkletEffectInputs(): {
    reverbInput?: AudioNode | null;
    chorusInput?: AudioNode | null;
    delayInput?: AudioNode | null;
  } {
    const self = this as unknown as {
      reverbEffect?: { input?: AudioNode };
      chorusEffect?: { input?: AudioNode };
      delayEffect?: { input?: AudioNode };
    };
    return {
      reverbInput: self.reverbEffect?.input ?? null,
      chorusInput: self.chorusEffect?.input ?? null,
      delayInput: self.delayEffect?.input ?? null,
    };
  }

  /**
   * Approximate per-note effect send levels for the post-mix worklet bus.
   * GM2 overrides use key-based controllers; base uses channel CC × SF2 amount.
   */
  protected calcWorkletEffectSends(
    channel: TChannel,
    note: TNote,
  ): { reverb: number; chorus: number; delay: number } {
    const vp = note.voiceParams;
    if (!vp) return { reverb: 0, chorus: 0, delay: 0 };
    const state = channel.state as {
      reverbSendLevel?: number;
      chorusSendLevel?: number;
      delaySendLevel?: number;
    };
    // Prefer subclass calc when present (MidyGM2 / Midy).
    const self = this as unknown as {
      calcReverbSendLevel?: (c: TChannel, n: TNote) => number;
      calcChorusSendLevel?: (c: TChannel, n: TNote) => number;
      calcDelaySendLevel?: (c: TChannel, n: TNote) => number;
    };
    const reverb = self.calcReverbSendLevel
      ? self.calcReverbSendLevel(channel, note)
      : (vp.reverbEffectsSend ?? 0) * (state.reverbSendLevel ?? 0);
    const chorus = self.calcChorusSendLevel
      ? self.calcChorusSendLevel(channel, note)
      : (vp.chorusEffectsSend ?? 0) * (state.chorusSendLevel ?? 0);
    const delay = self.calcDelaySendLevel
      ? self.calcDelaySendLevel(channel, note)
      : (state.delaySendLevel ?? 0);
    return {
      reverb: Math.max(0, Math.min(1, reverb)),
      chorus: Math.max(0, Math.min(1, chorus)),
      delay: Math.max(0, Math.min(1, delay)),
    };
  }

  /**
   * Worklet note path (Phase 2): upload sample PCM, pass filter / LFO /
   * modEnv / volume envelope, start a worklet voice. No Web Audio
   * per-note graph. Channel vol/expr/pan can be updated live via
   * setVoiceParams.
   */
  protected async setNoteAudioNodeWorklet(
    channel: TChannel,
    note: TNote,
    _realtime: boolean,
  ): Promise<void> {
    const voiceParams = note.voiceParams;
    if (!voiceParams) return;

    // Reserve this note group during async upload so parallel noteOns cannot
    // all pass enforceMaxVoices before any lands in soundingNotes.
    const gid = note.noteGroupId;
    const track = typeof gid === "number";
    if (track) this.workletPendingGroups.add(gid);
    try {
      await this.setNoteAudioNodeWorkletBody(channel, note);
    } finally {
      if (track) this.workletPendingGroups.delete(gid);
    }
  }

  protected async setNoteAudioNodeWorkletBody(
    channel: TChannel,
    note: TNote,
  ): Promise<void> {
    const voiceParams = note.voiceParams;
    if (!voiceParams) return;

    const engine = await this.ensureWorkletEngine();
    // LookAhead may set ending while we await sample load; releaseNote is
    // chained on note.ready and will noteOff after workletVoiceId is set.
    // Force-stop paths (stop/pause/seek) also set ending — those must not
    // start a new worklet voice after the await, or residual sound hangs
    // past song-end (especially WASM hybrid uploads).

    const audioBufferId = note.audioBufferId !== undefined
      ? note.audioBufferId
      : this.getVoiceId(channel, note.noteNumber, note.velocity);
    if (audioBufferId === undefined) return;

    const sampleId = audioBufferId;
    if (!engine.hasSample(sampleId)) {
      const tLoad = performance.now();
      await this.uploadWorkletSample(engine, sampleId, voiceParams);
      if (this.debug) {
        engine.log(
          `lateUpload sampleId=${sampleId}` +
            ` ${(performance.now() - tLoad).toFixed(1)}ms` +
            ` ok=${engine.hasSample(sampleId)}`,
        );
      }
      if (!engine.hasSample(sampleId)) {
        if (this.debug) {
          engine.log(
            `ABORT noteOn: sampleId=${sampleId} still missing after upload`,
          );
        }
        return;
      }
    }

    // Abort if stop/pause/seek or a hard steal (killed) won the race during
    // sample upload. lookAhead noteOff sets ending while still isPlaying
    // and is not killed — that path still needs noteOn + ready-chained
    // releaseNote.
    if (note.killed) {
      if (this.debug) {
        engine.log(
          `ABORT noteOn after kill race sampleId=${sampleId}`,
        );
      }
      return;
    }
    if (
      note.ending &&
      (this.isStopping || this.isPausing || this.isSeeking || !this.isPlaying)
    ) {
      if (this.debug) {
        engine.log(
          `ABORT noteOn after stop race sampleId=${sampleId}`,
        );
      }
      return;
    }

    // Preparation lag relative to scheduled start (same idea as warnIfStartTimeMissed).
    const now = this.audioContext.currentTime;
    if (this.debug && note.startTime < now - 0.01) {
      engine.log(
        `LATE noteOn sampleId=${sampleId}` +
          ` scheduled=${note.startTime.toFixed(3)}` +
          ` now=${now.toFixed(3)}` +
          ` lateBy=${(now - note.startTime).toFixed(3)}s`,
      );
    }

    const gainFromCC = sf2VolumeExprGain(
      channel.state.volumeMSB,
      channel.state.expressionMSB,
    ) / DEFAULT_SF2_VOLUME_EXPR_GAIN;
    const atten = cbToRatio(-voiceParams.initialAttenuation);
    const gain = Math.max(0, atten * gainFromCC);
    // Stash zone attenuation so updateChannelVolume can recompute gain.
    (note as TNote & { workletBaseAtten?: number }).workletBaseAtten = atten;
    (note as TNote & { workletZonePan?: number }).workletZonePan =
      voiceParams.pan;

    const zonePan = voiceParams.pan;
    const chPan = channel.state.panMSB;
    const pan = Math.max(-1, Math.min(1, zonePan * 2 + (chPan - 64 / 127) * 2));

    const detuneCents = channel.detune + (voiceParams.detune || 0);
    const playbackRate = voiceParams.playbackRate *
      Math.pow(2, detuneCents / 1200);

    const sustainLin = cbToRatio(-960 * voiceParams.sustainVolEnv);

    // Filter Q (linear) + DC gain compensation, same as TypedArray bake path.
    const { q: filterQ, dcGain: filterDcGain } = sf2FilterQ(
      voiceParams.initialFilterQ,
    );

    // Mod-env sustain: SF2 sustainModEnv is 0=full / 1=off → linear level.
    const modSustainLevel = Math.max(
      0,
      Math.min(1, 1 - (voiceParams.sustainModEnv ?? 0)),
    );

    const voiceId = engine.allocVoiceId();
    note.workletVoiceId = voiceId;
    // Flush param updates that arrived before the voice existed
    // (lookahead CC processed during async note setup). The
    // processor queues them by frame, so timing is preserved.
    if (note.workletPendingParams && note.workletPendingParams.length > 0) {
      for (const p of note.workletPendingParams) {
        engine.setVoiceParams(voiceId, p, p.when);
      }
      note.workletPendingParams = null;
    }
    this.soundingNotes.add(note);
    this.sampleWorkletPolyPeaks();

    const sends = this.calcWorkletEffectSends(channel, note);
    engine.noteOn(voiceId, {
      sampleId,
      when: note.startTime,
      playbackRate,
      gain,
      pan,
      delay: voiceParams.delayVolEnv,
      attack: Math.max(1e-4, voiceParams.attackVolEnv),
      hold: voiceParams.holdVolEnv,
      decay: Math.max(
        1e-4,
        voiceParams.decayVolEnv * Math.max(0, voiceParams.sustainVolEnv),
      ),
      sustain: Math.max(0, Math.min(1, sustainLin)),
      release: Math.max(1e-4, voiceParams.releaseVolEnv),
      // Filter
      filterFcCents: voiceParams.initialFilterFc,
      filterQ,
      filterDcGain,
      // Mod envelope
      delayModEnv: voiceParams.delayModEnv,
      attackModEnv: Math.max(1e-4, voiceParams.attackModEnv),
      holdModEnv: voiceParams.holdModEnv,
      decayModEnv: Math.max(
        1e-4,
        voiceParams.decayModEnv * (1 - modSustainLevel),
      ),
      sustainModEnv: modSustainLevel,
      releaseModEnv: Math.max(1e-4, voiceParams.releaseModEnv),
      modEnvToPitch: voiceParams.modEnvToPitch,
      modEnvToFilterFc: voiceParams.modEnvToFilterFc,
      // Mod LFO (freq is in absolute cents in SF2 → Hz)
      delayModLFO: voiceParams.delayModLFO,
      freqModLFO: this.centToHz(voiceParams.freqModLFO),
      modLfoToPitch: voiceParams.modLfoToPitch,
      modLfoToFilterFc: voiceParams.modLfoToFilterFc,
      modLfoToVolume: voiceParams.modLfoToVolume,
      // Vib LFO
      delayVibLFO: voiceParams.delayVibLFO,
      freqVibLFO: this.centToHz(voiceParams.freqVibLFO),
      vibLfoToPitch: voiceParams.vibLfoToPitch,
      revSend: sends.reverb,
      choSend: sends.chorus,
      delSend: sends.delay,
    });
  }

  protected releaseNoteWorklet(
    note: TNote,
    endTime: number,
  ): Promise<void> {
    const engine = this.workletEngine;
    const voiceId = note.workletVoiceId;
    if (!engine || voiceId == null) {
      this.soundingNotes.delete(note);
      note.workletVoiceId = null;
      return Promise.resolve();
    }
    const release = note.voiceParams?.releaseVolEnv ?? 0.05;
    engine.noteOff(voiceId, endTime, release);
    // Wait for scheduled end + release. Prefer voiceEnded from the processor;
    // only force-stop as a safety net after a generous timeout so dense
    // noteOff storms do not cut releases short via early stop().
    const now = this.audioContext.currentTime;
    const waitMs = Math.max(
      80,
      (Math.max(0, endTime - now) + release) * 1000 + 150,
    );
    return new Promise((resolve) => {
      setTimeout(() => {
        // Force-stop only if main still thinks this id is live.
        if (note.workletVoiceId === voiceId) {
          engine.stop(voiceId);
          note.workletVoiceId = null;
        }
        this.soundingNotes.delete(note);
        resolve();
      }, waitMs);
    });
  }

  override releaseNote(
    _channel: TChannel,
    note: TNote,
    endTime: number,
  ): Promise<void> | void {
    if (note.isTiledGhost) return;
    if (note.workletVoiceId != null) {
      return this.releaseNoteWorklet(note, endTime);
    }
    const now = this.audioContext.currentTime;
    const tRel = Math.max(0, endTime - note.startTime);
    const heldFromEnvelope = note.volumeEnvelopeNode
      ? this.volumeEnvelopeLevelAt(note, tRel)
      : 1;
    try {
      if (note.bufferSource && note.voiceParams?.sampleModes === 3) {
        note.bufferSource.loop = false;
      }
    } catch { /* ignore */ }

    if (note.renderedBuffer?.isFull) {
      const rb = note.renderedBuffer;
      const naturalEndTime = note.startTime + rb.buffer.duration;
      const noteOffTime = note.startTime + (rb.noteDuration ?? 0);
      const isEarlyCut = endTime < noteOffTime - 1e-4;
      if (isEarlyCut) {
        const volDuration = note.voiceParams?.releaseVolEnv ?? 0;
        const releaseVolEnvTime = endTime + Math.max(volDuration, 1e-4);
        try {
          if (note.volumeNode) {
            this.scheduleVolumeRelease(
              note.volumeNode.gain,
              endTime,
              volDuration,
              1,
            );
          }
        } catch { /* already closed */ }
        return this.waitSourceEnded(note, releaseVolEnvTime);
      }
      if (naturalEndTime <= now) {
        this.disconnectNote(note);
        return;
      }
      return this.waitSourceEnded(note, naturalEndTime);
    }

    const volDuration = note.voiceParams?.releaseVolEnv ?? 0;
    const releaseVolEnvTime = endTime + Math.max(volDuration, 1e-4);

    if (note.volumeEnvelopeNode) {
      try {
        note.filterEnvelopeNode?.frequency
          .cancelScheduledValues(endTime)
          .exponentialRampToValueAtTime(
            note.adjustedBaseFreq,
            endTime + Math.max(note.voiceParams?.releaseModEnv ?? 0, 1e-4),
          );
        this.scheduleVolumeRelease(
          note.volumeEnvelopeNode.gain,
          endTime,
          volDuration,
          heldFromEnvelope,
        );
      } catch { /* already closed */ }
    } else {
      const isAdsr = note.renderedBuffer?.releaseDuration != null &&
        !note.renderedBuffer.isFull;
      if (isAdsr) {
        const rb = note.renderedBuffer!;
        const naturalEndTime = note.startTime + rb.buffer.duration;
        const noteOffTime = note.startTime + (rb.noteDuration ?? 0);
        // 50ms tolerance: baked noteDuration can drift slightly vs MIDI off due
        // to loop-alignment rounding; avoid double-release (gain + baked tail)
        // on near-on-time cuts.
        const isEarlyCut = endTime < noteOffTime - 1e-4;
        if (isEarlyCut) {
          try {
            if (note.volumeNode) {
              this.scheduleVolumeRelease(
                note.volumeNode.gain,
                endTime,
                volDuration,
                1,
              );
            }
          } catch { /* already closed */ }
          return this.waitSourceEnded(note, releaseVolEnvTime);
        }
        if (naturalEndTime <= now) {
          this.disconnectNote(note);
          return;
        }
        return this.waitSourceEnded(note, naturalEndTime);
      }
      try {
        if (note.volumeNode) {
          this.scheduleVolumeRelease(
            note.volumeNode.gain,
            endTime,
            volDuration,
            1,
          );
        }
      } catch { /* already closed */ }
    }

    return this.waitSourceEnded(note, releaseVolEnvTime);
  }
}

// Re-export core types/classes so consumers can import from either module.
export {
  BasePlayer,
  cbToRatio,
  Channel,
  type ControlChangeHandler,
  ControllerState,
  DEFAULT_EXPRESSION_MSB,
  DEFAULT_SF2_VOLUME_EXPR_GAIN,
  DEFAULT_VOLUME_MSB,
  envelopeCurve,
  f64ToBigInt,
  filterEnvelopeKeySet,
  FULLY_OPEN_FILTER_CENTS,
  getVoiceParams,
  getVoiceParamsForController,
  isFilterAudible,
  type MessageHandler,
  Note,
  pitchEnvelopeKeySet,
  RenderedBuffer,
  sf2FilterQ,
  sf2VolumeAttenCb,
  sf2VolumeExprGain,
  type TimelineEvent,
  type VoiceParams,
  volumeEnvelopeKeySet,
} from "./base-player.ts";
