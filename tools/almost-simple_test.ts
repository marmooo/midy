// Unit tests for almost-simple (gain-only) classification.
//
// Does not need fluidsynth or a browser — only web-audio-api mocks and the
// Player classification helpers. Complements tools/compare-almost-simple.test.ts
// (audio vs fluidsynth) and tools/compare-controllers.test.ts (CC7/CC11 drop).
//
// Usage:
//   deno test -A tests/almost-simple_test.ts
//
// Import side-effect: injects Web Audio constructors into globalThis.
import { assertEquals, assertNotEquals } from "../tests/mock-shared.ts";
import { Player } from "../src/player.ts";
import type { NoteOnEventEntry } from "../src/cache-strategy.ts";
import type { TimelineEvent } from "../src/base-player.ts";

function makePlayer(): Player {
  const ctx = new AudioContext();
  return new Player(ctx);
}

function noteEntry(
  events: TimelineEvent[],
  duration = 1.0,
  durationTicks = 480,
): NoteOnEventEntry {
  return {
    duration,
    durationTicks,
    startTime: 0,
    startTicks: 0,
    events,
  };
}

function cc(
  ticks: number,
  controllerType: number,
  value: number,
): TimelineEvent {
  return {
    type: "controller",
    ticks,
    startTime: ticks,
    controllerType,
    value,
  };
}

function pitchBend(ticks: number, value: number): TimelineEvent {
  return {
    type: "pitchBend",
    ticks,
    startTime: ticks,
    value,
  };
}

Deno.test("almost-simple: pure note is simple, not gain-only", () => {
  const player = makePlayer();
  const entry = noteEntry([]);
  // deno-lint-ignore no-explicit-any
  const p = player as any;
  assertEquals(p.hasWaveformAutomation(entry), false);
  assertEquals(p.hasGainOnlyAutomation(entry), false);
  assertEquals(player.isSimpleNote({ noteEvent: entry }), true);
});

Deno.test("almost-simple: CC7-only is simple + gain-only", () => {
  const player = makePlayer();
  const entry = noteEntry([cc(240, 7, 40)]);
  // deno-lint-ignore no-explicit-any
  const p = player as any;
  assertEquals(p.hasWaveformAutomation(entry), false);
  assertEquals(p.hasGainOnlyAutomation(entry), true);
  assertEquals(player.isSimpleNote({ noteEvent: entry }), true);
});

Deno.test("almost-simple: CC11-only is simple + gain-only", () => {
  const player = makePlayer();
  const entry = noteEntry([cc(120, 11, 20), cc(240, 11, 100)]);
  // deno-lint-ignore no-explicit-any
  const p = player as any;
  assertEquals(p.hasWaveformAutomation(entry), false);
  assertEquals(p.hasGainOnlyAutomation(entry), true);
  assertEquals(player.isSimpleNote({ noteEvent: entry }), true);
});

Deno.test("almost-simple: CC7+CC11 is still gain-only", () => {
  const player = makePlayer();
  const entry = noteEntry([cc(100, 7, 50), cc(200, 11, 30)]);
  // deno-lint-ignore no-explicit-any
  const p = player as any;
  assertEquals(p.hasWaveformAutomation(entry), false);
  assertEquals(p.hasGainOnlyAutomation(entry), true);
  assertEquals(player.isSimpleNote({ noteEvent: entry }), true);
});

Deno.test("almost-simple: sustain CC64 does not force complex or gain-only", () => {
  const player = makePlayer();
  const entry = noteEntry([cc(0, 64, 127)]);
  // deno-lint-ignore no-explicit-any
  const p = player as any;
  assertEquals(p.hasWaveformAutomation(entry), false);
  assertEquals(p.hasGainOnlyAutomation(entry), false);
  assertEquals(player.isSimpleNote({ noteEvent: entry }), true);
});

Deno.test("almost-simple: pitch bend is almost-simple by default", () => {
  const player = makePlayer();
  const entry = noteEntry([pitchBend(100, 9000)]);
  // deno-lint-ignore no-explicit-any
  const p = player as any;
  // Default useAlmostSimplePitchBend=true → bend stays on TypedArray path.
  assertEquals(p.hasWaveformAutomation(entry), false);
  assertEquals(p.hasGainOnlyAutomation(entry), false);
  assertEquals(player.isSimpleNote({ noteEvent: entry }), true);
});

