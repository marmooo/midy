// Diagnostic: dump triangle (drum 80/81) voice parameters.
import { OUT_DIR, SF2_PATH } from "./compare-common.ts";
import { buildCymbalAlternateMidi } from "./gen-midi-scenarios.ts";
import { renderMidyWorklet } from "./render-midy-worklet-headless.ts";

Deno.test("triangle voice dump", async () => {
  await Deno.mkdir(OUT_DIR, { recursive: true });
  const midiPath = `${OUT_DIR}/diag-triangle-voice.mid`;
  await Deno.writeFile(
    midiPath,
    buildCymbalAlternateMidi({
      noteA: 80,
      noteB: 81,
      hitCount: 2,
      interval: 0.5,
      eachDuration: 0.09,
    }),
  );
  for (const note of [80, 81]) {
    await renderMidyWorklet({
      midiPath,
      soundFontPath: SF2_PATH,
      cacheMode: "worklet",
      tailSec: 1,
      dumpVoice: { channel: 9, note, velocity: 100 },
    });
  }
});
