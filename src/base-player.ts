import { type MidiData, type MidiSetTempoEvent, parseMidi } from "midi-file";
import {
  type AudioData,
  type GeneratorStore,
  parse,
  SoundFont,
  type ValueGeneratorKey,
  ValueGeneratorKeys,
  Voice,
} from "@marmooo/soundfont";
import { OggVorbisDecoderWebWorker } from "@wasm-audio-decoders/ogg-vorbis";

// @marmooo/soundfont exposes only raw, spec-unit generator values
// (Voice.transformAllParams()/transformParams(), read via
// GeneratorStore.get()). This section interprets those raw values into the
// playback parameters the rest of this file needs: timecents -> seconds
// (SF2 spec §8.1.2), centibel/permille scalings, keynum-scaled envelope
// timings (§8.1.3), and the derived playbackRate/detune (§7.9, §8.1.2).
// Field names match the SF2 generator names exactly (e.g. attackVolEnv,
// not an invented alias like "volAttack") except playbackRate/detune,
// which are genuine composites with no single spec-generator equivalent.

export interface VoiceParams {
  start: number;
  end: number;
  loopStart: number;
  loopEnd: number;
  instrument: number;
  sampleID: number;
  sample: AudioData;
  sampleRate: number;
  sampleName: string;
  sampleModes: number;
  exclusiveClass: number;
  modLfoToPitch: number;
  vibLfoToPitch: number;
  modEnvToPitch: number;
  initialFilterFc: number;
  initialFilterQ: number;
  modLfoToFilterFc: number;
  modEnvToFilterFc: number;
  modLfoToVolume: number;
  chorusEffectsSend: number;
  reverbEffectsSend: number;
  pan: number;
  delayModLFO: number;
  freqModLFO: number;
  delayVibLFO: number;
  freqVibLFO: number;
  delayModEnv: number;
  attackModEnv: number;
  holdModEnv: number;
  decayModEnv: number;
  sustainModEnv: number;
  releaseModEnv: number;
  initialAttenuation: number;
  detune: number;
  playbackRate: number;
  delayVolEnv: number;
  attackVolEnv: number;
  holdVolEnv: number;
  decayVolEnv: number;
  sustainVolEnv: number;
  releaseVolEnv: number;
}

function timecentToSecond(value: number): number {
  return Math.pow(2, value / 1200);
}

// holdVolEnv/holdModEnv (and their decay counterparts) are scaled by how
// far the note key is from C4 (SF2 spec §8.1.3).
function keynumScaledSecond(
  key: number,
  timecents: number,
  keynumScale: number,
): number {
  // SF2: hold/decay times decrease per key number above 60.
  return timecentToSecond(timecents + (60 - key) * keynumScale);
}

function getPlaybackRate(
  key: number,
  originalPitch: number,
  generators: GeneratorStore,
): number {
  const overridingRootKey = generators.get("overridingRootKey");
  const scaleTuning = generators.get("scaleTuning");
  const rootKey = overridingRootKey === -1 ? originalPitch : overridingRootKey;
  return Math.pow(2, (key - rootKey) * scaleTuning / 1200);
}

function getDetune(
  pitchCorrection: number,
  generators: GeneratorStore,
): number {
  const coarseTune = generators.get("coarseTune") * 100;
  const fineTune = generators.get("fineTune");
  return coarseTune + fineTune + pitchCorrection;
}

type VoiceParamsHandlerFn = (
  params: Partial<VoiceParams>,
  generators: GeneratorStore,
  key: number,
  originalPitch: number,
  pitchCorrection: number,
) => void;

// One entry per SF2 value generator (Generator.ts's ValueGeneratorKeys),
// converting its raw value into the interpreted VoiceParams field(s) it
// feeds.
const voiceParamsHandlerFns: Record<ValueGeneratorKey, VoiceParamsHandlerFn> = {
  modLfoToPitch: (p, g) => {
    p.modLfoToPitch = g.get("modLfoToPitch");
  },
  vibLfoToPitch: (p, g) => {
    p.vibLfoToPitch = g.get("vibLfoToPitch");
  },
  modEnvToPitch: (p, g) => {
    p.modEnvToPitch = g.get("modEnvToPitch");
  },
  initialFilterFc: (p, g) => {
    p.initialFilterFc = g.get("initialFilterFc");
  },
  initialFilterQ: (p, g) => {
    p.initialFilterQ = g.get("initialFilterQ");
  },
  modLfoToFilterFc: (p, g) => {
    p.modLfoToFilterFc = g.get("modLfoToFilterFc");
  },
  modEnvToFilterFc: (p, g) => {
    p.modEnvToFilterFc = g.get("modEnvToFilterFc");
  },
  modLfoToVolume: (p, g) => {
    p.modLfoToVolume = g.get("modLfoToVolume");
  },
  chorusEffectsSend: (p, g) => {
    p.chorusEffectsSend = g.get("chorusEffectsSend") / 1000;
  },
  reverbEffectsSend: (p, g) => {
    p.reverbEffectsSend = g.get("reverbEffectsSend") / 1000;
  },
  pan: (p, g) => {
    p.pan = g.get("pan") / 1000;
  },
  delayModLFO: (p, g) => {
    p.delayModLFO = timecentToSecond(g.get("delayModLFO"));
  },
  freqModLFO: (p, g) => {
    p.freqModLFO = g.get("freqModLFO");
  },
  delayVibLFO: (p, g) => {
    p.delayVibLFO = timecentToSecond(g.get("delayVibLFO"));
  },
  freqVibLFO: (p, g) => {
    p.freqVibLFO = g.get("freqVibLFO");
  },
  delayModEnv: (p, g) => {
    p.delayModEnv = timecentToSecond(g.get("delayModEnv"));
  },
  attackModEnv: (p, g) => {
    p.attackModEnv = timecentToSecond(g.get("attackModEnv"));
  },
  holdModEnv: (p, g, key) => {
    p.holdModEnv = keynumScaledSecond(
      key,
      g.get("holdModEnv"),
      g.get("keynumToModEnvHold"),
    );
  },
  decayModEnv: (p, g, key) => {
    p.decayModEnv = keynumScaledSecond(
      key,
      g.get("decayModEnv"),
      g.get("keynumToModEnvDecay"),
    );
  },
  sustainModEnv: (p, g) => {
    p.sustainModEnv = g.get("sustainModEnv") / 1000;
  },
  releaseModEnv: (p, g) => {
    p.releaseModEnv = timecentToSecond(g.get("releaseModEnv"));
  },
  keynumToModEnvHold: (p, g, key) => {
    p.holdModEnv = keynumScaledSecond(
      key,
      g.get("holdModEnv"),
      g.get("keynumToModEnvHold"),
    );
  },
  keynumToModEnvDecay: (p, g, key) => {
    p.decayModEnv = keynumScaledSecond(
      key,
      g.get("decayModEnv"),
      g.get("keynumToModEnvDecay"),
    );
  },
  delayVolEnv: (p, g) => {
    p.delayVolEnv = timecentToSecond(g.get("delayVolEnv"));
  },
  attackVolEnv: (p, g) => {
    p.attackVolEnv = timecentToSecond(g.get("attackVolEnv"));
  },
  holdVolEnv: (p, g, key) => {
    p.holdVolEnv = keynumScaledSecond(
      key,
      g.get("holdVolEnv"),
      g.get("keynumToVolEnvHold"),
    );
  },
  decayVolEnv: (p, g, key) => {
    p.decayVolEnv = keynumScaledSecond(
      key,
      g.get("decayVolEnv"),
      g.get("keynumToVolEnvDecay"),
    );
  },
  sustainVolEnv: (p, g) => {
    p.sustainVolEnv = g.get("sustainVolEnv") / 1000;
  },
  releaseVolEnv: (p, g) => {
    p.releaseVolEnv = timecentToSecond(g.get("releaseVolEnv"));
  },
  keynumToVolEnvHold: (p, g, key) => {
    p.holdVolEnv = keynumScaledSecond(
      key,
      g.get("holdVolEnv"),
      g.get("keynumToVolEnvHold"),
    );
  },
  keynumToVolEnvDecay: (p, g, key) => {
    p.decayVolEnv = keynumScaledSecond(
      key,
      g.get("decayVolEnv"),
      g.get("keynumToVolEnvDecay"),
    );
  },
  initialAttenuation: (p, g) => {
    p.initialAttenuation = g.get("initialAttenuation");
  },
  coarseTune: (p, g, _key, _originalPitch, pitchCorrection) => {
    p.detune = getDetune(pitchCorrection, g);
  },
  fineTune: (p, g, _key, _originalPitch, pitchCorrection) => {
    p.detune = getDetune(pitchCorrection, g);
  },
  scaleTuning: (p, g, key, originalPitch) => {
    p.playbackRate = getPlaybackRate(key, originalPitch, g);
  },
} as Record<ValueGeneratorKey, VoiceParamsHandlerFn>;

// Full interpreted VoiceParams for a voice at its current controller state
// (modulator application + SF2 §9.5 clamping is done by Voice itself;
// this only converts the resulting raw values into playback units).
export function getVoiceParams(
  voice: Voice,
  controllerState: Float32Array,
): VoiceParams {
  const key = voice.key;
  const sampleHeader = voice.sampleHeader;
  const staticGenerators = voice.generators;
  const params: Partial<VoiceParams> = {
    start: staticGenerators.get("startAddrsCoarseOffset") * 32768 +
      staticGenerators.get("startAddrsOffset"),
    end: staticGenerators.get("endAddrsCoarseOffset") * 32768 +
      staticGenerators.get("endAddrsOffset"),
    loopStart: sampleHeader.loopStart +
      staticGenerators.get("startloopAddrsCoarseOffset") * 32768 +
      staticGenerators.get("startloopAddrsOffset"),
    loopEnd: sampleHeader.loopEnd +
      staticGenerators.get("endloopAddrsCoarseOffset") * 32768 +
      staticGenerators.get("endloopAddrsOffset"),
    instrument: staticGenerators.get("instrument"),
    sampleID: staticGenerators.get("sampleID"),
    sample: voice.sample,
    sampleRate: sampleHeader.sampleRate,
    sampleName: sampleHeader.sampleName,
    sampleModes: staticGenerators.get("sampleModes"),
    exclusiveClass: staticGenerators.get("exclusiveClass"),
  };
  // CC7/CC11 amplitude is owned by channel gain (updateChannelVolume,
  // mix gains, worklet voice gain: sf2VolumeExprGain / DEFAULT). The
  // CC7/CC11 modulator contribution is therefore stripped from
  // initialAttenuation below; leaving it in applied the square-law
  // drop twice (attenuation + channel gain) in none/note modes.
  //
  // Pitch wheel (controller type 14) is owned by channel.detune / the
  // almost-simple rate curve — same rationale as setPitchBend avoiding
  // applyVoiceParams(14). If transformAllParams sees a non-center wheel it
  // locks that bend into voiceParams.detune for the whole note, so mid-note
  // returns to center never fully unbend (onset-bent chunk/note failure).
  const stateForMods = controllerState.slice();
  stateForMods[14] = 8192 / 16383; // center: strip pitch-wheel modulators
  // transformAllParams returns voice.generators by reference when no
  // controller is active. Clone before the EMU rewrite so we never mutate
  // the voice's static zone store.
  const transformed = voice.transformAllParams(stateForMods);
  // transformAllParams returns voice.generators by reference when no
  // controller is active. Clone before the EMU rewrite so we never
  // mutate the voice's static zone store.
  const generators = transformed === staticGenerators
    ? staticGenerators.clone()
    : transformed;

  // EMU8k/10k / FluidSynth compatibility for initialAttenuation.
  //
  // SF2.01 defines initialAttenuation in centibels (1 cB = 0.1 dB), and the
  // final amplitude conversion remains 10^(cb/200) via cbToRatio().
  // Creative's EMU8000 hardware, however, applied only ~0.4× that scale to the
  // *static* generator values written in the SoundFont (preset/instrument
  // zones). Most banks (including GeneralUser GS) were authored against that
  // EMU response. FluidSynth mirrors the hardware at load time
  // (fluid_defsfont.c: EMU_ATTENUATION_FACTOR = 0.4 applied to gen.val only).
  //
  // Modulator contributions (e.g. default velocity→attenuation amount 960)
  // are NOT scaled — they stay full-scale, matching FluidSynth.
  //
  // effective = staticAtten * 0.4 + (afterModulators - staticAtten)
  {
    const staticAtten = staticGenerators.get("initialAttenuation");
    // Measure attenuation with CC7/CC11 at the GM defaults (100/127),
    // where channel gain (sf2VolumeExprGain / DEFAULT) is 1, so
    // modDelta keeps only the default-level CC7/CC11 contribution and
    // channel gain carries every deviation from it. Stripping to
    // CC7=127 instead would raise every render by the 41.5 cB default
    // contribution vs FluidSynth. This also strips CC7/CC11
    // amount-source dependence beyond the defaults, which channel
    // gain cannot reproduce (rare in banks; FluidSynth would apply it).
    const stateBase = stateForMods.slice();
    stateBase[128 + 7] = DEFAULT_VOLUME_MSB;
    stateBase[128 + 11] = DEFAULT_EXPRESSION_MSB;
    const attAtBase = voice.transformAllParams(stateBase)
      .get("initialAttenuation");
    const modDelta = attAtBase - staticAtten;
    generators.set("initialAttenuation", staticAtten * 0.4 + modDelta);
  }

  for (let i = 0; i < ValueGeneratorKeys.length; i++) {
    const generatorKey = ValueGeneratorKeys[i];
    voiceParamsHandlerFns[generatorKey](
      params,
      generators,
      key,
      sampleHeader.originalPitch,
      sampleHeader.pitchCorrection,
    );
  }
  return params as VoiceParams;
}

// Interpreted VoiceParams fields affected by a single controller change
// (e.g. one MIDI CC), for incremental updates instead of recomputing every
// field on every controller message.
export function getVoiceParamsForController(
  voice: Voice,
  controllerType: number,
  controllerState: Float32Array,
): Partial<VoiceParams> {
  const params: Partial<VoiceParams> = {};
  // Volume/expression (CC7/CC11) amplitude is owned by channel gain
  // (sf2VolumeExprGain). Skip per-voice atten updates for those controllers.
  if (controllerType === 128 + 7 || controllerType === 128 + 11) {
    return params;
  }
  const updatedParams = voice.transformParams(controllerType, controllerState);
  const updatedKeys = Object.keys(updatedParams) as ValueGeneratorKey[];
  if (updatedKeys.length === 0) return params;
  const generators = voice.generators.clone();
  for (let i = 0; i < updatedKeys.length; i++) {
    const generatorKey = updatedKeys[i];
    generators.set(generatorKey, updatedParams[generatorKey]!);
  }

  // Same EMU static-atten scale as getVoiceParams (see comment there).
  // Only rewrite when this controller path touched initialAttenuation.
  if (
    Object.prototype.hasOwnProperty.call(updatedParams, "initialAttenuation")
  ) {
    const staticAtten = voice.generators.get("initialAttenuation");
    const afterMod = updatedParams.initialAttenuation!;
    const modDelta = afterMod - staticAtten;
    const scaled = staticAtten * 0.4 + modDelta;
    updatedParams.initialAttenuation = scaled;
    generators.set("initialAttenuation", scaled);
  }

  const key = voice.key;
  const sampleHeader = voice.sampleHeader;
  for (let i = 0; i < updatedKeys.length; i++) {
    voiceParamsHandlerFns[updatedKeys[i]](
      params,
      generators,
      key,
      sampleHeader.originalPitch,
      sampleHeader.pitchCorrection,
    );
  }
  return params;
}

const _f64Buf = new ArrayBuffer(8);
const _f64Array = new Float64Array(_f64Buf);
const _u64Array = new BigUint64Array(_f64Buf);
export function f64ToBigInt(value: number): bigint {
  _f64Array[0] = value;
  return _u64Array[0];
}

let decoderPromise: Promise<OggVorbisDecoderWebWorker> | null = null;
let decoderQueue: Promise<void> = Promise.resolve();

function initDecoder(): Promise<OggVorbisDecoderWebWorker> {
  if (!decoderPromise) {
    const instance = new OggVorbisDecoderWebWorker();
    decoderPromise = instance.ready.then(() => instance);
  }
  return decoderPromise;
}

export class Note {
  // Widened to unknown so GM2/Midy can declare a more specific player
  // subtype (a generic Player<TNote,TChannel> can't be soundly widened to
  // a fixed BasePlayer<Note,Channel<Note>> here because subclass methods take
  // TNote/TChannel contravariantly). Access via the local casts below.
  player?: unknown;
  noteNumber: number;
  velocity: number;
  startTime: number;
  ready: Promise<void>;
  resolveReady!: () => void;
  voice: Voice | null = null;
  voiceParams: VoiceParams | null = null;
  adjustedBaseFreq: number = 20000;
  // SF2 filter DC-gain compensation (1/√Q). Multiplied into the volume
  // envelope so resonance does not raise overall level (SF2 §8.1.3).
  filterDcGain: number = 1;
  index: number = -1;
  ending: boolean = false;
  // True when ending was set by a scheduled note-off (release deferred via
  // note.ready), as opposed to a hard stop (stop/pause/steal). Async setup
  // that finishes after a scheduled note-off must still build and route the
  // note so it sounds until its release time.
  releaseScheduled: boolean = false;
  bufferSource: AudioBufferSourceNode | null = null;
  volumeNode: GainNode | null = null;
  timelineIndex: number | null = null;
  renderedBuffer: RenderedBuffer | null = null;
  fullCacheVoiceId: number | null = null;
  filterEnvelopeNode: BiquadFilterNode | null = null;
  volumeEnvelopeNode: GainNode | null = null;
  // Per-voice SF2 pan (zone pan generator). Splits volumeNode into L/R so
  // stereo-sample pairs (hard L/R) sum like FluidSynth instead of both
  // sitting at channel-center equal-power.
  panGainL: GainNode | null = null;
  panGainR: GainNode | null = null;
  modLfo: OscillatorNode | null = null;
  modLfoToPitch: GainNode | null = null;
  modLfoToFilterFc: GainNode | null = null;
  modLfoToVolume: GainNode | null = null;
  // Vibrato LFO (SF2 vibLFO) — pitch only. Default CC1 modulator targets this.
  vibLfo: OscillatorNode | null = null;
  vibLfoToPitch: GainNode | null = null;
  // Set by Player when a note is absorbed into an offline segment/chunk tile
  // buffer (no per-note AudioBufferSourceNode). BasePlayer treats these as no-ops.
  isTiledGhost: boolean = false;
  tiledNoteDuration: number = 0;
  // True after noteOff was deferred because the sustain pedal is down.
  // Counts toward maxPedalVoices (not merely "pedal was on at noteOn").
  heldByPedal: boolean = false;
  audioBufferId?: number;
  // Polyphonic key pressure (MIDI poly aftertouch), 0-127. Only meaningful
  // for subclasses (e.g. Midy's) whose Channel actually tracks/updates it
  // via setPolyphonicKeyPressure; stays 0 and unused otherwise.
  pressure: number = 0;
  // Shared by every SF2 zone/layer created by a single noteOn. noteOff is
  // FIFO across groups (stacked same-pitch noteOns) but releases every
  // non-ending layer of the oldest group together.
  noteGroupId: number = 0;
  /** Voice id inside WorkletEngine when cacheMode === "worklet". */
  workletVoiceId: number | null = null;
  /**
   * Worklet param updates (CC7/CC11/pan/pitchbend/sends) received
   * before the worklet voice exists. Timeline lookahead can process
   * a CC while the note's async setup is still pending; flushed by
   * the worklet noteOn path once the voiceId is assigned.
   */
  workletPendingParams: {
    when: number;
    gain?: number;
    pan?: number;
    playbackRate?: number;
    revSend?: number;
    choSend?: number;
    delSend?: number;
    vibLfoToPitch?: number;
  }[] | null = null;
  /**
   * Set by hard steal / force-stop paths. Distinct from lookAhead noteOff
   * (ending only): a killed note must not start a worklet voice after a
   * late sample upload.
   */
  killed: boolean = false;

  constructor(noteNumber: number, velocity: number, startTime: number) {
    this.noteNumber = noteNumber;
    this.velocity = velocity;
    this.startTime = startTime;
    this.ready = new Promise((resolve) => {
      this.resolveReady = resolve;
    });
  }
}

type ChannelSettings = typeof BasePlayer.channelSettings;
type ChannelAudioNodes = ReturnType<BasePlayer["createChannelAudioNodes"]>;

export class Channel<TNote extends Note = Note> {
  // See Note.player above for why this is unknown rather than
  // BasePlayer<TNote, Channel<TNote>>.
  player!: unknown;
  // Every Channel<TNote> is always constructed by, and only by, a matching
  // BasePlayer<TNote, ...> (see Player.createChannels / createChannelInstance),
  // so this cast is safe by construction even though TypeScript can't prove
  // it generically. This is the single place that assertion is made; every
  // other place that needs the owning player (in this class, its
  // subclasses, or the default handlers below) should read
  // `channel.typedPlayer` instead of casting `channel.player` itself.
  get typedPlayer(): BasePlayer<TNote, Channel<TNote>> {
    return this.player as BasePlayer<TNote, Channel<TNote>>;
  }
  gainL!: GainNode;
  gainR!: GainNode;
  merger!: ChannelMergerNode;
  isDrum: boolean = false;
  channelNumber: number = 0;
  programNumber: number = 0;
  detune: number = 0;
  dataMSB: number = 0;
  dataLSB: number = 0;
  rpnMSB: number = 127;
  rpnLSB: number = 127;
  modulationDepthRange: number = 50;
  activeNotes: (TNote[] | undefined)[] = new Array(128);
  sustainNotes: TNote[] = [];
  state!: ControllerState;