Deno.test("almost-simple: pitch bend forces complex when flag off", () => {
  const player = makePlayer();
  player.useAlmostSimplePitchBend = false;
  const entry = noteEntry([pitchBend(100, 9000)]);
  // deno-lint-ignore no-explicit-any
  const p = player as any;
  assertEquals(p.hasWaveformAutomation(entry), true);
  assertEquals(p.hasGainOnlyAutomation(entry), false);
  assertEquals(player.isSimpleNote({ noteEvent: entry }), false);
});

Deno.test("almost-simple: pan (CC10) is almost-simple pan (not complex)", () => {
  const player = makePlayer();
  const entry = noteEntry([cc(100, 10, 0)]);
  // deno-lint-ignore no-explicit-any
  const p = player as any;
  // CC10-only stays on TypedArray path via hasPanOnlyAutomation.
  assertEquals(p.hasWaveformAutomation(entry), false);
  assertEquals(p.hasPanOnlyAutomation(entry), true);
  assertEquals(p.hasGainOnlyAutomation(entry), false);
  assertEquals(player.isSimpleNote({ noteEvent: entry }), true);
});

Deno.test("almost-simple: modulation (CC1) forces complex", () => {
  const player = makePlayer();
  const entry = noteEntry([cc(50, 1, 64)]);
  // deno-lint-ignore no-explicit-any
  const p = player as any;
  assertEquals(p.hasWaveformAutomation(entry), true);
  assertEquals(p.hasGainOnlyAutomation(entry), false);
  assertEquals(player.isSimpleNote({ noteEvent: entry }), false);
});

Deno.test("almost-simple: gain + pitch bend is almost-simple by default", () => {
  const player = makePlayer();
  const entry = noteEntry([cc(50, 11, 40), pitchBend(100, 8192)]);
  // deno-lint-ignore no-explicit-any
  const p = player as any;
  // Bend coexists with gain on the TypedArray path when almost-simple bend is on.
  assertEquals(p.hasWaveformAutomation(entry), false);
  assertEquals(p.hasGainOnlyAutomation(entry), true);
  assertEquals(player.isSimpleNote({ noteEvent: entry }), true);
});

Deno.test("almost-simple: gain + pitch bend is complex when bend flag off", () => {
  const player = makePlayer();
  player.useAlmostSimplePitchBend = false;
  const entry = noteEntry([cc(50, 11, 40), pitchBend(100, 8192)]);
  // deno-lint-ignore no-explicit-any
  const p = player as any;
  assertEquals(p.hasWaveformAutomation(entry), true);
  assertEquals(p.hasGainOnlyAutomation(entry), false);
  assertEquals(player.isSimpleNote({ noteEvent: entry }), false);
});

Deno.test("almost-simple: finalizeSimpleNoteClassification puts gain-only in simpleNoteSet", () => {
  const player = makePlayer();
  player.cacheMode = "chunk";
  // timelineIndex 0: pure simple
  // timelineIndex 1: gain-only
  // timelineIndex 2: pitch bend (almost-simple by default)
  // timelineIndex 3: modulation → complex
  player.noteOnEvents = [
    noteEntry([]),
    noteEntry([cc(100, 7, 20)]),
    noteEntry([pitchBend(100, 10000)]),
    noteEntry([cc(50, 1, 64)]),
  ];
  // No tiled set → classify all noteOnEvents
  player.tiledBakedSet.clear();
  player.finalizeSimpleNoteClassification();

  assertEquals(player.simpleNoteSet.has(0), true, "pure simple");
  assertEquals(player.simpleNoteSet.has(1), true, "gain-only → simple");
  assertEquals(
    player.simpleNoteSet.has(2),
    true,
    "pitch bend → simple (almost-simple)",
  );
  assertEquals(player.simpleNoteSet.has(3), false, "modulation → complex");
});

Deno.test("almost-simple: gain curve fingerprint differs for different trajectories", () => {
  const player = makePlayer();
  // deno-lint-ignore no-explicit-any
  const p = player as any;
  const a = noteEntry([cc(100, 11, 20)]);
  const b = noteEntry([cc(100, 11, 80)]);
  const fa = p.serializeGainOnlyAutomationEvents(a);
  const fb = p.serializeGainOnlyAutomationEvents(b);
  assertNotEquals(fa, fb, "different expression targets must not share a key");
  assertEquals(fa.includes("g:"), true);
});

