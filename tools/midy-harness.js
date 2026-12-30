// Runs INSIDE the headless browser page (loaded as a <script type="module">
// by tools/render-midy-headless.ts via Puppeteer). Real AudioContext /
// OfflineAudioContext / GainNode / BiquadFilterNode are all natively
// available here, unlike in Deno — that's the whole point of driving midy
// from a real browser instead of a Node/Deno Web Audio polyfill.
//
// Assumes the browser build of midy is at "../dist/midy.js" relative to
// this file. Adjust the import below if your build output path differs.
import { Midy } from "../dist/midy.js";

/**
 * @param {ArrayBuffer} audioBuffer
 * @returns {Uint8Array} bytes of a WAV file (PCM32 float, matches
 *   AudioBuffer's native Float32 samples 1:1 — no quantization).
 */
function encodeWavFloat32(audioBuffer) {
  const numChannels = audioBuffer.numberOfChannels;
  const sampleRate = audioBuffer.sampleRate;
  const numFrames = audioBuffer.length;
  const bytesPerSample = 4;
  const blockAlign = numChannels * bytesPerSample;
  const dataSize = numFrames * blockAlign;

  const buffer = new ArrayBuffer(44 + dataSize);
  const view = new DataView(buffer);

  const writeString = (offset, str) => {
    for (let i = 0; i < str.length; i++) {
      view.setUint8(offset + i, str.charCodeAt(i));
    }
  };

  writeString(0, "RIFF");
  view.setUint32(4, 36 + dataSize, true);
  writeString(8, "WAVE");
  writeString(12, "fmt ");
  view.setUint32(16, 16, true); // fmt chunk size
  view.setUint16(20, 3, true); // format = 3 (IEEE float)
  view.setUint16(22, numChannels, true);
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * blockAlign, true); // byte rate
  view.setUint16(32, blockAlign, true);
  view.setUint16(34, bytesPerSample * 8, true); // bits per sample
  writeString(36, "data");
  view.setUint32(40, dataSize, true);

  const channelData = [];
  for (let ch = 0; ch < numChannels; ch++) {
    channelData.push(audioBuffer.getChannelData(ch));
  }
  let offset = 44;
  for (let frame = 0; frame < numFrames; frame++) {
    for (let ch = 0; ch < numChannels; ch++) {
      view.setFloat32(offset, channelData[ch][frame], true);
      offset += 4;
    }
  }
  return new Uint8Array(buffer);
}

function base64FromBytes(bytes) {
  let binary = "";
  const chunkSize = 0x8000;
  for (let i = 0; i < bytes.length; i += chunkSize) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunkSize));
  }
  return btoa(binary);
}

