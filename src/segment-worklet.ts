/**
 * Segment-mode worklet mix: one AudioWorkletNode with one mono output
 * per channel, replacing per-tile AudioBufferSourceNodes. Each output
 * connects to the channel's live gainL/gainR, so volume/pan/CC stay
 * live exactly as with source nodes.
 */
const PROCESSOR_SOURCE = `
class SegmentMixProcessor extends AudioWorkletProcessor {
  constructor() {
    super();
    this.queues = [];
    this.procSum = 0; this.procMax = 0; this.procCount = 0;
    this.port.onmessage = (e) => {
      const m = e.data;
      if (m.type === "stats") {
        this.port.postMessage({ type: "stats", sum: this.procSum, max: this.procMax, count: this.procCount });
        return;
      }
      if (m.type === "flush") { this.queues = []; return; }
      if (m.type === "tile") {
        (this.queues[m.channel] ??= []).push({ data: m.data, start: m.startFrame });
      }
    };
  }
  process(_inputs, outputs) {
    const frame = currentFrame;
    for (let ch = 0; ch < outputs.length; ch++) {
      const out = outputs[ch][0];
      if (!out) continue;
      out.fill(0);
      const q = this.queues[ch];
      if (!q || q.length === 0) continue;
      for (let i = q.length - 1; i >= 0; i--) {
        const t = q[i];
        const offset = frame - t.start;
        if (offset >= t.data.length) { q.splice(i, 1); continue; }
        const from = Math.max(0, offset);
        const to = Math.min(t.data.length, offset + out.length);
        if (to > from) this.procSum += to - from;
        for (let s = from; s < to; s++) out[s - offset] += t.data[s];
      }
    }
    this.procCount++;
    if (this.procCount % 3750 === 0) {
      this.port.postMessage({ type: "stats", sum: this.procSum, max: this.procMax, count: this.procCount });
    }
    return true;
  }
}
registerProcessor("midy-segment-mix", SegmentMixProcessor);
`;

let modulePromise: Promise<void> | null = null;

export async function createSegmentWorkletNode(
  ctx: BaseAudioContext,
  channels: { gainL: GainNode; gainR: GainNode }[],
): Promise<AudioWorkletNode> {
  if (!modulePromise) {
    const url = URL.createObjectURL(
      new Blob([PROCESSOR_SOURCE], { type: "text/javascript" }),
    );
    modulePromise = ctx.audioWorklet.addModule(url);
  }
  await modulePromise;
  const node = new AudioWorkletNode(ctx, "midy-segment-mix", {
    numberOfInputs: 0,
    numberOfOutputs: channels.length,
    outputChannelCount: channels.map(() => 1),
  });
  channels.forEach((channel, ch) => {
    node.connect(channel.gainL, ch);
    node.connect(channel.gainR, ch);
  });
  return node;
}