Deno.test("almost-simple: computeGainOnlyChannelCurve steps to new gain", () => {
  const player = makePlayer();
  // deno-lint-ignore no-explicit-any
  const p = player as any;
  const entry = noteEntry([cc(240, 11, 20)]); // at ~0.5s if 480 ticks = 1s
  // durationTicks 480, duration 1.0 → tick 240 ≈ 0.5s
  entry.duration = 1.0;
  entry.durationTicks = 480;
  const sampleRate = 100; // tiny for easy indexing
  const length = 100;
  const curve = p.computeGainOnlyChannelCurve(
    entry,
    100 / 127, // vol0
    100 / 127, // expr0
    length,
    sampleRate,
    1.0,
  ) as Float32Array;
  assertEquals(curve.length, length);
  const g0 = curve[0];
  const gLate = curve[length - 1];
  // FluidSynth concave ≡ (cc/127)² amplitude; expr 100→20 → (20/100)² = 0.04.
  assertEquals(g0 > gLate, true, "late gain must be quieter after expr drop");
  const ratio = gLate / g0;
  if (ratio > 0.1 || ratio < 0.01) {
    throw new Error(
      `unexpected gain ratio ${ratio.toFixed(4)} (want ~0.04 from expr 100→20)`,
    );
  }
});

Deno.test("almost-simple: CCs with no handler do not force complex", () => {
  const player = makePlayer();
  // deno-lint-ignore no-explicit-any
  const p = player as any;
  // Breath / foot / legato / hold-2 / tremolo / NRPN select / local
  // control: no handler in any player class, so setControlChange only
  // warns and the CC never reaches sounding notes on any path.
  for (const ct of [2, 4, 68, 69, 92, 98, 99, 122]) {
    const entry = noteEntry([cc(100, ct, 64)]);
    assertEquals(p.hasWaveformAutomation(entry), false, `CC${ct}`);
    assertEquals(p.hasGainOnlyAutomation(entry), false, `CC${ct}`);
    assertEquals(player.isSimpleNote({ noteEvent: entry }), true, `CC${ct}`);
  }
});

Deno.test("almost-simple: sostenuto CC66 does not force complex", () => {
  const player = makePlayer();
  // deno-lint-ignore no-explicit-any
  const p = player as any;
  // Duration is resolved by buildNoteOnDurations, same as sustain CC64.
  const entry = noteEntry([cc(0, 66, 127), cc(240, 66, 0)]);
  assertEquals(p.hasWaveformAutomation(entry), false);
  assertEquals(player.isSimpleNote({ noteEvent: entry }), true);
});

Deno.test("almost-simple: gain + no-handler CC is still gain-only", () => {
  const player = makePlayer();
  // deno-lint-ignore no-explicit-any
  const p = player as any;
  const entry = noteEntry([cc(100, 7, 50), cc(200, 2, 90)]);
  assertEquals(p.hasWaveformAutomation(entry), false);
  assertEquals(p.hasGainOnlyAutomation(entry), true);
});

Deno.test("almost-simple: handled CCs still force complex", () => {
  const player = makePlayer();
  // deno-lint-ignore no-explicit-any
  const p = player as any;
  // Data entry / RPN select / reset-all-controllers have handlers in
  // the base table and can reshape sounding notes (tuning, reset).
  for (const ct of [6, 38, 100, 101, 121]) {
    const entry = noteEntry([cc(100, ct, 64)]);
    assertEquals(p.hasWaveformAutomation(entry), true, `CC${ct}`);
    assertEquals(player.isSimpleNote({ noteEvent: entry }), false, `CC${ct}`);
  }
});

Deno.test("almost-simple: adding a handler makes its CC force complex", () => {
  const player = makePlayer();
  // deno-lint-ignore no-explicit-any
  const p = player as any;
  const entry = noteEntry([cc(100, 2, 64)]);
  assertEquals(p.hasWaveformAutomation(entry), false);
  // A subclass (e.g. Midy sound controllers) that handles a CC must
  // keep those notes on the complex path automatically.
  player.controlChangeHandlers[2] = () => {};
  assertEquals(p.hasWaveformAutomation(entry), true);
});
