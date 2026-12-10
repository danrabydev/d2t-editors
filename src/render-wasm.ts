/**
 * SVG renderer backed by `@d2lang/d2`.
 *
 * `info` does not import the package. `render` loads it once, the first time
 * an SVG is actually drawn. Diagram imports are read through the host.
 * This module does not import `node:fs` or the WASM package.
 */

import { scanD2Imports } from "./d2-imports.ts";
import { inlineLocalIcons } from "./icon-inline.ts";
import { readResolved, withinRoots, type Host, type LogLevel, type Renderer, type RendererInfo, type RenderRequest, type RenderResult } from "./host.ts";
import { escapesRoot } from "./resource-path.ts";

/** D2 version wrapped by `@d2lang/d2` 0.4.0. `info` reports this without loading the module. */
export const WASM_D2_VERSION = "0.11.0";

export const WASM_PACKAGE = "@d2lang/d2";
export const WASM_PACKAGE_VERSION = "0.4.0";

const MAX_IMPORTS = 100;
const MAX_IMPORT_BYTES = 1_000_000;

export interface WasmCompileOptions {
  layout?: string;
  target?: string;
}

export interface WasmCompileInput {
  fs: Record<string, string>;
  inputPath?: string;
  options?: WasmCompileOptions;
}

export interface WasmValidationDiagnostic {
  severity?: string;
  message?: string;
  line?: number;
  column?: number;
  file?: string;
}

export interface WasmValidationReport {
  valid?: boolean;
  diagnostics?: WasmValidationDiagnostic[];
}

export interface WasmD2 {
  renderSVG(input: string | WasmCompileInput, options?: WasmCompileOptions): Promise<string>;
  /** Present on `@d2lang/d2`. Optional so a render-only test double still typechecks. */
  format?(source: string): Promise<string>;
  validate?(input: string | WasmCompileInput, options?: WasmCompileOptions): Promise<WasmValidationReport>;
  dispose(): Promise<void>;
}

export type WasmLoader = () => Promise<WasmD2>;

export interface WasmFiles {
  read: Host["read"];
  path: Host["path"];
  roots: Host["roots"];
  canRead: Host["canRead"];
  log: Host["log"];
  /** Raw bytes for PNG, JPEG, GIF, and WebP. Same confinement and size cap as `read`. */
  readBytes?: (resource: string) => { ok: true; bytes: Uint8Array } | { ok: false };
}

const loads = new WeakMap<WasmLoader, Promise<WasmD2>>();

function loadOnce(load: WasmLoader): Promise<WasmD2> {
  let pending = loads.get(load);
  if (!pending) {
    pending = Promise.resolve()
      .then(load)
      .catch((err) => {
        loads.delete(load);
        throw err;
      });
    loads.set(load, pending);
  }
  return pending;
}

let versionWarned = false;
let talaWarned = false;

/** Test hook. The warning is once per process. */
export function resetVersionWarning(): void {
  versionWarned = false;
}

/** The bundled package can lay out with TALA. This preview does not ask it to. */
export const TALA_FALLBACK_MESSAGE =
  "This diagram asks for layout-engine tala. d2t's preview draws TALA diagrams with dagre.";

/** Test hook. The TALA note is once per process. */
export function resetTalaWarning(): void {
  talaWarned = false;
}

