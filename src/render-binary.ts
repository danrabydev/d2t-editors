/**
 * Native `d2` binary renderer.
 *
 * Loaded from a host factory when a diagram is rendered, not when the host
 * module is imported. A WASM renderer is a different factory and is not
 * imported here.
 */

import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import type { Renderer, RendererInfo, RenderRequest, RenderResult } from "./host.ts";
import { runD2 } from "./lint.ts";
import { parseRenderError } from "./render-error.ts";

export interface BinaryRendererOptions {
  /** Absolute path of the `d2` executable, or `d2` on `PATH`. Null when it is missing. */
  bin: string | null;
  /** Reported version. When omitted, `info` asks the binary once. */
  version?: string;
  /** Why `bin` is null. */
  detail?: string;
  /**
   * When false, a missing binary is final and the chain does not try WASM.
   * Restricted Mode and a configured path that does not exist set this.
   * A missing program on `PATH` leaves it unset so the next renderer can run.
   */
  fallback?: boolean;
}

const SPAWN_CODES = new Set(["ENOENT", "EACCES", "EPERM"]);

function spawnFailed(error: Error | undefined): boolean {
  const code = (error as NodeJS.ErrnoException | undefined)?.code;
  return typeof code === "string" && SPAWN_CODES.has(code);
}

function asFs(cwd: string | undefined): string | undefined {
  if (!cwd) return undefined;
  if (cwd.startsWith("file:")) {
    try {
      return fileURLToPath(cwd);
    } catch {
      return cwd;
    }
  }
  return cwd;
}

async function probeVersion(bin: string): Promise<string | undefined> {
  const run = await runD2(bin, ["--version"], { timeoutMs: 5000 });
  if (run.status !== 0) return undefined;
  const match = /v?(\d+\.\d+\.\d+)/.exec(run.stdout || run.stderr);
  return match?.[1];
}

export function createBinaryRenderer(load: BinaryRendererOptions | (() => Promise<BinaryRendererOptions> | BinaryRendererOptions)): Renderer {
  const factory = typeof load === "function" ? load : () => load;
  let pending: Promise<BinaryRendererOptions> | undefined;
  const options = () => {
    if (!pending) pending = Promise.resolve().then(factory);
    return pending;
  };
  return {
    async info(): Promise<RendererInfo> {
      const opts = await options();
      const version = opts.bin && opts.version === undefined ? await probeVersion(opts.bin) : opts.version;
      return {
        id: "binary",
        available: Boolean(opts.bin),
        version,
        formats: opts.bin ? ["svg", "png", "pdf"] : ["svg"],
        detail: opts.bin ? undefined : (opts.detail ?? "d2 was not found"),
        terminal: !opts.bin && opts.fallback === false,
      };
    },
    render(request: RenderRequest): Promise<RenderResult> {
      return renderBinary(options, request);
    },
  };
}

async function renderBinary(options: () => Promise<BinaryRendererOptions>, request: RenderRequest): Promise<RenderResult> {
  const opts = await options();
  if (!opts.bin) {
    return { ok: false, unavailable: true, renderer: "binary", message: opts.detail ?? "d2 was not found" };
  }
  if (request.signal?.aborted) return { ok: false, aborted: true, renderer: "binary", message: "cancelled" };
  if (request.format !== "svg") return renderExport(opts.bin, request);
  if (request.inputFile && request.outputFile) return renderFile(opts.bin, request);
  return renderStdin(opts.bin, request);
}

function renderExport(bin: string, request: RenderRequest): RenderResult {
  if (!request.inputFile || !request.outputFile) {
    const name = request.format.toUpperCase();
    return {
      ok: false,
      renderer: "binary",
      message: `${name} export writes a file with the d2 binary. The bundled WASM renderer only writes SVG.`,
    };
  }
  return renderFile(bin, request);
}

function renderFile(bin: string, request: RenderRequest): RenderResult {
  const args = ["--pad", "16"];
  if (request.layout) args.push("--layout", request.layout);
  args.push(request.inputFile as string, request.outputFile as string);
  const run = spawnSync(bin, args, { encoding: "utf8", shell: false });
  if (spawnFailed(run.error)) {
    return { ok: false, unavailable: true, renderer: "binary", message: run.error?.message ?? "d2 could not be started" };
  }
  if (run.status !== 0) {
    const message = (run.stderr || run.stdout || `d2t: d2 exited ${run.status}`).trim();
    return { ok: false, renderer: "binary", message };
  }
  return { ok: true, output: "", renderer: "binary" };
}

async function renderStdin(bin: string, request: RenderRequest): Promise<RenderResult> {
  const run = await runD2(bin, ["--target", request.target ?? "", "-", "-"], {
    input: request.source ?? "",
    cwd: asFs(request.cwd),
    signal: request.signal,
    timeoutMs: 30_000,
    env: request.env as NodeJS.ProcessEnv | undefined,
  });
  if (request.signal?.aborted) return { ok: false, aborted: true, renderer: "binary", message: "cancelled" };
  if (spawnFailed(run.error)) {
    return { ok: false, unavailable: true, renderer: "binary", message: `d2: ${run.error?.message.split("\n")[0]}` };
  }
  if (run.error && (run.error as NodeJS.ErrnoException & { killed?: boolean }).killed) {
    return { ok: false, renderer: "binary", message: "d2 took longer than 30 seconds and was stopped" };
  }
  if (run.status === 0 && run.stdout.includes("<svg")) return { ok: true, output: run.stdout, renderer: "binary" };
  if (run.status === null && run.error) {
    return { ok: false, renderer: "binary", message: `d2: ${run.error.message.split("\n")[0]}` };
  }
  const parsed = parseRenderError(run.stderr || run.stdout);
  return { ok: false, renderer: "binary", message: parsed.message, issues: parsed.issues };
}
