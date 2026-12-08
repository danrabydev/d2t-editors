/**
 * Loads the bundled `@d2lang/d2` build.
 *
 * The packaged copy lives at `dist/d2/` inside the extension. A checkout
 * that has not been staged yet resolves the package from `node_modules`.
 * Nothing here runs at import time. The first SVG render that needs the
 * fallback is what calls `loadBundledD2`.
 */

import { existsSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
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

let pending: Promise<WasmD2> | undefined;

export function loadBundledD2(): Promise<WasmD2> {
  if (!pending) {
    pending = importD2()
      .then((mod) => new mod.D2())
      .catch((err) => {
        pending = undefined;
        throw err;
      });
  }
  return pending;
}
