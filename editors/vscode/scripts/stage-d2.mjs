/**
 * Copy the Node build of `@d2lang/d2` into `dist/d2` so the VSIX contains it.
 * The browser worker script is copied too. It does not embed the wasm module.
 * The web extension posts the same `dist/d2/wasm/d2.wasm` into that worker.
 * `dist/browser/index.js`, which embeds a second copy of the module, is left behind.
 * Diagram files are not copied.
 */
import { cpSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const extensionRoot = join(dirname(fileURLToPath(import.meta.url)), "..");
const pkg = join(extensionRoot, "node_modules", "@d2lang", "d2");

export function stageD2() {
  const wasm = join(pkg, "dist", "wasm", "d2.wasm");
  if (!existsSync(wasm)) throw new Error(`@d2lang/d2 is not installed (${wasm})`);
  const dest = join(extensionRoot, "dist", "d2");
  mkdirSync(join(dest, "node-esm"), { recursive: true });
  mkdirSync(join(dest, "wasm"), { recursive: true });
  mkdirSync(join(dest, "browser"), { recursive: true });
  for (const [from, to] of [
    ["dist/node-esm/index.js", "node-esm/index.js"],
    ["dist/node-esm/worker.js", "node-esm/worker.js"],
    ["dist/browser/worker.js", "browser/worker.js"],
    ["dist/wasm/wasm_exec.js", "wasm/wasm_exec.js"],
    ["dist/wasm/d2.wasm", "wasm/d2.wasm"],
    ["LICENSE.txt", "LICENSE.txt"],
    ["THIRD_PARTY_NOTICES.txt", "THIRD_PARTY_NOTICES.txt"],
  ]) {
    cpSync(join(pkg, from), join(dest, to));
  }
  // The published worker is an ES module only because of a trailing export.
  // VS Code's web extension host loads a module worker with importScripts, which
  // rejects module scripts. The worker installs itself on `self` before that export.
  const browserWorker = join(dest, "browser", "worker.js");
  const workerText = readFileSync(browserWorker, "utf8");
  const classic = workerText.replace(/;export\{bw as setupMessageHandler\};\s*$/, ";\n");
  if (classic === workerText) throw new Error("d2 browser worker export was not where stage-d2 expected it");
  writeFileSync(browserWorker, classic);
  const version = JSON.parse(readFileSync(join(pkg, "package.json"), "utf8")).version;
  writeFileSync(join(dest, "package.json"), `${JSON.stringify({ name: "@d2lang/d2", version, type: "module" })}\n`);
  // VS Code 1.85's extension host does not provide globalThis.crypto inside a
  // worker thread. The Go WebAssembly runtime only needs getRandomValues.
  const workerPath = join(dest, "node-esm", "worker.js");
  const worker = readFileSync(workerPath, "utf8");
  const prelude = 'import{webcrypto as __d2Webcrypto,randomFillSync as __d2RandomFillSync}from"node:crypto";if(typeof globalThis.crypto?.getRandomValues!="function"){const __d2Crypto=typeof __d2Webcrypto?.getRandomValues=="function"?__d2Webcrypto:{getRandomValues(b){__d2RandomFillSync(b);return b}};Object.defineProperty(globalThis,"crypto",{value:__d2Crypto,configurable:true})}\n';
  if (!worker.startsWith("import{webcrypto as __d2Webcrypto")) writeFileSync(workerPath, prelude + worker);
}