/** Rewrite `layout-engine: tala` to dagre. Other engines, including a longer name, stay. */
export function replaceTalaLayout(source: string): { text: string; replaced: boolean } {
  const pattern = /(^|[^\w-])(layout-engine)(\s*:\s*)(["']?)tala\4(?![\w-])/gi;
  let replaced = false;
  const text = source.replace(pattern, (_match, lead: string, key: string, colon: string, quote: string) => {
    replaced = true;
    return `${lead}${key}${colon}${quote}dagre${quote}`;
  });
  return { text, replaced };
}

/** Apply the TALA fallback to every file in one WASM render, and log the reason once. */
export function applyTalaFallback(files: Record<string, string>, log: (level: LogLevel, message: string) => void): Record<string, string> {
  let replaced = false;
  const next: Record<string, string> = {};
  for (const [key, value] of Object.entries(files)) {
    const got = replaceTalaLayout(value);
    next[key] = got.text;
    if (got.replaced) replaced = true;
  }
  if (replaced && !talaWarned) {
    talaWarned = true;
    log("warn", TALA_FALLBACK_MESSAGE);
  }
  return next;
}

/** Warn once when the installed d2 is not the D2 version the bundled WASM wraps. */
export function noteBinaryVersion(log: (level: LogLevel, message: string) => void, version: string | undefined): void {
  if (!version || version === WASM_D2_VERSION || versionWarned) return;
  versionWarned = true;
  log(
    "warn",
    `Installed d2 is ${version}; the bundled WASM renderer is D2 ${WASM_D2_VERSION}. The preview uses the installed d2 until that program is missing or fails to start.`,
  );
}

function fileHost(files: WasmFiles): Host {
  return {
    roots: files.roots,
    canRead: files.canRead,
    path: files.path,
    read: files.read,
    renderers: () => [],
    log: files.log,
  };
}

function anchorIn(cwd: string): string {
  const trimmed = cwd.endsWith("/") || cwd.endsWith("\\") ? cwd.slice(0, -1) : cwd;
  const sep = trimmed.includes("\\") && !trimmed.includes("/") ? "\\" : "/";
  return `${trimmed}${sep}index.d2`;
}

function withExtension(spec: string): string {
  const slash = Math.max(spec.lastIndexOf("/"), spec.lastIndexOf("\\"));
  const base = spec.slice(slash + 1);
  const norm = spec.replace(/\\/g, "/");
  return base.includes(".") ? norm : `${norm}.d2`;
}

function lexicalJoin(dir: string, spec: string): string {
  const parts = [...(dir ? dir.split("/") : []), ...spec.split("/")];
  const stack: string[] = [];
  for (const part of parts) {
    if (!part || part === ".") continue;
    if (part === "..") {
      if (stack.length && stack[stack.length - 1] !== "..") stack.pop();
      else stack.push("..");
      continue;
    }
    stack.push(part);
  }
  return stack.join("/");
}

function entryKey(host: Host, anchor: string): string {
  for (const root of host.roots()) {
    const rel = host.path.relative(root.uri, anchor).replace(/\\/g, "/");
    if (!rel || escapesRoot(rel) || host.path.isAbsolute(rel) || host.path.isUnc(rel)) continue;
    return rel;
  }
  return "index.d2";
}

function realImport(host: Host, from: string, spec: string): string {
  const resolved = host.path.resolve(from, spec);
  const base = host.path.basename(resolved);
  return base.includes(".") ? resolved : `${resolved}.d2`;
}

/**
 * Virtual files for one render. Every read goes through the host, which
 * refuses a symlink and a path outside the roots. The keys are the paths
 * D2 resolves from the entry file.
 */
export function diagramFiles(files: WasmFiles, source: string, cwd: string | undefined): { inputPath: string; fs: Record<string, string> } {
  const host = fileHost(files);
  const anchor = cwd ? anchorIn(cwd) : "index.d2";
  const inputPath = cwd ? entryKey(host, anchor) : "index.d2";
  const fs: Record<string, string> = { [inputPath]: source };
  if (!cwd || !host.canRead()) return { inputPath, fs };
  const queue: { key: string; real: string; text: string }[] = [{ key: inputPath, real: anchor, text: source }];
  const seen = new Set<string>([inputPath]);
  while (queue.length) {
    const item = queue.shift() as { key: string; real: string; text: string };
    const dir = item.key.includes("/") ? item.key.slice(0, item.key.lastIndexOf("/")) : "";
    for (const spec of scanD2Imports(item.text)) {
      if (seen.size >= MAX_IMPORTS) return { inputPath, fs };
      const key = lexicalJoin(dir, withExtension(spec));
      if (!key || seen.has(key)) continue;
      const real = realImport(host, item.real, spec);
      if (!withinRoots(host, real, spec)) continue;
      const got = readResolved(host, real);
      if (!got.ok || got.text.length > MAX_IMPORT_BYTES) continue;
      seen.add(key);
      fs[key] = got.text;
      queue.push({ key, real, text: got.text });
    }
  }
  return { inputPath, fs };
}

function compileOptions(request: RenderRequest): WasmCompileOptions | undefined {
  const options: WasmCompileOptions = {};
  if (request.target !== undefined) options.target = request.target;
  if (request.layout) options.layout = request.layout;
  return Object.keys(options).length ? options : undefined;
}

function wasmMessage(err: unknown): string {
  const message = err instanceof Error ? err.message : String(err);
  return message.startsWith("d2:") ? message : `d2: ${message}`;
}

export function createWasmRenderer(load: WasmLoader, files: WasmFiles): Renderer {
  return {
    async info(): Promise<RendererInfo> {
      return { id: "wasm", available: true, version: WASM_D2_VERSION, formats: ["svg"] };
    },
    async render(request: RenderRequest): Promise<RenderResult> {
      if (request.format !== "svg") {
        return { ok: false, needsBinary: true, renderer: "wasm", message: `${request.format.toUpperCase()} export needs the d2 binary. The bundled WASM renderer only writes SVG.` };
      }
      if (request.outputFile) {
        return { ok: false, needsBinary: true, renderer: "wasm", message: "Writing a rendered file needs the d2 binary. The bundled WASM renderer only returns SVG." };
      }
      if (request.layout && request.layout !== "dagre" && request.layout !== "elk") {
        const message =
          request.layout === "tala"
            ? "d2t's preview draws TALA diagrams with dagre. Passing layout tala directly still needs the d2 binary."
            : `Layout engine ${request.layout} needs the d2 binary. The bundled WASM renderer supports dagre and elk.`;
        return { ok: false, needsBinary: true, renderer: "wasm", message };
      }
      if (request.signal?.aborted) return { ok: false, aborted: true, renderer: "wasm", message: "cancelled" };
      let engine: WasmD2;
      try {
        engine = await loadOnce(load);
      } catch (err) {
        return { ok: false, unavailable: true, renderer: "wasm", message: wasmMessage(err) };
      }
      if (request.signal?.aborted) return { ok: false, aborted: true, renderer: "wasm", message: "cancelled" };
      try {
        const from = request.cwd ? `${request.cwd.replace(/[\\/]+$/, "")}/index.d2` : "index.d2";
        const host = fileHost(files);
        const source = inlineLocalIcons(request.source ?? "", from, host, undefined, files.readBytes);
        const diagram = diagramFiles(files, source, request.cwd);
        const fs = applyTalaFallback(diagram.fs, files.log);
        const options = compileOptions(request);
        const svg = await engine.renderSVG({ fs, inputPath: diagram.inputPath, options });
        if (request.signal?.aborted) return { ok: false, aborted: true, renderer: "wasm", message: "cancelled" };
        if (!svg.includes("<svg")) return { ok: false, renderer: "wasm", message: "d2: the WASM renderer did not return an SVG" };
        return { ok: true, output: svg, renderer: "wasm" };
      } catch (err) {
        return { ok: false, renderer: "wasm", message: wasmMessage(err) };
      }
    },
  };
}
