// Batch realtime main-load benchmark for midy.
//
// Spawns headless Chromium (Puppeteer), plays each MIDI with configurable
// Midy properties, and writes the FULL browser console log to disk.
// Primary output is raw logs (same style as manual browser debugging),
// not CSV — re-parse later if you want tables.
//
// Requires: deno run -A  (Chromium subprocess + local static server)
//
// Examples:
//   # Single run with inline --set
//   deno run -A tools/bench-main-load.ts \
//     --midi ./songs/foo.mid \
//     --sf3 ./tools/GeneralUser_GS_v1.472.sf3 \
//     --set cacheMode=chunk \
//     --set preferWorkerMixDuringLive=true \
//     --set debug=true \
//     --out-dir ./bench-logs
//
//   # Compare one WASM bundle (js|wasm|wasm-simd|wasm-threads|wasm-threaded-simd)
//   deno run -A tools/bench-main-load.ts \
//     --midi ./songs/foo.mid \
//     --sf3 ./tools/GeneralUser_GS_v1.472.sf3 \
//     --bundle wasm-simd \
//     --set cacheMode=segment \
//     --set debug=true \
//     --out-dir ./bench-logs/simd
//
//   # All four WASM builds (see tools/bench-configs.wasm-bundles.json)
//   deno run -A tools/bench-main-load.ts \
//     --midi ./songs/foo.mid \
//     --sf3 ./tools/GeneralUser_GS_v1.472.sf3 \
//     --configs ./tools/bench-configs.wasm-bundles.json \
//     --out-dir ./bench-logs/wasm4
//
//   # Multiple configs from JSON + one or more MIDIs
//   deno run -A tools/bench-main-load.ts \
//     --midi-dir ./songs \
//     --sf3 ./tools/GeneralUser_GS_v1.472.sf3 \
//     --configs ./tools/bench-configs.example.json \
//     --out-dir ./bench-logs
//
//   # Multiple MIDIs explicitly
//   deno run -A tools/bench-main-load.ts \
//     --midi a.mid --midi b.mid \
//     --sf3 ./tools/GeneralUser_GS_v1.472.sf3 \
//     --configs ./tools/bench-configs.example.json \
//     --out-dir ./bench-logs

// deno-lint-ignore-file no-import-prefix
import puppeteer from "npm:puppeteer@25.10.0";
import type { Browser, Page } from "npm:puppeteer@25.10.0";

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

/** Params passed into the browser harness entry point. */
export interface BenchMainLoadParams {
  midiBytesBase64?: string;
  soundFontBytesBase64?: string;
  midiUrl?: string;
  soundFontUrl?: string;
  sampleRate?: number;
  settings?: Record<string, unknown>;
  maxPlaySec?: number;
}

/** Shape of `globalThis.__benchMainLoad` exposed by bench-harness.js. */
type BenchMainLoadFn = (
  params: BenchMainLoadParams,
) => Promise<Record<string, unknown>>;

/** Typed access to the harness entry point on globalThis (browser side). */
type GlobalWithBench = typeof globalThis & {
  __benchMainLoad?: BenchMainLoadFn;
};

/** dist/ midy build id (harness maps to ../dist/midy.<id>.js except js → midy.js). */
export type MidyBundle =
  | "js"
  | "wasm"
  | "wasm-simd"
  | "wasm-threads"
  | "wasm-threaded-simd";

export const MIDY_BUNDLES: readonly MidyBundle[] = [
  "js",
  "wasm",
  "wasm-simd",
  "wasm-threads",
  "wasm-threaded-simd",
] as const;

export interface BenchConfig {
  /** Short name used in log filenames (e.g. "baseline"). */
  name: string;
  /** Arbitrary Midy instance properties applied after construction. */
  set: Record<string, unknown>;
  /**
   * Which dist build the harness imports.
   * Default: CLI --bundle, else "js" (dist/midy.js).
   */
  bundle?: MidyBundle | string;
}

export interface BenchRunOptions {
  harnessDir?: string;
  rootDir?: string;
  midiPaths: string[];
  soundFontPath: string;
  configs: BenchConfig[];
  outDir: string;
  sampleRate?: number;
  /** Hard cap on play duration in seconds (default: totalTime + 5). */
  maxPlaySec?: number;
  headed?: boolean;
  executablePath?: string;
  /** Fallback bundle when a config omits `bundle` (CLI --bundle). */
  defaultBundle?: string;
}

