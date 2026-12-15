/**
 * Loads the bundled `@d2lang/d2` build.
 *
 * The packaged copy lives at `dist/d2/` inside the extension. A checkout
 * that has not been staged yet resolves the package from `node_modules`.
 * Nothing here runs at import time. The first SVG render that needs the
 * fallback is what calls `loadBundledD2`.
 *
 * One worker is shared. Its WASM memory never shrinks, and each worker
 * reserves a multi-gigabyte address range, so the worker is terminated
 * after a bounded number of calls and again when the extension deactivates.
 */

import { existsSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { reuseEngine, type ReusedRenderer } from "../../../src/d2-session.ts";
import type { WasmD2 } from "../../../src/render-wasm.ts";

function moduleDir(): string | undefined {
  // The extension bundle is CommonJS. `__dirname` is the `dist` directory,
  // next to the copied `d2/` folder. An unbundled ESM load has no `__dirname`
  // and falls through to the installed package.
  if (typeof __dirname === "string") return __dirname;
  return undefined;
}

function packagedEntry(): string | undefined {
  const here = moduleDir();
  if (!here) return undefined;
  const candidates = [join(here, "d2", "node-esm", "index.js"), join(here, "..", "dist", "d2", "node-esm", "index.js")];
  return candidates.find((file) => existsSync(file));
}

async function importD2(): Promise<{ D2: new () => WasmD2 }> {
  const packed = packagedEntry();
  if (packed) return import(pathToFileURL(packed).href);
  const name = "@d2lang/" + "d2";
  return import(name);
}

/** The package worker does not report its own death. `dispose` is the signal. */
function observe(engine: WasmD2, onDead: (stopped?: Promise<void> | void) => void): WasmD2 {
  let noted = false;
  return {
    renderSVG: (input, options) => engine.renderSVG(input, options),
    format: engine.format ? (source) => engine.format!(source) : undefined,
    validate: engine.validate ? (input, options) => engine.validate!(input, options) : undefined,
    async dispose() {
      const stopped = engine.dispose();
      if (!noted) {
        noted = true;
        onDead(
          Promise.resolve(stopped).then(
            () => undefined,
            () => undefined,
          ),
        );
      }
      await stopped;
    },
  };
}

const engine: ReusedRenderer = reuseEngine((onDead) => importD2().then((mod) => observe(new mod.D2(), onDead)));

/** No-op after {@link releaseBundledD2}. Deactivate is final for this process. */
export function reopenBundledD2(): void {
  engine.reopen();
}

export function loadBundledD2(): Promise<WasmD2> {
  if (engine.released()) return Promise.reject(new Error("d2t renderer was released"));
  return Promise.resolve(engine);
}

/** Terminate the worker. Later loads and `reopenBundledD2` do not start another. */
export function releaseBundledD2(): Promise<void> {
  return engine.release();
}