  constructor(
    channelNumber: number,
    settings: ChannelSettings,
    audioNodes?: ChannelAudioNodes,
  ) {
    this.channelNumber = channelNumber;
    Object.assign(this, settings);
    this.state = new ControllerState();
    if (audioNodes) Object.assign(this, audioNodes);
  }

  resetSettings(settings: ChannelSettings): void {
    Object.assign(this, settings);
  }

  processScheduledNotes(
    callback: (note: TNote) => void | Promise<void>,
  ): Promise<void[]> {
    const tasks: Promise<void>[] = [];
    for (let i = 0; i < 128; i++) {
      const stack = this.activeNotes[i];
      if (!stack) continue;
      for (let j = 0; j < stack.length; j++) {
        const note = stack[j];
        if (note.ending) continue;
        tasks.push(note.ready.then(() => callback(note)));
      }
    }
    return Promise.all(tasks);
  }

  processActiveNotes(
    scheduleTime: number,
    callback: (note: TNote) => void | Promise<void>,
  ): Promise<void[]> {
    const tasks: Promise<void>[] = [];
    for (let i = 0; i < 128; i++) {
      const stack = this.activeNotes[i];
      if (!stack) continue;
      for (let j = 0; j < stack.length; j++) {
        const note = stack[j];
        if (note.ending) continue;
        if (scheduleTime < note.startTime) continue;
        tasks.push(note.ready.then(() => callback(note)));
      }
    }
    return Promise.all(tasks);
  }

  async noteOn(
    noteNumber: number,
    velocity: number,
    startTime: number | undefined,
    note?: TNote,
  ): Promise<TNote | void> {
    return await this.typedPlayer.noteOnChannel(
      this,
      noteNumber,
      velocity,
      startTime,
      note,
    );
  }

  async noteOff(
    noteNumber: number,
    velocity: number,
    endTime: number | undefined,
    force: boolean = false,
  ): Promise<void> {
    const player = this.typedPlayer;
    const t: number = endTime ?? player.audioContext.currentTime;
    return await player.noteOffChannel(this, noteNumber, velocity, t, force);
  }

  setProgramChange(programNumber: number): void {
    this.programNumber = programNumber;
  }

  setPitchBend(value: number, scheduleTime?: number): void {
    const player = this.typedPlayer;
    const t: number = scheduleTime ?? player.audioContext.currentTime;
    const state = this.state;
    // Signed scale must match both prev and next:
    //   signed = (absolute - 8192) / 8192
    // Previously prev used (norm*2-1) while next used (abs-8192)/8192, which
    // drifted detune vs absolute reconstruction (almost-simple rate curve).
    const prevAbs = state.pitchWheel * 16383;
    const prev = (prevAbs - 8192) / 8192;
    const next = (value - 8192) / 8192;
    state.pitchWheel = value / 16383;
    this.detune += (next - prev) * state.pitchWheelSensitivity * 12800;
    // Apply via channel.detune → setDetune only. Calling applyVoiceParams(14)
    // would also run SF2 pitch-wheel modulators into voiceParams.detune and
    // double the bend (±2 semitones → ±4).
    player.updateChannelDetune(this, t);
  }

  setControlChange(
    controllerType: number,
    value: number,
    scheduleTime?: number,
  ): void | Promise<void> {
    const player = this.typedPlayer;
    const t: number = scheduleTime ?? player.audioContext.currentTime;
    const handler = player.controlChangeHandlers[controllerType];
    if (handler) {
      const ret = handler.call(player, this, value, t) as unknown;
      player.applyVoiceParams(this, controllerType + 128, t);
      // setSustainPedal / setSostenutoPedal are async — offline timeline must
      // await so pedal-up release runs before subsequent events / render.
      if (ret != null && typeof (ret as Promise<void>).then === "function") {
        return ret as Promise<void>;
      }
    } else if (player.debug) {
      console.warn(
        `Unsupported Control change: controllerType=${controllerType} value=${value}`,
      );
    }
  }

  setModulationDepth(value: number, scheduleTime?: number): void {
    const player = this.typedPlayer;
    const t: number = scheduleTime ?? player.audioContext.currentTime;
    this.state.modulationDepthMSB = value / 127;
    player.updateModulation(this, t);
  }

  setVolume(value: number, scheduleTime?: number): void {
    const player = this.typedPlayer;
    const t: number = scheduleTime ?? player.audioContext.currentTime;
    this.state.volumeMSB = value / 127;
    player.updateChannelVolume(this, t);
  }

  setPan(value: number, scheduleTime?: number): void {
    const player = this.typedPlayer;
    const t: number = scheduleTime ?? player.audioContext.currentTime;
    this.state.panMSB = value / 127;
    player.updateChannelVolume(this, t);
  }

  setExpression(value: number, scheduleTime?: number): void {
    const player = this.typedPlayer;
    const t: number = scheduleTime ?? player.audioContext.currentTime;
    this.state.expressionMSB = value / 127;
    player.updateChannelVolume(this, t);
  }

  async setSustainPedal(value: number, scheduleTime?: number): Promise<void> {
    const player = this.typedPlayer;
    if (this.isDrum) return;
    const state = this.state;
    const prevValue = state.sustainPedal;
    state.sustainPedal = value / 127;
    if (64 <= value) {
      if (prevValue < 0.5) {
        await this.processScheduledNotes((note) => {
          this.sustainNotes.push(note);
        });
      }
    } else {
      const t: number = scheduleTime ?? player.audioContext.currentTime;
      const rel = player.releaseSustainPedal(this, value, t);
      await Promise.all(rel.map((p) => Promise.resolve(p)));
    }
  }

  dataEntryMSB(value: number, scheduleTime?: number): void {
    this.dataMSB = value;
    this.handleRPN(scheduleTime);
  }

  dataEntryLSB(value: number, scheduleTime?: number): void {
    this.dataLSB = value;
    this.handleRPN(scheduleTime);
  }

  setRPNMSB(value: number): void {
    this.rpnMSB = value;
  }

  setRPNLSB(value: number): void {
    this.rpnLSB = value;
  }

  handleRPN(scheduleTime?: number): void {
    const rpn = this.rpnMSB * 128 + this.rpnLSB;
    switch (rpn) {
      case 0:
        this.handlePitchBendRangeRPN(scheduleTime);
        break;
      case 16383: // NULL
        break;
      default:
        if (this.typedPlayer.debug) {
          console.warn(
            `Channel ${this.channelNumber}: Unsupported RPN MSB=${this.rpnMSB} LSB=${this.rpnLSB}`,
          );
        }
    }
  }

  limitData(
    minMSB: number,
    maxMSB: number,
    minLSB: number,
    maxLSB: number,
  ): void {
    if (maxLSB < this.dataLSB) {
      this.dataMSB++;
      this.dataLSB = minLSB;
    } else if (this.dataLSB < 0) {
      this.dataMSB--;
      this.dataLSB = maxLSB;
    }
    if (maxMSB < this.dataMSB) {
      this.dataMSB = maxMSB;
      this.dataLSB = maxLSB;
    } else if (this.dataMSB < 0) {
      this.dataMSB = minMSB;
      this.dataLSB = minLSB;
    }
  }

  handlePitchBendRangeRPN(scheduleTime?: number): void {
    this.limitData(0, 127, 0, 127);
    const pitchBendRange = (this.dataMSB + this.dataLSB / 128) * 100;
    this.setPitchBendRange(pitchBendRange, scheduleTime);
  }

  setPitchBendRange(value: number, scheduleTime?: number): void {
    const player = this.typedPlayer;
    const t: number = scheduleTime ?? player.audioContext.currentTime;
    const state = this.state;
    const prev = state.pitchWheelSensitivity;
    const next = value / 12800;
    state.pitchWheelSensitivity = next;
    const wheelSigned = (state.pitchWheel * 16383 - 8192) / 8192;
    this.detune += wheelSigned * (next - prev) * 12800;
    player.updateChannelDetune(this, t);
    player.applyVoiceParams(this, 16, t);
  }

  allSoundOff(scheduleTime?: number): Promise<void[]> {
    const player = this.typedPlayer;
    const t: number = scheduleTime ?? player.audioContext.currentTime;
    const promises: Promise<void>[] = [];
    this.processActiveNotes(t, (note) => {
      promises.push(player.soundOffNote(note, t));
    });
    return Promise.all(promises);
  }

  // https://amei.or.jp/midistandardcommittee/Recommended_Practice/e/rp15.pdf
  resetAllControllers(scheduleTime?: number): void {
    const player = this.typedPlayer;
    const keys = [
      "pitchWheel",
      "expressionMSB",
      "modulationDepthMSB",
      "sustainPedal",
    ] as const;
    const state = this.state;
    for (let i = 0; i < keys.length; i++) {
      const key = keys[i];
      const { type, defaultValue } = defaultControllerState[key];
      if (128 <= type) {
        this.setControlChange(
          type - 128,
          Math.ceil(defaultValue * 127),
          scheduleTime,
        );
      } else {
        // pitchWheel is applied absolutely via setPitchBend below — do not
        // poke state first or the delta becomes 0 and residual detune sticks.
        if (key === "pitchWheel") continue;
        state[key] = defaultValue;
      }
    }
    this.setPitchBend(8192, scheduleTime);
    const settingTypes = ["rpnMSB", "rpnLSB"] as const;
    const channelSettings =
      (player.constructor as typeof BasePlayer).channelSettings;
    for (let i = 0; i < settingTypes.length; i++) {
      const key = settingTypes[i];
      this[key] = channelSettings[key];
    }
  }

  resetChannelStates(scheduleTime?: number): void {
    const player = this.typedPlayer;
    const t: number = scheduleTime ?? player.audioContext.currentTime;
    const state = this.state;
    const keys = Object.keys(
      defaultControllerState,
    ) as (keyof typeof defaultControllerState)[];
    for (let i = 0; i < keys.length; i++) {
      const key = keys[i];
      const { type, defaultValue } = defaultControllerState[key];
      if (128 <= type) {
        this.setControlChange(
          type - 128,
          Math.ceil(defaultValue * 127),
          t,
        );
      } else {
        state[key] = defaultValue;
      }
    }
    this.resetSettings(
      (player.constructor as typeof BasePlayer).channelSettings,
    );
    // setPitchBend is delta-based against state.pitchWheel. Assigning the
    // default wheel above does not undo cents already accumulated in
    // channel.detune (cacheVoiceIds walk, live playback, seek). Force an
    // absolute baseline so GM1SystemOn / seek rebuild starts clean.
    this.detune = 0;
    player.updateChannelDetune(this, t);
  }

  allNotesOff(scheduleTime?: number): Promise<void[]> {
    const player = this.typedPlayer;
    const t: number = scheduleTime ?? player.audioContext.currentTime;
    const promises: Promise<void>[] = [];
    this.processActiveNotes(t, (note) => {
      // https://amei.or.jp/midistandardcommittee/Recommended_Practice/e/rp15.pdf
      const promise = this.noteOff(note.noteNumber, 0, t, true);
      if (promise !== undefined) promises.push(promise);
    });
    this.sustainNotes = [];
    return Promise.all(promises);
  }
}

// Default GM drum-map exclusive groups (hi-hat, whistle, guiro, cuica, triangle).
// Exposed as an instance field on Player so subclasses can replace or clear
// the table (MidyGM1 uses an all-zero table and relies only on SF2 exclusiveClass).
const DEFAULT_DRUM_EXCLUSIVE_CLASS_COUNT = 5;
function createDefaultDrumExclusiveClasses(): Uint8Array {
  const t = new Uint8Array(128);
  t[42] = 1;
  t[44] = 1;
  t[46] = 1; // HH
  t[71] = 2;
  t[72] = 2; // Whistle
  t[73] = 3;
  t[74] = 3; // Guiro
  t[78] = 4;
  t[79] = 4; // Cuica
  t[80] = 5;
  t[81] = 5; // Triangle
  return t;
}

// normalized to 0-1 for use with the SF2 modulator model
const defaultControllerState = {
  noteOnVelocity: { type: 2, defaultValue: 0 },
  noteOnKeyNumber: { type: 3, defaultValue: 0 },
  pitchWheel: { type: 14, defaultValue: 8192 / 16383 },
  pitchWheelSensitivity: { type: 16, defaultValue: 2 / 128 },
  link: { type: 127, defaultValue: 0 },
  modulationDepthMSB: { type: 128 + 1, defaultValue: 0 },
  // dataMSB: { type: 128 + 6, defaultValue: 0, },
  volumeMSB: { type: 128 + 7, defaultValue: 100 / 127 },
  panMSB: { type: 128 + 10, defaultValue: 64 / 127 },
  expressionMSB: { type: 128 + 11, defaultValue: 1 },
  // dataLSB: { type: 128 + 38, defaultValue: 0, },
  sustainPedal: { type: 128 + 64, defaultValue: 0 },
  // rpnLSB: { type: 128 + 100, defaultValue: 127 },
  // rpnMSB: { type: 128 + 101, defaultValue: 127 },
  // allSoundOff: { type: 128 + 120, defaultValue: 0 },
  // resetAllControllers: { type: 128 + 121, defaultValue: 0 },
  // allNotesOff: { type: 128 + 123, defaultValue: 0 },
};

const defaultControllerStateArray = new Float32Array(256);
{
  const defs = Object.values(defaultControllerState);
  for (let i = 0; i < defs.length; i++) {
    const { type, defaultValue } = defs[i];
    defaultControllerStateArray[type] = defaultValue;
  }
}

export class ControllerState {
  array: Float32Array = new Float32Array(256);

  get noteOnVelocity(): number {
    return this.array[2];
  }
  set noteOnVelocity(value: number) {
    this.array[2] = value;
  }

  get noteOnKeyNumber(): number {
    return this.array[3];
  }
  set noteOnKeyNumber(value: number) {
    this.array[3] = value;
  }

  get pitchWheel(): number {
    return this.array[14];
  }
  set pitchWheel(value: number) {
    this.array[14] = value;
  }

  get pitchWheelSensitivity(): number {
    return this.array[16];
  }
  set pitchWheelSensitivity(value: number) {
    this.array[16] = value;
  }

  get link(): number {
    return this.array[127];
  }
  set link(value: number) {
    this.array[127] = value;
  }

  get modulationDepthMSB(): number {
    return this.array[128 + 1];
  }
  set modulationDepthMSB(value: number) {
    this.array[128 + 1] = value;
  }

  get volumeMSB(): number {
    return this.array[128 + 7];
  }
  set volumeMSB(value: number) {
    this.array[128 + 7] = value;
  }

  get panMSB(): number {
    return this.array[128 + 10];
  }
  set panMSB(value: number) {
    this.array[128 + 10] = value;
  }

  get expressionMSB(): number {
    return this.array[128 + 11];
  }
  set expressionMSB(value: number) {
    this.array[128 + 11] = value;
  }

  get sustainPedal(): number {
    return this.array[128 + 64];
  }
  set sustainPedal(value: number) {
    this.array[128 + 64] = value;
  }

  constructor() {
    this.array.set(defaultControllerStateArray);
  }
}

const volumeEnvelopeKeys = [
  "delayVolEnv",
  "attackVolEnv",
  "holdVolEnv",
  "decayVolEnv",
  "sustainVolEnv",
  "releaseVolEnv",
  "initialAttenuation",
];
export const volumeEnvelopeKeySet = new Set(volumeEnvelopeKeys);
const filterEnvelopeKeys = [
  "modEnvToPitch",
  "initialFilterFc",
  "modEnvToFilterFc",
  "delayModEnv",
  "attackModEnv",
  "holdModEnv",
  "decayModEnv",
  "sustainModEnv",
];
export const filterEnvelopeKeySet = new Set(filterEnvelopeKeys);
const pitchEnvelopeKeys = [
  "modEnvToPitch",
  "delayModEnv",
  "attackModEnv",
  "holdModEnv",
  "decayModEnv",
  "sustainModEnv",
  "playbackRate",
];
export const pitchEnvelopeKeySet = new Set(pitchEnvelopeKeys);

export class RenderedBuffer {
  buffer: AudioBuffer;
  isLoop: boolean;
  isFull: boolean;
  adsDuration?: number;
  loopStart?: number;
  loopDuration?: number;
  noteDuration?: number;
  releaseDuration?: number;

  constructor(buffer: AudioBuffer, meta: {
    isLoop?: boolean;
    isFull?: boolean;
    adsDuration?: number;
    loopStart?: number;
    loopDuration?: number;
    noteDuration?: number;
    releaseDuration?: number;
  } = {}) {
    this.buffer = buffer;
    this.isLoop = meta.isLoop ?? false;
    this.isFull = meta.isFull ?? false;
    this.adsDuration = meta.adsDuration;
    this.loopStart = meta.loopStart;
    this.loopDuration = meta.loopDuration;
    this.noteDuration = meta.noteDuration;
    this.releaseDuration = meta.releaseDuration;
  }
}

// SF2 centibel → amplitude ratio: 10^(cb/200) (1 cB = 0.1 dB).
// Do NOT change this to /500 for "EMU compatibility". FluidSynth applies the
// 0.4 EMU factor only to the static initialAttenuation generator value at
// load time (see getVoiceParams), then still converts with /200 here.
// Scaling this function would also weaken velocity modulators and break
// absolute levels vs FluidSynth.
export function cbToRatio(cb: number): number {
  return Math.pow(10, cb / 200);
}

// SF2 / FluidSynth CC7/CC11 → attenuation (amount 960, unipolar, negative,
// concave). FluidSynth fluid_conv.c builds the table as
//   x = -20/96 * log10((i/127)²) = -40/96 * log10(i/127)
// for the negative-direction lookup — equivalent to amplitude (cc/127)².
// Returns attenuation in centibels.
export function sf2VolumeAttenCb(norm: number): number {
  const x = Math.max(0, Math.min(1, norm));
  if (x <= 0) return 960;
  if (x >= 1) return 0;
  const normalized = Math.min(1, -(40 / 96) * Math.log10(x));
  return 960 * normalized;
}

// Linear amplitude from MIDI volume/expression norms (each 0..1).
// With the FluidSynth concave above this equals vol² * expr².
// NOTE: This is the fluid_conv.c square-law table. SF2 *default modulators*
// for CC7/CC11 use a different concave (type=1, unipolar, negative) whose
// primary is -(20/96)*log10(norm) — see sf2ModulatorVolumeExprGain.
export function sf2VolumeExprGain(volNorm: number, exprNorm: number): number {
  return cbToRatio(-(sf2VolumeAttenCb(volNorm) + sf2VolumeAttenCb(exprNorm)));
}

/** GM default Volume MSB (CC7 = 100). */
export const DEFAULT_VOLUME_MSB = defaultControllerState.volumeMSB.defaultValue;
/** GM default Expression MSB (CC11 = 127). */
export const DEFAULT_EXPRESSION_MSB =
  defaultControllerState.expressionMSB.defaultValue;
/** GM default vol×expr gain. Channel mid-note gain is relative to this. */
export const DEFAULT_SF2_VOLUME_EXPR_GAIN = sf2VolumeExprGain(
  DEFAULT_VOLUME_MSB,
  DEFAULT_EXPRESSION_MSB,
);

// Attenuation (cB) from one unipolar-negative-concave SF2 modulator with
// amount 960 — same primary as ModulatorSource.map() type=1, direction=1
// polarity=0: after direction flip, primary = -(20/96)*log10(norm).
// Used by the default MIDI volume (CC7) and expression (CC11) modulators.
export function sf2ModulatorVolumeAttenCb(norm: number): number {
  const x = Math.max(0, Math.min(1, norm));
  if (x <= 0) return 960;
  if (x >= 1) return 0;
  // map: v = 1 - x; concave = -(20/96)*log10(1 - v) = -(20/96)*log10(x)
  const primary = Math.min(1, -(20 / 96) * Math.log10(x));
  return 960 * primary;
}

// Channel / bake amplitude matching SF2 default vol+expr modulators
// (and therefore FluidSynth's modulator path). Prefer this over
// sf2VolumeExprGain whenever channel owns CC7/CC11 so absolute levels
// match the modulator-only path (e96bab8) without double application.
export function sf2ModulatorVolumeExprGain(
  volNorm: number,
  exprNorm: number,
): number {
  return cbToRatio(
    -(sf2ModulatorVolumeAttenCb(volNorm) + sf2ModulatorVolumeAttenCb(exprNorm)),
  );
}

// https://www.synthfont.com/sfspec24.pdf
// SF2 spec (decayVolEnv/decayModEnv/releaseVolEnv/releaseModEnv):
// both the decay and release phase timecent values are defined as
// "the time ... for a 100dB decrease in level, or a 100% decrease in
// filter cutoff frequency ... from the maximum value to the minimum
// value" (decay), and "the time spent in release phase until 100dB
// attenuation [or, for the Modulation Envelope, zero value] were reached"
// starting from full scale (release). Both reference the same 100dB/100%
// change from full scale, so decay and release share one curve constant
// — used for both the Volume and Modulation envelopes.
// EMU8000 / FluidSynth peak attenuation is 960 cB (96 dB), not the
// SF2 text's 1000 cB: envelope decay/release fall 96 dB over the
// generator time (FluidSynth FLUID_PEAK_ATTENUATION). Sustain levels
// likewise scale by 960 (cbToRatio(-960 * sustainVolEnv)).
export const envelopeCurve = 1 / (-Math.log(cbToRatio(-960)));