// ---------------------------------------------------------------------------
// CLI parsing
// ---------------------------------------------------------------------------

function parseArgs(args: string[]): {
  flags: Record<string, string>;
  sets: string[];
  midis: string[];
} {
  const flags: Record<string, string> = {};
  const sets: string[] = [];
  const midis: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (!arg.startsWith("--")) continue;
    const key = arg.slice(2);
    const next = args[i + 1];
    if (key === "set" && next !== undefined && !next.startsWith("--")) {
      sets.push(next);
      i++;
      continue;
    }
    if (key === "midi" && next !== undefined && !next.startsWith("--")) {
      midis.push(next);
      i++;
      continue;
    }
    if (next !== undefined && !next.startsWith("--")) {
      flags[key] = next;
      i++;
    } else {
      flags[key] = "true";
    }
  }
  return { flags, sets, midis };
}

/** Parse "key=value" with loose typing (bool / number / string / JSON). */
export function parseSetValue(raw: string): unknown {
  if (raw === "true") return true;
  if (raw === "false") return false;
  if (raw === "null") return null;
  if (raw === "undefined") return undefined;
  // number?
  if (/^-?\d+(\.\d+)?$/.test(raw)) return Number(raw);
  // JSON object/array/string
  if (
    (raw.startsWith("{") && raw.endsWith("}")) ||
    (raw.startsWith("[") && raw.endsWith("]")) ||
    (raw.startsWith('"') && raw.endsWith('"'))
  ) {
    try {
      return JSON.parse(raw);
    } catch {
      // fall through
    }
  }
  return raw;
}

export function parseSetPair(pair: string): { key: string; value: unknown } {
  const eq = pair.indexOf("=");
  if (eq <= 0) {
    throw new Error(`invalid --set (expected key=value): ${pair}`);
  }
  return {
    key: pair.slice(0, eq),
    value: parseSetValue(pair.slice(eq + 1)),
  };
}

async function loadConfigs(
  flags: Record<string, string>,
  sets: string[],
): Promise<BenchConfig[]> {
  if (flags.configs) {
    const text = await Deno.readTextFile(flags.configs);
    const parsed = JSON.parse(text) as BenchConfig[];
    if (!Array.isArray(parsed) || parsed.length === 0) {
      throw new Error(`--configs must be a non-empty JSON array`);
    }
    for (const c of parsed) {
      if (!c.name || typeof c.set !== "object" || c.set === null) {
        throw new Error(
          `each config needs { "name": string, "set": object, "bundle"?: string }`,
        );
      }
      if (c.bundle != null && typeof c.bundle !== "string") {
        throw new Error(`config ${c.name}: bundle must be a string`);
      }
    }
    return parsed;
  }

  // Inline --set → single config named "run"
  const set: Record<string, unknown> = {};
  for (const pair of sets) {
    const { key, value } = parseSetPair(pair);
    set[key] = value;
  }
  if (!set.cacheMode) set.cacheMode = "chunk";
  if (set.debug === undefined) set.debug = true;
  const inline: BenchConfig = { name: flags.name ?? "run", set };
  if (flags.bundle) inline.bundle = flags.bundle;
  return [inline];
}

async function collectMidiPaths(
  flags: Record<string, string>,
  midis: string[],
): Promise<string[]> {
  const paths = [...midis];
  if (flags.midi) paths.push(flags.midi);
  if (flags["midi-dir"]) {
    for await (const entry of Deno.readDir(flags["midi-dir"])) {
      if (!entry.isFile) continue;
      const lower = entry.name.toLowerCase();
      if (lower.endsWith(".mid") || lower.endsWith(".midi")) {
        paths.push(`${flags["midi-dir"].replace(/\/$/, "")}/${entry.name}`);
      }
    }
  }
  // de-dupe, stable order
  return [...new Set(paths)];
}

// ---------------------------------------------------------------------------
// Browser helpers (simplified from render-midy-headless.ts)
// ---------------------------------------------------------------------------

