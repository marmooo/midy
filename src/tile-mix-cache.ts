/**
 * TileMixCache — multi-note (tile) mix result cache for chunk pureTA path.
 *
 * Goal
 * ----
 * Dense MIDI often re-mixes nearly identical sets of simple notes into
 * successive tiles. Note-level simpleNoteBufferCache is already hot (~94%),
 * but the *mix* of those notes is redone every time → residual/await spikes
 * and deferred pile-up.
 *
 * This cache stores the *final mixed tile AudioBuffer* keyed by the ordered
 * composition of the notes (simple-note cache key + relative sample offset
 * + quantized gains). A hit skips mixEntriesToBuffer entirely.
 *
 * Scope
 * -----
 * - Only pureTA tiles (complexCount === 0, all simpleHits).
 * - Entries with a gainCurve are keyable when the caller supplies
 *   gainCurveKey (fingerprint of the CC7/CC11 trajectory + onset vol/expr
 *   + curve length). The curve is a deterministic function of those
 *   inputs, so two tiles with the same fingerprint mix identically.
 * - Keys are shift-relative: the same note pattern starting at a different
 *   offset inside a tile still collides (the stored buffer is the mix
 *   relative to the earliest onset, and the caller places it at the tile's
 *   own shift). This is what makes loop songs reuse tiles even when the
 *   loop period is not a multiple of tileDuration.
 *
 * Memory
 * ------
 * Default maxSize=384. Eviction is simple FIFO (Map insertion order).
 * Stored buffers are relative mixes (leading silence before the earliest
 * onset is not stored), so entries are usually shorter than a full tile.
 * Caller must clear() on stop / load / mode change (same sites as
 * simpleNoteBufferCache).
 */

export type TileMixEntryInput = {
  /** makeSimpleNoteKey result (preferred). Empty string → skip caching. */
  noteKey: string;
  /** Onset relative to tile start (seconds). */
  offset: number;
  gainL: number;
  gainR: number;
  /**
   * Fingerprint of a per-sample gain curve (CC7/CC11 trajectory + onset
   * vol/expr + curve length), required when the entry has a gainCurve.
   * Without it the tile is not cacheable.
   */
  gainCurveKey?: string;
  /** True when the entry's mix uses a per-sample gain curve. */
  gainCurve?: boolean;
  /** Per-note effect send levels (wet mixes are cached with the dry). */
  sendRev?: number;
  sendCho?: number;
  sendDel?: number;
};

/** Dry mix plus per-note send-weighted wet mixes for one tile. */
export type TileMixBuffers = {
  dry: AudioBuffer;
  rev?: AudioBuffer;
  cho?: AudioBuffer;
  del?: AudioBuffer;
};

/** Result of makeKey: the cache key plus where the relative mix sits. */
export type TileMixKeyResult = {
  key: string;
  /** Earliest onset in the tile, in samples from the tile start. */
  shiftSamples: number;
  /** Length of the stored relative mix, in samples. */
  relSamples: number;
};

export class TileMixCache {
  private readonly map = new Map<string, TileMixBuffers>();
  /** Insertion-order keys for FIFO eviction. */
  private readonly order: string[] = [];
  maxSize: number;

  hits = 0;
  misses = 0;
  peakSize = 0;
  /** Tiles skipped because of a missing noteKey / gainCurveKey. */
  skipped = 0;

  constructor(maxSize = 384) {
    this.maxSize = Math.max(0, maxSize | 0);
  }

  clear(): void {
    this.map.clear();
    this.order.length = 0;
  }

  get size(): number {
    return this.map.size;
  }

  /**
   * Build a stable, shift-relative key for a pure-simple tile.
   * Returns null when the tile should not be cached.
   * The stored buffer for this key is the mix relative to the earliest
   * onset (length relSamples); the caller places it at shiftSamples.
   */
  makeKey(
    entries: TileMixEntryInput[],
    destSamples: number,
    sampleRate: number,
  ): TileMixKeyResult | null {
    if (entries.length === 0 || destSamples <= 0 || sampleRate <= 0) {
      return null;
    }
    // Find min offset for relative normalization.
    let minOff = Infinity;
    for (let i = 0; i < entries.length; i++) {
      const e = entries[i];
      if (!e.noteKey || (e.gainCurve && !e.gainCurveKey)) {
        this.skipped++;
        return null;
      }
      if (e.offset < minOff) minOff = e.offset;
    }
    if (!Number.isFinite(minOff)) minOff = 0;

    const shiftSamples = Math.round(minOff * sampleRate);
    const relSamples = destSamples - shiftSamples;
    if (relSamples <= 0) return null;

    const parts: string[] = new Array(entries.length);
    for (let i = 0; i < entries.length; i++) {
      const e = entries[i];
      const relSamp = Math.round((e.offset - minOff) * sampleRate);
      // Quantize gain to 0.001 to absorb tiny float drift.
      const gL = Math.round(e.gainL * 1000);
      const gR = Math.round(e.gainR * 1000);
      const curve = e.gainCurveKey ? `~${e.gainCurveKey}` : "";
      const sRev = Math.round((e.sendRev ?? 0) * 1000);
      const sCho = Math.round((e.sendCho ?? 0) * 1000);
      const sDel = Math.round((e.sendDel ?? 0) * 1000);
      parts[i] =
        `${e.noteKey}@${relSamp}:${gL},${gR}${curve}:${sRev},${sCho},${sDel}`;
    }
    // Sort so order of push does not matter.
    parts.sort();
    // relSamples is the length of the stored relative mix. shiftSamples is
    // deliberately NOT in the key: the same pattern at a different offset
    // inside the tile produces the same relative mix.
    return {
      key: `${relSamples}|${parts.join(";")}`,
      shiftSamples,
      relSamples,
    };
  }

  get(key: string): TileMixBuffers | undefined {
    const buf = this.map.get(key);
    if (buf) {
      this.hits++;
      return buf;
    }
    this.misses++;
    return undefined;
  }

  set(key: string, buf: TileMixBuffers): void {
    if (this.maxSize <= 0) return;
    if (this.map.has(key)) {
      // Refresh: already present; do not change order aggressively.
      this.map.set(key, buf);
      return;
    }
    while (this.map.size >= this.maxSize && this.order.length > 0) {
      const oldest = this.order.shift()!;
      this.map.delete(oldest);
    }
    this.map.set(key, buf);
    this.order.push(key);
    if (this.map.size > this.peakSize) this.peakSize = this.map.size;
  }

  /** hit rate as percent string, or "n/a". */
  rateString(): string {
    const t = this.hits + this.misses;
    return t > 0 ? ((100 * this.hits) / t).toFixed(1) : "n/a";
  }
}
