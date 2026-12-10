import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { runD2 } from "../../../src/lint.ts";

export const MIN_TESTED = "0.11.0";
export const INSTALL_URL = "https://d2lang.com/tour/install";

export const INSTALL_ACTION = "Install d2";
export const SET_PATH_ACTION = "Set d2 path";

export interface D2Notice {
  level: "info" | "warning";
  message: string;
  actions: string[];
}

/** PNG, PDF, and the other jobs the bundled renderer cannot do. */
export function binaryRequiredNotice(message: string): D2Notice {
  return { level: "warning", message: message.startsWith("d2t:") ? message : `d2t: ${message}`, actions: [INSTALL_ACTION, SET_PATH_ACTION] };
}

/**
 * Why the preview will not draw. Every reason names the cause.
 * `missing` is not a hard stop: SVG can still use the bundled renderer.
 */
export function previewCannotRender(found: Extract<D2Resolution, { ok: false }>): string {
  if (found.reason === "untrusted") {
    return "d2t: the preview cannot render. d2t never runs d2 in Restricted Mode. Trust this workspace to preview.";
  }
  if (found.reason === "missing") {
    return "d2t: d2 was not found. The preview can use the bundled renderer for SVG. Validate, format, and PNG or PDF export need the d2 binary.";
  }
  const detail = found.detail.trim().replace(/\.+$/, "");
  return `d2t: the preview cannot render because d2 cannot be used. ${detail}.`;
}

/** What to tell the user when d2 cannot be used. Every case where d2 may be missing or broken offers the install page. */
export function noticeFor(found: Extract<D2Resolution, { ok: false }>): D2Notice {
  if (found.reason === "untrusted") return { level: "warning", message: `d2t: ${found.detail}.`, actions: [] };
  if (found.reason === "missing") {
    return { level: "info", message: "d2t: d2 was not found. Compiling .d2t works without it; validate and format need it.", actions: [INSTALL_ACTION, SET_PATH_ACTION] };
  }
  return { level: "warning", message: `d2t: ${found.detail}`, actions: [INSTALL_ACTION, SET_PATH_ACTION] };
}

export type D2Source = "setting" | "D2_BIN" | "PATH" | "probe";

export type D2Resolution =
  | { ok: true; bin: string; version: string; source: D2Source; older: boolean }
  | { ok: false; reason: "untrusted" | "missing" | "invalid" | "not-runnable"; detail: string; tried: string[] };

export interface ResolveOptions {
  /** Value of `d2t.d2Path`. Empty or `d2` means "find it". */
  setting: string;
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  home?: string;
  /** Test hook. Defaults to a real `d2 --version`. */
  probe?: (bin: string) => Promise<{ ok: true; output: string } | { ok: false; error: string; notFound: boolean }>;
}

/** Trim, drop one pair of surrounding quotes (pasted on Windows), expand `~` and `${userHome}`. */
export function normalizePath(raw: string, home: string = os.homedir()): string {
  let value = raw.trim();
  if (value.length >= 2 && (value[0] === '"' || value[0] === "'") && value[value.length - 1] === value[0]) {
    value = value.slice(1, -1).trim();
  }
  value = value.split("${userHome}").join(home);
  if (value === "~") return home;
  if (value.startsWith("~/") || value.startsWith("~\\")) return path.join(home, value.slice(2));
  return value;
}

/** The same rule as `D2_BIN` in the CLI: an absolute path to a regular file named d2 or d2.exe. */
export function guardPath(bin: string): string | null {
  if (!path.isAbsolute(bin)) return "must be an absolute path to the d2 executable";
  const base = path.basename(bin).toLowerCase();
  if (base !== "d2" && base !== "d2.exe") return "must name an executable called d2 or d2.exe (symlink a differently named binary as d2)";
  try {
    if (!fs.statSync(bin).isFile()) return "is not a file";
  } catch {
    return "does not exist";
  }
  return null;
}

export function probeList(platform: NodeJS.Platform, home: string, env: NodeJS.ProcessEnv): string[] {
  if (platform === "win32") {
    const local = env.LOCALAPPDATA;
    return local ? [path.win32.join(local, "Programs", "d2", "bin", "d2.exe"), path.win32.join(local, "Programs", "d2", "d2.exe")] : [];
  }
  return [path.join(home, ".local", "bin", "d2"), "/opt/homebrew/bin/d2", "/usr/local/bin/d2", "/usr/bin/d2"];
}

export function parseVersion(output: string): string | null {
  const m = /v?(\d+)\.(\d+)\.(\d+)/.exec(output);
  return m ? `${m[1]}.${m[2]}.${m[3]}` : null;
}