/** Response headers required for SharedArrayBuffer (wasm-threads path). */
const CROSS_ORIGIN_ISOLATION_HEADERS: Record<string, string> = {
  "Cross-Origin-Opener-Policy": "same-origin",
  "Cross-Origin-Embedder-Policy": "require-corp",
  // Same-origin CORP so module scripts / workers under COEP are fine.
  "Cross-Origin-Resource-Policy": "same-origin",
};

function serveDir(
  dir: string,
  assets: Map<string, Uint8Array<ArrayBuffer>> = new Map(),
): { url: string; close: () => void } {
  const server = Deno.serve(
    { port: 0, onListen: () => {} },
    async (req) => {
      const url = new URL(req.url);
      if (url.pathname === "/favicon.ico") {
        return new Response(null, {
          status: 204,
          headers: CROSS_ORIGIN_ISOLATION_HEADERS,
        });
      }
      const asset = assets.get(url.pathname);
      if (asset) {
        return new Response(asset, {
          headers: {
            "content-type": "application/octet-stream",
            ...CROSS_ORIGIN_ISOLATION_HEADERS,
          },
        });
      }
      const path = url.pathname === "/" ? "/bench-harness.html" : url.pathname;
      try {
        const data = await Deno.readFile(`${dir}${path}`);
        const contentType = path.endsWith(".js")
          ? "text/javascript"
          : path.endsWith(".html")
          ? "text/html"
          : path.endsWith(".css")
          ? "text/css"
          : path.endsWith(".wasm")
          ? "application/wasm"
          : "application/octet-stream";
        return new Response(data, {
          headers: {
            "content-type": contentType,
            ...CROSS_ORIGIN_ISOLATION_HEADERS,
          },
        });
      } catch {
        return new Response("not found", {
          status: 404,
          headers: CROSS_ORIGIN_ISOLATION_HEADERS,
        });
      }
    },
  );
  const addr = server.addr as Deno.NetAddr;
  return {
    url: `http://localhost:${addr.port}`,
    close: () => {
      server.shutdown();
    },
  };
}

const CHROME_LAUNCH_ARGS = [
  "--autoplay-policy=no-user-gesture-required",
  "--no-sandbox",
  "--disable-setuid-sandbox",
  "--disable-dev-shm-usage",
  "--disable-gpu",
  "--disable-extensions",
  "--disable-background-networking",
  "--mute-audio",
];


/** Total CPU ms of a process tree from /proc (Linux; 0 elsewhere). */
async function cpuTreeMs(rootPid: number | undefined): Promise<number> {
  if (!rootPid) return 0;
  try {
    const procs = new Map<number, { ppid: number; ticks: number }>();
    for await (const e of Deno.readDir("/proc")) {
      if (!/^\d+$/.test(e.name)) continue;
      try {
        const stat = await Deno.readTextFile(`/proc/${e.name}/stat`);
        const close = stat.lastIndexOf(")");
        const f = stat.slice(close + 2).split(" ");
        procs.set(+e.name, { ppid: +f[1], ticks: +f[11] + +f[12] });
      } catch { /* exited */ }
    }
    let total = 0;
    const stack = [rootPid];
    const seen = new Set<number>();
    while (stack.length) {
      const pid = stack.pop()!;
      if (seen.has(pid)) continue;
      seen.add(pid);
      total += procs.get(pid)?.ticks ?? 0;
      for (const [child, info] of procs) {
        if (info.ppid === pid) stack.push(child);
      }
    }
    return total * 10; // USER_HZ=100 -> ms
  } catch {
    return 0;
  }
}

async function launchBrowser(opts: {
  headed?: boolean;
  executablePath?: string;
  /** CDP protocolTimeout (ms). Must cover full song wall time inside page.evaluate. */
  protocolTimeoutMs?: number;
}): Promise<Browser> {
  return await puppeteer.launch({
    headless: !opts.headed,
    executablePath: opts.executablePath,
    // Default 10 min: a 175s song + preroll easily exceeds the old 120s limit
    // and aborts page.evaluate with Runtime.callFunctionOn timed out.
    protocolTimeout: opts.protocolTimeoutMs ?? 600_000,
    args: CHROME_LAUNCH_ARGS,
  });
}

function safeName(s: string): string {
  return s.replace(/[^a-zA-Z0-9._-]+/g, "_").slice(0, 80);
}

// ---------------------------------------------------------------------------
// Core runner
// ---------------------------------------------------------------------------