function bytesFromBase64(base64) {
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

/**
 * @param {{
 *   midiBytesBase64: string,
 *   soundFontBytesBase64: string,
 *   cacheMode: "none"|"note"|"segment"|"chunk"|"audio"|"worklet",
 *   sampleRate?: number,
 *   useAlmostSimplePitchBend?: boolean,
 *   simpleNoteVelocityQuantStep?: number,
 *   timingOnly?: boolean,
 * }} params
 * @returns {Promise<{
 *   wavBase64?: string,
 *   useAlmostSimplePitchBend: boolean,
 *   simpleNoteVelocityQuantStep: number,
 *   cacheMode: string,
 *   loadMidiMs: number,
 *   renderMs: number,
 *   totalMs: number,
 *   bufferDurationSec: number,
 *   sampleRate: number,
 *   frames: number,
 * }>}
 */
async function renderMidyMode(params) {
  const audioContext = new (globalThis.AudioContext ||
    globalThis.webkitAudioContext)({
    sampleRate: params.sampleRate ?? 48000,
  });

  const player = new Midy(audioContext);
  const tSf0 = performance.now();
  await player.loadSoundFont(bytesFromBase64(params.soundFontBytesBase64));
  const loadSfMs = performance.now() - tSf0;
  player.cacheMode = params.cacheMode; // set before loadMIDI

  // Optional experimental flags — must be applied BEFORE loadMIDI so
  // classification / bake paths see them.
  if (params.useAlmostSimplePitchBend != null) {
    if (typeof player.useAlmostSimplePitchBend === "undefined") {
      throw new Error(
        "useAlmostSimplePitchBend requested but Midy build has no such property — rebuild dist/midy.js from patched player.ts",
      );
    }
    player.useAlmostSimplePitchBend = !!params.useAlmostSimplePitchBend;
  }
  if (params.simpleNoteVelocityQuantStep != null) {
    if (typeof player.simpleNoteVelocityQuantStep === "undefined") {
      throw new Error(
        "simpleNoteVelocityQuantStep requested but Midy build has no such property — rebuild dist/midy.js from patched player.ts",
      );
    }
    player.simpleNoteVelocityQuantStep = params.simpleNoteVelocityQuantStep | 0;
  }
  if (params.settings) {
    for (const [key, value] of Object.entries(params.settings)) {
      if (typeof player[key] === "undefined") {
        throw new Error(`setting ${key} requested but Midy build has no such property`);
      }
      player[key] = value;
      if (player[key] !== value) {
        throw new Error(`setting ${key} did not stick: requested=${value} actual=${player[key]}`);
      }
    }
  }
  // Echo so headless tests can prove the flags took effect (see page console).
  console.log(
    `[midy-harness] useAlmostSimplePitchBend=${player.useAlmostSimplePitchBend} ` +
      `(requested=${params.useAlmostSimplePitchBend}) ` +
      `simpleNoteVelocityQuantStep=${player.simpleNoteVelocityQuantStep} ` +
      `(requested=${params.simpleNoteVelocityQuantStep}) cacheMode=${params.cacheMode}`,
  );
  if (
    params.useAlmostSimplePitchBend != null &&
    !!player.useAlmostSimplePitchBend !== !!params.useAlmostSimplePitchBend
  ) {
    throw new Error(
      `useAlmostSimplePitchBend did not stick: requested=${params.useAlmostSimplePitchBend} actual=${player.useAlmostSimplePitchBend}`,
    );
  }
  if (
    params.simpleNoteVelocityQuantStep != null &&
    player.simpleNoteVelocityQuantStep !==
      (params.simpleNoteVelocityQuantStep | 0)
  ) {
    throw new Error(
      `simpleNoteVelocityQuantStep did not stick: requested=${params.simpleNoteVelocityQuantStep} actual=${player.simpleNoteVelocityQuantStep}`,
    );
  }

  // Time loadMIDI separately — "audio" mode also runs render() inside it.
  const tLoad0 = performance.now();
  await player.loadMIDI(bytesFromBase64(params.midiBytesBase64));
  const loadMidiMs = performance.now() - tLoad0;

  // "audio" mode renders automatically inside loadMIDI() when cacheMode was
  // already "audio" at load time; every other mode needs an explicit call.
  // For fair render timing when buffer is already present (audio), count that
  // work under renderMs via loadMidi (see renderMs attribution below).
  const tRender0 = performance.now();
  let rendered = player.renderedAudioBuffer;
  let renderMs;
  if (rendered) {
    // Render happened inside loadMIDI (audio mode). Attribute loadMIDI cost
    // to renderMs for apples-to-apples mode comparison of "time to buffer".
    renderMs = loadMidiMs;
  } else {
    rendered = await player.render();
    renderMs = performance.now() - tRender0;
  }
  if (!rendered) {
    throw new Error(
      `render() returned nothing for cacheMode=${params.cacheMode}`,
    );
  }

  const bufferDurationSec = rendered.duration ??
    (rendered.length / rendered.sampleRate);
  const frames = rendered.length;
  const sampleRate = rendered.sampleRate;
  // Simpler total: SF load is shared noise; primary metric is renderMs.
  console.log(
    `[midy-harness] timing cacheMode=${params.cacheMode} ` +
      `loadSfMs=${loadSfMs.toFixed(0)} loadMidiMs=${loadMidiMs.toFixed(0)} ` +
      `renderMs=${renderMs.toFixed(0)} bufferSec=${
        bufferDurationSec.toFixed(2)
      }`,
  );

  const out = {
    useAlmostSimplePitchBend: !!player.useAlmostSimplePitchBend,
    simpleNoteVelocityQuantStep: player.simpleNoteVelocityQuantStep,
    cacheMode: params.cacheMode,
    loadSfMs,
    loadMidiMs,
    renderMs,
    totalMs: loadSfMs +
      (params.cacheMode === "audio" ? loadMidiMs : loadMidiMs + renderMs),
    bufferDurationSec,
    sampleRate,
    frames,
  };

  if (!params.timingOnly) {
    const wavBytes = encodeWavFloat32(rendered);
    out.wavBase64 = base64FromBytes(wavBytes);
  }

  try {
    await audioContext.close();
  } catch {
    // ignore
  }
  return out;
}

// Exposed for Puppeteer's page.evaluate() to call by name.
globalThis.__renderMidyMode = renderMidyMode;
