# Midy

A MIDI player/synthesizer for GM-Lite/GM1/GM2 and SF2/SF3, with a TypeScript API
and C/Wasm cores.

This library provides several files depending on the implementation level.

- midy-GMLite.js: support minimal GM-Lite (ref:
  [en](https://amei.or.jp/midistandardcommittee/Recommended_Practice/e/gml-v1.pdf),
  [ja](https://amei.or.jp/midistandardcommittee/Recommended_Practice/General_MIDI_Lite_v1.0_japanese.pdf))
- midy-GM1.js: support minimal GM1 (ref:
  [en](https://midi.org/midi-1-0-detailed-specification),
  [en full](https://archive.org/details/complete_midi_96-1-3/page/n1/mode/2up),
  [ja](https://amei.or.jp/midistandardcommittee/MIDI1.0.pdf))
- midy-GM2.js: support minimal GM2 (ref:
  [en v1.2a](https://amei.or.jp/midistandardcommittee/Recommended_Practice/e/GM2-v12a.pdf),
  [en v1.0](https://amei.or.jp/midistandardcommittee/Recommended_Practice/e/rp24(e).pdf),
  [ja v1.0](https://amei.or.jp/midistandardcommittee/Recommended_Practice/GM2_japanese.pdf))
- midy.js: full implementation (in progress)
- midy.wasm.js: full implementation (in progress)

## Demo

- General
  - [@marmooo/midi-player](https://marmooo.github.io/midi-player/) - GUI library
  - [Free MIDI](https://marmooo.github.io/free-midi/) - A collection of free
    MIDI files
  - [Piano Visualizer](https://marmooo.github.io/piano-visualizer) - Beautiful
    piano visualizer
  - [Pianoroll Trainer](https://marmooo.github.io/pianoroll-trainer) - Practice
    instruments with falling notes
  - [midi2audio](https://marmooo.github.io/midi2audio/) - Convert MIDI to audio
    (WAV, MP3, AAC, FLAC, Opus)
  - [Humidy](https://marmooo.github.io/humidy/) - GM2 MIDI mixer app
  - [Timidy](https://marmooo.github.io/timidy/) - Timidity++ style MIDI player
- Sheet music
  - [Free Scores](https://marmooo.github.io/free-scores/) - A collection of free
    sheet music
  - [alphaTab Player](https://marmooo.github.io/alphatab-player/) - Play sheet
    music with alphaTab
  - [OSMD Player](https://marmooo.github.io/osmd-player/) - Play sheet music
    with OSMD
  - [Verovio Player](https://marmooo.github.io/verovio-player/) - Play sheet
    music with Verovio
- Instruments
  - [Doremi Piano](https://marmooo.github.io/doremi-piano/) - Piano-style MPE
    MIDI controller
  - [4x4pad](https://marmooo.github.io/4x4pad/) - 4x4 grid MPE MIDI controller
  - [Celltone](https://marmooo.github.io/celltone/) - Grid MPE MIDI controller
    with Janko-Piano layout
  - [Isotone](https://marmooo.github.io/isotone/) - Grid MPE MIDI controller
    optimized for chords
  - [Hexatone](https://marmooo.github.io/hexatone/) - Hexagonal MPE MIDI
    controller with Wicki-Hayden layout
  - [Glisstone](https://marmooo.github.io/glisstone/) - Hexagonal MPE MIDI
    controller optimized for glissando
- Games
  - [Tip Tap Notes](https://marmooo.github.io/tip-tap-notes/) - Falling-note
    rhythm game with tap notes
  - [Flip Flap Notes](https://marmooo.github.io/flip-flap-notes/) - Falling-note
    rhythm game with various notes
  - [Zip Zap Notes](https://marmooo.github.io/zip-zap-notes) - Falling-note game
    where you dodge notes
  - [Pick Pack Notes](https://marmooo.github.io/pick-pack-notes) - Falling-note
    game where you collect notes
  - [Spectral Cross](https://marmooo.github.io/spectral-cross/) - Lead the
    melody by inputting the correct directions

## Support Status

All implementations follow the specification.

| Message                  | Support | Notes    |
| :----------------------- | :-----: | :------- |
| Note Off                 |   ✔️    |          |
| Note On                  |   ✔️    |          |
| Polyphonic Key Pressure  |   ✔️    | full GM2 |
| Controller Change        |   ✔️    | full GM2 |
| Program Change           |   ✔️    | full GM2 |
| Channel Pressure         |   ✔️    | full GM2 |
| Pitch Bend               |   ✔️    |          |
| System Exclusive Message |   ✔️    | full GM2 |
| System Common Message    |   ❌    |          |
| System Real Time Message |   ✔️    | full GM2 |
| MIDI Time Code           |   ❌    |          |
| MIDI Show Control        |   ❌    |          |
| MIDI Machine Control     |   ❌    |          |

## Usage

### Initialization

```js
// import { MidyGMLite as Midy } from "midy-GMLite.js";
// import { MidyGM1 as Midy } from "midy-GM1.js";
// import { MidyGM2 as Midy } from "midy-GM2.js";
// import { Midy } from "midy.js";
import { Midy } from "midy.wasm.js";

const audioContext = new AudioContext();
if (audioContext.state === "running") await audioContext.suspend();
const midy = new Midy(audioContext);
await midy.loadMIDI("test.mid");
await midy.loadSoundFont("test.sf3");
await midy.start();
```

### Playback

```js
midy.loop = true;
await midy.start();
await midy.stop();
await midy.pause();
await midy.resume();
midy.seekTo(second);
midy.tempoChange(tempo);
```

### Events

```js
midy.addEventListener("looped", func);
midy.addEventListener("started", func);
midy.addEventListener("ended", func);
midy.addEventListener("stopped", func);
midy.addEventListener("paused", func);
midy.addEventListener("resumed", func);
midy.addEventListener("seeked", func);
midy.addEventListener("tempoChanged", func);
```

### Cache Mode

- `"none"` Full real-time control (dynamic CC, LFO, pitch). Highest CPU.
- `"note"` Per-note offline bake (automation in-interval). MIDI-file only.
- `"segment"` Per-channel offline bake ahead of playback; channel vol/pan stay
  live. With `segmentNoteWorklet`, baked notes are queued directly to an
  AudioWorklet mixer instead of being mixed into tiles first.
- `"chunk"` All-channel tiled offline mix, baked ahead during preroll; vol/pan
  snapshotted into buffer. Kept for its peak-headroom under load, as is
  segment's ahead-of-playback bake.
- `"audio"` Entire song pre-rendered to one buffer. Lowest CPU.
- `"worklet"` Real-time sample synthesis in AudioWorklet.

```
midy.cacheMode = "audio";
// midy.cacheMode = "worklet";
```

### Reverb Mode

- "Convolution" - Convolution Reverb
- "Schroeder" - Schroeder (1962)
- "Moorer" - Moorer (1979)
- "FDN" - FDN (1992)
- "Dattorro" - Dattorro (1997)
- "Freeverb" - Freeverb (1999)
- "VelvetNoise" - Velvet Noise Reverb (2012)

```
midy.setReverbEffect("FDN");
```

### MIDI Message

There are functions that handle MIDI messages as they are, as well as simplified
functions.

```js
midy.handleMessage(data, scheduleTime);
const channel = midy.channels[0];
channel.noteOff(noteNumber, velocity, endTime, force);
channel.noteOn(noteNumber, velocity, startTime);
channel.setPolyphonicKeyPressure(noteNumber, pressure);
channel.setControlChange(controlType, value);
channel.setProgramChange(programNumber);
channel.setChannelPressure(value);
channel.setPitchBend(value);
```

### Control Change

There are functions that handle control changes as they are, as well as
simplified functions.

```js
const channel = midy.channels[0];
channel.setControlChange(controller, value, scheduleTime); // [0-127] value
channel.setModulationDepth(value, scheduleTime); // [0-127] value
channel.setVolume(volume, scheduleTime); // [0-127] value
```

### System Exclusive Message

There are functions that handle SysEx data as is, as well as simplified
functions.

```js
midy.handleSysEx(data, scheduleTime); // SysEx data without F0/F7
midy.handleMasterVolumeSysEx(data, scheduleTime); // [7F 7F 04 01 vv vv] data
midy.setMasterVolume(volume); // [0-1] volume
```

### MPE (MIDI Polyphonic Expression)

```js
midy.noteOff(channelNumber, noteNumber, velocity, endTime, force);
midy.noteOn(channelNumber, noteNumber, velocity, startTime);
midy.setControlChange(channelNumber, controlType, value);
midy.setProgramChange(channelNumber, programNumber);
midy.setChannelPressure(channelNumber, value);
midy.setPitchBend(channelNumber, value);
```

### Multiple Soundfonts

This library supports SF2 and SF3. In addition, it supports multiple soundfonts
and [splitted soundfonts](https://github.com/marmooo/free-soundfonts) that are
optimized for playback on the web. The following example loads only the minimum
presets required for playback.

```js
const soundFontURL = "https://soundfonts.pages.dev/GeneralUser_GS_v2.0.3";
function getSoundFontPaths() {
  const paths = [];
  for (const instrument of midy.instruments) {
    const [bank, program] = instrument.split(":");
    const bankNumber = Number(bank);
    const programNumber = Number(program);
    const index = midy.soundFontTable[programNumber][bankNumber];
    if (index !== undefined) continue;
    const bankDir = String(bankNumber).padStart(3, "0");
    const programFile = String(programNumber).padStart(3, "0");
    paths.push(`${soundFontURL}/${bankDir}/${programFile}.sf3`);
  }
  return paths;
}
const paths = getSoundFontPaths();
await midy.loadSoundFont(paths);
// Optional: custom URL fallback
// (default: melodic .../BBB/PPP → .../000/PPP, drums .../128/PPP → .../128/000)
// await midy.loadSoundFont(paths, { fallback: (url) => [...] });
// await midy.loadSoundFont(paths, { fallback: null }); // disable
```

## Browser builds (JavaScript / Wasm / SIMD / threads)

Pick a dist file at **load time**. Midy does not switch bundles for you.

| Dist                         | Notes                                                  |
| ---------------------------- | ------------------------------------------------------ |
| `midy.js`                    | Pure JavaScript                                        |
| `midy.wasm.js`               | Wasm scalar                                            |
| `midy.wasm-simd.js`          | Wasm + SIMD; relaxed-simd auto-selected when supported |
| `midy.wasm-threads.js`       | Wasm + atomics binary                                  |
| `midy.wasm-threaded-simd.js` | SIMD + atomics                                         |

**SIMD is not auto-selected.** If you ship a `*-simd*` build, detect support in
the app (e.g.
[wasm-feature-detect](https://github.com/GoogleChromeLabs/wasm-feature-detect))
and import the matching file. Loading a SIMD build on a non-SIMD engine fails
module instantiation; mix may fall back to JavaScript inside the worker, but you
should still choose the right bundle up front.

```js
import { simd, threads } from "wasm-feature-detect";

const hasSimd = await simd();
// threads() ≈ atomics; also need crossOriginIsolated for SharedArrayBuffer
const hasThreads = crossOriginIsolated && await threads();

const url = hasSimd && hasThreads
  ? "./dist/midy.wasm-threaded-simd.js"
  : hasSimd
  ? "./dist/midy.wasm-simd.js"
  : hasThreads
  ? "./dist/midy.wasm-threads.js"
  : "./dist/midy.wasm.js";

const { Midy } = await import(url);
```

### SharedArrayBuffer (SAB) and COOP / COEP

**SharedArrayBuffer (SAB)** is a browser memory type that can be seen by
multiple Workers. Midy can use it as a **shared mix destination** when tile mix
is split across workers (`mixParallelMaxParts > 1` and
`useSharedDestMix === true`).

That path needs a **cross-origin isolated** page:

```http
Cross-Origin-Opener-Policy: same-origin
Cross-Origin-Embedder-Policy: require-corp
```

```js
crossOriginIsolated === true;
typeof SharedArrayBuffer === "function";
```

**You do not need SAB for normal playback.** Default is
`mixParallelMaxParts = 1` (single-worker tile mix). If SAB is unavailable, Midy
**automatically** uses private buffers and combines on the main side — audio
still works.

Use COOP/COEP when you specifically want SAB shared-dest mix with
`mixParallelMaxParts > 1`, or other app features that need isolation. Headers
can be set on the static server (or injected by a service worker if the host
allows).

More detail: [`tools/README.md`](tools/README.md).

## Build

### Prerequisites (Wasm core)

`deno task build:wasm-core` compiles `wasm/synth_core.c` to WebAssembly and
embeds it into TypeScript. You need a clang that can target `wasm32` and
`wasm-ld` (from LLVM's lld).

- **Ubuntu / Debian**
  ```
  sudo apt install clang lld-18   # or: lld
  # If wasm-ld is installed as wasm-ld-18, either put it on PATH or rely on
  # wasm/build.sh which already searches common LLVM bin dirs.
  ```
- **macOS (Homebrew)**
  ```
  brew install llvm
  # Ensure wasm-ld is visible, e.g.:
  export PATH="$(brew --prefix llvm)/bin:$PATH"
  ```
- Verify:
  ```
  clang --version
  wasm-ld --version
  ```

Rebuild the core only when `wasm/synth_core.c` (or related scripts) change.
Day-to-day Javascript/TypeScript builds do not require clang.

### Tasks

```
deno task build                   # js + wasm + wasm-simd + wasm-threads + wasm-threaded-simd
deno task build:js                # dist/midy.js, midy.min.js, …
deno task build:wasm              # dist/midy.wasm.js, …
deno task build:wasm-simd         # dist/midy.wasm-simd.js, …
deno task build:wasm-threads      # dist/midy.wasm-threads.js, …
deno task build:wasm-threaded-simd
deno task build:wasm-core         # clang → wasm → embed (when rebuilding the core)
deno task build:all               # build:wasm-core then build
```

## Test

```
deno test tests
deno test tests/GMLite-mock
deno test tests/GM1-mock
deno test tests/GM2-mock
deno test tests/full-mock
deno test tests/MPE-mock
```

## License

Apache-2.0