export async function runBench(options: BenchRunOptions): Promise<void> {
  const harnessDir = options.harnessDir ?? "tools";
  const rootDir = options.rootDir ?? ".";
  const sampleRate = options.sampleRate ?? 48000;

  await Deno.mkdir(options.outDir, { recursive: true });

  const sf2Bytes = await Deno.readFile(options.soundFontPath);
  // Serve the soundfont/MIDI over HTTP instead of page.evaluate base64:
  // large SF2 banks (tens of MB) otherwise exist as several base64/binary
  // copies in the renderer and can kill the target before playback starts.
  const assets = new Map<string, Uint8Array<ArrayBuffer>>([
    ["/__bench/soundfont", sf2Bytes as Uint8Array<ArrayBuffer>],
  ]);

  const { url, close } = serveDir(rootDir, assets);
  // page.evaluate runs the entire song; protocolTimeout must exceed wall time.
  const protocolTimeoutMs = Math.max(
    600_000,
    ((options.maxPlaySec ?? 300) + 120) * 1000,
  );
  let browser = await launchBrowser({
    headed: options.headed,
    executablePath: options.executablePath,
    protocolTimeoutMs,
  });

  const manifest: Array<Record<string, unknown>> = [];

  try {
    for (const midiPath of options.midiPaths) {
      const midiBytes = await Deno.readFile(midiPath);
      assets.set("/__bench/midi", midiBytes as Uint8Array<ArrayBuffer>);
      const midiLabel = safeName(
        midiPath.split("/").pop()?.replace(/\.(mid|midi)$/i, "") ?? "song",
      );

      for (const config of options.configs) {
        const runId = `${midiLabel}__${safeName(config.name)}`;
        const logPath = `${options.outDir}/${runId}.log`;
        const lines: string[] = [];
        const push = (line: string) => {
          lines.push(line);
          console.log(line);
        };

        push(`[bench-host] === ${runId} ===`);
        push(`[bench-host] midi=${midiPath}`);
        push(`[bench-host] config=${config.name}`);
        push(`[bench-host] settings=${JSON.stringify(config.set)}`);

        let page: Page;
        try {
          page = await browser.newPage();
        } catch {
          // A crashed renderer can take the whole browser connection with
          // it; relaunch once so later configs are not all lost.
          push(`[bench-host] browser connection lost; relaunching`);
          await browser.close().catch(() => {});
          browser = await launchBrowser({
            headed: options.headed,
            executablePath: options.executablePath,
            protocolTimeoutMs,
          });
          page = await browser.newPage();
        }
        page.on("error", (err) => {
          push(`[browser:crash] ${err}`);
        });
        page.on("console", (msg) => {
          const text = msg.text();
          const entry = `[browser:${msg.type()}] ${text}`;
          lines.push(entry);
          // Also mirror to host stdout for live watching
          console.log(entry);
        });
        page.on("pageerror", (err) => {
          const entry = `[browser:pageerror] ${err}`;
          lines.push(entry);
          console.error(entry);
        });

        let result: Record<string, unknown> | null = null;
        const t0 = performance.now();
        const cpu0 = await cpuTreeMs(browser.process()?.pid);
        try {
          const bundle = (config.bundle as string | undefined) ??
            options.defaultBundle ??
            "js";
          const harnessUrl = `${url}/${harnessDir}/bench-harness.html?bundle=${
            encodeURIComponent(bundle)
          }`;
          push(`[bench-host] harness=${harnessUrl}`);
          await page.goto(harnessUrl, {
            waitUntil: "load",
            timeout: 60_000,
          });

          // Confirm COOP/COEP took effect (SAB / wasm-threads bake path).
          const isolation = await page.evaluate(() => ({
            crossOriginIsolated:
              !!(globalThis as { crossOriginIsolated?: boolean })
                .crossOriginIsolated,
            hasSAB: typeof SharedArrayBuffer !== "undefined",
          }));
          push(
            `[bench-host] isolation crossOriginIsolated=${isolation.crossOriginIsolated} ` +
              `SharedArrayBuffer=${isolation.hasSAB}`,
          );
          if (!isolation.crossOriginIsolated || !isolation.hasSAB) {
            push(
              `[bench-host] WARN: page is not cross-origin isolated — ` +
                `wasm-threads SAB mix path will not activate`,
            );
          }

          // Wait until the module has exposed the entry point.
          await page.waitForFunction(
            () =>
              typeof (globalThis as GlobalWithBench).__benchMainLoad ===
                "function",
            { timeout: 30_000 },
          );

          result = await page.evaluate(
            async (params: BenchMainLoadParams) => {
              const fn = (globalThis as GlobalWithBench).__benchMainLoad;
              if (typeof fn !== "function") {
                throw new Error("__benchMainLoad is not available");
              }
              return await fn(params);
            },
            {
              midiUrl: `${url}/__bench/midi`,
              soundFontUrl: `${url}/__bench/soundfont`,
              sampleRate,
              settings: config.set,
              maxPlaySec: options.maxPlaySec,
            } satisfies BenchMainLoadParams,
          ) as Record<string, unknown>;

          const cpuMs = (await cpuTreeMs(browser.process()?.pid)) - cpu0;
          push(
            `[bench-host] result=${JSON.stringify(result)} ` +
              `wallMs=${(performance.now() - t0).toFixed(0)} cpuMs=${cpuMs.toFixed(0)}`,
          );
        } catch (err) {
          push(`[bench-host] ERROR ${err}`);
        } finally {
          await page.close().catch(() => {});
        }

        await Deno.writeTextFile(logPath, lines.join("\n") + "\n");
        push(`[bench-host] wrote ${logPath}`);

        manifest.push({
          runId,
          midiPath,
          config: config.name,
          bundle: (config.bundle as string | undefined) ??
            options.defaultBundle ??
            "js",
          settings: config.set,
          logPath,
          result,
          wallMs: performance.now() - t0,
        });
      }
    }
  } finally {
    await browser.close().catch(() => {});
    close();
  }

  const manifestPath = `${options.outDir}/manifest.json`;
  await Deno.writeTextFile(
    manifestPath,
    JSON.stringify(manifest, null, 2) + "\n",
  );
  console.log(`[bench-host] wrote ${manifestPath}`);
}

