import { execFile, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { Diagnostic } from "./compiler.ts";
import { maskTemplateCalls, unmaskTemplateCalls } from "./templates.ts";

interface D2Report {
  diagnostics?: {
    severity?: string;
    message?: string;
    line?: number;
    column?: number;
  }[];
}

/**
 * Run `d2 fmt`. Template calls are masked first so a `#` inside `[[...]]` is not rewritten.
 */
export function formatWithD2(source: string, bin: string): { ok: true; text: string } | { ok: false; error: string } {
  const masked = maskTemplateCalls(source);
  const run = spawnSync(bin, ["fmt", "-"], { input: masked.text, encoding: "utf8", shell: false });
  if (run.error) return { ok: false, error: run.error.message };
  if (run.status !== 0) {
    const detail = (run.stderr || run.stdout || "d2 fmt failed").trim().split("\n")[0] || "d2 fmt failed";
    return { ok: false, error: detail };
  }
  const text = unmaskTemplateCalls(run.stdout ?? "", masked.slots, masked.sentinel);
  if (text == null) return { ok: false, error: "d2 fmt dropped a template call" };
  return { ok: true, text };
}

/**
 * Run `d2 validate` on generated text.
 * `nearFile` is the path the diagram will occupy. Relative imports such as
 * `...@../colors` are resolved from that file, not from stdin.
 */
export function lintGenerated(d2: string, bin: string, nearFile?: string): Diagnostic[] {
  if (!nearFile) return runValidate(bin, ["validate", "--json", "-"], d2);
  const dir = path.dirname(path.resolve(nearFile));
  const file = path.join(dir, `.d2t-lint-${process.pid}-${randomBytes(8).toString("hex")}.d2`);
  if (path.dirname(file) !== dir) return [atTop("d2: refused to validate outside the source directory")];
  try {
    fs.writeFileSync(file, d2, { flag: "wx" });
    return runValidate(bin, ["validate", "--json", file]);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return [atTop(`d2: ${message}`)];
  } finally {
    try {
      fs.unlinkSync(file);
    } catch {
      /* already gone */
    }
  }
}

export const LINT_TIMEOUT_MS = 30_000;

/** Run an external d2 command. A timeout is a diagnostic, not a silent miss. */
export function diagnoseExternal(bin: string, args: string[], timeoutMs: number, input?: string): Diagnostic[] {
  const run = spawnSync(bin, args, { input, encoding: "utf8", shell: false, timeout: timeoutMs });
  const code = run.error && (run.error as NodeJS.ErrnoException).code;
  if (code === "ETIMEDOUT") return [atTop(`d2: validate timed out after ${timeoutMs}ms`)];
  if (run.error) return [];
  return parseValidate(run.status, run.stdout || "", run.stderr || "");
}

function runValidate(bin: string, args: string[], input?: string): Diagnostic[] {
  return diagnoseExternal(bin, args, LINT_TIMEOUT_MS, input);
}

function parseValidate(status: number | null, stdout: string, stderr: string): Diagnostic[] {
  const raw = stdout.trim();
  if (!raw) {
    if (status === 0) return [];
    const message = (stderr || `d2 exited ${status}`).trim().split("\n")[0];
    return [atTop(`d2: ${message}`)];
  }
  let report: D2Report;
  try {
    report = JSON.parse(raw) as D2Report;
  } catch {
    return [atTop(`d2: ${(stderr || raw).trim().split("\n")[0]}`)];
  }
  return (report.diagnostics ?? []).map((item) => {
    const line = item.line ?? 1;
    const column = item.column ?? 1;
    const severity = item.severity === "warning" ? "warning" : "error";
    return atTop(`d2: generated ${line}:${column}: ${item.message ?? "invalid diagram"}`, severity);
  });
}

export interface RunResult {
  status: number | null;
  stdout: string;
  stderr: string;
  error?: Error;
}

/** Run d2 without a shell. Never rejects: failures come back in `error`. */
export function runD2(
  bin: string,
  args: string[],
  opts: { input?: string; signal?: AbortSignal; timeoutMs?: number; cwd?: string; env?: NodeJS.ProcessEnv } = {},
): Promise<RunResult> {
  return new Promise((resolve) => {
    const child = execFile(
      bin,
      args,
      {
        cwd: opts.cwd,
        env: opts.env,
        encoding: "utf8",
        windowsHide: true,
        maxBuffer: 24 * 1024 * 1024,
        timeout: opts.timeoutMs ?? 30_000,
        signal: opts.signal,
      },
      (error, stdout, stderr) => {
        const code = error && typeof (error as NodeJS.ErrnoException).code === "number" ? ((error as NodeJS.ErrnoException).code as unknown as number) : error ? null : 0;
        resolve({ status: error ? code : 0, stdout: String(stdout ?? ""), stderr: String(stderr ?? ""), error: error ?? undefined });
      },
    );
    child.stdin?.on("error", () => undefined);
    child.stdin?.end(opts.input ?? "");
  });
}

/** Async `lintGenerated` for the editor: does not block the extension host and can be cancelled. */
export async function lintGeneratedAsync(d2: string, bin: string, nearFile: string, signal?: AbortSignal): Promise<Diagnostic[]> {
  const dir = path.dirname(path.resolve(nearFile));
  const file = path.join(dir, `.d2t-lint-${process.pid}-${randomBytes(8).toString("hex")}.d2`);
  if (path.dirname(file) !== dir) return [atTop("d2: refused to validate outside the source directory")];
  try {
    await fs.promises.writeFile(file, d2, { flag: "wx" });
    const run = await runD2(bin, ["validate", "--json", file], { signal });
    if (signal?.aborted) return [];
    if (run.error && run.status === null) return [];
    return parseValidate(run.status, run.stdout, run.stderr);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return [atTop(`d2: ${message}`)];
  } finally {
    await fs.promises.unlink(file).catch(() => undefined);
  }
}

/** Async `formatWithD2` for the editor. */
export async function formatWithD2Async(
  source: string,
  bin: string,
  signal?: AbortSignal,
): Promise<{ ok: true; text: string } | { ok: false; error: string }> {
  const masked = maskTemplateCalls(source);
  const run = await runD2(bin, ["fmt", "-"], { input: masked.text, signal });
  if (run.status === null && run.error) return { ok: false, error: run.error.message };
  if (run.status !== 0) {
    const detail = (run.stderr || run.stdout || "d2 fmt failed").trim().split("\n")[0] || "d2 fmt failed";
    return { ok: false, error: detail };
  }
  const text = unmaskTemplateCalls(run.stdout, masked.slots, masked.sentinel);
  if (text == null) return { ok: false, error: "d2 fmt dropped a template call" };
  return { ok: true, text };
}

function atTop(message: string, severity: "error" | "warning" = "error", code = "D2T121"): Diagnostic {
  return { severity, code, message, line: 1, column: 1, offset: 0, length: 1 };
}