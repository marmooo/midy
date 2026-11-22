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
 * - Entries with gainCurve are excluded (unstable / large key).
 * - Key uses relative offsets from the earliest onset in the tile so the
 *   same pattern starting at different absolute positions inside a tile
 *   still collides (dest length is part of the key).
 *
 * Memory
 * ------
 * Default maxSize=384. Eviction is simple FIFO (Map insertion order).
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
  /** If present, tile is not cacheable. */
  gainCurve?: Float32Array;
};

export class TileMixCache {
  private readonly map = new Map<string, AudioBuffer>();
  /** Insertion-order keys for FIFO eviction. */
  private readonly order: string[] = [];
  maxSize: number;

  hits = 0;
  misses = 0;
  peakSize = 0;
  /** Tiles skipped because of gainCurve / missing noteKey. */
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
   * Build a stable key for a pure-simple tile.
   * Returns null when the tile should not be cached.
   */
  makeKey(
    entries: TileMixEntryInput[],
    destSamples: number,
    sampleRate: number,
  ): string | null {
    if (entries.length === 0 || destSamples <= 0 || sampleRate <= 0) {
      return null;
    }
    // Find min offset for relative normalization.
    let minOff = Infinity;
    for (let i = 0; i < entries.length; i++) {
      const e = entries[i];
      if (!e.noteKey || e.gainCurve) {
        this.skipped++;
        return null;
      }
      if (e.offset < minOff) minOff = e.offset;
    }
    if (!Number.isFinite(minOff)) minOff = 0;

    const parts: string[] = new Array(entries.length);
    for (let i = 0; i < entries.length; i++) {
      const e = entries[i];
      const relSamp = Math.round((e.offset - minOff) * sampleRate);
      // Quantize gain to 0.001 to absorb tiny float drift.
      const gL = Math.round(e.gainL * 1000);
      const gR = Math.round(e.gainR * 1000);
      parts[i] = `${e.noteKey}@${relSamp}:${gL},${gR}`;
    }
    // Sort so order of push does not matter.
    parts.sort();
    // Include dest length + relative shift so shifted patterns that would
    // produce different silence padding do not falsely hit.
    const shiftSamp = Math.round(minOff * sampleRate);
    return `${destSamples}|${shiftSamp}|${parts.join(";")}`;
  }

  get(key: string): AudioBuffer | undefined {
    const buf = this.map.get(key);
    if (buf) {
      this.hits++;
      return buf;
    }
    this.misses++;
    return undefined;
  }

  set(key: string, buf: AudioBuffer): void {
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