// ---------------------------------------------------------------------------
// CLI
// ---------------------------------------------------------------------------

function printUsage(): void {
  console.error(`usage:
  deno run -A tools/bench-main-load.ts \\
    --midi <path> [--midi <path> ...] \\
    --sf3 <path> | --sf2 <path> \\
    [--configs <json>] \\
    [--set key=value ...] \\
    [--out-dir ./bench-logs] \\
    [--root-dir .] [--harness-dir tools] \\
    [--rate 48000] [--max-play-sec 300] \\
    [--headed] [--executable-path /usr/bin/chromium]

Primary output: raw browser console logs under --out-dir (one file per song×config).
Also writes manifest.json with run metadata.

The local static server always sends COOP/COEP so SharedArrayBuffer is
available (required for the wasm-threads / wasm-threaded-simd SAB bake path).
Look for [bench-host] isolation crossOriginIsolated=true in the log.

--set examples:
  --set cacheMode=chunk
  --set preferWorkerMixDuringLive=true
  --set maxTiledNoteDuration=16
  --set simpleNoteCacheMaxSize=4096

--configs: JSON array of { "name": string, "set": { ... } }
  see tools/bench-configs.example.json
`);
}

if (import.meta.main) {
  const { flags, sets, midis } = parseArgs(Deno.args);
  const sf = flags.sf3 ?? flags.sf2;
  if (!sf) {
    printUsage();
    Deno.exit(1);
  }

  const midiPaths = await collectMidiPaths(flags, midis);
  if (midiPaths.length === 0) {
    console.error("error: provide --midi and/or --midi-dir");
    printUsage();
    Deno.exit(1);
  }

  const configs = await loadConfigs(flags, sets);
  const outDir = flags["out-dir"] ?? "./bench-logs";

  await runBench({
    harnessDir: flags["harness-dir"] ?? "tools",
    rootDir: flags["root-dir"] ?? ".",
    midiPaths,
    soundFontPath: sf,
    configs,
    outDir,
    sampleRate: flags.rate ? Number(flags.rate) : 48000,
    maxPlaySec: flags["max-play-sec"]
      ? Number(flags["max-play-sec"])
      : undefined,
    headed: flags.headed === "true",
    executablePath: flags["executable-path"],
    defaultBundle: flags.bundle,
  });
}