export function compareVersions(a: string, b: string): number {
  const x = a.split(".").map(Number);
  const y = b.split(".").map(Number);
  for (let i = 0; i < 3; i++) if (x[i] !== y[i]) return x[i] < y[i] ? -1 : 1;
  return 0;
}

async function defaultProbe(bin: string) {
  const run = await runD2(bin, ["--version"], { timeoutMs: 5000 });
  if (run.status === 0) return { ok: true as const, output: run.stdout || run.stderr };
  const code = (run.error as NodeJS.ErrnoException | undefined)?.code;
  return { ok: false as const, error: run.error?.message ?? `d2 exited ${run.status}`, notFound: code === "ENOENT" };
}

export async function resolveD2(options: ResolveOptions): Promise<D2Resolution> {
  const env = options.env ?? process.env;
  const platform = options.platform ?? process.platform;
  const home = options.home ?? os.homedir();
  const probe = options.probe ?? defaultProbe;
  const tried: string[] = [];

  const attempt = async (bin: string, source: D2Source): Promise<D2Resolution> => {
    tried.push(bin);
    const seen = await probe(bin);
    if (!seen.ok) return { ok: false, reason: seen.notFound ? "missing" : "not-runnable", detail: seen.error, tried };
    const version = parseVersion(seen.output);
    if (!version) return { ok: false, reason: "not-runnable", detail: `${bin} did not report a d2 version`, tried };
    return { ok: true, bin, version, source, older: compareVersions(version, MIN_TESTED) < 0 };
  };

  const configured = normalizePath(options.setting ?? "", home);
  if (configured !== "" && configured !== "d2") {
    const problem = guardPath(configured);
    if (problem) return { ok: false, reason: "invalid", detail: `d2t.d2Path ${problem}: ${configured}`, tried };
    return attempt(configured, "setting");
  }

  const fromEnv = env.D2_BIN ? normalizePath(env.D2_BIN, home) : "";
  if (fromEnv) {
    const problem = guardPath(fromEnv);
    if (problem) return { ok: false, reason: "invalid", detail: `D2_BIN ${problem}: ${fromEnv}`, tried };
    return attempt(fromEnv, "D2_BIN");
  }

  const onPath = await attempt("d2", "PATH");
  if (onPath.ok || onPath.reason !== "missing") return onPath;
  for (const candidate of probeList(platform, home, env)) {
    if (guardPath(candidate)) continue;
    const found = await attempt(candidate, "probe");
    if (found.ok) return found;
  }
  return { ok: false, reason: "missing", detail: "d2 was not found on PATH or in the usual install locations", tried };
}

/**
 * Caches the resolution. A found d2 is kept until `invalidate()`. A missing d2 is
 * re-checked after `missingTtlMs`, so installing d2 does not need a reload.
 */
export class D2Locator {
  private cached?: { at: number; key: string; value: D2Resolution };
  private pending?: { key: string; promise: Promise<D2Resolution> };
  private readonly getSetting: () => string;
  private readonly isTrusted: () => boolean;
  private readonly missingTtlMs: number;
  private readonly resolver: (o: ResolveOptions) => Promise<D2Resolution>;

  constructor(
    getSetting: () => string,
    isTrusted: () => boolean,
    missingTtlMs = 30_000,
    resolver: (o: ResolveOptions) => Promise<D2Resolution> = resolveD2,
  ) {
    this.getSetting = getSetting;
    this.isTrusted = isTrusted;
    this.missingTtlMs = missingTtlMs;
    this.resolver = resolver;
  }

  invalidate() {
    this.cached = undefined;
    this.pending = undefined;
  }

  async get(): Promise<D2Resolution> {
    if (!this.isTrusted()) {
      return { ok: false, reason: "untrusted", detail: "Restricted Mode: d2t never runs d2 in an untrusted workspace", tried: [] };
    }
    const key = `${this.getSetting()}\u0000${process.env.D2_BIN ?? ""}`;
    const now = Date.now();
    const hit = this.cached;
    if (hit && hit.key === key && (hit.value.ok || now - hit.at < this.missingTtlMs)) return hit.value;
    if (this.pending?.key === key) return this.pending.promise;
    const promise = this.resolver({ setting: this.getSetting() }).then((value) => {
      if (this.pending?.promise === promise) {
        this.cached = { at: Date.now(), key, value };
        this.pending = undefined;
      }
      return value;
    });
    this.pending = { key, promise };
    return promise;
  }
}