// https://www.synthfont.com/sfspec24.pdf
// SF2 spec's defined maximum (and default) value for the initialFilterFc
// generator: 13500 cents (≈19913Hz via centToHz, see clampCutoffFrequency).
// The spec treats this as "no filtering" / fully open by convention
export const FULLY_OPEN_FILTER_CENTS = 13500;

// SF2 initialFilterQ is in centibels (cB) above DC gain (§8.1.3).
//
// Web Audio / Chromium lowpass treats BiquadFilterNode.Q as resonance in *dB*
// (not linear Q). Chromium SetLowpassParams does:
//   Q_lin = 10^(resonanceDb/20);  α = sin(ω0)/(2*Q_lin);  // RBJ
// See third_party/blink/renderer/platform/audio/biquad.cc.
//
// TypedArray bake must use the same Q_lin. Callers:
//   - BiquadFilterNode: pass resonanceDb as Q
//   - renderSampleTypedArray: pass q (linear) into biquadLowpassCoeffs
//
//   resonanceDb = cB/10 - 3.01
//   q_lin       = 10^(resonanceDb/20)
//   dcGain      = 1/√q_lin   // keep resonant peaks from raising overall level
//
// The -3.01 shift is the EMU/FluidSynth convention (fluid_iir_filter
// q_from_dB): SF2 Q in dB is the resonance peak height above the
// non-resonant response, so Q=0dB means q_lin=1/√2 (Butterworth, no
// hump, -3dB at Fc) rather than q_lin=1. Without the shift the peak
// sits ~1.5dB too high at Q=100cB and ~1.3dB at Q=200cB when Fc is
// near a strong partial (measured against FluidSynth).
export function sf2FilterQ(
  centibels: number,
): { q: number; resonanceDb: number; dcGain: number } {
  let resonanceDb = centibels / 10;
  if (resonanceDb < 0) resonanceDb = 0;
  if (resonanceDb > 96) resonanceDb = 96;
  resonanceDb -= 3.01;
  const qLin = Math.pow(10, resonanceDb / 20);
  const q = Math.max(0.001, qLin);
  const dcGain = 1 / Math.sqrt(q);
  return { q, resonanceDb, dcGain };
}

// True when the lowpass can still shape the signal. SF2: no effect only
// when Fc ≥ ~20 kHz and Q ≤ 0.
export function isFilterAudible(
  initialFilterFc: number,
  initialFilterQ: number,
  modEnvToFilterFc: number,
): boolean {
  return modEnvToFilterFc !== 0 ||
    initialFilterFc < FULLY_OPEN_FILTER_CENTS ||
    initialFilterQ > 0;
}

export interface TimelineEvent {
  type: string;
  ticks: number;
  startTime: number;
  channel?: number;
  noteNumber?: number;
  velocity?: number;
  controllerType?: number;
  programNumber?: number;
  value?: number;
  data?: ArrayLike<number>;
  microsecondsPerBeat?: number;
}

export type MessageHandler = (bytes: Uint8Array, time: number) => void;
export type ControlChangeHandler<
  TNote extends Note = Note,
  TChannel extends Channel<TNote> = Channel<TNote>,
> = (
  ch: TChannel,
  v: number,
  t: number,
) => void;
type VoiceParamsHandler<
  TNote extends Note = Note,
  TChannel extends Channel<TNote> = Channel<TNote>,
> = (
  channel: TChannel,
  note: TNote,
  scheduleTime: number,
) => void;

const voiceParamsHandlers: Record<string, VoiceParamsHandler> = {
  // SF2 mod LFO is driven by instrument generators, not gated by CC1.
  // CC1 (modulation wheel) drives vib LFO pitch via the default modulator
  // (and GM2 modulation depth range) — see updateModulation / setVibLfoToPitch.
  modLfoToPitch: (channel, note, t) => {
    channel.typedPlayer.setModLfoToPitch(channel, note, t);
  },
  vibLfoToPitch: (channel, note, t) => {
    channel.typedPlayer.setVibLfoToPitch(channel, note, t);
  },
  modLfoToFilterFc: (channel, note, t) => {
    channel.typedPlayer.setModLfoToFilterFc(channel, note, t);
  },
  modLfoToVolume: (channel, note, t) => {
    channel.typedPlayer.setModLfoToVolume(channel, note, t);
  },
  chorusEffectsSend: (_channel, _note, _t) => {},
  reverbEffectsSend: (_channel, _note, _t) => {},
  delayModLFO: (channel, note, _t) => {
    channel.typedPlayer.setDelayModLFO(note);
  },
  freqModLFO: (channel, note, t) => {
    channel.typedPlayer.setFreqModLFO(note, t);
  },
  delayVibLFO: (channel, note, _t) => {
    channel.typedPlayer.setDelayVibLFO(note);
  },
  freqVibLFO: (channel, note, t) => {
    channel.typedPlayer.setFreqVibLFO(note, t);
  },
  detune: (channel, note, t) => channel.typedPlayer.setDetune(channel, note, t),
};

const controlChangeHandlers: ControlChangeHandler[] = new Array(128);
controlChangeHandlers[1] = (ch, v, t) => ch.setModulationDepth(v, t);
controlChangeHandlers[6] = (ch, v, t) => ch.dataEntryMSB(v, t);
controlChangeHandlers[7] = (ch, v, t) => ch.setVolume(v, t);
controlChangeHandlers[10] = (ch, v, t) => ch.setPan(v, t);
controlChangeHandlers[11] = (ch, v, t) => ch.setExpression(v, t);
controlChangeHandlers[38] = (ch, v, t) => ch.dataEntryLSB(v, t);
controlChangeHandlers[64] = (ch, v, t) => ch.setSustainPedal(v, t);
controlChangeHandlers[100] = (ch, v, _t) => ch.setRPNLSB(v);
controlChangeHandlers[101] = (ch, v, _t) => ch.setRPNMSB(v);
controlChangeHandlers[120] = (ch, _v, t) => ch.allSoundOff(t);
controlChangeHandlers[121] = (ch, _v, t) => ch.resetAllControllers(t);
controlChangeHandlers[123] = (ch, _v, t) => ch.allNotesOff(t);

export class BasePlayer<
  TNote extends Note = Note,
  TChannel extends Channel<TNote> = Channel<TNote>,
