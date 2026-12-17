// AudioWorkletProcessor for midy "worklet" cacheMode (Phase 2).
//
// Self-contained source string is used via Blob URL so the library does not
// require a separate worklet file at a known path. Keep protocol field names
// in sync with worklet-protocol.ts.
//
// Phase 2 adds:
//   1. Lowpass filter (initialFilterFc / Q + modEnv / modLFO)
//   2. Mod LFO + Vib LFO → pitch / filter / volume
//   3. Modulation envelope → pitch / filter
//   4. Dynamic per-voice gain / pan / playbackRate (channel vol/expr/pan)

export const MIDY_WORKLET_NAME = "midy-synth-processor";
/** Hard ceiling; keep in sync with worklet-protocol.ts. */
export const WORKLET_MAX_VOICES = 1024;

/**
 * Source text registered with audioWorklet.addModule(blobURL).
 * Must not import external modules (worklet scope is isolated).
 */
export const WORKLET_PROCESSOR_SOURCE = `
const MAX_VOICES = ${WORKLET_MAX_VOICES};
const NAME = ${JSON.stringify(MIDY_WORKLET_NAME)};
const TWO_PI = Math.PI * 2;

// SF2 LFO waveform: triangle (phase in radians, starts at 0 rising).
function triWavePhase(phaseRad) {
  const p = phaseRad / TWO_PI;
  const f = p - Math.floor(p);
  return f < 0.25 ? 4 * f : f < 0.75 ? 2 - 4 * f : 4 * f - 4;
}
const FULLY_OPEN_CENTS = 13500;
// Update LFO / pitch scale / filter Fc every N samples (block-rate).
// At 48kHz, N=8 ≈ 0.17ms — inaudible for LFO while cutting sin/pow cost ~8×.
// Block-rate for LFO / pitch / filter Fc. 16 ≈ 0.33ms @ 48kHz (still smooth).
// Simple-path volume envelope uses a dedicated SUSTAIN fast path (majority of
// polyphony time) and sample-accurate processing only for transient stages.
const MOD_BLOCK = 32;
const LN2_OVER_1200 = Math.LN2 / 1200;
// Inaudible thresholds for simplePath (path selection only; actual depths kept).
// Pitch < ~2 cents and vol LFO < ~0.1 dB are effectively silent.
const PITCH_EPS_CENTS = 2;
const VOL_LFO_EPS_CB = 1;

class SampleEntry {
  constructor(pcmL, pcmR, sampleRate, loopStart, loopEnd, loop, loopExit) {
    this.pcmL = pcmL;
    this.pcmR = pcmR;
    this.sampleRate = sampleRate;
    this.loopStart = loopStart;
    this.loopEnd = loopEnd;
    this.loop = loop;
    // SF2 sampleModes=3: loop until note-off, then leave the loop and
    // play the tail once to the sample end.
    this.loopExit = !!loopExit;
    this.length = pcmL.length;
  }
}

// Envelope stages (shared by vol + mod)
const ENV_IDLE = 0;
const ENV_DELAY = 1;
const ENV_ATTACK = 2;
const ENV_HOLD = 3;
const ENV_DECAY = 4;
const ENV_SUSTAIN = 5;
const ENV_RELEASE = 6;
const ENV_DONE = 7;

// ---- LUTs (built once at module load; no per-voice alloc) ----
// Absolute cents → Hz for filter Fc (SF2 range ~0..13500, pad to 14000).
const CENT_HZ_MAX = 14000;
const centToHzLut = new Float32Array(CENT_HZ_MAX + 1);
for (let i = 0; i <= CENT_HZ_MAX; i++) {
  centToHzLut[i] = 8.176 * Math.pow(2, i / 1200);
}
function centToHz(cents) {
  if (!(cents > 0)) return centToHzLut[0];
  if (cents >= CENT_HZ_MAX) return centToHzLut[CENT_HZ_MAX];
  const i = cents | 0;
  const f = cents - i;
  const a = centToHzLut[i];
  return a + (centToHzLut[i + 1] - a) * f;
}

// Pitch-mod ratio: 2^(cents/1200). Covers extreme SF2 depths with margin.
const PITCH_RATIO_MIN = -4800;
const PITCH_RATIO_MAX = 4800;
const pitchRatioLut = new Float32Array(PITCH_RATIO_MAX - PITCH_RATIO_MIN + 1);
for (let c = PITCH_RATIO_MIN; c <= PITCH_RATIO_MAX; c++) {
  pitchRatioLut[c - PITCH_RATIO_MIN] = Math.pow(2, c / 1200);
}
function pitchRatioFromCents(cents) {
  if (cents <= PITCH_RATIO_MIN) return pitchRatioLut[0];
  if (cents >= PITCH_RATIO_MAX) {
    return pitchRatioLut[PITCH_RATIO_MAX - PITCH_RATIO_MIN];
  }
  const x = cents - PITCH_RATIO_MIN;
  const i = x | 0;
  const f = x - i;
  const a = pitchRatioLut[i];
  return a + (pitchRatioLut[i + 1] - a) * f;
}

// Volume LFO: linear gain from centibels. SF2 modLfoToVolume is typically small.
const CB_LIN_MIN = -200;
const CB_LIN_MAX = 200;
const cbToLinLut = new Float32Array(CB_LIN_MAX - CB_LIN_MIN + 1);
const CB_TO_LN = Math.LN10 / 200;
for (let cb = CB_LIN_MIN; cb <= CB_LIN_MAX; cb++) {
  cbToLinLut[cb - CB_LIN_MIN] = Math.exp(cb * CB_TO_LN);
}
function cbToLin(cb) {
  if (cb <= CB_LIN_MIN) return cbToLinLut[0];
  if (cb >= CB_LIN_MAX) return cbToLinLut[CB_LIN_MAX - CB_LIN_MIN];
  const x = cb - CB_LIN_MIN;
  const i = x | 0;
  const f = x - i;
  const a = cbToLinLut[i];
  return a + (cbToLinLut[i + 1] - a) * f;
}

function clampFc(hz, nyquist) {
  if (hz < 20) return 20;
  const max = nyquist * 0.99;
  return hz > max ? max : hz;
}

// RBJ lowpass coefficients written into voice fields (no array alloc).
function lowpassCoeffsInto(v, freq, q, sr) {
  const w0 = TWO_PI * freq / sr;
  const cosw = Math.cos(w0);
  const sinw = Math.sin(w0);
  const alpha = sinw / (2 * Math.max(0.001, q));
  const b0 = (1 - cosw) * 0.5;
  const b1 = 1 - cosw;
  const a0 = 1 + alpha;
  const invA0 = 1 / a0;
  v.b0 = b0 * invA0;
  v.b1 = b1 * invA0;
  v.b2 = b0 * invA0;
  v.a1 = (-2 * cosw) * invA0;
  v.a2 = (1 - alpha) * invA0;
}

class Voice {
  constructor() {
    this.reset();
  }

  reset() {
    this.active = false;
    this.voiceId = -1;
    this.sample = null;
    this.phase = 0;
    this.playbackRate = 1;
    this.gain = 1;
    this.panL = 0.7071;
    this.panR = 0.7071;
    // Per-voice effect send levels (0..1) for the send buses.
    this.revSend = 0;
    this.choSend = 0;
    this.delSend = 0;
    // Scheduled setVoiceParams entries ({frame, gain, pan, ...}),
    // applied in process() when their frame arrives. Offline renders
    // deliver every message before rendering starts, so immediate
    // application would either drop updates for not-yet-active
    // voices or apply them from frame 0.
    this.pendingParams = null;

    // Volume envelope
    this.envStage = ENV_IDLE;
    this.envLevel = 0;
    this.envTime = 0;
    this.delay = 0;
    this.attack = 0.001;
    this.hold = 0;
    this.decay = 0.01;
    this.sustain = 1;
    this.release = 0.05;
    this.releasing = false;

    // Mod envelope
    this.modStage = ENV_IDLE;
    this.modLevel = 0;
    this.modTime = 0;
    this.delayModEnv = 0;
    this.attackModEnv = 0.001;
    this.holdModEnv = 0;
    this.decayModEnv = 0.01;
    this.sustainModEnv = 0;
    this.releaseModEnv = 0.05;
    this.modEnvToPitch = 0;
    this.modEnvToFilterFc = 0;

    // Filter
    this.filterFcCents = FULLY_OPEN_CENTS;
    this.filterQ = 0.7071;
    this.filterDcGain = 1;
    this.filterEnabled = false;
    this.z1L = 0; this.z2L = 0;
    this.z1R = 0; this.z2R = 0;
    this.b0 = 1; this.b1 = 0; this.b2 = 0;
    this.a1 = 0; this.a2 = 0;
    this.lastFc = -1;

    // Mod LFO
    this.modLfoPhase = 0;
    this.modLfoDelay = 0;
    this.modLfoFreq = 5;
    this.modLfoToPitch = 0;
    this.modLfoToFilterFc = 0;
    this.modLfoToVolume = 0; // cB
    this.modLfoAge = 0;

    // Vib LFO
    this.vibLfoPhase = 0;
    this.vibLfoDelay = 0;
    this.vibLfoFreq = 5;
    this.vibLfoToPitch = 0;
    this.vibLfoAge = 0;

    this.startFrame = 0;
    this.startWhen = 0;
    this.releaseFrame = -1; // absolute frame to enter release; -1 = none
    this._relStart = undefined;
    this._modRelStart = undefined;

    // Hot-path caches (avoid alloc / recompute)
    this.rateScale = 1;
    this.volLfo = 1;
    this.outL = 0;
    this.outR = 0;
    this.needsPitchMod = false;
    this.needsVolLfo = false;
    this.needsModEnv = false;
    this.simplePath = false;
    // NOTE: do NOT clear this.slot — permanent index in processor.voices[].
    // activeIndex is managed by activate/deactivate, not reset().
  }
}

class MidySynthProcessor extends AudioWorkletProcessor {
  constructor() {
    super();
    this.samples = new Map();
    this.voices = new Array(MAX_VOICES);
    this.activeSlots = [];
    this.freeSlots = new Array(MAX_VOICES);
    for (let i = 0; i < MAX_VOICES; i++) {
      const v = new Voice();
      v.slot = i;
      v.activeIndex = -1;
      this.voices[i] = v;
      this.freeSlots[i] = i;
    }
    this.masterGain = 1;
    // Soft polyphony cap from main (0 = unlimited → hard MAX_VOICES only).
    // Caps activeSlots.length (peakActive); steal prefers future/releasing.
    this.voiceLimit = 0;
    this.voiceById = new Map();
    this.debug = false;
    this.statNoteOn = 0;
    this.statNoteOff = 0;
    this.statStop = 0;
    this.statSteal = 0;
    this.statMissing = 0;
    this.statLoad = 0;
    this.statEnded = 0;
    this.statQuantums = 0;
    this.statActiveSum = 0;
    this.peakActive = 0;
    this.statProcessMs = 0;
    this.statProcessMaxMs = 0;
    this.statProcessCount = 0;
    this.statProcessOverruns = 0;
    this.statSimpleVQ = 0;
    this.statComplexVQ = 0;
    // Spike diagnostics for the slowest process() quantum.
    this.statProcessMaxActive = 0;
    this.statProcessMaxMsgs = 0;
    this.statProcessOverrunMaxMs = 0;
    this.statMsgsQueued = 0;
    // Coarse histogram for process cost (ms buckets): <1,1-2,2-3,3-5,5-10,>=10
    this.statProcHist = new Uint32Array(6);
    // AudioWorkletGlobalScope often lacks Performance API (Chrome/Firefox/Safari
    // as of 2026; spec still landing). Fall back to Date.now() for coarse timing.
    // See: https://github.com/WebAudio/web-audio-api/issues/2413
    this._nowMs = null;
    this.timerSource = "none";
    if (typeof performance !== "undefined" && typeof performance.now === "function") {
      try {
        const t0 = performance.now();
        if (typeof t0 === "number" && t0 === t0) {
          this._nowMs = function () { return performance.now(); };
          this.timerSource = "perf";
        }
      } catch (_) { /* ignore */ }
    }
    if (!this._nowMs && typeof Date !== "undefined" && typeof Date.now === "function") {
      this._nowMs = function () { return Date.now(); };
      this.timerSource = "date";
    }
    this.hasPerf = this.timerSource === "perf";
    this.port.onmessage = (e) => this.onMessage(e.data);
    // Probe timer once so main can see source immediately.
    let probeMs = -1;
    if (this._nowMs) {
      try { probeMs = this._nowMs(); } catch (_) { probeMs = -1; }
    }
    this.port.postMessage({
      type: "ready",
      hasPerf: this.hasPerf ? 1 : 0,
      timerSource: this.timerSource,
      probeMs: probeMs,
    });
  }

  activateVoice(v) {
    if (v.activeIndex >= 0) return;
    v.activeIndex = this.activeSlots.length;
    this.activeSlots.push(v.slot);
    if (this.activeSlots.length > this.peakActive) {
      this.peakActive = this.activeSlots.length;
    }
  }

  deactivateVoice(v) {
    const i = v.activeIndex;
    if (i < 0) return;
    const slots = this.activeSlots;
    const last = slots.length - 1;
    const lastSlot = slots[last];
    slots[i] = lastSlot;
    this.voices[lastSlot].activeIndex = i;
    slots.pop();
    v.activeIndex = -1;
  }

  dbg(message) {
    if (!this.debug) return;
    if (message.indexOf("loadSample ") === 0) return;
    try {
      this.port.postMessage({ type: "debug", message: message });
    } catch (_) { /* ignore */ }
  }

  /** Snapshot for main (no console). Called on requestStats / setDebug. */
  postStats() {
    try {
      const quantums = this.statQuantums || 1;
      const processCount = this.statProcessCount || 0;
      const avgProcMs = processCount > 0
        ? this.statProcessMs / processCount
        : 0;
      // Quantum wall budget ≈ 128 / sampleRate * 1000 ms (typical render quantum).
      const quantumMs = (typeof sampleRate === "number" && sampleRate > 0)
        ? (128 / sampleRate) * 1000
        : 2.6667;
      const cpuPct = processCount > 0 && quantumMs > 0
        ? (avgProcMs / quantumMs) * 100
        : 0;
      let detail = "";
      for (let i = 0; i < this.activeSlots.length && i < 24; i++) {
        const v = this.voices[this.activeSlots[i]];
        detail += v.voiceId + ":s" + v.envStage + ":e" + v.envLevel.toFixed(2) + ":r" + (v.releasing ? 1 : 0) + ":f" + Math.round((v.releaseFrame - currentFrame) / sampleRate * 1000) + " ";
      }
      this.port.postMessage({
        type: "stats",
        detail,
        active: this.activeSlots.length,
        peakActive: this.peakActive,
        samples: this.samples.size,
        noteOn: this.statNoteOn,
        noteOff: this.statNoteOff,
        stop: this.statStop,
        steal: this.statSteal,
        missingSample: this.statMissing,
        loadSample: this.statLoad,
        ended: this.statEnded,
        quantums: this.statQuantums,
        activeSum: this.statActiveSum,
        processMs: this.statProcessMs,
        processMaxMs: this.statProcessMaxMs,
        processCount: this.statProcessCount,
        processAvgMs: avgProcMs,
        processOverruns: this.statProcessOverruns,
        quantumMs: quantumMs,
        cpuPct: cpuPct,
        simpleVQ: this.statSimpleVQ,
        complexVQ: this.statComplexVQ,
        hasPerf: this.hasPerf ? 1 : 0,
        timerSource: this.timerSource,
        processMaxActive: this.statProcessMaxActive,
        processMaxMsgs: this.statProcessMaxMsgs,
        processOverrunMaxMs: this.statProcessOverrunMaxMs,
        procHist0: this.statProcHist[0],
        procHist1: this.statProcHist[1],
        procHist2: this.statProcHist[2],
        procHist3: this.statProcHist[3],
        procHist4: this.statProcHist[4],
        procHist5: this.statProcHist[5],
      });
    } catch (_) { /* ignore */ }
  }

  onMessage(msg) {
    if (!msg || typeof msg.type !== "string") return;
    this.statMsgsQueued++;
    switch (msg.type) {
      case "loadSample": {
        const pcmL = msg.pcmL;
        const len = pcmL ? pcmL.length : 0;
        this.samples.set(msg.sampleId, new SampleEntry(
          pcmL,
          msg.pcmR || null,
          msg.sampleRate,
          msg.loopStart | 0,
          msg.loopEnd | 0,
          !!msg.loop,
          !!msg.loopExit,
        ));
        this.statLoad++;
        this.dbg(
          "loadSample id=" + msg.sampleId + " len=" + len +
            " sr=" + msg.sampleRate + " totalSamples=" + this.samples.size,
        );
        break;
      }
      case "noteOn":
        this.handleNoteOn(msg);
        break;
      case "noteOff":
        this.statNoteOff++;
        this.handleNoteOff(msg);
        break;
      case "stop":
        this.statStop++;
        this.stopVoice(msg.voiceId);
        break;
      case "allSoundOff":
        for (let i = 0; i < this.activeSlots.length; i++) {
          this.voices[this.activeSlots[i]].reset();
          this.voices[this.activeSlots[i]].activeIndex = -1;
        }
        this.activeSlots.length = 0;
        this.freeSlots.length = 0;
        for (let i = 0; i < MAX_VOICES; i++) this.freeSlots.push(i);
        this.voiceById.clear();
        this.dbg("allSoundOff");
        break;
      case "setMasterGain":
        this.masterGain = Math.max(0, Math.min(2, +msg.value || 0));
        break;
      case "setVoiceLimit": {
        // 0 or invalid → unlimited (processor hard ceiling only).
        const n = msg.value | 0;
        this.voiceLimit = n > 0 ? Math.min(n, MAX_VOICES) : 0;
        this.dbg("setVoiceLimit " + this.voiceLimit);
        break;
      }
      case "setVoiceParams":
        this.handleSetVoiceParams(msg);
        break;
      case "setDebug":
        this.debug = !!msg.enabled;
        this.dbg("setDebug " + this.debug);
        break;
      case "requestStats":
        this.postStats();
        break;
    }
  }

  // Convert a main-side time to a processor frame for voice v.
  // Times are song-relative; anchor at the voice's startWhen.
  paramFrame(v, when) {
    if (when == null) return currentFrame;
    const base = v.startWhen != null ? v.startWhen : 0;
    return v.startFrame + Math.round((+when - base) * sampleRate);
  }

  handleSetVoiceParams(msg) {
    const v = this.voiceById.get(msg.voiceId | 0);
    if (!v) {
      // Params can arrive before the noteOn message is processed
      // (main-side CC processed during lookahead). Keep them by
      // voiceId; handleNoteOn adopts the queue.
      if (!this.pendingByVoiceId) this.pendingByVoiceId = new Map();
      const id = msg.voiceId | 0;
      let q = this.pendingByVoiceId.get(id);
      if (!q) {
        q = [];
        this.pendingByVoiceId.set(id, q);
      }
      const frame = currentFrame;
      let i = q.length;
      while (i > 0 && (q[i - 1].when ?? 0) > (msg.when ?? 0)) i--;
      q.splice(i, 0, {
        frame: frame,
        when: msg.when,
        gain: msg.gain,
        pan: msg.pan,
        playbackRate: msg.playbackRate,
        revSend: msg.revSend,
        choSend: msg.choSend,
        delSend: msg.delSend,
        vibLfoToPitch: msg.vibLfoToPitch,
      });
      if (q.length > 512) q.splice(0, q.length - 512);
      this.dbg("setVoiceParams queued-pre id=" + id + " frame=" + frame);
      return;
    }
    if (msg.when != null) {
      const frame = this.paramFrame(v, msg.when);
      if (frame > currentFrame) {
        if (!v.pendingParams) v.pendingParams = [];
        const q = v.pendingParams;
        // A CC can reach here twice (handler + applyVoiceParams path);
        // an identical frame+fields entry is a no-op, keep one.
        for (let j = 0; j < q.length; j++) {
          const e = q[j];
          if (
            e.frame === frame && e.gain === msg.gain &&
            e.pan === msg.pan && e.playbackRate === msg.playbackRate &&
            e.revSend === msg.revSend && e.choSend === msg.choSend &&
            e.delSend === msg.delSend &&
            e.vibLfoToPitch === msg.vibLfoToPitch
          ) return;
        }
        // Keep sorted by frame (messages normally arrive in order).
        let i = q.length;
        while (i > 0 && q[i - 1].frame > frame) i--;
        q.splice(i, 0, {
          frame: frame,
          gain: msg.gain,
          pan: msg.pan,
          playbackRate: msg.playbackRate,
          revSend: msg.revSend,
          choSend: msg.choSend,
          delSend: msg.delSend,
          vibLfoToPitch: msg.vibLfoToPitch,
        });
        if (q.length > 512) q.splice(0, q.length - 512);
        this.dbg(
          "setVoiceParams queued id=" + v.voiceId + " frame=" + frame +
            " now=" + currentFrame,
        );
        return;
      }
    }
    this.applyVoiceParams(v, msg);
  }

  // Recompute the simplePath feature flags after a mid-note depth
  // change (same formulas as handleNoteOn). A voice that starts
  // simple (vibrato depth 0) must leave the fast path when CC1
  // raises the depth; its LFO age/phase catch up to note-on time
  // so the delay and phase match a voice that ran complex all along.
  refreshPathFlags(v) {
    const wasSimple = v.simplePath;
    const modLfoLive = v.modLfoFreq > 0;
    const vibLfoLive = v.vibLfoFreq > 0;
    v.needsPitchMod =
      Math.abs(v.modEnvToPitch) >= PITCH_EPS_CENTS ||
      (modLfoLive && Math.abs(v.modLfoToPitch) >= PITCH_EPS_CENTS) ||
      (vibLfoLive && Math.abs(v.vibLfoToPitch) >= PITCH_EPS_CENTS);
    v.needsVolLfo =
      modLfoLive && Math.abs(v.modLfoToVolume) >= VOL_LFO_EPS_CB;
    v.needsModEnv = v.needsPitchMod || v.filterEnabled;
    v.simplePath =
      !v.filterEnabled && !v.needsPitchMod && !v.needsVolLfo && !v.needsModEnv;
    if (wasSimple && !v.simplePath) {
      const age = (currentFrame - v.startFrame) / sampleRate;
      if (age > v.vibLfoAge) {
        v.vibLfoAge = age;
        v.vibLfoPhase = (TWO_PI * v.vibLfoFreq *
          Math.max(0, age - v.vibLfoDelay)) % TWO_PI;
      }
    }
  }

  applyVoiceParams(v, msg) {
    if (msg.vibLfoToPitch != null) {
      v.vibLfoToPitch = +msg.vibLfoToPitch;
      this.refreshPathFlags(v);
    }
    if (msg.gain != null) v.gain = Math.max(0, +msg.gain);
    if (msg.pan != null) {
      const pan = Math.max(-1, Math.min(1, +msg.pan));
      const angle = (pan + 1) * 0.25 * Math.PI;
      v.panL = Math.cos(angle);
      v.panR = Math.sin(angle);
    }
    if (msg.playbackRate != null) {
      v.playbackRate = Math.max(1e-6, +msg.playbackRate);
    }
    if (msg.revSend != null) v.revSend = Math.max(0, Math.min(1, +msg.revSend));
    if (msg.choSend != null) v.choSend = Math.max(0, Math.min(1, +msg.choSend));
    if (msg.delSend != null) v.delSend = Math.max(0, Math.min(1, +msg.delSend));
  }

  /**
   * Allocate a processor slot. Artistic polyphony is enforced on main (note
   * groups, same as other modes). Here only the hard ceiling applies
   * (MAX_VOICES / optional voiceLimit). Prefer future & releasing steals.
   */
  findFreeVoice(_newStartFrame) {
    const cap = this.voiceLimit > 0 ? this.voiceLimit : MAX_VOICES;
    if (this.activeSlots.length < cap && this.freeSlots.length > 0) {
      return this.voices[this.freeSlots.pop()];
    }

    const slots = this.activeSlots;
    const now = currentFrame;
    if (slots.length === 0) {
      if (this.freeSlots.length > 0) {
        return this.voices[this.freeSlots.pop()];
      }
      return null;
    }

    let best = this.voices[slots[0]];
    let bestScore = Infinity;
    for (let i = 0; i < slots.length; i++) {
      const v = this.voices[slots[i]];
      let score;
      if (!v.active || !v.sample) {
        score = 0.0001;
      } else if (v.startFrame > now) {
        score = 0.001 + (v.startFrame - now) * 1e-9;
      } else if (v.releasing) {
        score = 0.25 + v.envLevel * 0.25 + v.startFrame * 1e-12;
      } else {
        score = 1 + v.envLevel + v.startFrame * 1e-12;
      }
      if (score < bestScore) {
        bestScore = score;
        best = v;
      }
    }

    const stolenId = best.voiceId;
    this.statSteal++;
    if (stolenId >= 0) {
      this.voiceById.delete(stolenId);
      try {
        this.port.postMessage({ type: "voiceEnded", voiceId: stolenId });
      } catch (_) { /* ignore */ }
    }
    const keptIndex = best.activeIndex;
    best.reset();
    best.activeIndex = keptIndex;
    return best;
  }

  handleNoteOn(msg) {
    this.statNoteOn++;
    const sample = this.samples.get(msg.sampleId);
    if (!sample) {
      this.statMissing++;
      this.dbg(
        "MISSING sampleId=" + msg.sampleId +
          " voiceId=" + (msg.voiceId | 0) +
          " samples=" + this.samples.size +
          " missingTotal=" + this.statMissing,
      );
      return;
    }

    const existing = this.voiceById.get(msg.voiceId);
    if (existing) {
      existing.reset();
      this.voiceById.delete(msg.voiceId);
    }

    // Resolve start frame before alloc (soft cap + lookAhead-safe steal).
    const when0 = +msg.when || currentTime;
    const startFrame0 = Math.max(currentFrame, Math.floor(when0 * sampleRate));
    // Main-side times are song-relative (scheduleTime = songT +
    // startDelay - timeOffset), while currentFrame is context-
    // absolute. Param updates therefore convert relative to this
    // voice's startWhen/startFrame pair (see paramFrame()).
    const startWhen0 = when0;
    const v = this.findFreeVoice(startFrame0);
    if (!v) {
      // Soft cap full and only live victims — refuse lookAhead overbook.
      return;
    }
    v.active = true;
    v.voiceId = msg.voiceId | 0;
    v.sample = sample;
    v.phase = 0;
    v.playbackRate = Math.max(1e-6, +msg.playbackRate || 1);
    v.gain = Math.max(0, +msg.gain || 0);
    v.revSend = Math.max(0, Math.min(1, +msg.revSend || 0));
    v.choSend = Math.max(0, Math.min(1, +msg.choSend || 0));
    v.delSend = Math.max(0, Math.min(1, +msg.delSend || 0));
    const pan = Math.max(-1, Math.min(1, +msg.pan || 0));
    const angle = (pan + 1) * 0.25 * Math.PI;
    v.panL = Math.cos(angle);
    v.panR = Math.sin(angle);

    // Vol env
    v.delay = Math.max(0, +msg.delay || 0);
    v.attack = Math.max(1e-4, +msg.attack || 1e-4);
    v.hold = Math.max(0, +msg.hold || 0);
    v.decay = Math.max(1e-4, +msg.decay || 1e-4);
    v.sustain = Math.max(0, Math.min(1, +msg.sustain || 0));
    v.release = Math.max(1e-4, +msg.release || 0.05);
    v.envStage = ENV_DELAY;
    v.envLevel = 0;
    v.envTime = 0;
    v.releasing = false;
    v.releaseFrame = -1;

    // Filter
    v.filterFcCents = msg.filterFcCents != null ? +msg.filterFcCents : FULLY_OPEN_CENTS;
    v.filterQ = Math.max(0.001, +msg.filterQ || 0.7071);
    v.filterDcGain = msg.filterDcGain != null ? +msg.filterDcGain : 1;
    v.modEnvToFilterFc = +msg.modEnvToFilterFc || 0;
    v.modLfoToFilterFc = +msg.modLfoToFilterFc || 0;
    // Skip filter when effectively transparent:
    //  1) SF2 fully-open sentinel (13500¢) with no downward mod, or
    //  2) lowest reachable Fc still ≥ ~0.95 * nyquist (inaudible roll-off).
    // modEnv ∈ [0,1], modLfo ∈ [-1,1].
    {
      const lowestCents =
        v.filterFcCents +
        Math.min(0, v.modEnvToFilterFc) -
        Math.abs(v.modLfoToFilterFc);
      const lowestHz = centToHz(lowestCents);
      const nyq = sampleRate * 0.5;
      // Keep original sentinel so 13500¢ / no-mod stays simplePath.
      // Hz gate catches "almost open" (e.g. 13400¢) that the sentinel misses.
      v.filterEnabled =
        lowestCents < FULLY_OPEN_CENTS - 1 &&
        lowestHz < nyq * 0.95;
    }
    v.z1L = v.z2L = v.z1R = v.z2R = 0;
    v.lastFc = -1;

    // Mod env
    v.delayModEnv = Math.max(0, +msg.delayModEnv || 0);
    v.attackModEnv = Math.max(1e-4, +msg.attackModEnv || 1e-4);
    v.holdModEnv = Math.max(0, +msg.holdModEnv || 0);
    v.decayModEnv = Math.max(1e-4, +msg.decayModEnv || 1e-4);
    // sustainModEnv here is the linear sustain level of the envelope (0=full, SF2 sustain is inverted)
    v.sustainModEnv = Math.max(0, Math.min(1, +msg.sustainModEnv || 0));
    v.releaseModEnv = Math.max(1e-4, +msg.releaseModEnv || 0.05);
    v.modEnvToPitch = +msg.modEnvToPitch || 0;
    v.modStage = ENV_DELAY;
    v.modLevel = 0;
    v.modTime = 0;

    // Mod LFO
    v.modLfoDelay = Math.max(0, +msg.delayModLFO || 0);
    v.modLfoFreq = Math.max(0, +msg.freqModLFO || 0);
    v.modLfoToPitch = +msg.modLfoToPitch || 0;
    v.modLfoToVolume = +msg.modLfoToVolume || 0;
    v.modLfoPhase = 0;
    v.modLfoAge = 0;

    // Vib LFO
    v.vibLfoDelay = Math.max(0, +msg.delayVibLFO || 0);
    v.vibLfoFreq = Math.max(0, +msg.freqVibLFO || 0);
    v.vibLfoToPitch = +msg.vibLfoToPitch || 0;
    v.vibLfoPhase = 0;
    v.vibLfoAge = 0;

    v.startFrame = startFrame0;
    v.startWhen = startWhen0;
    // Feature flags: skip sin/pow/modEnv work when depths are inaudible
    // or LFO freq is zero (cannot modulate). Thresholds allow more voices
    // onto simplePath without audible change.
    const modLfoLive = v.modLfoFreq > 0;
    const vibLfoLive = v.vibLfoFreq > 0;
    v.needsPitchMod =
      Math.abs(v.modEnvToPitch) >= PITCH_EPS_CENTS ||
      (modLfoLive && Math.abs(v.modLfoToPitch) >= PITCH_EPS_CENTS) ||
      (vibLfoLive && Math.abs(v.vibLfoToPitch) >= PITCH_EPS_CENTS);
    v.needsVolLfo =
      modLfoLive && Math.abs(v.modLfoToVolume) >= VOL_LFO_EPS_CB;
    // needsModEnv only if pitch-mod or filter actually consumes it.
    v.needsModEnv = v.needsPitchMod || v.filterEnabled;
    // Fast path: no filter / LFO / mod-env work in the sample loop.
    v.simplePath =
      !v.filterEnabled && !v.needsPitchMod && !v.needsVolLfo && !v.needsModEnv;
    v.rateScale = v.playbackRate * (sample.sampleRate / sampleRate);
    v.volLfo = 1;
    this.voiceById.set(v.voiceId, v);
    if (this.pendingByVoiceId) {
      const pre = this.pendingByVoiceId.get(v.voiceId);
      if (pre && pre.length > 0) {
        for (const e of pre) e.frame = this.paramFrame(v, e.when);
        pre.sort((a, b) => a.frame - b.frame);
        v.pendingParams = pre;
        this.dbg(
          "noteOn adopted pre-params id=" + v.voiceId + " n=" + pre.length,
        );
      }
      this.pendingByVoiceId.delete(v.voiceId);
    }
    this.activateVoice(v);
  }

  handleNoteOff(msg) {
    const v = this.voiceById.get(msg.voiceId | 0);
    this.port.postMessage({ type: "debug", message: "noteOff id=" + msg.voiceId + " found=" + (v ? 1 : 0) + " active=" + (v && v.active ? 1 : 0) + " releasing=" + (v && v.releasing ? 1 : 0) + " durMs=" + (v ? Math.round((Math.floor((+msg.when) * sampleRate) - v.startFrame) / sampleRate * 1000) : -1) });
    if (!v || !v.active || v.releasing) return;
    if (msg.release != null) v.release = Math.max(1e-4, +msg.release);
    const when = +msg.when;
    // Defer release until absolute context time "when" (AudioContext seconds).
    // Early noteOff messages (lookAhead) must not cut the attack.
    if (Number.isFinite(when) && when > 0) {
      v.releaseFrame = Math.max(v.startFrame, Math.floor(when * sampleRate));
    } else {
      v.releasing = true;
      v.envStage = ENV_RELEASE;
      v.envTime = 0;
      if (v.modStage !== ENV_DONE && v.modStage !== ENV_IDLE) {
        v.modStage = ENV_RELEASE;
        v.modTime = 0;
      }
    }
  }

  releaseSlot(v) {
    this.deactivateVoice(v);
    this.freeSlots.push(v.slot);
    v.reset();
  }

  stopVoice(voiceId) {
    const v = this.voiceById.get(voiceId | 0);
    if (!v) return;
    this.voiceById.delete(voiceId | 0);
    if (v.active || v.activeIndex >= 0) this.releaseSlot(v);
  }

  // Advance a generic AHDSR; mutates stage/time/level. Returns current level.
  advanceEnv(stageRef, timeRef, levelRef, delay, attack, hold, decay, sustain, release, dt, releasing) {
    // We mutate via object to keep JS simple inside the string
  }

  // Sample-accurate volume envelope (used by complex path and release edges).
  processVolEnv(v, dt) {
    switch (v.envStage) {
      case ENV_DELAY:
        v.envTime += dt;
        if (v.envTime >= v.delay) {
          v.envStage = ENV_ATTACK;
          v.envTime = 0;
          v.envLevel = 0;
        } else {
          v.envLevel = 0;
        }
        break;
      case ENV_ATTACK: {
        v.envTime += dt;
        const t = Math.min(1, v.envTime / v.attack);
        v.envLevel = t;
        if (v.envTime >= v.attack) {
          v.envStage = ENV_HOLD;
          v.envTime = 0;
          v.envLevel = 1;
        }
        break;
      }
      case ENV_HOLD:
        v.envTime += dt;
        v.envLevel = 1;
        if (v.envTime >= v.hold) {
          v.envStage = ENV_DECAY;
          v.envTime = 0;
        }
        break;
      case ENV_DECAY: {
        v.envTime += dt;
        const t = Math.min(1, v.envTime / v.decay);
        // Exponential decay to sustain (SF2 decay is dB-linear), matching
        // TA bake. Linear stayed far too loud through long decays, so
        // notes piled up.
        v.envLevel = Math.pow(Math.max(v.sustain, 1e-6), t);
        if (v.envTime >= v.decay) {
          v.envStage = ENV_SUSTAIN;
          v.envLevel = v.sustain;
        }
        break;
      }
      case ENV_SUSTAIN:
        v.envLevel = v.sustain;
        break;
      case ENV_RELEASE: {
        v.envTime += dt;
        const startLevel = v._relStart != null ? v._relStart : (v._relStart = v.envLevel || 1e-6);
        // SF2 releaseVolEnv is time for 96dB drop (EMU 960cB): exponential, matching
        // TA bake (tau = release * envelopeCurve). Linear stayed far too
        // loud for most of the release.
        // 0.09048 = envelopeCurve = 1 / (-ln(10^(-960/200))) = 1 / (4.8 * ln(10)):
        // exp(-t / (release * 0.09048)) falls 96 dB at t = release.
        v.envLevel = startLevel * Math.exp(-v.envTime / (v.release * 0.09048));
        if (v.envTime >= v.release || v.envLevel < 1e-5) {
          v.envStage = ENV_DONE;
          v.envLevel = 0;
        }
        break;
      }
      case ENV_DONE:
        v.envLevel = 0;
        break;
    }
    return v.envLevel;
  }

  // Block-rate volume envelope for simple path (MOD_BLOCK samples at a time).
  // Linear stages are advanced in one step; SUSTAIN is free.
  processVolEnvBlock(v, dt) {
    switch (v.envStage) {
      case ENV_DELAY:
        v.envTime += dt;
        if (v.envTime >= v.delay) {
          const over = v.envTime - v.delay;
          v.envStage = ENV_ATTACK;
          v.envTime = over;
          const t = Math.min(1, v.envTime / v.attack);
          v.envLevel = t;
          if (v.envTime >= v.attack) {
            v.envStage = ENV_HOLD;
            v.envTime = 0;
            v.envLevel = 1;
          }
        } else {
          v.envLevel = 0;
        }
        break;
      case ENV_ATTACK: {
        v.envTime += dt;
        const t = Math.min(1, v.envTime / v.attack);
        v.envLevel = t;
        if (v.envTime >= v.attack) {
          v.envStage = ENV_HOLD;
          v.envTime = 0;
          v.envLevel = 1;
        }
        break;
      }
      case ENV_HOLD:
        v.envTime += dt;
        v.envLevel = 1;
        if (v.envTime >= v.hold) {
          v.envStage = ENV_DECAY;
          v.envTime = 0;
        }
        break;
      case ENV_DECAY: {
        v.envTime += dt;
        const t = Math.min(1, v.envTime / v.decay);
        // Exponential decay to sustain (SF2 decay is dB-linear), matching
        // TA bake. Linear stayed far too loud through long decays, so
        // notes piled up.
        v.envLevel = Math.pow(Math.max(v.sustain, 1e-6), t);
        if (v.envTime >= v.decay) {
          v.envStage = ENV_SUSTAIN;
          v.envLevel = v.sustain;
        }
        break;
      }
      case ENV_SUSTAIN:
        v.envLevel = v.sustain;
        break;
      case ENV_RELEASE: {
        v.envTime += dt;
        const startLevel = v._relStart != null ? v._relStart : (v._relStart = v.envLevel || 1e-6);
        // SF2 releaseVolEnv is time for 96dB drop (EMU 960cB): exponential, matching
        // TA bake (tau = release * envelopeCurve). Linear stayed far too
        // loud for most of the release.
        // 0.09048 = envelopeCurve = 1 / (-ln(10^(-960/200))) = 1 / (4.8 * ln(10)):
        // exp(-t / (release * 0.09048)) falls 96 dB at t = release.
        v.envLevel = startLevel * Math.exp(-v.envTime / (v.release * 0.09048));
        if (v.envTime >= v.release || v.envLevel < 1e-5) {
          v.envStage = ENV_DONE;
          v.envLevel = 0;
        }
        break;
      }
      case ENV_DONE:
        v.envLevel = 0;
        break;
    }
    return v.envLevel;
  }

  processModEnv(v, dt) {
    switch (v.modStage) {
      case ENV_DELAY:
        v.modTime += dt;
        if (v.modTime >= v.delayModEnv) {
          v.modStage = ENV_ATTACK;
          v.modTime = 0;
          v.modLevel = 0;
        } else {
          v.modLevel = 0;
        }
        break;
      case ENV_ATTACK: {
        v.modTime += dt;
        const t = Math.min(1, v.modTime / v.attackModEnv);
        v.modLevel = t;
        if (v.modTime >= v.attackModEnv) {
          v.modStage = ENV_HOLD;
          v.modTime = 0;
          v.modLevel = 1;
        }
        break;
      }
      case ENV_HOLD:
        v.modTime += dt;
        v.modLevel = 1;
        if (v.modTime >= v.holdModEnv) {
          v.modStage = ENV_DECAY;
          v.modTime = 0;
        }
        break;
      case ENV_DECAY: {
        v.modTime += dt;
        const t = Math.min(1, v.modTime / v.decayModEnv);
        // sustainModEnv is already the target level (0–1)
        v.modLevel = 1 + (v.sustainModEnv - 1) * t;
        if (v.modTime >= v.decayModEnv) {
          v.modStage = ENV_SUSTAIN;
          v.modLevel = v.sustainModEnv;
        }
        break;
      }
      case ENV_SUSTAIN:
        v.modLevel = v.sustainModEnv;
        break;
      case ENV_RELEASE: {
        v.modTime += dt;
        const startLevel = v._modRelStart != null ? v._modRelStart : (v._modRelStart = v.modLevel || 0);
        const t = Math.min(1, v.modTime / v.releaseModEnv);
        v.modLevel = startLevel * (1 - t);
        if (v.modTime >= v.releaseModEnv) {
          v.modStage = ENV_DONE;
          v.modLevel = 0;
        }
        break;
      }
      case ENV_DONE:
        v.modLevel = 0;
        break;
    }
    return v.modLevel;
  }

  // Read interpolated sample into v.outL/v.outR. Returns new phase, or -1 if ended.
  readSampleInto(v, sample, p) {
    const len = sample.length;
    if (sample.loop && !(v.releasing && sample.loopExit)) {
      const ls = sample.loopStart;
      const le = sample.loopEnd;
      if (p >= le) {
        const loopLen = le - ls;
        if (loopLen <= 0) return -1;
        // Prefer subtract loop for typical small overshoots (faster than %).
        p = ls + (p - ls);
        while (p >= le) p -= loopLen;
      }
    } else if (p >= len - 1) {
      return -1;
    }
    const i0 = p | 0;
    const i1 = i0 + 1 < len ? i0 + 1 : len - 1;
    const frac = p - i0;
    const l0 = sample.pcmL[i0];
    const l1 = sample.pcmL[i1];
    v.outL = l0 + (l1 - l0) * frac;
    if (sample.pcmR) {
      const r0 = sample.pcmR[i0];
      const r1 = sample.pcmR[i1];
      v.outR = r0 + (r1 - r0) * frac;
    } else {
      v.outR = v.outL;
    }
    return p;
  }

  updateFilter(v, fcHz, sr) {
    // Recompute coeffs only when Fc moves enough
    if (Math.abs(fcHz - v.lastFc) < 0.5) return;
    v.lastFc = fcHz;
    lowpassCoeffsInto(v, fcHz, v.filterQ, sr);
  }

  // Transposed Direct Form II; mutates v.outL/v.outR in place.
  processFilterInPlace(v) {
    const xL = v.outL;
    const yL = v.b0 * xL + v.z1L;
    v.z1L = v.b1 * xL - v.a1 * yL + v.z2L;
    v.z2L = v.b2 * xL - v.a2 * yL;

    const xR = v.outR;
    const yR = v.b0 * xR + v.z1R;
    v.z1R = v.b1 * xR - v.a1 * yR + v.z2R;
    v.z2R = v.b2 * xR - v.a2 * yR;

    const g = v.filterDcGain;
    v.outL = yL * g;
    v.outR = yR * g;
  }

  process(_inputs, outputs) {
    const output = outputs[0];
    if (!output || output.length === 0) return true;
    const outL = output[0];
    const outR = output.length > 1 ? output[1] : output[0];
    // Per-voice effect send buses (reverb / chorus / delay), present
    // when the node was created with 4 outputs.
    const revOut = outputs[1];
    const choOut = outputs[2];
    const delOut = outputs[3];
    const revL = revOut ? revOut[0] : null;
    const revR = revOut ? (revOut[1] || revOut[0]) : null;
    const choL = choOut ? choOut[0] : null;
    const choR = choOut ? (choOut[1] || choOut[0]) : null;
    const delL = delOut ? delOut[0] : null;
    const delR = delOut ? (delOut[1] || delOut[0]) : null;
    const n = outL.length;
    const sr = sampleRate;
    const invSr = 1 / sr;
    const nyquist = sr * 0.5;
    const mg = this.masterGain;
    const frame0 = currentFrame;
    const blockDt = invSr * MOD_BLOCK;
    const voices = this.voices;
    const activeSlots = this.activeSlots;

    this.statQuantums++;
    this.statActiveSum += activeSlots.length;
    const msgsThis = this.statMsgsQueued;
    this.statMsgsQueued = 0;
    const activeN = activeSlots.length;
    const nowFn = this._nowMs;
    const tProc0 = nowFn ? nowFn() : 0;

    for (let i = 0; i < n; i++) {
      outL[i] = 0;
      outR[i] = 0;
    }

    for (let ai = activeSlots.length - 1; ai >= 0; ai--) {
      const v = voices[activeSlots[ai]];
      if (!v.active || !v.sample) {
        this.releaseSlot(v);
        continue;
      }

      if (v.pendingParams && v.pendingParams.length > 0) {
        const q = v.pendingParams;
        while (q.length > 0 && q[0].frame < frame0 + n) {
          this.applyVoiceParams(v, q.shift());
        }
        if (q.length === 0) v.pendingParams = null;
      }

      const sample = v.sample;
      const baseRate = v.playbackRate * (sample.sampleRate / sr);
      let ended = false;

      // -------- Simple path: vol env (block-rate) + sample + pan only --------
      if (v.simplePath) {
        this.statSimpleVQ++;
        v.rateScale = baseRate > 0 ? baseRate : 1;
        const rate = v.rateScale;
        // simplePath implies the filter is bypassed; the SF2 p.59
        // filter gain (1/sqrt(q)) still applies (see basePan below).
        const gPanL = v.gain * v.panL * mg * v.filterDcGain;
        const gPanR = v.gain * v.panR * mg * v.filterDcGain;
        const pcmL = sample.pcmL;
        const pcmR = sample.pcmR;
        const len = sample.length;
        const loop = sample.loop && !(v.releasing && sample.loopExit);
        const ls = sample.loopStart;
        const le = sample.loopEnd;
        const loopLen = loop ? (le - ls) : 0;
        let phase = v.phase;

        // Skip leading silence before note start (within this quantum).
        let iStart = 0;
        if (frame0 < v.startFrame) {
          iStart = v.startFrame - frame0;
          if (iStart >= n) {
            // Entire quantum is before start; leave phase unchanged.
            continue;
          }
        }

        // Fast path when already in SUSTAIN and no pending release in this block.
        const sustainOnly = v.envStage === ENV_SUSTAIN &&
          (v.releaseFrame < 0 || v.releaseFrame >= frame0 + n);

        if (sustainOnly) {
          const env = v.sustain;
          const amp = env * gPanL;
          const ampR = env * gPanR;
          if (amp === amp) {
            for (let i = iStart; i < n; i++) {
              let p = phase;
              if (loop && !(v.releasing && sample.loopExit)) {
                if (p >= le) {
                  if (loopLen <= 0) { ended = true; break; }
                  // Prefer subtract over % for typical small overshoots.
                  p = ls + (p - ls);
                  while (p >= le) p -= loopLen;
                }
              } else if (p >= len - 1) {
                ended = true;
                break;
              }
              const i0 = p | 0;
              const i1 = i0 + 1 < len ? i0 + 1 : len - 1;
              const frac = p - i0;
              const sL = pcmL[i0] + (pcmL[i1] - pcmL[i0]) * frac;
              const sR = pcmR
                ? pcmR[i0] + (pcmR[i1] - pcmR[i0]) * frac
                : sL;
              phase = p + rate;
              const oL = sL * amp;
              const oR = sR * ampR;
              outL[i] += oL;
              outR[i] += oR;
              if (revL && v.revSend > 0) { revL[i] += oL * v.revSend; revR[i] += oR * v.revSend; }
              if (choL && v.choSend > 0) { choL[i] += oL * v.choSend; choR[i] += oR * v.choSend; }
              if (delL && v.delSend > 0) { delL[i] += oL * v.delSend; delR[i] += oR * v.delSend; }
            }
          }
        } else {
          // General simple path.
          // - SUSTAIN / HOLD: constant (or rare block advance)
          // - DELAY / ATTACK / DECAY / RELEASE: sample-accurate for correct shape
          // Most polyphony time is spent in the dedicated sustainOnly path above.
          let env = v.envLevel;
          for (let i = iStart; i < n; i++) {
            const absFrame = frame0 + i;
            if (!v.releasing && v.releaseFrame >= 0 && absFrame >= v.releaseFrame) {
              v.releasing = true;
              v.envStage = ENV_RELEASE;
              v.envTime = 0;
              v._relStart = undefined;
            }
            const stage = v.envStage;
            if (stage === ENV_SUSTAIN) {
              env = v.sustain;
            } else if (stage === ENV_HOLD) {
              env = 1;
              // still advance time so we leave HOLD correctly
              if ((i & (MOD_BLOCK - 1)) === 0) {
                this.processVolEnvBlock(v, blockDt);
                env = v.envLevel;
              }
            } else {
              // Transient stages: sample-accurate
              env = this.processVolEnv(v, invSr);
            }
            if (v.envStage === ENV_DONE) {
              ended = true;
              break;
            }
            let p = phase;
            if (loop) {
              if (p >= le) {
                if (loopLen <= 0) { ended = true; break; }
                p = ls + (p - ls);
                while (p >= le) p -= loopLen;
              }
            } else if (p >= len - 1) {
              ended = true;
              break;
            }
            const i0 = p | 0;
            const i1 = i0 + 1 < len ? i0 + 1 : len - 1;
            const frac = p - i0;
            const sL = pcmL[i0] + (pcmL[i1] - pcmL[i0]) * frac;
            const sR = pcmR
              ? pcmR[i0] + (pcmR[i1] - pcmR[i0]) * frac
              : sL;
            phase = p + rate;
            const amp = env * gPanL;
            const ampR = env * gPanR;
            if (amp === amp) {
              const oL = sL * amp;
              const oR = sR * ampR;
              outL[i] += oL;
              outR[i] += oR;
              if (revL && v.revSend > 0) { revL[i] += oL * v.revSend; revR[i] += oR * v.revSend; }
              if (choL && v.choSend > 0) { choL[i] += oL * v.choSend; choR[i] += oR * v.choSend; }
              if (delL && v.delSend > 0) { delL[i] += oL * v.delSend; delR[i] += oR * v.delSend; }
            }
          }
        }
        v.phase = phase;
      } else {
        // -------- Full path: split filter-on / filter-off loops --------
        this.statComplexVQ++;
        let modEnv = v.modLevel;
        let modLfo = 0;
        let vibLfo = 0;

        const cxSustainOnly = v.envStage === ENV_SUSTAIN &&
          (v.releaseFrame < 0 || v.releaseFrame >= frame0 + n);
        const envSustain = v.sustain;

        let iStartCx = 0;
        if (frame0 < v.startFrame) {
          iStartCx = v.startFrame - frame0;
          if (iStartCx >= n) {
            continue;
          }
        }

        const pcmL = sample.pcmL;
        const pcmR = sample.pcmR;
        const isStereo = !!pcmR;
        const len = sample.length;
        const loop = sample.loop && !(v.releasing && sample.loopExit);
        const ls = sample.loopStart;
        const le = sample.loopEnd;
        const loopLen = loop ? (le - ls) : 0;
        let phase = v.phase;
        const filtOn = v.filterEnabled;
        // SF2 p.59 filter gain (1/sqrt(q)) applies even when the
        // filter is bypassed as fully open (EMU/FluidSynth keep it in
        // the filter coefficients at any Fc); processFilterInPlace
        // applies it on the filtered path, so fold it into the base
        // gain here for the bypassed path.
        const dcGain = filtOn ? 1 : v.filterDcGain;
        const basePanL = v.gain * v.panL * mg * dcGain;
        const basePanR = v.gain * v.panR * mg * dcGain;
        let rate = v.rateScale > 0 ? v.rateScale : (baseRate > 0 ? baseRate : 1);
        let volLfo = v.volLfo;

        // Shared: advance vol-env for one sample (or sustain constant).
        // Inlined in both loops below to keep them monomorphic.

        if (!filtOn) {
          // ---- Almost-simple: pitch / vol LFO only, no filter ----
          for (let i = iStartCx; i < n; i++) {
            const absFrame = frame0 + i;
            let env;
            if (cxSustainOnly) {
              env = envSustain;
            } else {
              if (!v.releasing && v.releaseFrame >= 0 && absFrame >= v.releaseFrame) {
                v.releasing = true;
                v.envStage = ENV_RELEASE;
                v.envTime = 0;
                v._relStart = undefined;
                if (v.modStage !== ENV_DONE && v.modStage !== ENV_IDLE) {
                  v.modStage = ENV_RELEASE;
                  v.modTime = 0;
                  v._modRelStart = undefined;
                }
              }
              if (v.envStage === ENV_SUSTAIN) {
                env = v.sustain;
              } else if (v.envStage === ENV_HOLD) {
                env = 1;
                if ((i & (MOD_BLOCK - 1)) === 0) {
                  this.processVolEnv(v, blockDt);
                  env = v.envLevel;
                }
              } else {
                env = this.processVolEnv(v, invSr);
              }
              if (v.envStage === ENV_DONE) {
                ended = true;
                break;
              }
            }

            if ((i & (MOD_BLOCK - 1)) === 0) {
              if (v.needsModEnv) {
                modEnv = this.processModEnv(v, blockDt);
                if (modEnv !== modEnv) modEnv = 0;
              } else {
                modEnv = 0;
              }
              v.modLfoAge += blockDt;
              v.vibLfoAge += blockDt;
              modLfo = 0;
              if (v.modLfoAge >= v.modLfoDelay && v.modLfoFreq > 0 &&
                (v.needsPitchMod || v.needsVolLfo)) {
                modLfo = triWavePhase(v.modLfoPhase);
                v.modLfoPhase += TWO_PI * v.modLfoFreq * blockDt;
                if (v.modLfoPhase > TWO_PI) v.modLfoPhase -= TWO_PI;
              }
              vibLfo = 0;
              if (v.vibLfoAge >= v.vibLfoDelay && v.vibLfoFreq > 0 &&
                v.vibLfoToPitch !== 0) {
                vibLfo = triWavePhase(v.vibLfoPhase);
                v.vibLfoPhase += TWO_PI * v.vibLfoFreq * blockDt;
                if (v.vibLfoPhase > TWO_PI) v.vibLfoPhase -= TWO_PI;
              }
              if (v.needsPitchMod) {
                const pitchCents =
                  modEnv * v.modEnvToPitch +
                  modLfo * v.modLfoToPitch +
                  vibLfo * v.vibLfoToPitch;
                let rs = pitchCents !== 0
                  ? baseRate * pitchRatioFromCents(pitchCents)
                  : baseRate;
                if (!(rs > 1e-6 && rs < 64)) rs = baseRate > 0 ? baseRate : 1;
                rate = rs;
                v.rateScale = rs;
              } else {
                rate = baseRate > 0 ? baseRate : 1;
                v.rateScale = rate;
              }
              if (v.needsVolLfo && modLfo !== 0) {
                const cb = modLfo * v.modLfoToVolume;
                const vl = cbToLin(cb);
                volLfo = (vl === vl && vl > 0) ? vl : 1;
                v.volLfo = volLfo;
              } else {
                volLfo = 1;
                v.volLfo = 1;
              }
            }

            let p = phase;
            if (loop) {
              if (p >= le) {
                if (loopLen <= 0) { ended = true; break; }
                p = ls + (p - ls);
                while (p >= le) p -= loopLen;
              }
            } else if (p >= len - 1) {
              ended = true;
              break;
            }
            const i0 = p | 0;
            const i1 = i0 + 1 < len ? i0 + 1 : len - 1;
            const frac = p - i0;
            phase = p + rate;
            const aL = env * volLfo * basePanL;
            const aR = env * volLfo * basePanR;
            if (!(aL === aL)) continue;
            if (isStereo) {
              const sL = pcmL[i0] + (pcmL[i1] - pcmL[i0]) * frac;
              const sR = pcmR[i0] + (pcmR[i1] - pcmR[i0]) * frac;
              const oL = sL * aL;
              const oR = sR * aR;
              outL[i] += oL;
              outR[i] += oR;
              if (revL && v.revSend > 0) { revL[i] += oL * v.revSend; revR[i] += oR * v.revSend; }
              if (choL && v.choSend > 0) { choL[i] += oL * v.choSend; choR[i] += oR * v.choSend; }
              if (delL && v.delSend > 0) { delL[i] += oL * v.delSend; delR[i] += oR * v.delSend; }
            } else {
              const s = pcmL[i0] + (pcmL[i1] - pcmL[i0]) * frac;
              const oL = s * aL;
              const oR = s * aR;
              outL[i] += oL;
              outR[i] += oR;
              if (revL && v.revSend > 0) { revL[i] += oL * v.revSend; revR[i] += oR * v.revSend; }
              if (choL && v.choSend > 0) { choL[i] += oL * v.choSend; choR[i] += oR * v.choSend; }
              if (delL && v.delSend > 0) { delL[i] += oL * v.delSend; delR[i] += oR * v.delSend; }
            }
          }
          v.phase = phase;
        } else {
          // ---- Filter path: mono/stereo DF2 ----
          const filtGain = v.filterDcGain;
          let z1L = v.z1L, z2L = v.z2L, z1R = v.z1R, z2R = v.z2R;
          let b0 = v.b0, b1 = v.b1, b2 = v.b2, a1 = v.a1, a2 = v.a2;

          for (let i = iStartCx; i < n; i++) {
            const absFrame = frame0 + i;
            let env;
            if (cxSustainOnly) {
              env = envSustain;
            } else {
              if (!v.releasing && v.releaseFrame >= 0 && absFrame >= v.releaseFrame) {
                v.releasing = true;
                v.envStage = ENV_RELEASE;
                v.envTime = 0;
                v._relStart = undefined;
                if (v.modStage !== ENV_DONE && v.modStage !== ENV_IDLE) {
                  v.modStage = ENV_RELEASE;
                  v.modTime = 0;
                  v._modRelStart = undefined;
                }
              }
              if (v.envStage === ENV_SUSTAIN) {
                env = v.sustain;
              } else if (v.envStage === ENV_HOLD) {
                env = 1;
                if ((i & (MOD_BLOCK - 1)) === 0) {
                  this.processVolEnv(v, blockDt);
                  env = v.envLevel;
                }
              } else {
                env = this.processVolEnv(v, invSr);
              }
              if (v.envStage === ENV_DONE) {
                ended = true;
                break;
              }
            }

            if ((i & (MOD_BLOCK - 1)) === 0) {
              if (v.needsModEnv) {
                modEnv = this.processModEnv(v, blockDt);
                if (modEnv !== modEnv) modEnv = 0;
              } else {
                modEnv = 0;
              }
              v.modLfoAge += blockDt;
              v.vibLfoAge += blockDt;
              modLfo = 0;
              if (v.modLfoAge >= v.modLfoDelay && v.modLfoFreq > 0) {
                modLfo = triWavePhase(v.modLfoPhase);
                v.modLfoPhase += TWO_PI * v.modLfoFreq * blockDt;
                if (v.modLfoPhase > TWO_PI) v.modLfoPhase -= TWO_PI;
              }
              vibLfo = 0;
              if (v.vibLfoAge >= v.vibLfoDelay && v.vibLfoFreq > 0 &&
                v.vibLfoToPitch !== 0) {
                vibLfo = triWavePhase(v.vibLfoPhase);
                v.vibLfoPhase += TWO_PI * v.vibLfoFreq * blockDt;
                if (v.vibLfoPhase > TWO_PI) v.vibLfoPhase -= TWO_PI;
              }
              if (v.needsPitchMod) {
                const pitchCents =
                  modEnv * v.modEnvToPitch +
                  modLfo * v.modLfoToPitch +
                  vibLfo * v.vibLfoToPitch;
                let rs = pitchCents !== 0
                  ? baseRate * pitchRatioFromCents(pitchCents)
                  : baseRate;
                if (!(rs > 1e-6 && rs < 64)) rs = baseRate > 0 ? baseRate : 1;
                rate = rs;
                v.rateScale = rs;
              } else {
                rate = baseRate > 0 ? baseRate : 1;
                v.rateScale = rate;
              }
              if (v.needsVolLfo && modLfo !== 0) {
                const cb = modLfo * v.modLfoToVolume;
                const vl = cbToLin(cb);
                volLfo = (vl === vl && vl > 0) ? vl : 1;
                v.volLfo = volLfo;
              } else {
                volLfo = 1;
                v.volLfo = 1;
              }
              {
                const fcCents =
                  v.filterFcCents +
                  modEnv * v.modEnvToFilterFc +
                  modLfo * v.modLfoToFilterFc;
                const fcHz = clampFc(centToHz(fcCents), nyquist);
                this.updateFilter(v, fcHz, sr);
                b0 = v.b0; b1 = v.b1; b2 = v.b2; a1 = v.a1; a2 = v.a2;
              }
            }

            let p = phase;
            if (loop) {
              if (p >= le) {
                if (loopLen <= 0) { ended = true; break; }
                p = ls + (p - ls);
                while (p >= le) p -= loopLen;
              }
            } else if (p >= len - 1) {
              ended = true;
              break;
            }
            const i0 = p | 0;
            const i1 = i0 + 1 < len ? i0 + 1 : len - 1;
            const frac = p - i0;
            phase = p + rate;
            const aL = env * volLfo * basePanL;
            const aR = env * volLfo * basePanR;
            if (!(aL === aL)) continue;

            if (isStereo) {
              let sL = pcmL[i0] + (pcmL[i1] - pcmL[i0]) * frac;
              let sR = pcmR[i0] + (pcmR[i1] - pcmR[i0]) * frac;
              const yL = b0 * sL + z1L;
              z1L = b1 * sL - a1 * yL + z2L;
              z2L = b2 * sL - a2 * yL;
              const yR = b0 * sR + z1R;
              z1R = b1 * sR - a1 * yR + z2R;
              z2R = b2 * sR - a2 * yR;
              const oL = (yL * filtGain) * aL;
              const oR = (yR * filtGain) * aR;
              outL[i] += oL;
              outR[i] += oR;
              if (revL && v.revSend > 0) { revL[i] += oL * v.revSend; revR[i] += oR * v.revSend; }
              if (choL && v.choSend > 0) { choL[i] += oL * v.choSend; choR[i] += oR * v.choSend; }
              if (delL && v.delSend > 0) { delL[i] += oL * v.delSend; delR[i] += oR * v.delSend; }
            } else {
              let s = pcmL[i0] + (pcmL[i1] - pcmL[i0]) * frac;
              const y = b0 * s + z1L;
              z1L = b1 * s - a1 * y + z2L;
              z2L = b2 * s - a2 * y;
              s = y * filtGain;
              const oL = s * aL;
              const oR = s * aR;
              outL[i] += oL;
              outR[i] += oR;
              if (revL && v.revSend > 0) { revL[i] += oL * v.revSend; revR[i] += oR * v.revSend; }
              if (choL && v.choSend > 0) { choL[i] += oL * v.choSend; choR[i] += oR * v.choSend; }
              if (delL && v.delSend > 0) { delL[i] += oL * v.delSend; delR[i] += oR * v.delSend; }
            }
          }

          v.phase = phase;
          v.z1L = z1L; v.z2L = z2L;
          if (isStereo) {
            v.z1R = z1R; v.z2R = z2R;
          }
        }
      }

      if (ended) {
        const id = v.voiceId;
        this.voiceById.delete(id);
        this.releaseSlot(v);
        this.statEnded++;
        try {
          this.port.postMessage({ type: "voiceEnded", voiceId: id });
        } catch (_) { /* ignore */ }
      }
    }

    if (nowFn) {
      const dt = nowFn() - tProc0;
      // Guard NaN / negative (Date.now coarseness or clock skew).
      if (dt === dt && dt >= 0) {
        this.statProcessMs += dt;
        this.statProcessCount++;
        if (dt > this.statProcessMaxMs) {
          this.statProcessMaxMs = dt;
          this.statProcessMaxActive = activeN;
          this.statProcessMaxMsgs = msgsThis;
        }
        // Histogram buckets (ms): <1, 1-2, 2-3, 3-5, 5-10, >=10
        const hist = this.statProcHist;
        if (dt < 1) hist[0]++;
        else if (dt < 2) hist[1]++;
        else if (dt < 3) hist[2]++;
        else if (dt < 5) hist[3]++;
        else if (dt < 10) hist[4]++;
        else hist[5]++;
        // Rough overrun: process wall time > quantum budget (128 frames).
        // Date.now is ms-resolution so this is only useful with perf timer.
        const quantumMs = (typeof sampleRate === "number" && sampleRate > 0)
          ? (n / sampleRate) * 1000
          : 2.6667;
        if (dt > quantumMs * 1.05) {
          this.statProcessOverruns++;
          if (dt > this.statProcessOverrunMaxMs) {
            this.statProcessOverrunMaxMs = dt;
          }
        }
      }
    }

    return true;
  }
}

try {
  registerProcessor(NAME, MidySynthProcessor);
} catch (_) {
  // Already registered on this AudioWorkletGlobalScope (second Midy instance,
  // HMR, or dispose+recreate on the same AudioContext).
}
`;

/** Create a blob: URL suitable for audioWorklet.addModule(). */
export function createWorkletModuleURL(): string {
  const blob = new Blob([WORKLET_PROCESSOR_SOURCE], {
    type: "application/javascript",
  });
  return URL.createObjectURL(blob);
}
