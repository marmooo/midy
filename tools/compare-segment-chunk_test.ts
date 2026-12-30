// segment vs chunk vs segment-note-worklet: the three tile/note playback
// paths must produce equivalent audio, so either segment or chunk can be
// dropped later without changing what listeners hear.
//
// Usage:
//   deno test -A tools/compare-segment-chunk_test.ts
//
import {
  buildCrossChannelPolyphonyMidi,
  buildPanCcMidi,
  buildVolumeCcMidi,
} from "./gen-midi-scenarios.ts";
import {
  ensureOutDir,
  HARNESS_DIR,
  OUT_DIR,
  readWav,
  renderMidyMode,
  SAMPLE_RATE,
  SF2_PATH,
  toMono,
} from "./compare-common.ts";

interface Variant {
  name: string;
  cacheMode: "segment" | "chunk";
  settings?: Record<string, unknown>;
}

const VARIANTS: Variant[] = [
  {
    name: "segment",
    cacheMode: "segment",
    settings: { segmentNoteWorklet: false },
  },
  { name: "chunk", cacheMode: "chunk" },
  {
    name: "segment-note-worklet",
    cacheMode: "segment",
    settings: { segmentNoteWorklet: true },
  },
];

function rmsDb(samples: Float32Array): number {
  let sum = 0;
  for (const v of samples) sum += v * v;
  const rms = Math.sqrt(sum / Math.max(1, samples.length));
  return 20 * Math.log10(Math.max(rms, 1e-12));
}

function onsetSec(samples: Float32Array, sampleRate: number): number {
  const threshold = 0.01;
  for (let i = 0; i < samples.length; i++) {
    if (Math.abs(samples[i]) > threshold) return i / sampleRate;
  }
  return -1;
}

function correlation(a: Float32Array, b: Float32Array): number {
  const n = Math.min(a.length, b.length);
  let sa = 0, sb = 0, sab = 0;
  for (let i = 0; i < n; i++) {
    sa += a[i] * a[i];
    sb += b[i] * b[i];
    sab += a[i] * b[i];
  }
  if (sa === 0 || sb === 0) return 0;
  return sab / Math.sqrt(sa * sb);
}

const SCENARIOS: { name: string; build: () => Uint8Array }[] = [
  {
    name: "cross-channel-polyphony",
    build: () => buildCrossChannelPolyphonyMidi(),
  },
  { name: "pan-cc", build: () => buildPanCcMidi() },
  { name: "volume-cc", build: () => buildVolumeCcMidi() },
];

for (const scenario of SCENARIOS) {
  Deno.test(`segment/chunk equivalence: ${scenario.name}`, async () => {
    await ensureOutDir();
    const midiPath = `${OUT_DIR}/seg-chunk-${scenario.name}.mid`;
    await Deno.writeFile(midiPath, scenario.build());

    const renders = new Map<string, Float32Array>();
    for (const variant of VARIANTS) {
      const wav = await renderMidyMode({
        harnessDir: HARNESS_DIR,
        midiPath,
        soundFontPath: SF2_PATH,
        cacheMode: variant.cacheMode,
        sampleRate: SAMPLE_RATE,
        settings: variant.settings,
      });
      const mono = toMono(readWav(wav));
      renders.set(variant.name, mono);
      console.log(
        `  ${variant.name}: rms=${rmsDb(mono).toFixed(1)}dB ` +
          `onset=${onsetSec(mono, SAMPLE_RATE).toFixed(3)}s`,
      );
      if (rmsDb(mono) < -60) {
        throw new Error(`${variant.name} rendered silence`);
      }
    }

    const names = VARIANTS.map((v) => v.name);
    for (let i = 0; i < names.length; i++) {
      for (let j = i + 1; j < names.length; j++) {
        const a = renders.get(names[i])!;
        const b = renders.get(names[j])!;
        const rmsDiff = Math.abs(rmsDb(a) - rmsDb(b));
        const onsetDiff = Math.abs(
          onsetSec(a, SAMPLE_RATE) - onsetSec(b, SAMPLE_RATE),
        );
        const corr = correlation(a, b);
        console.log(
          `  ${names[i]} vs ${names[j]}: rmsDiff=${rmsDiff.toFixed(2)}dB ` +
            `onsetDiff=${(onsetDiff * 1000).toFixed(0)}ms corr=${
              corr.toFixed(3)
            }`,
        );
        // Chunk applies 1/sqrt(maxConcurrent) headroom across all
        // channels, segment per channel, so a level difference of up to
        // ~3dB between them is expected; segment vs its worklet playback
        // must match closely.
        const rmsLimit = names[i] === "segment" &&
            names[j] === "segment-note-worklet"
          ? 1
          : 3.5;
        if (rmsDiff > rmsLimit) {
          throw new Error(
            `${names[i]} vs ${names[j]}: RMS differs by ${
              rmsDiff.toFixed(2)
            }dB`,
          );
        }
        if (onsetDiff > 0.05) {
          throw new Error(
            `${names[i]} vs ${names[j]}: onset differs by ${
              onsetDiff.toFixed(3)
            }s`,
          );
        }
        if (corr < 0.85) {
          throw new Error(
            `${names[i]} vs ${names[j]}: correlation ${corr.toFixed(3)} < 0.85`,
          );
        }
      }
    }
  });
}