> extends EventTarget {
  // https://pmc.ncbi.nlm.nih.gov/articles/PMC4191557/
  // Gap detection studies indicate humans detect temporal discontinuities
  // around 2–3 ms. Smoothing over ~4 ms is perceived as continuous.
  perceptualSmoothingTime: number = 0.004;
  mode: string = "GM1";
  numChannels: number = 16;
  ticksPerBeat: number = 120;
  totalTime: number = 0;
  noteCheckInterval: number = 0.1;
  drainTimeoutMs: number = 5000;
  lookAhead: number = 1;
  /** When true, emit diagnostic [midy] console logs (timing, cache, bake). Default false for release. */
  debug: boolean = false;
  startDelay: number = 0.5;
  startTime: number = 0;
  resumeTime: number = 0;
  soundFonts: SoundFont[] = [];
  soundFontTable: number[][] = (() => {
    const t = new Array<number[]>(128);
    for (let i = 0; i < 128; i++) t[i] = [];
    return t;
  })();
  voiceCounter: Map<number, number> = new Map();
  rawAudioBufferCache: Map<number, AudioBuffer | Promise<AudioBuffer>> =
    new Map();
  decodeMethod: string = "wasm-audio-decoders";
  isPlaying: boolean = false;
  isPausing: boolean = false;
  isPaused: boolean = false;
  isStopping: boolean = false;
  isSeeking: boolean = false;
  /**
   * True after playNotes/playAudioBuffer has armed startTime.
   * While isPlaying && !playbackClockArmed (tiled preroll), currentTime()
   * must not use a stale startTime.
   */
  playbackClockArmed: boolean = false;
  // Primary end marker is noteOff. Release-related controllers after the last
  // noteOff (sustain/sostenuto up, all-sound/notes-off) still count via
  // isTotalTimeEvent(); other trailing controllers (e.g. CC7 padding) do not.
  totalTimeEventTypes: Set<string> = new Set(["noteOff"]);
  /** CC numbers that can release held notes after the last noteOff. */
  postNoteOffControllerTypes: Set<number> = new Set([
    64, // sustain
    66, // sostenuto
    120, // all sound off
    121, // reset all controllers
    123, // all notes off
  ]);
  tempo: number = 1;
  loop: boolean = false;
  playPromise?: Promise<void>;
  timeline: TimelineEvent[] = [];
  notePromises: Promise<void>[] = [];
  soundingNotes: Set<TNote> = new Set();
  instruments: Set<string> = new Set();
  exclusiveClassNotes: ([TNote, TChannel] | null)[] = new Array(128);
  drumExclusiveClasses: Uint8Array = createDefaultDrumExclusiveClasses();
  drumExclusiveClassNotes: (TNote | null)[] = new Array(
    16 * DEFAULT_DRUM_EXCLUSIVE_CLASS_COUNT,
  );
  ignoreDrumNoteOff: boolean = true;
  noteAudioBufferIds: (number | undefined)[] = [];
  preloadEntries: { audioBufferId: number; voiceParams: VoiceParams }[] = [];
  // Soft limit on concurrent live voices (entries in soundingNotes).
  // Default 64. <= 0 means unlimited.
  // Not applied under OfflineAudioContext.
  maxVoices: number = 64;
  // Cap on voices kept alive only by the sustain pedal (noteOff already
  // received, heldByPedal). Keeps whole-song sustain from eating the entire
  // maxVoices budget. Default 32. <= 0 means unlimited.
  maxPedalVoices: number = 32;
  // Monotonic id assigned to each noteOn so multi-zone layers share a group
  // while stacked same-pitch noteOns stay distinct for FIFO noteOff.
  nextNoteGroupId: number = 1;
  // Max time to wait for natural note-release tails at song end before
  // force-stopping remaining notes. Also bounds
  // waitNotePromisesInterruptible so seek/pause/stop can break out of a
  // large pending-release backlog near the end of dense MIDI files.
  releaseGraceSec: number = 2;

  audioContext: AudioContext | OfflineAudioContext;
  masterVolume: GainNode;
  masterVolumeLocked: boolean = false;
  scheduler: GainNode | null;
  schedulerBuffer: AudioBuffer | null;
  pendingSchedulerSources: Set<AudioBufferSourceNode> = new Set();
  channels: TChannel[];
  messageHandlers: MessageHandler[];
  voiceParamsHandlers: Record<string, VoiceParamsHandler<TNote, TChannel>>;
  controlChangeHandlers: ControlChangeHandler<TNote, TChannel>[];
  // 1-sample buffer used only to detach large AudioBuffers from
  // AudioBufferSourceNode.buffer on stop/disconnect. On iOS Safari, clearing
  // the JS reference alone often does not release the underlying PCM until
  // the source node itself is torn down with buffer reassigned.
  private scratchBufferForNeuter: AudioBuffer | null = null;

  // SF2 LFO waveform: triangle starting at 0 rising (EMU8000 / FluidSynth),
  // matching triWave in player.ts and triWavePhase in the worklet. The
  // built-in OscillatorNode types cannot express this phase ("triangle"
  // starts at -1), so the realtime LFOs use a PeriodicWave built from the
  // triangle's Fourier series: (8/pi^2) * sum (-1)^k sin((2k+1)t)/(2k+1)^2.
  // With 128 coefficients the series stays within 0.32% of the exact
  // triangle (peak 0.9968); normalization is disabled so the amplitude
  // matches the TA/worklet paths instead of being rescaled to peak 1.
  private triangleLfoWave: PeriodicWave | null = null;

  protected getTriangleLfoWave(): PeriodicWave {
    if (!this.triangleLfoWave) {
      const n = 128;
      const real = new Float32Array(n);
      const imag = new Float32Array(n);
      const scale = 8 / (Math.PI * Math.PI);
      for (let h = 1; h < n; h += 2) {
        const k = (h - 1) / 2;
        imag[h] = scale * (k % 2 === 0 ? 1 : -1) / (h * h);
      }
      this.triangleLfoWave = this.audioContext.createPeriodicWave(
        real,
        imag,
        { disableNormalization: true },
      );
    }
    return this.triangleLfoWave;
  }

  static channelSettings = {
    detune: 0,
    programNumber: 0,
    dataMSB: 0,
    dataLSB: 0,
    rpnMSB: 127,
    rpnLSB: 127,
    modulationDepthRange: 50, // cent
  };

  constructor(
    audioContext: AudioContext | OfflineAudioContext,
    options?: {
      activeChannelNumbers?: Iterable<number>;
      offlineRenderOnly?: boolean;
    },
  ) {
    super();
    this.audioContext = audioContext;
    this.masterVolume = new GainNode(audioContext);
    const isOffline = audioContext instanceof OfflineAudioContext;
    if (isOffline) {
      this.scheduler = null;
      this.schedulerBuffer = null;
      this.messageHandlers = [];
    } else {
      this.scheduler = new GainNode(audioContext, { gain: 0 });
      this.schedulerBuffer = new AudioBuffer({
        length: 1,
        sampleRate: audioContext.sampleRate,
      });
      this.messageHandlers = this.createMessageHandlers();
    }
    this.voiceParamsHandlers = voiceParamsHandlers as unknown as Record<
      string,
      VoiceParamsHandler<TNote, TChannel>
    >;
    this.controlChangeHandlers =
      controlChangeHandlers as unknown as ControlChangeHandler<
        TNote,
        TChannel
      >[];
    const activeChannelNumbers = options?.activeChannelNumbers
      ? new Set(options.activeChannelNumbers)
      : undefined;
    this.channels = this.createChannels(
      activeChannelNumbers,
      options?.offlineRenderOnly === true,
    );
  }

  // Not called automatically by this constructor: subclasses that add their
  // own fields (e.g. Midy's reverb/chorus/delay effects, extra handler
  // tables) need those ready *before* this runs, since it wires the audio
  // graph to the destination and, for realtime contexts, fires
  // GM1SystemOn() — which, via the subclass's own override, may already
  // depend on those extra fields. So every concrete subclass's constructor
  // (MidyGMLite's, Midy's, ...) calls this itself as its last step.
  protected finishConstruction(
    audioContext: AudioContext | OfflineAudioContext,
    isOffline: boolean,
  ): void {
    this.masterVolume.connect(audioContext.destination);
    if (!isOffline) {
      this.scheduler!.connect(audioContext.destination);
      this.GM1SystemOn(audioContext.currentTime);
    } else {
      if (this.channels[9]) this.channels[9].isDrum = true;
    }
  }

  addSoundFont(soundFont: SoundFont): void {
    const index = this.soundFonts.length;
    this.soundFonts.push(soundFont);
    const presetHeaders = soundFont.presetHeaders;
    const soundFontTable = this.soundFontTable;
    for (let i = 0; i < presetHeaders.length; i++) {
      const { preset, bank } = presetHeaders[i];
      soundFontTable[preset][bank] = index;
    }
  }

  // Default fallback for split soundfonts in the form .../BBB/PPP.sf3.
  // - Melodic (bank != 128): .../BBB/PPP.sf3 → .../000/PPP.sf3
  // - Drums   (bank == 128): .../128/PPP.sf3 → .../128/000.sf3
  static defaultSoundFontFallback(url: string): string[] {
    const m = url.match(/^(.*)\/(\d{1,3})\/(\d{1,3})\.sf3$/i);
    if (!m) return [];
    const [, base, bank, prog] = m;
    const bankNum = Number(bank);
    const progNum = Number(prog);
    const progPadded = String(progNum).padStart(3, "0");
    if (bankNum === 128) {
      // Drum kits: fall back to Standard Kit (program 0) in bank 128
      if (progNum === 0) return [];
      return [`${base}/128/000.sf3`];
    }
    // Melodic: fall back to GM bank 0, same program
    if (bankNum === 0) return [];
    return [`${base}/000/${progPadded}.sf3`];
  }

  async toUint8Array(
    input: string | Uint8Array,
    options?: {
      // Candidate URLs to try when the primary URL fails.
      // Pass `null` to disable fallback. Defaults to
      // {@link BasePlayer.defaultSoundFontFallback}.
      fallback?: ((url: string) => string[] | Promise<string[]>) | null;
    },
  ): Promise<Uint8Array> {
    if (input instanceof Uint8Array) {
      return input;
    }
    if (typeof input !== "string") {
      throw new TypeError("input must be a URL string or Uint8Array");
    }

    const tryFetch = async (url: string): Promise<Uint8Array> => {
      const response = await fetch(url);
      if (!response.ok) {
        throw new Error(`Failed to fetch ${url}: HTTP ${response.status}`);
      }
      const arrayBuffer = await response.arrayBuffer();
      // Cheap sanity check so HTML error pages don't reach parse()
      // with a cryptic "wrong chunk length".
      if (arrayBuffer.byteLength < 8) {
        throw new Error(`Failed to fetch ${url}: response too short`);
      }
      return new Uint8Array(arrayBuffer);
    };

    try {
      return await tryFetch(input);
    } catch (primaryError) {
      const fallbackFn = options?.fallback === undefined
        ? BasePlayer.defaultSoundFontFallback
        : options.fallback;
      if (!fallbackFn) throw primaryError;

      const candidates = await fallbackFn(input);
      for (const candidate of candidates) {
        if (candidate === input) continue;
        try {
          return await tryFetch(candidate);
        } catch {
          // try next candidate
        }
      }
      throw primaryError;
    }
  }

  async loadSoundFont(
    input: string | Uint8Array | (string | Uint8Array)[],
    options?: {
      fallback?: ((url: string) => string[] | Promise<string[]>) | null;
    },
  ): Promise<void> {
    this.voiceCounter.clear();
    this.rawAudioBufferCache = new Map();
    if (Array.isArray(input)) {
      const promises = new Array(input.length);
      for (let i = 0; i < input.length; i++) {
        promises[i] = this.toUint8Array(input[i], options);
      }
      const uint8Arrays = await Promise.all(promises);
      for (let i = 0; i < uint8Arrays.length; i++) {
        const soundFont = parse(uint8Arrays[i]);
        this.addSoundFont(soundFont);
      }
    } else {
      const uint8Array = await this.toUint8Array(input, options);
      const soundFont = parse(uint8Array);
      this.addSoundFont(soundFont);
    }
  }

  async loadMIDI(input: string | Uint8Array): Promise<void> {
    if (this.isPlaying || this.isPaused) {
      await this.stop();
    }
    this.voiceCounter.clear();
    this.clearPlaybackCaches();
    this.noteAudioBufferIds = [];
    this.preloadEntries = [];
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
  }

  getVoiceId(
    channel: TChannel,
    noteNumber: number,
    velocity: number,
  ): number | undefined {
    const resolved = this.resolveVoiceResult(channel, noteNumber, velocity);
    if (!resolved) return;
    const instrument = resolved.voice.generators.get("instrument");
    const sampleID = resolved.voice.generators.get("sampleID");
    // Include a start-offset tag so two presets that share sampleID but
    // slice different regions don't collide in rawAudioBufferCache
    // (createAudioBuffer applies voiceParams.start/end for PCM).
    //
    // Bit layout — fields must NOT overlap. The previous formula was:
    //   ((sampleID & 0xffff) << 8) + (start & 0xffff)
    // so start bits [15:8] collided with sampleID bits [7:0]. Distinct
    // samples could share one cache entry (e.g. A4 sounding like G4).
    //
    //   [15:0]  startTag (16-bit fine start; 8-bit coarse is not enough)
    //   [31:16] sampleID
    //   [39:32] instrument
    //   [47:40] soundFontIndex
    // Stays within Number.MAX_SAFE_INTEGER for practical SF indices.
    // ADS sub-keys (velocity / noteNumber) live in a nested Map so we never
    // multiply this id by 128*128.
    const controllerState = this.getControllerState(
      channel,
      noteNumber,
      velocity,
      0,
    );
    const params = getVoiceParams(resolved.voice, controllerState);
    const startTag = (params.start | 0) & 0xffff;
    return (resolved.soundFontIndex & 0xff) * (2 ** 40) +
      (instrument & 0xff) * (2 ** 32) +
      (sampleID & 0xffff) * (2 ** 16) +
      startTag;
  }

  // Overridden by subclasses (e.g. Midy) that instantiate Player<TChannel,
  // TNote> with a richer TChannel/TNote subclass, so that base methods
  // shared via inheritance (createChannels, scheduleTimelineEvents, ...)
  // still construct the right runtime type instead of the base one.
  createChannelInstance(
    channelNumber: number,
    settings: ChannelSettings,
    audioNodes?: ChannelAudioNodes,
  ): TChannel {
    return new Channel(channelNumber, settings, audioNodes) as TChannel;
  }

  createNoteInstance(
    noteNumber: number,
    velocity: number,
    startTime: number,
  ): TNote {
    return new Note(noteNumber, velocity, startTime) as TNote;
  }

  createChannelAudioNodes(
    audioContext: AudioContext | OfflineAudioContext,
  ): { gainL: GainNode; gainR: GainNode; merger: ChannelMergerNode } {
    const vol = defaultControllerState.volumeMSB.defaultValue;
    const expr = defaultControllerState.expressionMSB.defaultValue;
    // Relative to GM default (identity at default so modulators own absolute).
    const amp = sf2VolumeExprGain(vol, expr) / DEFAULT_SF2_VOLUME_EXPR_GAIN;
    const { gainLeft, gainRight } = this.panToGain(
      defaultControllerState.panMSB.defaultValue,
    );
    const gainL = new GainNode(audioContext, { gain: amp * gainLeft });
    const gainR = new GainNode(audioContext, { gain: amp * gainRight });
    const merger = new ChannelMergerNode(audioContext, { numberOfInputs: 2 });
    gainL.connect(merger, 0, 0);
    gainR.connect(merger, 0, 1);
    merger.connect(this.masterVolume);
    return { gainL, gainR, merger };
  }

  createUnusedChannelAudioNodes(
    audioContext: AudioContext | OfflineAudioContext,
  ): { gainL: GainNode; gainR: GainNode; merger: ChannelMergerNode } {
    return {
      gainL: new GainNode(audioContext),
      gainR: new GainNode(audioContext),
      merger: new ChannelMergerNode(audioContext, { numberOfInputs: 2 }),
    };
  }

  createChannels(
    activeChannelNumbers?: Set<number>,
    offlineRenderOnly = false,
  ): TChannel[] {
    const settings = (this.constructor as typeof BasePlayer).channelSettings;
    const audioContext = this.audioContext;
    const numChannels = this.numChannels;
    const channels = new Array<TChannel>(numChannels);
    if (audioContext instanceof OfflineAudioContext) {
      for (let ch = 0; ch < numChannels; ch++) {
        const isActive = !activeChannelNumbers ||
          activeChannelNumbers.has(ch);
        if (offlineRenderOnly && !isActive) {
          channels[ch] = undefined as unknown as TChannel;
          continue;
        }
        const audioNodes = isActive
          ? this.createChannelAudioNodes(audioContext)
          : undefined;
        const channel = this.createChannelInstance(ch, settings, audioNodes);
        channel.player = this;
        channels[ch] = channel;
      }
    } else {
      let unusedAudioNodes: ChannelAudioNodes | null = null;
      for (let ch = 0; ch < numChannels; ch++) {
        const audioNodes = !activeChannelNumbers || activeChannelNumbers.has(ch)
          ? this.createChannelAudioNodes(audioContext)
          : (unusedAudioNodes ??= this.createUnusedChannelAudioNodes(
            audioContext,
          ));
        const channel = this.createChannelInstance(ch, settings, audioNodes);
        channel.player = this;
        channels[ch] = channel;
      }
    }
    return channels;
  }

  decodeOggVorbis(sample: AudioData): Promise<AudioBuffer> {
    const task = decoderQueue.then(async () => {
      const decoder = await initDecoder();
      const slice = sample.data.slice();
      const { channelData, sampleRate, errors } = await decoder.decodeFile(
        slice,
      );
      if (0 < errors.length) {
        throw new Error(errors.join(", "));
      }
      const audioBuffer = new AudioBuffer({
        numberOfChannels: channelData.length,
        length: channelData[0].length,
        sampleRate,
      });
      for (let ch = 0; ch < channelData.length; ch++) {
        audioBuffer.getChannelData(ch).set(channelData[ch]);
      }
      return audioBuffer;
    });
    decoderQueue = task.then((): void => {}, (): void => {});
    return task;
  }

  async createAudioBuffer(voiceParams: VoiceParams): Promise<AudioBuffer> {
    const sample = voiceParams.sample;
    if (sample.type === "compressed") {
      switch (this.decodeMethod) {
        case "decodeAudioData": {
          // https://jakearchibald.com/2016/sounds-fun/
          // https://github.com/WebAudio/web-audio-api/issues/1091
          //   decodeAudioData() has priming issues on Safari
          const arrayBuffer = sample.data.slice().buffer;
          return await this.audioContext.decodeAudioData(arrayBuffer);
        }
        case "wasm-audio-decoders":
          return await this.decodeOggVorbis(sample);
        default:
          throw new Error(`Unknown decodeMethod: ${this.decodeMethod}`);
      }
    } else {
      const data = sample.data;
      const end = data.length + voiceParams.end;
      const subarray = data.subarray(voiceParams.start, end);
      const pcm = sample.decodePCM(subarray);
      const audioBuffer = new AudioBuffer({
        numberOfChannels: 1,
        length: pcm.length,
        sampleRate: sample.sampleHeader.sampleRate,
      });
      audioBuffer.getChannelData(0).set(pcm);
      return audioBuffer;
    }
  }

  async getRawAudioBuffer(
    audioBufferId: number,
    voiceParams: VoiceParams,
  ): Promise<AudioBuffer> {
    const cached = this.rawAudioBufferCache.get(audioBufferId);
    if (cached !== undefined) return cached;
    const promise = this.createAudioBuffer(voiceParams);
    this.rawAudioBufferCache.set(audioBufferId, promise);
    const buffer = await promise;
    this.rawAudioBufferCache.set(audioBufferId, buffer);
    return buffer;
  }

  isLoopDrum(
    _channel: TChannel,
    _noteNumber: number,
    voiceParams?: VoiceParams,
  ): boolean {
    // SF2 sampleModes is authoritative: a looped drum sample (odd
    // sampleModes) loops regardless of kit. Kit tables only serve as
    // a fallback when no voice is resolved yet.
    return voiceParams ? voiceParams.sampleModes % 2 !== 0 : false;
  }

  /**
   * Tile a looped SF2 sample into a longer AudioBuffer so sustained notes do
   * not depend solely on AudioBufferSourceNode.loop (which is unreliable for
   * some buffer/context sample-rate combinations in OfflineAudioContext).
   * Pre-loop region is copied once; [loopStart, loopEnd) is repeated.
   */
  protected expandLoopedAudioBuffer(
    src: AudioBuffer,
    loopStartSec: number,
    loopEndSec: number,
    targetDurationSec: number,
  ): AudioBuffer {
    const rate = src.sampleRate;
    const targetLen = Math.max(1, Math.ceil(targetDurationSec * rate));
    if (src.length >= targetLen) return src;
    const ls = Math.max(
      0,
      Math.min(src.length - 1, Math.floor(loopStartSec * rate)),
    );
    let le = Math.max(
      ls + 1,
      Math.min(src.length, Math.floor(loopEndSec * rate)),
    );
    if (le <= ls) le = Math.min(src.length, ls + 1);
    const loopLen = le - ls;
    const out = new AudioBuffer({
      numberOfChannels: src.numberOfChannels,
      length: targetLen,
      sampleRate: rate,
    });
    for (let ch = 0; ch < src.numberOfChannels; ch++) {
      const s = src.getChannelData(ch);
      const d = out.getChannelData(ch);
      const preEnd = Math.min(ls, s.length, targetLen);
      for (let i = 0; i < preEnd; i++) d[i] = s[i];
      let pos = preEnd;
      while (pos < targetLen) {
        const remain = targetLen - pos;
        const take = Math.min(loopLen, remain);
        for (let i = 0; i < take; i++) {
          d[pos + i] = s[ls + i];
        }
        pos += take;
      }
    }
    return out;
  }

  /** Max duration to pre-expand looped one-shots (seconds). Beyond this,
   * AudioBufferSourceNode.loop is still enabled on the expanded buffer. */
  loopExpandDurationSec: number = 30;
  /** Cache expanded loop buffers keyed by the raw AudioBuffer instance. */
  private loopExpandedBufferCache = new WeakMap<AudioBuffer, AudioBuffer>();

  createBufferSource(
    channel: TChannel,
    noteNumber: number,
    voiceParams: VoiceParams,
    renderedOrRaw: RenderedBuffer | AudioBuffer,
  ): AudioBufferSourceNode {
    const isRendered = renderedOrRaw instanceof RenderedBuffer;
    let audioBuffer = isRendered ? renderedOrRaw.buffer : renderedOrRaw;
    const bufferSource = new AudioBufferSourceNode(this.audioContext);
    const wantsLoop = isRendered
      ? renderedOrRaw.isLoop
      : (channel.isDrum
        ? this.isLoopDrum(channel, noteNumber, voiceParams)
        : (voiceParams.sampleModes % 2 !== 0));

    let loopStartSec = 0;
    let loopEndSec = audioBuffer.duration;
    if (wantsLoop) {
      if (
        isRendered && renderedOrRaw.loopStart != null &&
        renderedOrRaw.loopDuration != null &&
        renderedOrRaw.loopDuration > 1e-9
      ) {
        loopStartSec = renderedOrRaw.loopStart;
        loopEndSec = renderedOrRaw.loopStart + renderedOrRaw.loopDuration;
      } else if (isRendered && renderedOrRaw.adsDuration != null) {
        // Legacy meta shape
        loopStartSec = renderedOrRaw.loopStart ?? 0;
        loopEndSec = (renderedOrRaw.loopStart ?? 0) +
          (renderedOrRaw.loopDuration ?? 0);
      } else {
        // Prefer the buffer's sample rate (decoded OGG may differ from header).
        const srcRate = audioBuffer.sampleRate || voiceParams.sampleRate || 1;
        loopStartSec = voiceParams.loopStart / srcRate;
        loopEndSec = voiceParams.loopEnd / srcRate;
      }
      const duration = audioBuffer.duration;
      const minLen = 1 / (audioBuffer.sampleRate || 1);
      if (!(loopStartSec >= 0) || !Number.isFinite(loopStartSec)) {
        loopStartSec = 0;
      }
      if (!(loopEndSec > loopStartSec) || !Number.isFinite(loopEndSec)) {
        loopEndSec = duration;
      }
      loopStartSec = Math.min(
        Math.max(0, loopStartSec),
        Math.max(0, duration - minLen),
      );
      loopEndSec = Math.min(
        Math.max(loopStartSec + minLen, loopEndSec),
        Math.max(loopStartSec + minLen, duration),
      );

      // Raw (non-RenderedBuffer) looped samples: expand PCM so sustain does
      // not depend on AudioBufferSourceNode.loop alone. ADS/note bakes already
      // tile loops via renderSampleTypedArray; none-mode was truncating at
      // one-shot length (e.g. piano ~2s, prog88 layers ~1s).
      if (!isRendered && loopEndSec > loopStartSec + minLen) {
        const cached = this.loopExpandedBufferCache.get(audioBuffer);
        if (cached) {
          audioBuffer = cached;
        } else {
          const expanded = this.expandLoopedAudioBuffer(
            audioBuffer,
            loopStartSec,
            loopEndSec,
            this.loopExpandDurationSec,
          );
          this.loopExpandedBufferCache.set(audioBuffer, expanded);
          audioBuffer = expanded;
        }
        // Loop region on the expanded buffer: last tiled cycle, for notes
        // longer than loopExpandDurationSec.
        const loopLenSec = loopEndSec - loopStartSec;
        const expDuration = audioBuffer.duration;
        if (expDuration > loopStartSec + loopLenSec) {
          loopStartSec = Math.max(0, expDuration - loopLenSec);
          loopEndSec = expDuration;
        }
      }
    }

    bufferSource.buffer = audioBuffer;
    if (wantsLoop && loopEndSec > loopStartSec) {
      bufferSource.loopStart = loopStartSec;
      bufferSource.loopEnd = loopEndSec;
      bufferSource.loop = true;
    } else {
      bufferSource.loop = false;
    }
    return bufferSource;
  }

  processTimelineEvent(event: TimelineEvent, scheduleTime: number, {
    channels = this.channels,
    onNoteOn = null,
    onNoteOff = null,
  }: {
    channels?: TChannel[];
    onNoteOn?:
      | ((
        channel: TChannel,
        event: TimelineEvent,
        scheduleTime: number,
      ) => void)
      | null;
    onNoteOff?:
      | ((
        channel: TChannel,
        event: TimelineEvent,
        scheduleTime: number,
      ) => void)
      | null;
  } = {}): void | Promise<void> {
    const channel = channels[event.channel!];
    switch (event.type) {
      case "noteOn":
        onNoteOn?.(channel, event, scheduleTime);
        break;
      case "noteOff":
        onNoteOff?.(channel, event, scheduleTime);
        break;
      case "controller":
        return channel.setControlChange(
          event.controllerType!,
          event.value!,
          scheduleTime,
        );
      case "programChange":
        channel.setProgramChange(event.programNumber!);
        break;
      case "pitchBend": {
        // midi-file uses signed [-8192, 8191]; raw MIDI / some paths use
        // absolute [0, 16383]. Accept both without double-shifting.
        const v = event.value!;
        const absolute = (v >= -8192 && v <= 8191) ? v + 8192 : v;
        channel.setPitchBend(absolute, scheduleTime);
        break;
      }
      case "sysEx":
        this.handleSysEx(new Uint8Array(event.data!), scheduleTime, channels);
    }
  }

  scheduleTimelineEvents(scheduleTime: number, queueIndex: number): number {
    const timeOffset = this.resumeTime - this.startTime;
    const lookAheadCheckTime = scheduleTime + timeOffset + this.lookAhead;
    const schedulingOffset = this.startDelay - timeOffset;
    const timeline = this.timeline;
    const inverseTempo = 1 / this.tempo;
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
      const startTime = t + schedulingOffset;
      this.processTimelineEvent(event, startTime, {
        onNoteOn: (channel, event, startTime) => {
          const note = this.createNoteInstance(
            event.noteNumber!,
            event.velocity!,
            startTime,
          );
          note.timelineIndex = queueIndex;
          note.audioBufferId = this.noteAudioBufferIds[queueIndex];
          channel.noteOn(
            event.noteNumber!,
            event.velocity!,
            startTime,
            note,
          );
        },
        onNoteOff: (channel, event, startTime) => {
          channel.noteOff(event.noteNumber!, event.velocity!, startTime, false);
        },
      });
      queueIndex++;
    }
    return queueIndex;
  }

  getQueueIndex(second: number): number {
    const timeline = this.timeline;
    const inverseTempo = 1 / this.tempo;
    for (let i = 0; i < timeline.length; i++) {
      if (second <= timeline[i].startTime * inverseTempo) {
        return i;
      }
    }
    return 0;
  }

  clearPlaybackCaches(): void {
    // No offline-render caches in BasePlayer. Player overrides.
  }

  resetChannels(
    channels: TChannel[] = this.channels,
    scheduleTime?: number,
  ): void {
    // Skip undefined slots left by offline lightweight createChannels.
    for (let ch = 0; ch < channels.length; ch++) {
      const channel = channels[ch];
      if (!channel) continue;
      channel.activeNotes = new Array(128);
      channel.sustainNotes = [];
      channel.isDrum = false;
      channel.resetChannelStates(scheduleTime);
    }
    if (channels[9]) channels[9].isDrum = true;
  }

  resetAllStates(): void {
    this.soundingNotes.clear();
    this.clearPlaybackCaches();
    this.GM1SystemOn(this.audioContext.currentTime, this.channels);
  }

  // Factory for a fresh ControllerState when resetting channels in
  // prepareVoices / cacheVoiceIds. Subclasses with a richer ControllerState
  // (GM2 softPedal/portamento, Midy LSB/delay) must override this; otherwise
  // installing the base class leaves getters undefined and yields silent
  // (NaN gain) output.
  protected createControllerState(): ControllerState {
    return new ControllerState();
  }

  updateStates(_queueIndex: number, nextQueueIndex: number): void {
    const { timeline, resumeTime } = this;
    const inverseTempo = 1 / this.tempo;
    const now = this.audioContext.currentTime;
    // Pitch bend (and other delta-based channel state) cannot be patched by
    // replaying only [queueIndex, nextQueueIndex) when seeking backward —
    // residual detune from the old position would remain. Always rebuild
    // from GM defaults then walk [0, nextQueueIndex).
    this.resetChannels(this.channels, now);
    for (let i = 0; i < nextQueueIndex; i++) {
      const event = timeline[i];
      const t = now - resumeTime + event.startTime * inverseTempo;
      this.processTimelineEvent(event, Math.max(now, t));
    }
  }

  suspendAudioContext(): Promise<void> {
    if (this.audioContext instanceof AudioContext) {
      return this.audioContext.suspend();
    }
    return Promise.resolve();
  }

  // Wait for note-release promises, but abort early if seek/pause/stop is
  // requested, or when {@link releaseGraceSec} elapses. Returns "completed"
  // if all settled (or grace expired with no abort), "aborted" if a control
  // flag was raised. Callers that get "aborted" should fall through to the
  // isSeeking/isPausing/isStopping handlers (which force-stop remaining notes
  // via stopNotes).
  // Without this, dense MIDI files can leave hundreds of release tails in
  // notePromises near song end; a blocking Promise.allSettled then makes
  // seek/pause unresponsive until every tail finishes.
  protected async waitNotePromisesInterruptible(
    promises: Promise<void>[],
  ): Promise<"completed" | "aborted"> {
    if (promises.length === 0) return "completed";

    const shouldAbort = () =>
      this.isSeeking || this.isPausing || this.isStopping;

    if (shouldAbort()) return "aborted";

    let remaining = promises.length;
    let finished = false;
    const ac = this.audioContext;
    const graceSec = this.releaseGraceSec;
    const useAudioClock = ac instanceof AudioContext &&
      ac.state === "running" &&
      !!this.scheduler;
    const deadline = useAudioClock
      ? ac.currentTime + graceSec
      : Date.now() + graceSec * 1000;

    await new Promise<void>((resolve) => {
      const tryFinish = () => {
        if (finished) return;
        if (remaining <= 0 || shouldAbort()) {
          finished = true;
          resolve();
        }
      };

      for (let i = 0; i < promises.length; i++) {
        Promise.resolve(promises[i]).then(
          () => {
            remaining--;
            tryFinish();
          },
          () => {
            remaining--;
            tryFinish();
          },
        );
      }

      // Poll for abort / grace timeout. Prefer audio-clock ticks while
      // running so background-tab setTimeout throttling does not leave us
      // stuck past the intended grace window.
      const poll = async () => {
        while (!finished) {
          if (shouldAbort()) {
            tryFinish();
            return;
          }
          if (useAudioClock) {
            if (ac.currentTime >= deadline) {
              // Grace expired: treat as completed so the ended path can
              // force-stop remaining tails via stopNotes.
              if (!finished) {
                finished = true;
                resolve();
              }
              return;
            }
          } else if (Date.now() >= deadline) {
            if (!finished) {
              finished = true;
              resolve();
            }
            return;
          }
          await this.waitTick();
        }
      };
      void poll();
    });

    return shouldAbort() ? "aborted" : "completed";
  }

  // Resolve when bufferSource ends (or after a timeout past stopAt).
  // Guarantees the returned Promise always settles so notePromises cannot
  // hang indefinitely if onended never fires.
  protected waitSourceEnded(
    note: TNote,
    stopAt: number,
    afterDisconnect?: () => void,
  ): Promise<void> {
    return new Promise((resolve) => {
      // OfflineAudioContext.currentTime stays at 0 until startRendering().
      // Disconnecting/neutering the graph here (via the wall-clock timeout
      // below) would tear the nodes down *before* the offline render runs,
      // producing a silent buffer. Leave the graph intact for OAC; the
      // context is discarded after startRendering() anyway.
      const isOffline = this.audioContext instanceof OfflineAudioContext;

      let settled = false;
      const finish = () => {
        if (settled) return;
        settled = true;
        try {
          if (!isOffline) {
            this.disconnectNote(note);
            afterDisconnect?.();
          }
        } catch {
          // disconnect / modLfo.stop may throw if already torn down
        }
        resolve();
      };
      const src = note.bufferSource;
      if (!src) {
        finish();
        return;
      }
      // Offline: schedule stop for the render timeline, then resolve
      // immediately so callers (e.g. renderWholeSongLive) are not blocked
      // waiting for onended that only fires during startRendering().
      if (isOffline) {
        try {
          src.stop(stopAt);
        } catch {
          // already stopped / never started
        }
        finish();
        return;
      }
      src.onended = finish;
      try {
        src.stop(stopAt);
      } catch {
        finish();
        return;
      }
      const now = this.audioContext.currentTime;
      const waitMs = Math.max(50, (stopAt - now) * 1000 + 100);
      setTimeout(finish, waitMs);
    });
  }

  async playNotes(): Promise<void> {
    const audioContext = this.audioContext;
    if (audioContext.state === "suspended") {
      await audioContext.resume();
    }
    const paused = this.isPaused;
    this.isPlaying = true;
    this.isPaused = false;
    this.playbackClockArmed = false;
    // Rebuild absolute channel state for resumeTime (pause+seek safety).
    {
      const qi = this.getQueueIndex(this.resumeTime);
      this.updateStates(0, qi);
    }
    this.startTime = audioContext.currentTime;
    this.playbackClockArmed = true;
    if (paused) {
      this.dispatchEvent(new Event("resumed"));
    } else {
      this.dispatchEvent(new Event("started"));
    }
    let queueIndex = this.getQueueIndex(this.resumeTime);
    let exitReason: string | undefined;
    this.notePromises = [];
    while (true) {
      const now = audioContext.currentTime;
      // End as soon as we pass totalTime (last noteOff + startDelay).
      // Trailing silence / meta events after the last noteOff must not block
      // song end — force the queue to the end so we do not wait for them.
      if (this.totalTime < this.currentTime()) {
        if (queueIndex < this.timeline.length) {
          queueIndex = this.timeline.length;
        }
        const pendingPromises = this.notePromises.slice();
        this.notePromises = [];
        const result = await this.waitNotePromisesInterruptible(
          pendingPromises,
        );
        // If seek/pause/stop interrupted the release wait, fall through to
        // the flag handlers below (which call stopNotes). Otherwise finish
        // the song (or loop).
        if (result === "completed") {
          if (this.loop) {
            this.resetAllStates();
            this.startTime = audioContext.currentTime;
            this.resumeTime = 0;
            queueIndex = 0;
            this.dispatchEvent(new Event("looped"));
            continue;
          } else {
            await this.stopNotes(now);
            await this.suspendAudioContext();
            exitReason = "ended";
            break;
          }
        }
      }
      if (this.isPausing) {
        this.cancelScheduledTasks();
        await this.stopNotes(now);
        this.isPausing = false;
        exitReason = "paused";
        break;
      } else if (this.isStopping) {
        this.cancelScheduledTasks();
        await this.stopNotes(now);
        await this.suspendAudioContext();
        this.isStopping = false;
        exitReason = "stopped";
        break;
      } else if (this.isSeeking) {
        this.cancelScheduledTasks();
        await this.stopNotes(now);
        this.startTime = audioContext.currentTime;
        const nextQueueIndex = this.getQueueIndex(this.resumeTime);
        this.updateStates(queueIndex, nextQueueIndex);
        queueIndex = nextQueueIndex;
        this.isSeeking = false;
        this.dispatchEvent(new Event("seeked"));
        continue;
      }
      queueIndex = this.scheduleTimelineEvents(now, queueIndex);
      const waitTime = now + this.noteCheckInterval;
      await this.scheduleTask(() => {}, waitTime);
    }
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

  ticksToSecond(ticks: number, secondsPerBeat: number): number {
    return ticks * secondsPerBeat / this.ticksPerBeat;
  }

  secondToTicks(second: number, secondsPerBeat: number): number {
    return second * this.ticksPerBeat / secondsPerBeat;
  }

  getSoundFontId(channel: TChannel): string {
    const programNumber = channel.programNumber;
    const bank = channel.isDrum ? "128" : "000";
    const program = programNumber.toString().padStart(3, "0");
    return `${bank}:${program}`;
  }

  extractMidiData(
    midi: MidiData,
  ): { instruments: Set<string>; timeline: TimelineEvent[] } {
    const instruments = new Set<string>();
    const timeline: TimelineEvent[] = [];
    const channels = this.channels;
    for (let i = 0; i < midi.tracks.length; i++) {
      const track = midi.tracks[i];
      let currentTicks = 0;
      for (let j = 0; j < track.length; j++) {
        const midiEvent = track[j];
        const { deltaTime, ...rest } = midiEvent;
        currentTicks += deltaTime;
        const event: TimelineEvent = {
          ...rest,
          ticks: currentTicks,
          startTime: 0,
        };
        switch (midiEvent.type) {
          case "noteOn": {
            const channel = channels[midiEvent.channel];
            if (channel) instruments.add(this.getSoundFontId(channel));
            break;
          }
          case "programChange": {
            const channel = channels[midiEvent.channel];
            if (channel) {
              channel.setProgramChange(midiEvent.programNumber);
              instruments.add(this.getSoundFontId(channel));
            }
            break;
          }
          case "sysEx":
          case "endSysEx":
            event.data = midiEvent.data;
        }
        timeline.push(event);
      }
    }
    const priority: { [key: string]: number } = {
      controller: 0,
      programChange: 0,
      sysEx: 0,
    };
    timeline.sort((a, b) => {
      if (a.ticks !== b.ticks) return a.ticks - b.ticks;
      return (priority[a.type] ?? 1) - (priority[b.type] ?? 1);
    });
    let prevTempoTime = 0;
    let prevTempoTicks = 0;
    let secondsPerBeat = 0.5;
    for (let i = 0; i < timeline.length; i++) {
      const event = timeline[i];
      const timeFromPrevTempo = this.ticksToSecond(
        event.ticks - prevTempoTicks,
        secondsPerBeat,
      );
      event.startTime = prevTempoTime + timeFromPrevTempo;
      if (event.type === "setTempo") {
        prevTempoTime += this.ticksToSecond(
          event.ticks - prevTempoTicks,
          secondsPerBeat,
        );
        const tempoEvent = event as TimelineEvent & MidiSetTempoEvent;
        secondsPerBeat = tempoEvent.microsecondsPerBeat / 1000000;
        prevTempoTicks = event.ticks;
      }
    }
    return { instruments, timeline };
  }

  async stopChannelNotes(
    channel: TChannel,
    scheduleTime: number,
  ): Promise<void> {
    const promises: Promise<void>[] = [];
    for (let i = 0; i < 128; i++) {
      const stack = channel.activeNotes[i];
      if (!stack) continue;
      for (let j = 0; j < stack.length; j++) {
        const note = stack[j];
        if (note.isTiledGhost) continue;
        // Set the 'ending' flag beforehand to prevent start() from being called after buffer prep completes.
        // Waiting for 'note.ready' could cause a hang during decoding or offline rendering,
        // so we only call soundOff() for nodes that already exist.
        // Worklet voices have neither bufferSource nor volumeNode — only
        // workletVoiceId. Skipping them left WASM/worklet synth voices
        // running after stop / song-end (hanging residual notes).
        note.ending = true;
        if (
          note.bufferSource ||
          note.volumeNode ||
          note.workletVoiceId != null
        ) {
          promises.push(this.soundOffNote(note, scheduleTime));
        } else {
          this.soundingNotes.delete(note);
        }
      }
    }
    await Promise.all(promises);
    channel.activeNotes = new Array(128);
    channel.sustainNotes = [];
  }

  async stopNotes(scheduleTime: number): Promise<void[]> {
    const channels = this.channels;
    const channelPromises = new Array<Promise<void>>(channels.length);
    for (let ch = 0; ch < channels.length; ch++) {
      channelPromises[ch] = this.stopChannelNotes(channels[ch], scheduleTime);
    }
    await Promise.all(channelPromises);

    // Drum one-shot that has dropped out of activeNotes / release tail
    const residual = Array.from(this.soundingNotes);
    const residualPromises = new Array<Promise<void>>(residual.length);
    for (let i = 0; i < residual.length; i++) {
      residualPromises[i] = this.soundOffNote(residual[i], scheduleTime);
    }
    this.soundingNotes.clear();

    // Discard the 'onended' wait queued by releaseNote
    // Since soundOffNote overwrites 'onended', waiting would result in it never finishing.
    this.notePromises = [];

    return Promise.all(residualPromises);
  }

  tryGetVoice(
    bank: number,
    programNumber: number,
    noteNumber: number,
    velocity: number,
  ): {
    voice: Voice;
    soundFontIndex: number;
    bank: number;
    programNumber: number;
  } | null {
    const voices = this.tryGetVoices(bank, programNumber, noteNumber, velocity);
    return voices[0] ?? null;
  }

  tryGetVoices(
    bank: number,
    programNumber: number,
    noteNumber: number,
    velocity: number,
  ): {
    voice: Voice;
    soundFontIndex: number;
    bank: number;
    programNumber: number;
  }[] {
    const bankTable = this.soundFontTable[programNumber];
    if (!bankTable) return [];
    const soundFontIndex = bankTable[bank];
    if (soundFontIndex === undefined) return [];
    const sf = this.soundFonts[soundFontIndex];
    // Prefer getVoices (all layers) when available; fall back to getVoice.
    const raw: Voice[] = typeof (sf as {
        getVoices?: (b: number, i: number, k: number, v: number) => Voice[];
      }).getVoices === "function"
      ? (sf as {
        getVoices: (b: number, i: number, k: number, v: number) => Voice[];
      }).getVoices(
        bank,
        programNumber,
        noteNumber,
        velocity,
      )
      : (() => {
        const v = sf.getVoice(bank, programNumber, noteNumber, velocity);
        return v ? [v] : [];
      })();
    return raw.map((voice) => ({
      voice,
      soundFontIndex,
      bank,
      programNumber,
    }));
  }

  // GM instrument families are groups of 8 (0–7 Piano, 8–15 Chromatic, …).
  // Returns other programs in the same family, closest to `program` first.
  static gmFamilyCandidates(program: number): number[] {
    const base = program & ~7;
    const end = base + 7;
    const candidates: number[] = [];
    for (let dist = 1; dist <= 7; dist++) {
      const lo = program - dist;
      const hi = program + dist;
      if (lo >= base) candidates.push(lo);
      if (hi <= end) candidates.push(hi);
    }
    return candidates;
  }

  findFirstPresetVoice(
    noteNumber: number,
    velocity: number,
    drumOnly: boolean,
  ): {
    voice: Voice;
    soundFontIndex: number;
    bank: number;
    programNumber: number;
  } | null {
    for (let sfIndex = 0; sfIndex < this.soundFonts.length; sfIndex++) {
      const headers = this.soundFonts[sfIndex].presetHeaders;
      for (let i = 0; i < headers.length; i++) {
        const { preset, bank } = headers[i];
        if (drumOnly) {
          if (bank !== 128) continue;
        } else if (bank === 128) {
          continue;
        }
        const voice = this.soundFonts[sfIndex].getVoice(
          bank,
          preset,
          noteNumber,
          velocity,
        );
        if (voice) {
          return {
            voice,
            soundFontIndex: sfIndex,
            bank,
            programNumber: preset,
          };
        }
      }
    }
    return null;
  }

  // Fallback order (melodic):
  //   1. bank 0 + same program (GM)
  //   2. bank 0 + closest program in the same GM family of 8
  //   3. bank 0, program 0 (Acoustic Grand Piano)
  //   4. first melodic preset found across loaded soundfonts
  //   5. null (silence)
  // Fallback order (drum):
  //   1. bank 128 + program
  //   2. bank 128, program 0 (Standard Kit)
  //   3. first drum preset (bank 128) found across loaded soundfonts
  //   4. null (silence)
  resolveVoiceResult(
    channel: TChannel,
    noteNumber: number,
    velocity: number,
  ): {
    voice: Voice;
    soundFontIndex: number;
    bank: number;
    programNumber: number;
  } | null {
    return this.resolveVoices(channel, noteNumber, velocity)[0] ?? null;
  }

  resolveVoices(
    channel: TChannel,
    noteNumber: number,
    velocity: number,
  ): {
    voice: Voice;
    soundFontIndex: number;
    bank: number;
    programNumber: number;
  }[] {
    const programNumber = channel.programNumber;
    if (channel.isDrum) {
      let result = this.tryGetVoices(128, programNumber, noteNumber, velocity);
      if (result.length) return result;
      if (programNumber !== 0) {
        result = this.tryGetVoices(128, 0, noteNumber, velocity);
        if (result.length) return result;
      }
      const fb = this.findFirstPresetVoice(noteNumber, velocity, true);
      return fb ? [fb] : [];
    }

    let result = this.tryGetVoices(0, programNumber, noteNumber, velocity);
    if (result.length) return result;
    const family = BasePlayer.gmFamilyCandidates(programNumber);
    for (let i = 0; i < family.length; i++) {
      result = this.tryGetVoices(0, family[i], noteNumber, velocity);
      if (result.length) return result;
    }
    if (programNumber !== 0) {
      result = this.tryGetVoices(0, 0, noteNumber, velocity);
      if (result.length) return result;
    }
    const fb = this.findFirstPresetVoice(noteNumber, velocity, false);
    return fb ? [fb] : [];
  }

  resolveVoice(
    channel: TChannel,
    noteNumber: number,
    velocity: number,
  ): Voice | null {
    return this.resolveVoiceResult(channel, noteNumber, velocity)?.voice ??
      null;
  }

  async start({ preload = true }: { preload?: boolean } = {}): Promise<void> {
    if (this.isPlaying) return;
    if (this.isPaused) {
      await this.resume();
      return;
    }
    this.resumeTime = 0;
    if (this.voiceCounter.size === 0) this.prepareVoices();
    if (preload) await this.preloadSamplesBase();
    this.playPromise = this.playNotes();
    await this.playPromise;
  }

  async stop(): Promise<void> {
    if (this.isPlaying) {
      this.isStopping = true;
      this.cancelScheduledTasks();
      await this.playPromise;
      return;
    }
    if (this.isPaused) {
      const now = this.audioContext.currentTime;
      await this.stopNotes(now);
      this.resetAllStates();
      this.resumeTime = 0;
      this.isPaused = false;
      this.playbackClockArmed = false;
      this.dispatchEvent(new Event("stopped"));
    }
  }

  async pause(): Promise<void> {
    if (!this.isPlaying || this.isPaused) return;
    const now = this.audioContext.currentTime;
    // Persist the full internal playhead (includes the startDelay region).
    // Saving position/tempo here made resume jump back by ~startDelay, so
    // on-screen notes vanished and fell again from the top.
    this.resumeTime = this.internalTime();
    this.startTime = now;
    this.playbackClockArmed = false;
    this.isPausing = true;
    this.cancelScheduledTasks();
    await this.playPromise;
  }

  async resume(): Promise<void> {
    if (!this.isPaused) return;
    if (this.isPlaying) return;
    if (this.audioContext.state === "suspended") {
      await this.audioContext.resume();
    }
    this.playPromise = this.playNotes();
    await this.playPromise;
  }

  /**
   * Seek to a playback position in original-tempo seconds (0 = first note).
   * Stores the matching internal resume offset used by the scheduler.
   */
  seekTo(positionSec: number): void {
    const tempo = this.tempo || 1;
    this.resumeTime = Math.max(0, positionSec) / tempo;
    if (this.isPlaying) {
      this.isSeeking = true;
      this.cancelScheduledTasks();
    }
  }

  tempoChange(tempo: number): void {
    // Keep the same musical position; only the internal resume offset changes.
    const pos = this.currentTime();
    this.tempo = tempo;
    this.totalTime = this.calcTotalTime();
    this.seekTo(pos);
    this.dispatchEvent(new Event("tempoChanged"));
  }

  /**
   * True when a timeline event should count toward song end / survive
   * {@link trimTrailingSilence}: noteOff, or a post-noteOff release controller
   * (sustain/sostenuto up, all-sound/notes-off, reset-all-controllers).
   */
  isTotalTimeEvent(event: TimelineEvent): boolean {
    if (this.totalTimeEventTypes.has(event.type)) return true;
    if (event.type === "controller") {
      const cc = event.controllerType;
      return cc != null && this.postNoteOffControllerTypes.has(cc);
    }
    return false;
  }

  /**
   * Remove timeline events after the last noteOff / release controller.
   * Many SMFs leave a long empty gap and non-release controllers before
   * endOfTrack; keeping those makes the player sit in silence after every
   * note has already finished. Sustain/sostenuto pedal-up after the last
   * noteOff is preserved so held notes still release.
   */
  trimTrailingSilence(): void {
    const timeline = this.timeline;
    let last = -1;
    for (let i = 0; i < timeline.length; i++) {
      if (this.isTotalTimeEvent(timeline[i])) last = i;
    }
    if (last >= 0 && last < timeline.length - 1) {
      timeline.length = last + 1;
    }
  }

  /**
   * Content duration in original-tempo seconds (same units as currentTime()).
   */
  calcTotalTime(): number {
    const timeline = this.timeline;
    let totalTime = 0;
    for (let i = 0; i < timeline.length; i++) {
      const event = timeline[i];
      if (!this.isTotalTimeEvent(event)) continue;
      // event.startTime is original-tempo seconds
      if (totalTime < event.startTime) totalTime = event.startTime;
    }
    return totalTime;
  }

  /**
   * Song end on the internal (scheduler) timeline, including startDelay.
   */
  internalEndTime(): number {
    return this.totalTime / (this.tempo || 1) + this.startDelay;
  }

  /**
   * Internal timeline seconds (includes startDelay region; not scaled by tempo).
   * Engine/scheduling code should use this, not currentTime().
   */
  internalTime(): number {
    if (!this.isPlaying || !this.playbackClockArmed) return this.resumeTime;
    const now = this.audioContext.currentTime;
    return now + this.resumeTime - this.startTime;
  }

  /**
   * Playback position in original-tempo seconds (0 = first note).
   * Safe during preroll (clock unarmed → resumeTime-based value).
   *
   * resumeTime is always on the internal timeline (see seekTo / pause).
   * pause() stores the full internal playhead so resume continues seamlessly.
   */
  currentTime(): number {
    const tempo = this.tempo || 1;
    return Math.max(0, (this.internalTime() - this.startDelay) * tempo);
  }

  rateToCent(rate: number): number {
    return 1200 * Math.log2(rate);
  }

  centToRate(cent: number): number {
    return Math.pow(2, cent / 1200);
  }

  centToHz(cent: number): number {
    return 8.176 * this.centToRate(cent);
  }

  calcChannelDetune(channel: TChannel): number {
    // Match setPitchBend signed scale: (abs - 8192) / 8192
    const abs = channel.state.pitchWheel * 16383;
    const pitchWheel = (abs - 8192) / 8192;
    const pitchWheelSensitivity = channel.state.pitchWheelSensitivity * 12800;
    return pitchWheel * pitchWheelSensitivity;
  }

  updateChannelDetune(channel: TChannel, scheduleTime: number): void {
    // Apply synchronously to notes that already have a bufferSource.
    // processScheduledNotes() defers via note.ready.then(...), which can
    // race offline timeline walks that do not await controller events.
    //
    // Worklet voices have no bufferSource: fold channel+voice cents into
    // playbackRate and push via WorkletEngine.setVoiceParams (same pattern
    // as updateChannelVolume). Without this, live MIDI / MPE under the
    // 0.7.4 "live → worklet when cacheMode !== none" route never hears
    // setPitchBend / setPitchBendRange.
    for (let i = 0; i < 128; i++) {
      const stack = channel.activeNotes[i];
      if (!stack) continue;
      for (let j = 0; j < stack.length; j++) {
        const note = stack[j];
        if (note.ending) continue;
        if (note.renderedBuffer?.isFull || note.isTiledGhost) continue;

        if (note.bufferSource) {
          this.setDetune(channel, note, scheduleTime);
          continue;
        }

        const baseRate = note.voiceParams?.playbackRate ?? 1;
        const detuneCents = this.calcNoteDetune(channel, note);
        const playbackRate = baseRate * Math.pow(2, detuneCents / 1200);
        this.queueWorkletParams(note, { playbackRate }, scheduleTime);
      }
    }
  }

  calcNoteDetune(channel: TChannel, note: TNote): number {
    return channel.detune + (note.voiceParams?.detune || 0);
  }

  setVolumeEnvelope(
    _channel: TChannel,
    note: TNote,
    scheduleTime: number,
  ): void {
    if (!note.volumeEnvelopeNode) return;
    const { voiceParams, startTime } = note;
    if (!voiceParams) return;
    // Fold SF2 filter DC-gain compensation into the volume envelope so
    // resonant peaks do not raise overall level (see sf2FilterQ).
    const dc = note.filterDcGain;
    const attackVolume = Math.max(
      cbToRatio(-voiceParams.initialAttenuation) * dc,
      1e-6,
    );
    const sustainVolume = Math.max(
      attackVolume * cbToRatio(-960 * voiceParams.sustainVolEnv),
      1e-6,
    );
    const delayVolEnvTime = startTime + voiceParams.delayVolEnv;
    const attackDur = Math.max(voiceParams.attackVolEnv, 0);
    const attackVolEnvTime = delayVolEnvTime + attackDur;
    const holdVolEnvTime = attackVolEnvTime + voiceParams.holdVolEnv;
    const decayDur = Math.max(
      voiceParams.decayVolEnv * Math.max(0, voiceParams.sustainVolEnv),
      0,
    );
    const decayEnd = holdVolEnvTime + decayDur;
    const g = note.volumeEnvelopeNode.gain;
    g.cancelScheduledValues(scheduleTime);
    // Hold silence until delay ends (also covers t < startTime in offline).
    g.setValueAtTime(0, Math.min(scheduleTime, startTime));
    g.setValueAtTime(1e-6, delayVolEnvTime);
    // Attack/decay: multi-segment linearRamp approximating the same exponential
    // curve as ADS volume envelope (pow). OfflineAudioContext has been
    // unreliable with exponentialRampToValueAtTime on long/short spans.
    const N = 64;
    if (attackDur > 1e-6) {
      for (let i = 1; i <= N; i++) {
        const frac = i / N;
        const level = 1e-6 * Math.pow(attackVolume / 1e-6, frac);
        g.linearRampToValueAtTime(level, delayVolEnvTime + attackDur * frac);
      }
    } else {
      g.setValueAtTime(attackVolume, attackVolEnvTime);
    }
    g.setValueAtTime(attackVolume, holdVolEnvTime);
    if (decayDur > 1e-6 && Math.abs(attackVolume - sustainVolume) > 1e-9) {
      for (let i = 1; i <= N; i++) {
        const frac = i / N;
        const level = attackVolume *
          Math.pow(sustainVolume / attackVolume, frac);
        g.linearRampToValueAtTime(level, holdVolEnvTime + decayDur * frac);
      }
    } else {
      g.setValueAtTime(sustainVolume, decayEnd);
    }
    g.setValueAtTime(sustainVolume, decayEnd);
  }

  setDetune(channel: TChannel, note: TNote, scheduleTime: number): void {
    const src = note.bufferSource;
    if (!src) return;
    const detune = this.calcNoteDetune(channel, note);
    // OfflineAudioContext: fold cents into playbackRate. Some Chromium
    // offline paths apply bufferSource.detune automation unreliably, while
    // playbackRate setValueAtTime is observed in the rendered buffer.
    if (this.audioContext instanceof OfflineAudioContext) {
      // ADS / ADSR (and any non-full RenderedBuffer) already baked
      // voiceParams.playbackRate into the PCM during offline note bake /
      // ADS bake. Re-multiplying it here double-shifts pitch
      // for any sample whose root key ≠ note number (e.g. the upper note of
      // a chord) and collapses polyphony residual vs fluidsynth.
      // Full "note" mode buffers skip setDetune entirely; raw ("none")
      // buffers still need the full rate.
      const pitchAlreadyBaked = note.renderedBuffer != null &&
        !note.renderedBuffer.isFull;
      const baseRate = pitchAlreadyBaked
        ? 1
        : (note.voiceParams?.playbackRate ?? 1);
      const rate = baseRate * Math.pow(2, detune / 1200);
      src.detune.cancelScheduledValues(scheduleTime).setValueAtTime(
        0,
        scheduleTime,
      );
      src.playbackRate
        .cancelScheduledValues(scheduleTime)
        .setValueAtTime(rate, scheduleTime);
      // setPitchEnvelope ran before this and scheduled the mod-env pitch
      // lift on playbackRate; the cancel above would wipe it (Bagpipes
      // program 109 sounded ~264 cents flat offline). Re-schedule the
      // envelope scaled by the detune-folded rate.
      const vp = note.voiceParams;
      if (vp && vp.modEnvToPitch !== 0 && !pitchAlreadyBaked) {
        const peekRate = rate * this.centToRate(vp.modEnvToPitch);
        const sustainRate = rate *
          this.centToRate(vp.modEnvToPitch * (1 - vp.sustainModEnv));
        const delayT = note.startTime + vp.delayModEnv;
        const attackT = delayT + vp.attackModEnv;
        const holdT = attackT + vp.holdModEnv;
        src.playbackRate
          .setValueAtTime(rate, delayT)
          .exponentialRampToValueAtTime(peekRate, attackT)
          .setValueAtTime(peekRate, holdT)
          .exponentialRampToValueAtTime(
            sustainRate,
            holdT + Math.max(vp.decayModEnv * vp.sustainModEnv, 1e-4),
          );
      }
      return;
    }
    const timeConstant = this.perceptualSmoothingTime / 5;
    src.detune
      .cancelAndHoldAtTime(scheduleTime)
      .setTargetAtTime(detune, scheduleTime, timeConstant);
  }

  setPitchEnvelope(note: TNote, scheduleTime: number): void {
    const { bufferSource, voiceParams } = note;
    if (!voiceParams || !bufferSource) return;
    const baseRate = voiceParams.playbackRate;
    bufferSource.playbackRate
      .cancelScheduledValues(scheduleTime)
      .setValueAtTime(baseRate, scheduleTime);
    const modEnvToPitch = voiceParams.modEnvToPitch;
    if (modEnvToPitch === 0) return;
    const peekRate = baseRate * this.centToRate(modEnvToPitch);
    const sustainRate = baseRate *
      this.centToRate(modEnvToPitch * (1 - voiceParams.sustainModEnv));
    const delayModEnvTime = note.startTime + voiceParams.delayModEnv;
    const attackModEnvTime = delayModEnvTime + voiceParams.attackModEnv;
    const holdModEnvTime = attackModEnvTime + voiceParams.holdModEnv;
    const decayDuration = Math.max(
      voiceParams.decayModEnv * voiceParams.sustainModEnv,
      1e-4,
    );
    bufferSource.playbackRate
      .setValueAtTime(baseRate, delayModEnvTime)
      .exponentialRampToValueAtTime(peekRate, attackModEnvTime)
      .setValueAtTime(peekRate, holdModEnvTime)
      .exponentialRampToValueAtTime(
        sustainRate,
        holdModEnvTime + decayDuration,
      );
  }

  clampCutoffFrequency(frequency: number): number {
    const minFrequency = 20;
    const maxFrequency = 20000;
    return Math.max(minFrequency, Math.min(frequency, maxFrequency));
  }

  setFilterEnvelope(
    _channel: TChannel,
    note: TNote,
    scheduleTime: number,
  ): void {
    if (!note.filterEnvelopeNode) return;
    const { voiceParams, startTime } = note;
    if (!voiceParams) return;
    const modEnvToFilterFc = voiceParams.modEnvToFilterFc;
    const baseCent = voiceParams.initialFilterFc;
    const peekCent = baseCent + modEnvToFilterFc;
    const sustainCent = baseCent +
      modEnvToFilterFc * (1 - voiceParams.sustainModEnv);
    const baseFreq = this.centToHz(baseCent);
    const peekFreq = this.centToHz(peekCent);
    const sustainFreq = this.centToHz(sustainCent);
    const adjustedBaseFreq = this.clampCutoffFrequency(baseFreq);
    const adjustedPeekFreq = this.clampCutoffFrequency(peekFreq);
    const adjustedSustainFreq = this.clampCutoffFrequency(sustainFreq);
    const delayModEnvTime = startTime + voiceParams.delayModEnv;
    const attackModEnvTime = delayModEnvTime + voiceParams.attackModEnv;
    const holdModEnvTime = attackModEnvTime + voiceParams.holdModEnv;
    const decayDuration = Math.max(
      voiceParams.decayModEnv * voiceParams.sustainModEnv,
      1e-4,
    );
    note.adjustedBaseFreq = adjustedBaseFreq;
    note.filterEnvelopeNode.frequency
      .cancelScheduledValues(scheduleTime)
      .setValueAtTime(adjustedBaseFreq, startTime)
      .setValueAtTime(adjustedBaseFreq, delayModEnvTime)
      .exponentialRampToValueAtTime(adjustedPeekFreq, attackModEnvTime)
      .setValueAtTime(adjustedPeekFreq, holdModEnvTime)
      .exponentialRampToValueAtTime(
        adjustedSustainFreq,
        holdModEnvTime + decayDuration,
      );
  }

  startModulation(channel: TChannel, note: TNote, scheduleTime: number): void {
    const audioContext = this.audioContext;
    const { voiceParams } = note;
    if (!voiceParams) return;
    const src = note.bufferSource;
    if (!src) return;
    note.modLfo = new OscillatorNode(audioContext, {
      frequency: this.centToHz(voiceParams.freqModLFO),
      periodicWave: this.getTriangleLfoWave(),
    });
    note.modLfoToPitch = new GainNode(audioContext);
    note.modLfoToVolume = new GainNode(audioContext);
    if (note.filterEnvelopeNode) {
      note.modLfoToFilterFc = new GainNode(audioContext, {
        gain: voiceParams.modLfoToFilterFc,
      });
    } else {
      note.modLfoToFilterFc = null;
    }
    this.setModLfoToPitch(channel, note, scheduleTime);
    this.setModLfoToVolume(channel, note, scheduleTime);

    note.modLfo!.start(note.startTime + voiceParams.delayModLFO);
    if (note.modLfoToFilterFc) {
      note.modLfo!.connect(note.modLfoToFilterFc);
      note.modLfoToFilterFc.connect(note.filterEnvelopeNode!.frequency);
    }
    note.modLfo!.connect(note.modLfoToPitch);
    note.modLfoToPitch.connect(src.detune);
    note.modLfo!.connect(note.modLfoToVolume);
    const volumeTarget = note.volumeEnvelopeNode ?? note.volumeNode;
    if (volumeTarget) note.modLfoToVolume.connect(volumeTarget.gain);
  }

  // --- cache / offline-render implementations ---

  async setNoteAudioNode(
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
    if (note.isTiledGhost) return;

    const audioBufferId = note.audioBufferId !== undefined
      ? note.audioBufferId
      : this.getVoiceId(channel, noteNumber, velocity);
    let audioBuffer: AudioBuffer | undefined;
    if (audioBufferId !== undefined) {
      audioBuffer = await this.getRawAudioBuffer(audioBufferId, voiceParams);
    } else {
      audioBuffer = await this.createAudioBuffer(voiceParams);
    }
    if ((note.ending && !note.releaseScheduled) || !audioBuffer) return;
    note.renderedBuffer = null;
    note.bufferSource = this.createBufferSource(
      channel,
      note.noteNumber,
      voiceParams,
      audioBuffer,
    );
    note.volumeNode = new GainNode(audioContext);

    note.volumeEnvelopeNode = new GainNode(audioContext);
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
      // SF2 p.59 filter gain (sqrt(1/Q)) applies even when the filter
      // itself is bypassed as fully open: EMU/FluidSynth keep the
      // 1/sqrt(q) gain in the filter coefficients at any Fc, so
      // skipping it here would drop fully-open notes by ~1.5 dB at Q=0.
      note.filterDcGain = sf2FilterQ(voiceParams.initialFilterQ).dcGain;
      note.filterEnvelopeNode = null;
    }
    this.setVolumeEnvelope(channel, note, now);
    if (note.filterEnvelopeNode) this.setFilterEnvelope(channel, note, now);
    this.setPitchEnvelope(note, now);
    this.setDetune(channel, note, now);
    // mod LFO is instrument-driven (always on when destinations are non-zero).
    // Do NOT gate on CC1 — that was incorrectly coupling the wheel to volume LFO.
    const modLfoIsAudible = voiceParams.modLfoToPitch !== 0 ||
      voiceParams.modLfoToFilterFc !== 0 ||
      voiceParams.modLfoToVolume !== 0;
    if (modLfoIsAudible) {
      this.startModulation(channel, note, now);
    }
    // vib LFO: pitch vibrato. Start when generator or CC1 (default modulator) is active.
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
    note.volumeEnvelopeNode.connect(note.volumeNode);

    if (!realtime) {
      this.warnIfStartTimeMissed(
        `note (channel ${channel.channelNumber}, note ${note.noteNumber})`,
        startTime,
      );
    }
    if (voiceParams.sample.type === "compressed") {
      note.bufferSource.start(
        startTime,
        voiceParams.start / audioBuffer.sampleRate,
      );
    } else {
      note.bufferSource.start(startTime);
    }
  }

  /**
   * Exclusive-class choke: release the previous note's group (all SF2 layers
   * from that noteOn). Using noteOff(noteNumber) would also cut a newly-
   * started note that already sits on the same key stack (closed-hat
   * retrigger), delete activeNotes[noteNumber], and crash the next layer push.
   */
  protected releaseExclusivePrevNote(
    prevNote: TNote,
    prevChannel: TChannel,
    startTime: number,
  ): void {
    const groupId = prevNote.noteGroupId;
    const stack = prevChannel.activeNotes[prevNote.noteNumber];
    const toRelease: TNote[] = [];
    const toChoke: TNote[] = [];
    const seen = new Set<TNote>();
    const consider = (n: TNote | undefined) => {
      if (!n || seen.has(n) || n.noteGroupId !== groupId) return;
      seen.add(n);
      // A previous note already in its release phase must still be
      // cut by the choke: exclusive-class semantics silence the old
      // voice when the new one starts, release tail included.
      if (n.ending) toChoke.push(n);
      else toRelease.push(n);
    };
    if (stack) {
      for (let i = 0; i < stack.length; i++) consider(stack[i]);
      const remaining = stack.filter((n) => n && !seen.has(n));
      if (remaining.length === 0) {
        delete prevChannel.activeNotes[prevNote.noteNumber];
      } else {
        prevChannel.activeNotes[prevNote.noteNumber] = remaining;
      }
    }
    for (const n of this.soundingNotes) consider(n);
    if (seen.size === 0) return;
    for (const n of toRelease) {
      n.ending = true;
      n.heldByPedal = false;
    }
    const sus = prevChannel.sustainNotes;
    for (const note of [...toRelease, ...toChoke]) {
      const si = sus.indexOf(note);
      if (si >= 0) sus.splice(si, 1);
    }
    for (const note of toRelease) {
      void Promise.resolve(note.ready).then(() => {
        if (!note.voice) return;
        return this.releaseNote(prevChannel, note, startTime);
      });
    }
    for (const note of toChoke) {
      void Promise.resolve(note.ready).then(() => {
        if (!note.voice) return;
        return this.soundOffNote(note, startTime);
      });
    }
  }

  handleExclusiveClass(
    note: TNote,
    channel: TChannel,
    startTime: number,
  ): void {
    const exclusiveClass = note.voiceParams?.exclusiveClass ?? 0;
    if (exclusiveClass === 0) return;
    const prev = this.exclusiveClassNotes[exclusiveClass];
    if (prev) {
      const [prevNote, prevChannel] = prev;
      if (prevNote && prevNote !== note) {
        this.releaseExclusivePrevNote(prevNote, prevChannel, startTime);
      }
    }
    this.exclusiveClassNotes[exclusiveClass] = [note, channel];
  }

  handleDrumExclusiveClass(
    note: TNote,
    channel: TChannel,
    startTime: number,
  ): void {
    if (!channel.isDrum) return;
    const drumExclusiveClass = this.drumExclusiveClasses[note.noteNumber];
    if (drumExclusiveClass === 0) return;
    const index = drumExclusiveClass * this.channels.length +
      channel.channelNumber;
    const prevNote = this.drumExclusiveClassNotes[index];
    if (prevNote && prevNote !== note) {
      this.releaseExclusivePrevNote(prevNote, channel, startTime);
    }
    this.drumExclusiveClassNotes[index] = note;
  }

  // Shared across every cache mode: AudioBufferSourceNode.start(t) with a
  // t that has already passed doesn't throw or wait for the next bar — it
  // just starts immediately, on the next render quantum. If preparing a
  // note (decoding, envelope setup) takes longer than lookAhead,
  // the note's intended start time silently passes
  // while still being prepared, so it ends up playing late and "snapped"
  // to whatever moment preparation finished, instead of on the beat. This
  // logs that so it's visible instead of just sounding subtly wrong.
  warnIfStartTimeMissed(label: string, scheduledStart: number): void {
    if (!this.debug) return;
    const now = this.audioContext.currentTime;
    if (scheduledStart < now) {
      console.warn(
        `${label} missed its scheduled start by ${
          (now - scheduledStart).toFixed(3)
        }s (preparation took too long relative to lookAhead=${this.lookAhead}s)`,
      );
    }
  }

  setNoteRouting(
    channel: TChannel,
    note: TNote,
    startTime: number,
    /** Only the primary layer of a multi-layer SF2 note should run exclusive-
     * class / drum-exclusive choke. Secondary layers share the same
     * exclusiveClass and would otherwise cut the primary on the same noteOn. */
    runExclusive: boolean = true,
  ): void {
    if (note.isTiledGhost) return;
    const { volumeNode } = note;
    if (!volumeNode) return;
    // Voice budget reserved by noteOnChannel for the full layer stack.
    if (note.renderedBuffer?.isFull) {
      volumeNode.connect((this.masterVolume as unknown) as AudioNode);
    } else {
      // Combine SF2 *static* zone pan with the channel's current pan so
      // multi-layer instruments (e.g. GeneralUser strings L/R zones) land at
      // their authored positions instead of both sitting at channel-center.
      // Use the static generator only — voiceParams.pan includes CC10
      // modulators which channel.gainL/R already apply.
      const staticPan = note.voice
        ? note.voice.generators.get("pan") / 1000
        : (note.voiceParams?.pan ?? 0);
      const voiceNorm = Math.max(0, Math.min(1, staticPan + 0.5));
      const { gainLeft: vL, gainRight: vR } = this.panToGain(voiceNorm);
      const chPan = channel.state?.panMSB ?? 0.5;
      const { gainLeft: cL, gainRight: cR } = this.panToGain(chPan);
      const eps = 1e-6;
      const relL = cL > eps ? vL / cL : (vL > eps ? 1 : 0);
      const relR = cR > eps ? vR / cR : (vR > eps ? 1 : 0);
      if (Math.abs(relL - 1) < 1e-6 && Math.abs(relR - 1) < 1e-6) {
        volumeNode.connect(channel.gainL);
        volumeNode.connect(channel.gainR);
      } else {
        const ctx = this.audioContext;
        note.panGainL = new GainNode(ctx, { gain: relL });
        note.panGainR = new GainNode(ctx, { gain: relR });
        volumeNode.connect(note.panGainL);
        volumeNode.connect(note.panGainR);
        note.panGainL.connect(channel.gainL);
        note.panGainR.connect(channel.gainR);
      }
    }
    if (runExclusive) {
      this.handleExclusiveClass(note, channel, startTime);
      this.handleDrumExclusiveClass(note, channel, startTime);
    }
    this.soundingNotes.add(note);
  }

  // Count non-ending live voices currently in the sounding set.
  protected countSoundingVoices(): number {
    let n = 0;
    for (const note of this.soundingNotes) {
      if (!note.ending && !note.isTiledGhost) n++;
    }
    return n;
  }

  // Count voices kept alive only by sustain (key already released).
  protected countPedalVoices(): number {
    let n = 0;
    for (const note of this.soundingNotes) {
      if (!note.ending && !note.isTiledGhost && note.heldByPedal) n++;
    }
    return n;
  }

  // Drop note from activeNotes / sustainNotes on every channel that might
  // hold it. Does not touch the audio graph.
  protected unlinkVoiceFromChannels(note: TNote): void {
    const channels = this.channels;
    for (let ch = 0; ch < channels.length; ch++) {
      const channel = channels[ch];
      if (!channel) continue;
      const stack = channel.activeNotes[note.noteNumber];
      if (stack) {
        const idx = stack.indexOf(note);
        if (idx >= 0) stack.splice(idx, 1);
        if (stack.length === 0) delete channel.activeNotes[note.noteNumber];
      }
      const sIdx = channel.sustainNotes.indexOf(note);
      if (sIdx >= 0) channel.sustainNotes.splice(sIdx, 1);
    }
  }

  // Hard stop (polyphony emergency / all-sound-off style).
  protected forceStopVoice(note: TNote, scheduleTime: number): void {
    note.ending = true;
    note.heldByPedal = false;
    note.killed = true;
    this.unlinkVoiceFromChannels(note);
    void this.soundOffNote(note, scheduleTime);
  }

  /**
   * Steal the oldest live voice (FIFO via Set insertion order).
   * pedalOnly: only notes with heldByPedal (sustain residual).
   *
   * Pedal residuals use a normal release envelope instead of an instant
   * mute — continuous-sustain SMFs under maxVoices pressure otherwise
   * sound like random note-offs. Still-held keys keep hard stop.
   */
  protected stealOldestVoice(
    scheduleTime: number,
    pedalOnly = false,
  ): boolean {
    for (const note of this.soundingNotes) {
      if (note.ending || note.isTiledGhost) continue;
      if (pedalOnly && !note.heldByPedal) continue;
      if (note.heldByPedal) {
        note.ending = true;
        note.heldByPedal = false;
        this.unlinkVoiceFromChannels(note);
        // Graceful release; keep in soundingNotes until release ends.
        void Promise.resolve(note.ready).then(() => {
          if (
            !note.voice && note.workletVoiceId == null && !note.bufferSource &&
            !note.volumeNode
          ) {
            this.soundingNotes.delete(note);
            return;
          }
          return this.releaseNote(
            // Channel is only used for ADS paths; worklet release ignores it.
            this.channels[0]!,
            note,
            scheduleTime,
          );
        });
        return true;
      }
      this.forceStopVoice(note, scheduleTime);
      return true;
    }
    return false;
  }

  // Cap sustain-only residuals. Called when a noteOff is deferred to pedal.
  protected enforceMaxPedalVoices(scheduleTime: number): void {
    if (this.audioContext instanceof OfflineAudioContext) return;
    const max = this.maxPedalVoices | 0;
    if (max <= 0) return;
    while (this.countPedalVoices() > max) {
      if (!this.stealOldestVoice(scheduleTime, true)) break;
    }
  }

  // Keep concurrent live voices at or under maxVoices.
  // Prefer stealing pedal residuals before still-held keys.
  // reserve: slots to leave free for notes about to join (usually 1).
  // maxVoices <= 0 disables the limit. Offline renders are never clipped.
  protected enforceMaxVoices(scheduleTime: number, reserve = 1): void {
    if (this.audioContext instanceof OfflineAudioContext) return;
    const max = this.maxVoices | 0;
    if (max <= 0) return;
    const need = Math.max(0, reserve | 0);
    while (this.countSoundingVoices() + need > max) {
      if (this.stealOldestVoice(scheduleTime, true)) continue;
      if (!this.stealOldestVoice(scheduleTime, false)) break;
    }
  }

  async noteOnChannel(
    channel: TChannel,
    noteNumber: number,
    velocity: number,
    startTime: number | undefined,
    note?: TNote,
  ): Promise<TNote | void> {
    const t: number = startTime ?? this.audioContext.currentTime;
    const realtime = startTime === undefined;

    // Resolve all SF2 layers first. When the caller already attached a voice
    // (cache / preload paths), keep single-voice behaviour for that note.
    //
    // Tiled ghost: primary is marked isTiledGhost by the segment/chunk
    // scheduler. Secondary layers inherit that flag so they do not fall
    // through to realtime getAudioBuffer (miss + possible double with the
    // tile). Ghost layers only register for noteOff/sustain matching.
    // Same multi-layer policy as MidyGM2.noteOnChannel: expand all zones for
    // MIDI note-on; keep a single zone when the caller already bound one for
    // an offline per-zone bake (voice + audioBufferId on OfflineAudioContext).
    // offlineRenderOnly is set only by per-zone bakers (segment/chunk).
    // Full-song OfflineAudioContext must expand every SF2 zone.
    const singleZoneBake = !!note?.voice && note.audioBufferId !== undefined &&
      !!(this as { offlineRenderOnly?: boolean }).offlineRenderOnly;
    const layers = singleZoneBake
      ? [{
        voice: note!.voice!,
        soundFontIndex: 0,
        bank: 0,
        programNumber: channel.programNumber,
      }]
      : this.resolveVoices(channel, noteNumber, velocity);
    if (!layers.length) return;

    if (!channel.activeNotes[noteNumber]) {
      channel.activeNotes[noteNumber] = [];
    }

    const primaryIsGhost = !!note?.isTiledGhost;
    let primary: TNote | undefined = note;
    if (!primaryIsGhost) {
      this.enforceMaxVoices(t, layers.length);
    }
    // One id for every zone of this noteOn; stacked noteOns get a new id.
    const groupId = this.nextNoteGroupId++;
    const layerNotes: TNote[] = [];
    for (let i = 0; i < layers.length; i++) {
      const layerNote = i === 0 && primary
        ? primary
        : this.createNoteInstance(noteNumber, velocity, t);
      layerNote.noteGroupId = groupId;
      layerNote.voice = layers[i].voice;
      // Secondary layers need the same timeline identity so adsr/note mode
      // bakes use the real MIDI noteDuration (not 0). Each zone must use
      // its own sample id — getVoiceId() only returns the primary zone.
      if (i > 0 && primary) {
        layerNote.timelineIndex = primary.timelineIndex;
        layerNote.pressure = primary.pressure;
      }
      {
        const instrument = layers[i].voice.generators.get("instrument") ?? 0;
        const sampleID = layers[i].voice.generators.get("sampleID") ?? 0;
        layerNote.audioBufferId = layers[i].soundFontIndex * (2 ** 31) +
          instrument * (2 ** 24) + (sampleID << 8);
      }
      if (primaryIsGhost) layerNote.isTiledGhost = true;
      // Re-ensure: exclusive choke of a same-key prev may have deleted the slot
      // between layers of a multi-zone stack.
      if (!channel.activeNotes[noteNumber]) {
        channel.activeNotes[noteNumber] = [];
      }
      channel.activeNotes[noteNumber].push(layerNote);
      layerNotes.push(layerNote);
    }
    // Setups run after every layer is in activeNotes: a noteOff processed
    // in the same synchronous schedule pass as this noteOn must see the
    // whole group, or late-pushed layers release one noteOff late (FIFO
    // shift) and ring past their note-off.
    for (let i = 0; i < layerNotes.length; i++) {
      const layerNote = layerNotes[i];
      try {
        if (layerNote.isTiledGhost) {
          // Bookkeeping only — audio is in the offline tile.
        } else {
          await this.setNoteAudioNode(channel, layerNote, realtime);
          if (layerNote.ending && !layerNote.releaseScheduled) {
            // Worklet notes have no bufferSource/volumeNode — still must stop.
            if (
              layerNote.bufferSource ||
              layerNote.volumeNode ||
              layerNote.workletVoiceId != null
            ) {
              await this.soundOffNote(layerNote, this.audioContext.currentTime);
            }
          } else {
            // Exclusive-class choke only on primary layer (i===0).
            this.setNoteRouting(channel, layerNote, t, i === 0);
          }
        }
      } finally {
        layerNote.resolveReady();
      }
      if (0.5 <= channel.state.sustainPedal) {
        channel.sustainNotes.push(layerNote);
      }
      if (i === 0) primary = layerNote;
    }
    return primary;
  }

  // iOS Safari often retains AudioBuffer memory while it is still attached to
  // an AudioBufferSourceNode. Replacing .buffer with a 1-sample scratch buffer
  // after stop/disconnect helps the native side drop the large PCM.
  protected getScratchBufferForNeuter(): AudioBuffer {
    if (!this.scratchBufferForNeuter) {
      this.scratchBufferForNeuter = this.audioContext.createBuffer(
        1,
        1,
        this.audioContext.sampleRate,
      );
    }
    return this.scratchBufferForNeuter;
  }

  protected neuterBufferSource(
    source: AudioBufferSourceNode | null | undefined,
  ): void {
    if (!source) return;
    try {
      source.onended = null;
    } catch {
      // ignore
    }
    try {
      source.stop();
    } catch {
      // already stopped / never started
    }
    try {
      source.disconnect();
    } catch {
      // already disconnected
    }
    try {
      source.buffer = this.getScratchBufferForNeuter();
    } catch {
      // Chrome/Firefox may throw if buffer is reassigned after start; ignore.
    }
  }

  disconnectNote(note: TNote): void {
    this.soundingNotes.delete(note);
    this.neuterBufferSource(note.bufferSource);
    note.bufferSource = null;
    note.renderedBuffer = null;
    try {
      note.filterEnvelopeNode?.disconnect();
    } catch { /* ignore */ }
    try {
      note.volumeEnvelopeNode?.disconnect();
    } catch { /* ignore */ }
    try {
      note.volumeNode?.disconnect();
      note.panGainL?.disconnect();
      note.panGainR?.disconnect();
    } catch { /* ignore */ }
    note.filterEnvelopeNode = null;
    note.volumeEnvelopeNode = null;
    note.volumeNode = null;
    note.panGainL = null;
    note.panGainR = null;
    if (note.modLfoToPitch || note.modLfo) {
      try {
        note.modLfoToFilterFc?.disconnect();
      } catch { /* ignore */ }
      try {
        note.modLfoToVolume?.disconnect?.();
        note.vibLfo?.stop?.();
        note.vibLfo?.disconnect?.();
        note.vibLfoToPitch?.disconnect?.();
      } catch { /* ignore */ }
      try {
        note.modLfoToPitch?.disconnect?.();
      } catch { /* ignore */ }
      try {
        note.modLfo?.stop();
      } catch {
        // not started / already stopped
      }
      try {
        note.modLfo?.disconnect();
      } catch { /* ignore */ }
      note.modLfo = null;
      note.modLfoToPitch = null;
      note.modLfoToFilterFc = null;
      note.modLfoToVolume = null;
      note.vibLfo = null;
      note.vibLfoToPitch = null;
    }
  }

  /**
   * Reconstruct volume-envelope gain at relative time t (seconds from note start).
   */
  protected volumeEnvelopeLevelAt(note: TNote, tRel: number): number {
    const vp = note.voiceParams;
    if (!vp) return 1;
    const dc = note.filterDcGain || 1;
    const attackVolume = cbToRatio(-vp.initialAttenuation) * dc;
    const sustainVolume = attackVolume *
      cbToRatio(-960 * vp.sustainVolEnv);
    const delay = vp.delayVolEnv;
    const attack = vp.attackVolEnv;
    const hold = vp.holdVolEnv;
    const decay = vp.decayVolEnv * Math.max(0, vp.sustainVolEnv);
    if (tRel <= delay) return 1e-6;
    if (tRel <= delay + attack) {
      const frac = (tRel - delay) / Math.max(attack, 1e-9);
      const logStart = Math.log(1e-6);
      const logEnd = Math.log(Math.max(attackVolume, 1e-6));
      return Math.exp(logStart + frac * (logEnd - logStart));
    }
    if (tRel <= delay + attack + hold) return attackVolume;
    if (tRel <= delay + attack + hold + decay) {
      const frac = (tRel - delay - attack - hold) / Math.max(decay, 1e-9);
      const logStart = Math.log(Math.max(attackVolume, 1e-6));
      const logEnd = Math.log(Math.max(sustainVolume, 1e-6));
      return Math.exp(logStart + frac * (logEnd - logStart));
    }
    return Math.max(sustainVolume, 1e-6);
  }

  /**
   * Reliable amplitude release for OfflineAudioContext.
   * Multi-segment linearRamp approximates SF2 exponential release.
   */
  protected scheduleVolumeRelease(
    param: AudioParam,
    endTime: number,
    releaseDur: number,
    heldLevel: number,
  ): void {
    const held = Math.max(heldLevel, 1e-6);
    // SF2 releaseVolEnv is the time for a 96 dB drop (EMU 960cB); zero means instantaneous.
    // Use a 1-sample floor only to keep AudioParam automation well-defined.
    const dur = Math.max(releaseDur, 1e-4);
    const floor = 1e-5;
    // SF2: τ such that exp(-t/τ) falls 96 dB when t = releaseDur.
    const tau = Math.max(dur * envelopeCurve, 1e-4);
    try {
      // cancelAndHoldAtTime freezes the current automation value at endTime
      // (important for offline when the param is mid-ramp). Then re-latch to
      // the reconstructed sustain level so a stale intermediate value cannot
      // pull the release start too low.
      param.cancelAndHoldAtTime(endTime);
      param.setValueAtTime(held, endTime);
      const N = 64;
      for (let i = 1; i <= N; i++) {
        const t = endTime + (dur * i) / N;
        const g = Math.max(held * Math.exp(-(dur * i) / N / tau), floor);
        param.linearRampToValueAtTime(g, t);
      }
    } catch {
      try {
        param.cancelScheduledValues(endTime);
        param.setValueAtTime(held, endTime);
        param.setTargetAtTime(floor, endTime, tau);
      } catch { /* already closed */ }
    }
  }

  releaseNote(
    _channel: TChannel,
    note: TNote,
    endTime: number,
  ): Promise<void> | void {
    if (note.isTiledGhost) return;
    let volDuration = note.voiceParams?.releaseVolEnv ?? 0;
    if (note.voiceParams?.sampleModes === 3) {
      const hdr = note.voiceParams.sample?.sampleHeader;
      if (hdr) {
        const tailSamples = Math.max(
          0,
          (hdr.end - hdr.start) - note.voiceParams.loopEnd,
        );
        volDuration = Math.min(
          volDuration,
          tailSamples / note.voiceParams.sampleRate /
            Math.max(note.voiceParams.playbackRate, 1e-6),
        );
      }
    }
    const releaseVolEnvTime = endTime + Math.max(volDuration, 1e-4);
    const tRel = Math.max(0, endTime - note.startTime);
    const heldFromEnvelope = note.volumeEnvelopeNode
      ? this.volumeEnvelopeLevelAt(note, tRel)
      : 1;
    try {
      if (note.bufferSource && note.voiceParams?.sampleModes === 3) {
        note.bufferSource.loop = false;
      }
    } catch { /* ignore */ }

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

  noteOffChannel(
    channel: TChannel,
    noteNumber: number,
    _velocity: number,
    endTime: number,
    force: boolean,
  ): Promise<void> | void {
    if (!force) {
      if (this.ignoreDrumNoteOff && channel.isDrum) {
        // One-shot behaviour applies to live MIDI input only. MIDI-file notes
        // carry a timelineIndex and must release at note-off so their decay
        // matches offline bakes in subclasses that force-release drums.
        const liveNote = this.findNoteForOff(channel, noteNumber);
        if (!liveNote || liveNote.timelineIndex === null) {
          this.removeFromActiveNotes(channel, noteNumber);
          return;
        }
      }
      if (0.5 <= channel.state.sustainPedal) {
        // Defer release to pedal-up. Mark every non-ending layer of the
        // oldest noteGroupId (multi-zone SF2 stacks share one MIDI noteOff).
        const stack = channel.activeNotes[noteNumber];
        if (stack && stack.length > 0) {
          let targetGroupId: number | undefined;
          for (let i = 0; i < stack.length; i++) {
            const n = stack[i];
            if (n && !n.ending) {
              targetGroupId = n.noteGroupId;
              break;
            }
          }
          if (targetGroupId !== undefined) {
            let marked = false;
            for (let i = 0; i < stack.length; i++) {
              const n = stack[i];
              if (!n || n.ending || n.noteGroupId !== targetGroupId) continue;
              if (!n.heldByPedal) {
                n.heldByPedal = true;
                marked = true;
              }
              if (channel.sustainNotes.indexOf(n) < 0) {
                channel.sustainNotes.push(n);
              }
            }
            if (marked) this.enforceMaxPedalVoices(endTime);
          }
        }
        return;
      }
    }
    // Stacked same-pitch noteOns share activeNotes[noteNumber] and release
    // FIFO (oldest group first). Multi-zone SF2 layers from one noteOn share
    // noteGroupId and must all release together on that group's noteOff.
    const stack = channel.activeNotes[noteNumber];
    if (!stack || stack.length === 0) return;
    let targetGroupId: number | undefined;
    for (let i = 0; i < stack.length; i++) {
      const n = stack[i];
      if (n && !n.ending) {
        targetGroupId = n.noteGroupId;
        break;
      }
    }
    if (targetGroupId === undefined) return;
    const toRelease: TNote[] = [];
    for (let i = 0; i < stack.length; i++) {
      const n = stack[i];
      if (n && !n.ending && n.noteGroupId === targetGroupId) {
        n.ending = true;
        n.releaseScheduled = true;
        n.heldByPedal = false;
        toRelease.push(n);
      }
    }
    if (toRelease.length === 0) return;
    // Drop released layers from the stack (keep any already-ending leftovers
    // and younger stacked noteOns).
    channel.activeNotes[noteNumber] = stack.filter((n) =>
      n && !toRelease.includes(n)
    );
    if (channel.activeNotes[noteNumber].length === 0) {
      delete channel.activeNotes[noteNumber];
    }
    const promises: Promise<void>[] = [];
    for (const note of toRelease) {
      const promise = note.ready.then(() => {
        if (!note.voice) return;
        return this.releaseNote(channel, note, endTime);
      });
      this.notePromises.push(promise);
      promises.push(promise);
    }
    return promises.length === 1
      ? promises[0]
      : Promise.all(promises).then(() => {});
  }

  findNoteForOff(channel: TChannel, noteNumber: number): TNote | undefined {
    const stack = channel.activeNotes[noteNumber];
    if (!stack) return;
    for (let i = 0; i < stack.length; i++) {
      if (!stack[i]?.ending) return stack[i];
    }
  }

  removeFromActiveNotes(channel: TChannel, noteNumber: number): void {
    const stack = channel.activeNotes[noteNumber];
    if (!stack || stack.length === 0) return;
    // Prefer removing a non-ending entry (normal noteOff path); fall back
    // to head for already-ending leftovers.
    const idx = stack.findIndex((n) => n && !n.ending);
    if (idx >= 0) {
      stack.splice(idx, 1);
    } else {
      stack.shift();
    }
    if (stack.length === 0) delete channel.activeNotes[noteNumber];
  }

  releaseSustainPedal(
    channel: TChannel,
    _halfVelocity: number,
    scheduleTime: number,
  ): (Promise<void> | void)[] {
    const promises: (Promise<void> | void)[] = [];
    const released = new Set<TNote>();
    const forceRelease = (note: TNote) => {
      if (!note || note.ending || released.has(note)) return;
      released.add(note);
      note.ending = true;
      note.heldByPedal = false;
      // Drop from activeNotes stack
      const stack = channel.activeNotes[note.noteNumber];
      if (stack) {
        channel.activeNotes[note.noteNumber] = stack.filter((n) => n !== note);
        if (channel.activeNotes[note.noteNumber]!.length === 0) {
          delete channel.activeNotes[note.noteNumber];
        }
      }
      // Schedule volume release immediately — do not go through noteOff()
      // which may no-op if the note was already removed from activeNotes or
      // if ready/ending races with offline timeline scheduling.
      const p = Promise.resolve(note.ready).then(() => {
        if (!note.voice && !note.bufferSource && !note.volumeNode) return;
        return this.releaseNote(channel, note, scheduleTime);
      });
      promises.push(p);
    };
    for (let i = 0; i < channel.sustainNotes.length; i++) {
      forceRelease(channel.sustainNotes[i]);
    }
    channel.sustainNotes = [];
    // Array-indexed activeNotes (0..127)
    for (let nn = 0; nn < 128; nn++) {
      const stack = channel.activeNotes[nn];
      if (!stack) continue;
      for (let i = 0; i < stack.length; i++) {
        const n = stack[i];
        if (n && !n.ending && n.heldByPedal) forceRelease(n);
      }
    }
    return promises;
  }

  soundOffNote(note: TNote, scheduleTime: number): Promise<void> {
    note.ending = true;
    if (!note.voice || note.isTiledGhost) {
      this.soundingNotes.delete(note);
      return Promise.resolve();
    }
    if (!note.bufferSource && !note.volumeNode) {
      this.soundingNotes.delete(note);
      return Promise.resolve();
    }

    const now = this.audioContext.currentTime;
    const t = Math.max(scheduleTime, now);
    const timeConstant = this.perceptualSmoothingTime / 5;

    try {
      note.volumeNode?.gain
        .cancelScheduledValues(t)
        .setTargetAtTime(0, t, timeConstant);
    } catch { /* already closed */ }

    return new Promise((resolve) => {
      let settled = false;
      const finish = () => {
        if (settled) return;
        settled = true;
        try {
          this.disconnectNote(note);
        } catch {
          // Ensure resolve is called even if an exception occurs during disconnect / modLfo.stop
        }
        resolve();
      };

      const src = note.bufferSource;
      if (!src) {
        finish();
        return;
      }

      src.onended = finish;
      try {
        src.stop(t + this.perceptualSmoothingTime);
      } catch {
        // Already stopped/ended → onended will never fire again.
        finish();
        return;
      }
      // To prevent indefinite waiting for pause()/stop() in cases where 'onended' does not fire,
      // force resolution after the fade completes.
      const waitMs = Math.max(
        50,
        (t + this.perceptualSmoothingTime - now) * 1000 + 50,
      );
      setTimeout(finish, waitMs);
    });
  }

  soundOff(
    channelNumber: number,
    noteNumber: number,
    scheduleTime: number,
  ): Promise<void> {
    const channel = this.channels[channelNumber];
    if (!channel) return Promise.resolve();
    const note = this.findNoteForOff(channel, noteNumber);
    if (!note) return Promise.resolve();
    this.removeFromActiveNotes(channel, note.noteNumber);
    return this.soundOffNote(note, scheduleTime);
  }

  createMessageHandlers(): MessageHandler[] {
    const handlers: MessageHandler[] = new Array(256);
    // Register every channel variant (0x80-0x8F, 0x90-0x9F, …). Handlers
    // still resolve the channel via data[0] & 0x0F.
    for (let ch = 0; ch < 16; ch++) {
      handlers[0x80 + ch] = (data, t) =>
        this.channels[data[0] & 0x0F].noteOff(data[1], data[2], t);
      handlers[0x90 + ch] = (data, t) =>
        this.channels[data[0] & 0x0F].noteOn(data[1], data[2], t);
      handlers[0xB0 + ch] = (data, t) =>
        this.channels[data[0] & 0x0F].setControlChange(data[1], data[2], t);
      handlers[0xC0 + ch] = (data, _t) =>
        this.channels[data[0] & 0x0F].setProgramChange(data[1]);
      handlers[0xE0 + ch] = (data, t) =>
        this.channels[data[0] & 0x0F].setPitchBend(
          data[2] * 128 + data[1],
          t,
        );
    }
    return handlers;
  }

  handleMessage(data: Uint8Array, scheduleTime: number): void {
    const status = data[0];
    if (status === 0xF0) {
      return this.handleSysEx(data.subarray(1), scheduleTime);
    }
    const handler = this.messageHandlers[status];
    if (handler) handler(data, scheduleTime);
  }

  setModLfoToPitch(channel: TChannel, note: TNote, scheduleTime: number): void {
    if (note.modLfoToPitch) {
      // Instrument generator only — CC1 does not scale modLfoToPitch.
      const modLfoToPitch = note.voiceParams?.modLfoToPitch ?? 0;
      const timeConstant = this.perceptualSmoothingTime / 5;
      note.modLfoToPitch.gain
        .cancelAndHoldAtTime(scheduleTime)
        .setTargetAtTime(modLfoToPitch, scheduleTime, timeConstant);
    } else if (note.bufferSource) {
      const vp = note.voiceParams;
      const audible = (vp?.modLfoToPitch ?? 0) !== 0 ||
        (vp?.modLfoToFilterFc ?? 0) !== 0 ||
        (vp?.modLfoToVolume ?? 0) !== 0;
      if (audible) this.startModulation(channel, note, scheduleTime);
    }
  }

  setModLfoToFilterFc(
    _channel: TChannel,
    note: TNote,
    scheduleTime: number,
  ): void {
    const modLfoToFilterFc = note.voiceParams?.modLfoToFilterFc ?? 0;
    const timeConstant = this.perceptualSmoothingTime / 5;
    note.modLfoToFilterFc?.gain
      .cancelAndHoldAtTime(scheduleTime)
      .setTargetAtTime(modLfoToFilterFc, scheduleTime, timeConstant);
  }

  setModLfoToVolume(
    _channel: TChannel,
    note: TNote,
    scheduleTime: number,
  ): void {
    const modLfoToVolume = note.voiceParams?.modLfoToVolume ?? 0;
    // AudioParam is additive: gain oscillates around the envelope value by ±depth.
    // depth = ratio(cB) - 1 so a ±X cB LFO maps to multiplicative-ish swing.
    const baseDepth = cbToRatio(Math.abs(modLfoToVolume)) - 1;
    const depth = baseDepth * Math.sign(modLfoToVolume);
    const timeConstant = this.perceptualSmoothingTime / 5;
    note.modLfoToVolume?.gain
      .cancelAndHoldAtTime(scheduleTime)
      .setTargetAtTime(depth, scheduleTime, timeConstant);
  }

  setDelayModLFO(note: TNote): void {
    const startTime = note.startTime + (note.voiceParams?.delayModLFO ?? 0);
    try {
      note.modLfo?.start(startTime);
    } catch { /* empty */ }
  }

  setFreqModLFO(note: TNote, scheduleTime: number): void {
    const freqModLFO = note.voiceParams?.freqModLFO ?? 0;
    note.modLfo?.frequency
      .cancelScheduledValues(scheduleTime)
      .setValueAtTime(this.centToHz(freqModLFO), scheduleTime);
  }

  /**
   * Vibrato LFO (SF2 vibLFO → pitch). Default CC1 modulator targets
   * vibLfoToPitch; GM2 modulation depth range scales the wheel contribution.
   */
  startVibrato(channel: TChannel, note: TNote, scheduleTime: number): void {
    const audioContext = this.audioContext;
    const { voiceParams } = note;
    // Capture bufferSource in a local: note.bufferSource is set to null by
    // disconnectNote, and a note can be disconnected (note-off) while its
    // vibrato is being set up, so re-reading note.bufferSource at the final
    // connect can throw "Cannot read properties of null (reading 'detune')".
    // The captured node stays alive even if the property is nulled, and
    // connecting the LFO to an already-stopped source is harmless.
    const bufferSource = note.bufferSource;
    if (!voiceParams || !bufferSource) return;
    if (note.vibLfo) {
      this.setVibLfoToPitch(channel, note, scheduleTime);
      return;
    }
    note.vibLfo = new OscillatorNode(audioContext, {
      frequency: this.centToHz(voiceParams.freqVibLFO),
      periodicWave: this.getTriangleLfoWave(),
    });
    note.vibLfoToPitch = new GainNode(audioContext);
    this.setVibLfoToPitch(channel, note, scheduleTime);
    note.vibLfo.start(note.startTime + voiceParams.delayVibLFO);
    note.vibLfo.connect(note.vibLfoToPitch);
    note.vibLfoToPitch.connect(bufferSource.detune);
  }

  setVibLfoToPitch(channel: TChannel, note: TNote, scheduleTime: number): void {
    // voiceParams.vibLfoToPitch already includes SF2 modulators evaluated at
    // the current controller state (default CC1→vibLfoToPitch amount 50).
    // Also add explicit GM2 range scaling so RPN depth range is honored when
    // the modulator path used a fixed amount.
    const gen = note.voiceParams?.vibLfoToPitch ?? 0;
    const wheel = channel.state.modulationDepthMSB *
      channel.modulationDepthRange;
    // Prefer generator (modulator-applied) when non-zero; else wheel*range.
    const depth = gen !== 0 ? gen : wheel;
    if (!note.vibLfoToPitch) {
      if (note.bufferSource) {
        this.startVibrato(channel, note, scheduleTime);
      } else {
        // Worklet voices have no vibrato GainNode; push the depth
        // into the processor voice (queued by frame there).
        this.queueWorkletParams(
          note,
          { vibLfoToPitch: depth },
          scheduleTime,
        );
      }
      return;
    }
    const timeConstant = this.perceptualSmoothingTime / 5;
    note.vibLfoToPitch.gain
      .cancelAndHoldAtTime(scheduleTime)
      .setTargetAtTime(depth, scheduleTime, timeConstant);
  }

  setDelayVibLFO(note: TNote): void {
    const startTime = note.startTime + (note.voiceParams?.delayVibLFO ?? 0);
    try {
      note.vibLfo?.start(startTime);
    } catch { /* empty */ }
  }

  setFreqVibLFO(note: TNote, scheduleTime: number): void {
    const freqVibLFO = note.voiceParams?.freqVibLFO ?? 0;
    note.vibLfo?.frequency
      .cancelScheduledValues(scheduleTime)
      .setValueAtTime(this.centToHz(freqVibLFO), scheduleTime);
  }

  getControllerState(
    channel: TChannel,
    noteNumber: number,
    velocity: number,
    polyphonicKeyPressure: number,
  ): Float32Array {
    const state = new Float32Array(channel.state.array.length);
    state.set(channel.state.array);
    state[2] = velocity / 127;
    state[3] = noteNumber / 127;
    state[10] = polyphonicKeyPressure / 127;
    return state;
  }

  applyVoiceParams(
    channel: TChannel,
    controllerType: number,
    scheduleTime: number,
  ): void {
    channel.processScheduledNotes((note: TNote) => {
      if (note.renderedBuffer?.isFull || note.isTiledGhost) return;
      const controllerState = this.getControllerState(
        channel,
        note.noteNumber,
        note.velocity,
        note.pressure,
      );
      const voiceParams = note.voice
        ? getVoiceParamsForController(
          note.voice,
          controllerType,
          controllerState,
        )
        : undefined;
      if (!voiceParams) return;
      let applyVolumeEnvelope = false;
      let applyFilterEnvelope = false;
      let applyPitchEnvelope = false;
      const entries = Object.entries(voiceParams);
      const handlers = this.voiceParamsHandlers;
      for (let ei = 0; ei < entries.length; ei++) {
        const key = entries[ei][0];
        const value = entries[ei][1];
        const prevValue = note.voiceParams?.[key as keyof VoiceParams];
        if (value === prevValue) continue;
        (note.voiceParams as Record<keyof VoiceParams, unknown>)[
          key as keyof VoiceParams
        ] = value;
        if (key in handlers) {
          handlers[key](channel, note, scheduleTime);
        } else {
          if (volumeEnvelopeKeySet.has(key)) applyVolumeEnvelope = true;
          if (filterEnvelopeKeySet.has(key)) applyFilterEnvelope = true;
          if (pitchEnvelopeKeySet.has(key)) applyPitchEnvelope = true;
        }
      }
      if (applyVolumeEnvelope) {
        this.setVolumeEnvelope(channel, note, scheduleTime);
      }
      if (applyFilterEnvelope) {
        this.setFilterEnvelope(channel, note, scheduleTime);
      }
      if (applyPitchEnvelope) this.setPitchEnvelope(note, scheduleTime);
    });
  }

  updateModulation(channel: TChannel, scheduleTime: number): void {
    // CC1 must only drive vibrato (vibLFO → pitch), not start modLFO.
    // Starting modLFO here previously enabled instrument modLfoToVolume at
    // full depth whenever the wheel moved, causing a clear level drop on
    // instruments like Pan Flute.
    channel.processScheduledNotes((note: TNote) => {
      if (note.renderedBuffer?.isFull || note.isTiledGhost) return;
      // Worklet voices have no bufferSource but still take CC1 via
      // setVoiceParams; processScheduledNotes defers past note.ready,
      // so workletVoiceId is assigned by the time this runs.
      if (!note.bufferSource && note.workletVoiceId == null) return;
      this.setVibLfoToPitch(channel, note, scheduleTime);
    });
  }

  panToGain(pan: number): { gainLeft: number; gainRight: number } {
    const theta = Math.PI / 2 * Math.max(0, pan * 127 - 1) / 126;
    return {
      gainLeft: Math.cos(theta),
      gainRight: Math.sin(theta),
    };
  }

  /**
   * Push a worklet param update, or stash it on the note when the
   * worklet voice does not exist yet (async note setup pending).
   * Stashed entries are flushed at voiceId assignment.
   */
  queueWorkletParams(
    note: TNote,
    params: {
      gain?: number;
      pan?: number;
      playbackRate?: number;
      revSend?: number;
      choSend?: number;
      delSend?: number;
      vibLfoToPitch?: number;
    },
    when: number,
  ): void {
    const engine = (this as unknown as {
      workletEngine?: {
        setVoiceParams: (
          id: number,
          p: typeof params,
          when?: number,
        ) => void;
      } | null;
    }).workletEngine;
    const voiceId = note.workletVoiceId;
    if (engine && voiceId != null) {
      engine.setVoiceParams(voiceId, params, when);
      return;
    }
    // Stash only when this note can still become a worklet voice:
    // worklet cache mode, or a voiceId/engine already exists. In
    // other modes the stash would never be flushed.
    const cacheMode = (this as unknown as { cacheMode?: string })
      .cacheMode;
    if (cacheMode !== "worklet" && !engine && voiceId == null) return;
    if (!note.workletPendingParams) note.workletPendingParams = [];
    note.workletPendingParams.push({ when, ...params });
    if (note.workletPendingParams.length > 128) {
      note.workletPendingParams.splice(
        0,
        note.workletPendingParams.length - 128,
      );
    }
  }

  /**
   * Push CC7/CC11/pan into each active worklet voice on the channel.
   * Channel gain nodes are not in the worklet path (worklet →
   * masterVolume), so subclasses overriding updateChannelVolume
   * (MidyGM2, Midy) must call this as well: their overrides shadow
   * the base implementation, and without this push mid-note
   * CC7/CC11/pan updates never reach worklet voices. `gain` is the
   * channel CC gain without any amplitude-control effect factor,
   * matching the gain computed at worklet noteOn.
   */
  pushWorkletChannelVolume(
    channel: TChannel,
    gain: number,
    chPan: number,
    scheduleTime: number,
  ): void {
    const stacks = channel.activeNotes;
    for (let i = 0; i < stacks.length; i++) {
      const stack = stacks[i];
      if (!stack) continue;
      for (let j = 0; j < stack.length; j++) {
        const note = stack[j] as {
          workletVoiceId?: number | null;
          workletBaseAtten?: number;
          workletZonePan?: number;
        };
        const baseAtten = note.workletBaseAtten ?? 1;
        const zonePan = note.workletZonePan ?? 0;
        const voiceGain = Math.max(0, baseAtten * gain);
        const pan = Math.max(
          -1,
          Math.min(1, zonePan * 2 + (chPan - 64 / 127) * 2),
        );
        this.queueWorkletParams(
          note as unknown as TNote,
          { gain: voiceGain, pan },
          scheduleTime,
        );
      }
    }
  }

  /** Key-based (drum) variant of pushWorkletChannelVolume. */
  pushWorkletKeyVolume(
    channel: TChannel,
    keyNumber: number,
    gain: number,
    chPan: number,
    scheduleTime: number,
  ): void {
    const stacks = channel.activeNotes;
    for (let i = 0; i < stacks.length; i++) {
      const stack = stacks[i];
      if (!stack) continue;
      for (let j = 0; j < stack.length; j++) {
        const note = stack[j] as {
          noteNumber?: number;
          workletVoiceId?: number | null;
          workletBaseAtten?: number;
          workletZonePan?: number;
        };
        if (note.noteNumber !== keyNumber) continue;
        const baseAtten = note.workletBaseAtten ?? 1;
        const zonePan = note.workletZonePan ?? 0;
        const voiceGain = Math.max(0, baseAtten * gain);
        const pan = Math.max(
          -1,
          Math.min(1, zonePan * 2 + (chPan - 64 / 127) * 2),
        );
        this.queueWorkletParams(
          note as unknown as TNote,
          { gain: voiceGain, pan },
          scheduleTime,
        );
      }
    }
  }

  updateChannelVolume(channel: TChannel, scheduleTime: number): void {
    const state = channel.state;
    // Square-law vs GM default (CC7=100, CC11=127). Channel gain is
    // the sole CC7/CC11 owner: getVoiceParams strips their modulator
    // contribution from initialAttenuation.
    const abs = sf2VolumeExprGain(state.volumeMSB, state.expressionMSB);
    const gain = abs / DEFAULT_SF2_VOLUME_EXPR_GAIN;

    this.pushWorkletChannelVolume(channel, gain, state.panMSB, scheduleTime);

    if (!channel.gainL) return;
    const { gainLeft, gainRight } = this.panToGain(state.panMSB);
    const timeConstant = this.perceptualSmoothingTime / 5;
    channel.gainL.gain
      .cancelAndHoldAtTime(scheduleTime)
      .setTargetAtTime(gain * gainLeft, scheduleTime, timeConstant);
    channel.gainR.gain
      .cancelAndHoldAtTime(scheduleTime)
      .setTargetAtTime(gain * gainRight, scheduleTime, timeConstant);
  }

  handleUniversalNonRealTimeExclusiveMessage(
    data: Uint8Array,
    scheduleTime: number,
    channels: TChannel[] = this.channels,
  ): void {
    switch (data[2]) {
      case 9:
        switch (data[3]) {
          case 1:
            this.GM1SystemOn(scheduleTime, channels);
            break;
          case 2: // GM System Off
            break;
          default:
            if (this.debug) {
              console.warn(`Unsupported Exclusive Message: ${data}`);
            }
        }
        break;
      default:
        if (this.debug) console.warn(`Unsupported Exclusive Message: ${data}`);
    }
  }

  GM1SystemOn(
    scheduleTime: number,
    channels: TChannel[] = this.channels,
  ): void {
    const isPrimary = channels === this.channels;
    if (isPrimary) {
      this.mode = "GM1";
      this.exclusiveClassNotes.fill(null);
      this.drumExclusiveClassNotes.fill(null);
    }
    // Offline lightweight bakers (createOfflineRenderPlayer with a subset of
    // activeChannelNumbers) leave inactive slots as undefined — skip them.
    for (let ch = 0; ch < channels.length; ch++) {
      const channel = channels[ch];
      if (!channel) continue;
      channel.allSoundOff(scheduleTime);
    }
    this.resetChannels(channels, scheduleTime);
    if (isPrimary) {
      this.setMasterVolume(1, scheduleTime);
    }
  }

  handleUniversalRealTimeExclusiveMessage(
    data: Uint8Array,
    scheduleTime: number,
  ): void {
    switch (data[2]) {
      case 4:
        switch (data[3]) {
          case 1:
            return this.handleMasterVolumeSysEx(data, scheduleTime);
          default:
            if (this.debug) {
              console.warn(`Unsupported Exclusive Message: ${data}`);
            }
        }
        break;
      default:
        if (this.debug) console.warn(`Unsupported Exclusive Message: ${data}`);
    }
  }

  fadeMasterVolumeTo(
    value: number,
    duration: number,
    scheduleTime?: number,
  ): void {
    const t = scheduleTime ?? this.audioContext.currentTime;
    const timeConstant = duration / 5;
    this.masterVolumeLocked = true;
    this.masterVolume.gain.cancelAndHoldAtTime(t).setTargetAtTime(
      value * value,
      t,
      timeConstant,
    );
    // Unlock after the fade. Prefer the audio clock so background-tab
    // setTimeout throttling does not leave masterVolumeLocked stuck true
    // longer than intended. Fall back to setTimeout when the context is
    // not running (suspended / offline), where the audio clock does not
    // advance. If pause/stop/seek aborts the scheduleTask via
    // cancelScheduledTasks(), that path clears masterVolumeLocked.
    const unlockAt = t + duration;
    const unlock = () => {
      this.masterVolumeLocked = false;
    };
    const ac = this.audioContext;
    if (
      ac instanceof AudioContext && ac.state === "running" && this.scheduler
    ) {
      this.scheduleTask(unlock, unlockAt);
    } else {
      setTimeout(
        unlock,
        Math.max(0, (unlockAt - ac.currentTime) * 1000),
      );
    }
  }

  fadeOutMasterVolume(duration: number, scheduleTime?: number): void {
    this.fadeMasterVolumeTo(0, duration, scheduleTime);
  }

  handleMasterVolumeSysEx(data: Uint8Array, scheduleTime: number): void {
    const volume = (data[5] * 128 + data[4]) / 16383;
    this.setMasterVolume(volume, scheduleTime);
  }

  setMasterVolume(value: number, scheduleTime?: number): void {
    const t: number = scheduleTime ?? this.audioContext.currentTime;
    const timeConstant = this.perceptualSmoothingTime / 5; // 99.3% (5 * tau)
    this.masterVolume.gain
      .cancelAndHoldAtTime(t)
      .setTargetAtTime(value * value, t, timeConstant);
  }

  handleSysEx(
    data: Uint8Array,
    scheduleTime: number,
    channels: TChannel[] = this.channels,
  ): void {
    switch (data[0]) {
      case 126:
        return this.handleUniversalNonRealTimeExclusiveMessage(
          data,
          scheduleTime,
          channels,
        );
      case 127:
        return this.handleUniversalRealTimeExclusiveMessage(data, scheduleTime);
      default:
        if (this.debug) console.warn(`Unsupported Exclusive Message: ${data}`);
    }
  }

  cancelScheduledTasks(): void {
    // Any in-flight fadeMasterVolumeTo unlock was scheduled via
    // scheduleTask; stopping those sources means the fade was aborted, so
    // the lock is no longer meaningful.
    this.masterVolumeLocked = false;
    const sources = Array.from(this.pendingSchedulerSources);
    for (let i = 0; i < sources.length; i++) {
      try {
        sources[i].stop();
      } catch {
        // already stopped/ended
      }
    }
  }

  async waitForPendingSources(
    label: string,
    getPending: () => { source: AudioBufferSourceNode | null; done: boolean }[],
  ): Promise<void> {
    const deadline = Date.now() + this.drainTimeoutMs;
    while (true) {
      const pending = getPending();
      let allDone = true;
      for (let i = 0; i < pending.length; i++) {
        if (!pending[i].done) {
          allDone = false;
          break;
        }
      }
      if (allDone) break;
      if (Date.now() > deadline) {
        if (this.debug) {
          console.warn(
            `${label}: timed out waiting for sources to end; forcing stop`,
          );
        }
        for (let i = 0; i < pending.length; i++) {
          const p = pending[i];
          if (p.source) {
            try {
              p.source.stop();
            } catch {
              // already stopped/ended
            }
            p.source.disconnect();
          }
          p.done = true;
        }
        break;
      }
      await this.waitTick();
    }
  }

  async waitUntil(
    predicate: () => boolean,
    maxSeconds: number,
  ): Promise<void> {
    if (predicate()) return;
    const ac = this.audioContext;
    const useAudioClock = ac instanceof AudioContext &&
      ac.state === "running" &&
      !!this.scheduler;
    const deadline = useAudioClock
      ? ac.currentTime + maxSeconds
      : Date.now() + maxSeconds * 1000;
    while (!predicate()) {
      if (useAudioClock) {
        if (ac.currentTime >= deadline) return;
      } else {
        if (Date.now() >= deadline) return;
      }
      await this.waitTick();
    }
  }

  waitTick(): Promise<void> {
    // Prefer the audio clock while the context is running — accurate even
    // when the tab is backgrounded and setTimeout is heavily throttled.
    // When suspended/offline the audio clock does not advance, so fall
    // back to setTimeout to avoid hanging the drain loop forever.
    const ac = this.audioContext;
    if (
      ac instanceof AudioContext && ac.state === "running" && this.scheduler
    ) {
      return this.scheduleTask(
        () => {},
        ac.currentTime + this.noteCheckInterval,
      );
    }
    return new Promise((resolve) => {
      setTimeout(resolve, this.noteCheckInterval * 1000);
    });
  }

  scheduleTask(callback: () => void, scheduleTime: number): Promise<void> {
    return new Promise((resolve) => {
      const bufferSource = new AudioBufferSourceNode(this.audioContext, {
        buffer: this.schedulerBuffer!,
      });
      bufferSource.connect(this.scheduler!);
      this.pendingSchedulerSources.add(bufferSource);
      bufferSource.onended = () => {
        this.pendingSchedulerSources.delete(bufferSource);
        try {
          callback();
        } finally {
          bufferSource.disconnect();
          resolve();
        }
      };
      bufferSource.start(scheduleTime);
    });
  }

  // Resolve voice IDs / preload entries for the current timeline.
  prepareVoices(): void {
    const { channels, timeline, voiceCounter } = this;
    const settings = (this.constructor as typeof BasePlayer).channelSettings;
    for (let ch = 0; ch < channels.length; ch++) {
      const channel = channels[ch];
      channel.resetSettings(settings);
      // Subclass factory — see Player.createControllerState.
      channel.state = this.createControllerState();
      channel.isDrum = false;
      channel.detune = 0;
      channel.programNumber = 0;
    }
    if (channels[9]) channels[9].isDrum = true;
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
          if (audioBufferId !== undefined) {
            voiceCounter.set(
              audioBufferId,
              (voiceCounter.get(audioBufferId) ?? 0) + 1,
            );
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
              if (!seenPreloadIds.has(audioBufferId)) {
                seenPreloadIds.add(audioBufferId);
                preloadEntries.push({ audioBufferId, voiceParams });
              }
            }
          }
          break;
        }
        case "programChange":
          channels[event.channel!].setProgramChange(event.programNumber!);
      }
    }
    this.noteAudioBufferIds = noteAudioBufferIds;
    this.preloadEntries = preloadEntries;
    {
      const pairs = Array.from(voiceCounter);
      for (let i = 0; i < pairs.length; i++) {
        if (pairs[i][1] === 1) voiceCounter.delete(pairs[i][0]);
      }
    }
    this.GM1SystemOn(this.audioContext.currentTime);
  }

  async preloadSamplesBase(): Promise<void> {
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
    if (taskCount === 0) return;
    tasks.length = taskCount;
    await Promise.all(tasks);
  }
}
