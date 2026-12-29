/**
 * SIMD binary selection: relaxed-simd when the engine supports it,
 * plain simd128 otherwise. Both binaries are embedded in simd builds.
 */
import { SYNTH_CORE_WASM_BASE64 as SIMD_B64 } from "./synth_core_wasm_simd_b64.ts";
import { SYNTH_CORE_WASM_BASE64 as RELAXED_B64 } from "./synth_core_wasm_relaxed_simd_b64.ts";

// i8x16.relaxed_swizzle probe module (wasm-feature-detect relaxedSimd).
const RELAXED_PROBE = new Uint8Array([
  0,
  97,
  115,
  109,
  1,
  0,
  0,
  0,
  1,
  5,
  1,
  96,
  0,
  1,
  123,
  3,
  2,
  1,
  0,
  10,
  15,
  1,
  13,
  0,
  65,
  1,
  253,
  15,
  65,
  2,
  253,
  15,
  253,
  128,
  2,
  11,
]);

export const SYNTH_CORE_WASM_BASE64: string =
  typeof WebAssembly !== "undefined" && WebAssembly.validate(RELAXED_PROBE) &&
    RELAXED_B64 && !RELAXED_B64.startsWith("PLACEHOLDER")
    ? RELAXED_B64
    : SIMD_B64;
