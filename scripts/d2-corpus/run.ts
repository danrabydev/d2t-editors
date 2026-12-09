/**
 * Run d2t against D2 v0.10.1's own test inputs.
 *
 * The D2 tree is checked out at the tag (it is MPL and is not committed).
 * The pinned d2 binary is the oracle: a diagram it rejects must still be
 * rejected, and one it accepts must come through unchanged or render to the
 * same SVG. Boards from that binary must match src/board-tree.ts, and every
 * path the tree produces must render with `d2 --target`.
 */

import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { formatTargetSegment, parseBoardTree, type BoardTreeNode } from "../../src/board-tree.ts";
import { compile } from "../../src/compiler.ts";
import { confineReader } from "../../src/confine.ts";
import { createNodeHost } from "../../src/host-node.ts";
import type { ReadFile } from "../../src/imports.ts";
import { extractGoTest, type CorpusCase, type SkippedInput } from "./extract.ts";

const TAG = "v0.10.1";
const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, "../..");
const cacheRoot = path.join(repoRoot, ".cache", "d2-corpus");

const NS = 3;
const PKG = 4;
const BOARD_WORDS = new Set(["layers", "scenarios", "steps"]);

interface ExpectedFailure {
  id: string;
  phase: "passthrough" | "board";
  reason: string;
  /** The pinned d2 fails the same way. The entry is a D2 or layout-engine limit, not a d2t mismatch. */
  upstream?: boolean;
}

interface SkipFile {
  include: string[];
  skip: { path: string; reason: string }[];
}

interface PhaseResult {
  status: "pass" | "fail" | "na";
  detail: string;
}

interface CaseResult {
  item: CorpusCase;
  nativeOk: boolean;
  passthrough: PhaseResult;
  board: PhaseResult;
}

interface ProcResult {
  code: number | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
}

function now(): number {
  return performance.now();
}

function seconds(ms: number): string {
  return `${(ms / 1000).toFixed(2)}s`;
}

function oneLine(text: string): string {
  const clean = text
    .replace(/\u001b\[[0-9;]*m/g, " ")
    .replace(/\/tmp\/d2-corpus(?:-svg)?-[A-Za-z0-9]+\//g, "")
    .replace(/\s+/g, " ")
    .trim();
  return clean.slice(0, 400);
}

function d2Env(): NodeJS.ProcessEnv {
  return {
    PATH: process.env.PATH ?? "",
    HOME: process.env.HOME ?? "",
    LANG: "C.UTF-8",
    TERM: "dumb",
    NO_COLOR: "1",
    TMPDIR: process.env.TMPDIR ?? "/tmp",
  };
}

function runProc(cmd: string, args: string[], cwd: string, timeoutMs: number): Promise<ProcResult> {
  return new Promise((resolve) => {
    let timedOut = false;
    const child = spawn(cmd, args, { cwd, env: d2Env(), stdio: ["ignore", "pipe", "pipe"] });
    const out: Buffer[] = [];
    const err: Buffer[] = [];
    let outLen = 0;
    let errLen = 0;
    const take = (chunks: Buffer[], chunk: Buffer, len: number) => {
      if (len > 256 * 1024) return len;
      chunks.push(chunk);
      return len + chunk.length;
    };
    child.stdout?.on("data", (chunk: Buffer) => {
      outLen = take(out, chunk, outLen);
    });
    child.stderr?.on("data", (chunk: Buffer) => {
      errLen = take(err, chunk, errLen);
    });
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill("SIGKILL");
    }, timeoutMs);
    child.on("error", (error) => {
      clearTimeout(timer);
      resolve({ code: null, stdout: "", stderr: error.message, timedOut });
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      resolve({
        code,
        stdout: Buffer.concat(out).toString("utf8"),
        stderr: Buffer.concat(err).toString("utf8"),
        timedOut,
      });
    });
  });
}

async function prime(): Promise<{ src: string; bin: string }> {
  const src = process.env.D2_SRC ? path.resolve(process.env.D2_SRC) : path.join(cacheRoot, "src");
  const bin = process.env.D2_BIN ? path.resolve(process.env.D2_BIN) : path.join(cacheRoot, "bin", "d2");
  await ensureSource(src);
  await ensureBinary(bin);
  return { src, bin };
}

async function ensureSource(src: string): Promise<void> {
  const marker = path.join(src, ".d2-corpus-tag");
  const probe = path.join(src, "d2compiler", "compile_test.go");
  if (existsSync(probe)) {
    const tagged = existsSync(marker) ? (await fs.readFile(marker, "utf8")).trim() : TAG;
    if (tagged === TAG) return;
  }
  await fs.rm(src, { recursive: true, force: true });
  await fs.mkdir(path.dirname(src), { recursive: true });
  const clone = await runProc(
    "git",
    ["clone", "--filter=blob:none", "--depth", "1", "--branch", TAG, "--sparse", "https://github.com/terrastruct/d2.git", src],
    repoRoot,
    180_000,
  );
  if (clone.code !== 0) throw new Error(`git clone of d2 ${TAG} failed: ${oneLine(clone.stderr || clone.stdout)}`);
  const sparse = await runProc("git", ["-C", src, "sparse-checkout", "set", "--no-cone", "**/*_test.go", "**/*.d2"], repoRoot, 180_000);
  if (sparse.code !== 0) throw new Error(`sparse checkout failed: ${oneLine(sparse.stderr || sparse.stdout)}`);
  await fs.writeFile(marker, `${TAG}\n`);
  if (!existsSync(probe)) throw new Error(`d2 ${TAG} checkout is missing d2compiler/compile_test.go`);
}

async function ensureBinary(bin: string): Promise<void> {
  if (existsSync(bin)) {
    const version = await runProc(bin, ["--version"], repoRoot, 15_000);
    if (version.code === 0 && version.stdout.trim().split(/\s+/).pop() === TAG) return;
  }
  const asset = binaryAsset();
  const work = path.join(cacheRoot, "download");
  await fs.rm(work, { recursive: true, force: true });
  await fs.mkdir(work, { recursive: true });
  const base = `https://github.com/terrastruct/d2/releases/download/${TAG}`;
  const tarball = `d2-${TAG}-${asset}.tar.gz`;
  await download(`${base}/${tarball}`, path.join(work, tarball));
  await download(`${base}/SHA256SUMS`, path.join(work, "SHA256SUMS"));
  const sums = await fs.readFile(path.join(work, "SHA256SUMS"), "utf8");
  const expected = sums
    .split("\n")
    .map((line) => line.trim())
    .find((line) => line.endsWith(` ${tarball}`) || line.endsWith(`  ${tarball}`))
    ?.split(/\s+/)[0];
  const actual = createHash("sha256").update(await fs.readFile(path.join(work, tarball))).digest("hex");
  if (!expected || expected !== actual) throw new Error(`checksum mismatch for ${tarball}`);
  const unpacked = path.join(work, "unpack");
  await fs.mkdir(unpacked);
  const tar = await runProc("tar", ["-xzf", path.join(work, tarball), "-C", unpacked], work, 60_000);
  if (tar.code !== 0) throw new Error(`tar failed: ${oneLine(tar.stderr)}`);
  const found = await findBinary(unpacked);
  if (!found) throw new Error(`no d2 binary in ${tarball}`);
  await fs.mkdir(path.dirname(bin), { recursive: true });
  await fs.copyFile(found, bin);
  await fs.chmod(bin, 0o755);
  const version = await runProc(bin, ["--version"], repoRoot, 15_000);
  if (version.code !== 0 || version.stdout.trim().split(/\s+/).pop() !== TAG) throw new Error(`d2 --version was ${oneLine(version.stdout || version.stderr)}`);
}

function binaryAsset(): string {
  const arch = process.arch === "arm64" ? "arm64" : process.arch === "x64" ? "amd64" : "";
  if (process.platform !== "linux" || !arch) throw new Error(`this corpus job runs on linux; this machine is ${process.platform}-${process.arch}`);
  return `linux-${arch}`;
}

async function download(url: string, dest: string): Promise<void> {
  const response = await fetch(url);
  if (!response.ok) throw new Error(`download ${url} failed: ${response.status}`);
  await fs.writeFile(dest, Buffer.from(await response.arrayBuffer()));
}

async function findBinary(dir: string): Promise<string | null> {
  for (const entry of await fs.readdir(dir, { withFileTypes: true })) {
    const child = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      const found = await findBinary(child);
      if (found) return found;
    } else if (entry.name === "d2") return child;
  }
  return null;
}

async function loadCases(src: string): Promise<{ cases: CorpusCase[]; skipped: SkippedInput[]; trees: { path: string; reason: string }[] }> {
  const spec = JSON.parse(await fs.readFile(path.join(here, "skip.json"), "utf8")) as SkipFile;
  const cases: CorpusCase[] = [];
  const skipped: SkippedInput[] = [];
  const trees: { path: string; reason: string }[] = [];
  for (const rule of spec.skip) {
    if (existsSync(path.join(src, rule.path))) trees.push(rule);
  }
  await walk(src, "", spec.include, spec.skip, cases, skipped);
  cases.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  const seen = new Set<string>();
  for (const item of cases) {
    if (!seen.has(item.id)) {
      seen.add(item.id);
      continue;
    }
    throw new Error(`duplicate corpus id ${item.id}`);
  }
  return { cases, skipped, trees };
}

async function walk(
  dir: string,
  rel: string,
  include: string[],
  skip: { path: string }[],
  cases: CorpusCase[],
  skipped: SkippedInput[],
): Promise<void> {
  for (const entry of await fs.readdir(dir, { withFileTypes: true })) {
    if (entry.name === ".git") continue;
    const childRel = rel ? `${rel}/${entry.name}` : entry.name;
    const child = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (!enterDir(childRel, include, skip)) continue;
      await walk(child, childRel, include, skip, cases, skipped);
      continue;
    }
    if (!entry.name.endsWith("_test.go") || !keepFile(childRel, include, skip)) continue;
    const text = await fs.readFile(child, "utf8");
    const got = extractGoTest(childRel, text);
    cases.push(...got.cases);
    skipped.push(...got.skipped);
  }
}

function enterDir(rel: string, include: string[], skip: { path: string }[]): boolean {
  if (skip.some((rule) => rel === trimSlash(rule.path) || rel.startsWith(rule.path))) return false;
  if (!include.length) return true;
  return include.some((prefix) => rel.startsWith(trimSlash(prefix)) || prefix.startsWith(`${rel}/`));
}

function keepFile(rel: string, include: string[], skip: { path: string }[]): boolean {
  if (skip.some((rule) => rel.startsWith(rule.path))) return false;
  if (!include.length) return true;
  return include.some((prefix) => rel.startsWith(prefix));
}

function trimSlash(value: string): string {
  return value.endsWith("/") ? value.slice(0, -1) : value;
}

async function pool<T>(items: T[], fn: (item: T) => Promise<void>): Promise<void> {
  const width = Math.max(1, os.availableParallelism());
  let next = 0;
  await Promise.all(
    Array.from({ length: Math.min(width, items.length) }, async () => {
      for (;;) {
        const index = next;
        next += 1;
        if (index >= items.length) return;
        await fn(items[index] as T);
      }
    }),
  );
}

async function withCaseDir<T>(item: CorpusCase, fn: (dir: string) => Promise<T>): Promise<T> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "d2-corpus-"));
  try {
    for (const file of item.files) {
      const dest = path.resolve(dir, file.path);
      const relative = path.relative(dir, dest);
      if (relative.startsWith("..") || path.isAbsolute(relative)) continue;
      await fs.mkdir(path.dirname(dest), { recursive: true });
      await fs.writeFile(dest, file.text);
    }
    await fs.writeFile(path.join(dir, "index.d2"), item.text);
    return await fn(dir);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
}

function readerFor(dir: string): ReadFile {
  return confineReader(dir, (file) => {
    if (!existsSync(file)) return { ok: false, reason: "missing" };
    try {
      return { ok: true, text: readFileSync(file, "utf8") };
    } catch {
      return { ok: false, reason: "missing" };
    }
  });
}

async function readText(file: string): Promise<string> {
  return fs.readFile(file, "utf8");
}

async function validate(bin: string, dir: string): Promise<{ ok: boolean; detail: string }> {
  const run = await runProc(bin, ["validate", path.join(dir, "index.d2")], dir, 60_000);
  if (run.timedOut) return { ok: false, detail: "d2 validate timed out" };
  if (run.code === 0) return { ok: true, detail: "" };
  return { ok: false, detail: oneLine(run.stderr || run.stdout || `exit ${run.code}`) };
}

async function renderFiles(bin: string, dir: string, outputName: string, target: string | null): Promise<{ ok: boolean; detail: string; files: Map<string, Buffer> | null }> {
  const output = path.join(dir, outputName);
  const args = [path.join(dir, "index.d2"), output, "--timeout", "60"];
  if (target != null) args.push("--target", target);
  const run = await runProc(bin, args, dir, 75_000);
  if (run.timedOut) return { ok: false, detail: "d2 render timed out", files: null };
  if (run.code !== 0) return { ok: false, detail: oneLine(run.stderr || run.stdout || `exit ${run.code}`), files: null };
  const files = await collectOutput(output);
  if (!files || files.size === 0) return { ok: false, detail: "d2 wrote no output", files: null };
  return { ok: true, detail: "", files };
}

async function collectOutput(outputPath: string): Promise<Map<string, Buffer> | null> {
  try {
    const stat = await fs.stat(outputPath);
    if (stat.isFile()) return new Map([[path.basename(outputPath), await fs.readFile(outputPath)]]);
  } catch {
    /* a multi-board render writes a directory with the extension removed */
  }
  const dir = outputPath.slice(0, -path.extname(outputPath).length);
  try {
    if (!(await fs.stat(dir)).isDirectory()) return null;
  } catch {
    return null;
  }
  const files = new Map<string, Buffer>();
  const walk = async (current: string, rel: string) => {
    for (const entry of await fs.readdir(current, { withFileTypes: true })) {
      if (entry.name === ".d2-board-output-manifest-v1.json") continue;
      const child = path.join(current, entry.name);
      const childRel = rel ? `${rel}/${entry.name}` : entry.name;
      if (entry.isDirectory()) await walk(child, childRel);
      else if (entry.isFile()) files.set(childRel, await fs.readFile(child));
    }
  };
  await walk(dir, "");
  return files;
}

function diffOutputs(native: Map<string, Buffer>, rewritten: Map<string, Buffer>): string {
  const keys = [...new Set([...native.keys(), ...rewritten.keys()])].sort();
  const onlyNative: string[] = [];
  const onlyD2t: string[] = [];
  const differs: string[] = [];
  for (const key of keys) {
    const left = native.get(key);
    const right = rewritten.get(key);
    if (!left) onlyD2t.push(key);
    else if (!right) onlyNative.push(key);
    else if (!left.equals(right)) differs.push(`${key} (${left.length} vs ${right.length} bytes)`);
  }
  const parts: string[] = [];
  if (onlyNative.length) parts.push(`only native: ${onlyNative.slice(0, 4).join(", ")}`);
  if (onlyD2t.length) parts.push(`only d2t: ${onlyD2t.slice(0, 4).join(", ")}`);
  if (differs.length) parts.push(`differs: ${differs.slice(0, 3).join("; ")}`);
  return parts.join("; ") || "svg differs";
}

async function passthroughOne(bin: string, item: CorpusCase): Promise<{ nativeOk: boolean; result: PhaseResult }> {
  return withCaseDir(item, async (dir) => {
    let compiled: ReturnType<typeof compile>;
    try {
      const filename = path.join(dir, "index.d2");
      compiled = compile(item.text, { banner: false, filename, readFile: readerFor(dir) });
    } catch (error) {
      const native = await validate(bin, dir);
      return { nativeOk: native.ok, result: { status: "fail", detail: `crash: ${oneLine(error instanceof Error ? error.message : String(error))}` } };
    }
    const native = await validate(bin, dir);
    if (!native.ok) {
      if (!compiled.ok) return { nativeOk: false, result: { status: "pass", detail: "both reject" } };
      await fs.writeFile(path.join(dir, "index.d2"), compiled.d2);
      const again = await validate(bin, dir);
      if (!again.ok) return { nativeOk: false, result: { status: "pass", detail: "d2t output still rejected" } };
      return { nativeOk: false, result: { status: "fail", detail: "d2t turned a rejected input into a diagram d2 accepts" } };
    }
    if (!compiled.ok) {
      const message = compiled.diagnostics.find((item) => item.severity === "error")?.message ?? "d2t reported an error";
      return { nativeOk: true, result: { status: "fail", detail: `d2 accepts this input; d2t rejected it: ${oneLine(message)}` } };
    }
    if (compiled.d2 === item.text) return { nativeOk: true, result: { status: "pass", detail: "unchanged" } };
    const nativeDir = await fs.mkdtemp(path.join(os.tmpdir(), "d2-corpus-svg-"));
    const rewrittenDir = await fs.mkdtemp(path.join(os.tmpdir(), "d2-corpus-svg-"));
    try {
      await copyInputs(dir, nativeDir, item.text);
      await copyInputs(dir, rewrittenDir, compiled.d2);
      const left = await renderFiles(bin, nativeDir, "out.svg", null);
      const right = await renderFiles(bin, rewrittenDir, "out.svg", null);
      if (!left.ok && !right.ok && left.detail === right.detail) {
        return { nativeOk: true, result: { status: "fail", detail: `text changed and both renders fail the same way (${left.detail})` } };
      }
      if (!left.ok || !right.ok || !left.files || !right.files) {
        return { nativeOk: true, result: { status: "fail", detail: `render disagreement: native ${left.detail || "ok"}, d2t ${right.detail || "ok"}` } };
      }
      if (sameFiles(left.files, right.files)) return { nativeOk: true, result: { status: "pass", detail: "svg identical" } };
      return { nativeOk: true, result: { status: "fail", detail: `text changed and SVG differs: ${diffOutputs(left.files, right.files)}` } };
    } finally {
      await fs.rm(nativeDir, { recursive: true, force: true });
      await fs.rm(rewrittenDir, { recursive: true, force: true });
    }
  });
}

function sameFiles(left: Map<string, Buffer>, right: Map<string, Buffer>): boolean {
  if (left.size !== right.size) return false;
  for (const [key, value] of left) {
    const other = right.get(key);
    if (!other || !value.equals(other)) return false;
  }
  return true;
}

async function copyInputs(from: string, to: string, indexText: string): Promise<void> {
  for (const entry of await fs.readdir(from, { withFileTypes: true })) {
    if (entry.name === "out.svg" || entry.name === "out") continue;
    await fs.cp(path.join(from, entry.name), path.join(to, entry.name), { recursive: true });
  }
  await fs.writeFile(path.join(to, "index.d2"), indexText);
}

function treeTargets(node: BoardTreeNode): string[] {
  return [node.target, ...node.children.flatMap(treeTargets)];
}

function unquote(name: string): string {
  if (name.length < 2) return name;
  const quote = name[0];
  if ((quote !== '"' && quote !== "'") || name[name.length - 1] !== quote) return name;
  const body = name.slice(1, -1);
  if (quote === '"') return body.replace(/\\(.)/g, (_match, ch: string) => ch);
  return body.replace(/''/g, "'");
}

function joinTarget(parent: string, keyword: string, segment: string): string {
  const piece = `${keyword}.${segment}`;
  return parent ? `${parent}.${piece}` : piece;
}

interface SymbolNode {
  name?: string;
  kind?: number;
  children?: SymbolNode[];
}

/** A language-server symbol that is a glob, not a board. A quoted name such as `"*"` is a real board. */
function globSymbol(name: string): boolean {
  // An edge glob such as `** -> hub` or `*.x -> *.y` has no board name. The server prints that as `(empty)`.
  // A quoted empty board is `""`, which is not this sentinel.
  if (name === "(empty)") return true;
  if (name.length >= 2) {
    const quote = name[0];
    if ((quote === '"' || quote === "'") && name.endsWith(quote)) return false;
  }
  return name.includes("*");
}

function boardsFromSymbols(symbols: SymbolNode[], parent = ""): string[] {
  const found: string[] = [];
  for (const symbol of symbols) {
    const name = symbol.name ?? "";
    const word = name.toLowerCase();
    if (symbol.kind === NS && BOARD_WORDS.has(word)) {
      for (const child of symbol.children ?? []) {
        if (child.kind !== PKG || child.name == null || globSymbol(child.name)) continue;
        const target = joinTarget(parent, word, formatTargetSegment(unquote(child.name)));
        found.push(target, ...boardsFromSymbols(child.children ?? [], target));
      }
      continue;
    }
    if (symbol.children?.length) found.push(...boardsFromSymbols(symbol.children, parent));
  }
  return found;
}

class BoardOutline {
  private readonly pending = new Map<number, { resolve: (value: unknown) => void; reject: (error: Error) => void }>();
  private buffer = Buffer.alloc(0);
  private nextId = 1;
  private readonly child: ReturnType<typeof spawn>;

  constructor(bin: string) {
    this.child = spawn(bin, ["lsp"], { env: d2Env(), stdio: ["pipe", "pipe", "ignore"] });
    this.child.stdout?.on("data", (chunk: Buffer) => this.onData(chunk));
    this.child.on("error", (error) => this.failAll(error));
    this.child.on("close", () => this.failAll(new Error("d2 lsp exited")));
  }

  async start(): Promise<void> {
    await this.request("initialize", {
      processId: process.pid,
      rootUri: null,
      capabilities: { textDocument: { documentSymbol: { hierarchicalDocumentSymbolSupport: true } } },
    });
    this.notify("initialized", {});
  }

  async boards(text: string, nth: number): Promise<string[] | null> {
    if (text.length > 2 * 1024 * 1024) return null;
    const uri = `file:///d2-corpus/${nth}.d2`;
    this.notify("textDocument/didOpen", { textDocument: { uri, languageId: "d2", version: 1, text } });
    try {
      const result = await this.request("textDocument/documentSymbol", { textDocument: { uri } });
      if (result == null) return [];
      if (!Array.isArray(result)) return [];
      return boardsFromSymbols(result as SymbolNode[]);
    } finally {
      this.notify("textDocument/didClose", { textDocument: { uri } });
    }
  }

  async stop(): Promise<void> {
    const shutdown = this.request("shutdown", null).catch(() => undefined);
    await Promise.race([shutdown, new Promise((resolve) => setTimeout(resolve, 2000))]);
    this.notify("exit", null);
    this.child.stdin?.end();
    this.child.kill("SIGTERM");
  }

  private request(method: string, params: unknown): Promise<unknown> {
    const id = this.nextId;
    this.nextId += 1;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`d2 lsp ${method} timed out`));
      }, 30_000);
      this.pending.set(id, {
        resolve: (value) => {
          clearTimeout(timer);
          resolve(value);
        },
        reject: (error) => {
          clearTimeout(timer);
          reject(error);
        },
      });
      this.send({ jsonrpc: "2.0", id, method, params });
    });
  }

  private notify(method: string, params: unknown): void {
    this.send({ jsonrpc: "2.0", method, params });
  }

  private send(message: unknown): void {
    const body = Buffer.from(JSON.stringify(message));
    const header = Buffer.from(`Content-Length: ${body.length}\r\n\r\n`);
    this.child.stdin?.write(Buffer.concat([header, body]));
  }

  private onData(chunk: Buffer): void {
    this.buffer = Buffer.concat([this.buffer, chunk]);
    for (;;) {
      const headerEnd = this.buffer.indexOf("\r\n\r\n");
      if (headerEnd < 0) return;
      const header = this.buffer.subarray(0, headerEnd).toString("utf8");
      const match = /Content-Length:\s*(\d+)/i.exec(header);
      if (!match) {
        this.buffer = this.buffer.subarray(headerEnd + 4);
        continue;
      }
      const length = Number(match[1]);
      const start = headerEnd + 4;
      if (this.buffer.length < start + length) return;
      const body = this.buffer.subarray(start, start + length).toString("utf8");
      this.buffer = this.buffer.subarray(start + length);
      this.onMessage(body);
    }
  }

  private onMessage(body: string): void {
    let message: { id?: number; result?: unknown; error?: { message?: string } };
    try {
      message = JSON.parse(body) as { id?: number; result?: unknown; error?: { message?: string } };
    } catch {
      return;
    }
    if (message.id == null) return;
    const waiter = this.pending.get(message.id);
    if (!waiter) return;
    this.pending.delete(message.id);
    if (message.error) waiter.reject(new Error(message.error.message || "d2 lsp error"));
    else waiter.resolve(message.result);
  }

  private failAll(error: Error): void {
    for (const waiter of this.pending.values()) waiter.reject(error);
    this.pending.clear();
  }
}

function namesMatch(ours: string, exported: string): boolean {
  if (ours === exported) return true;
  if (/^_d2_[0-9a-f]{64}$/.test(exported)) {
    return exported === `_d2_${createHash("sha256").update(ours).digest("hex")}`;
  }
  return false;
}

interface ExportedBoard {
  name: string;
  kind: "layer" | "scenario" | "step" | null;
  children: ExportedBoard[];
}

const KIND_DIR: Record<string, ExportedBoard["kind"]> = { layers: "layer", scenarios: "scenario", steps: "step" };

async function readExport(dir: string, kind: ExportedBoard["kind"]): Promise<ExportedBoard[]> {
  let entries;
  try {
    entries = await fs.readdir(dir, { withFileTypes: true });
  } catch {
    return [];
  }
  const boards: ExportedBoard[] = [];
  for (const entry of entries) {
    if (entry.name === ".d2-board-output-manifest-v1.json" || entry.name === "index.svg") continue;
    const child = path.join(dir, entry.name);
    if (entry.isDirectory() && kind == null && KIND_DIR[entry.name]) {
      const nested = await readExport(child, KIND_DIR[entry.name]);
      boards.push(...nested);
      continue;
    }
    const name = entry.name.endsWith(".svg") ? entry.name.slice(0, -4) : entry.name;
    const children = entry.isDirectory() ? await readExport(child, null) : [];
    boards.push({ name, kind, children });
  }
  return boards;
}

function missingExports(our: BoardTreeNode, exported: ExportedBoard[], prefix: string): string[] {
  const missing: string[] = [];
  for (const node of exported) {
    const candidates = our.children.filter((child) => namesMatch(child.name, node.name) && (node.kind == null || child.kind === node.kind));
    const label = `${prefix}${node.kind ?? "board"}:${node.name}`;
    if (!candidates.length) {
      missing.push(label);
      continue;
    }
    let best: string[] | null = null;
    for (const candidate of candidates) {
      const got = missingExports(candidate, node.children, `${label}/`);
      if (!best || got.length < best.length) best = got;
    }
    if (best) missing.push(...best);
  }
  return missing;
}

async function boardOne(bin: string, item: CorpusCase, outline: string[] | null): Promise<PhaseResult> {
  const lsp = outline ?? [];
  return withCaseDir(item, async (dir) => {
    let tree: BoardTreeNode;
    try {
      const filename = path.join(dir, "index.d2");
      const host = createNodeHost({ roots: [{ uri: pathToFileURL(dir).href, shared: false }] });
      tree = parseBoardTree(item.text, { filename, host });
    } catch (error) {
      return { status: "fail", detail: `crash: ${oneLine(error instanceof Error ? error.message : String(error))}` };
    }
    const ours = new Set(treeTargets(tree).filter((target) => target !== ""));
    if (ours.size === 0 && lsp.length === 0) return { status: "na", detail: "no boards" };

    const root = await renderFiles(bin, dir, "root.svg", "");
    if (!root.ok) return { status: "na", detail: `d2 does not render this input (${root.detail})` };
    const bad: string[] = [];
    let nth = 0;
    for (const target of ours) {
      const rendered = await renderFiles(bin, dir, `board-${nth}.svg`, target);
      nth += 1;
      if (!rendered.ok) bad.push(`${target} (${rendered.detail})`);
    }
    const missingLsp = lsp.filter((target) => !ours.has(target));
    const exported = await renderFiles(bin, dir, "all.svg", "*");
    let missingExport: string[] = [];
    // A successful render of only folder-only boards writes the manifest and no SVG.
    const exportEmpty = !exported.ok && exported.detail === "d2 wrote no output";
    if (exported.ok) {
      const dirOfAll = path.join(dir, "all");
      const treeOf = existsSync(dirOfAll) ? await readExport(dirOfAll, null) : [];
      missingExport = missingExports(tree, treeOf, "");
    }
    if (!bad.length && !missingLsp.length && !missingExport.length && (exported.ok || exportEmpty)) return { status: "pass", detail: `${ours.size} boards` };
    const parts: string[] = [];
    if (bad.length) parts.push(`--target failed: ${bad.slice(0, 4).join("; ")}`);
    if (missingLsp.length) parts.push(`missing from tree: ${missingLsp.slice(0, 6).join(", ")}`);
    if (!exported.ok && !exportEmpty) parts.push(`all-boards render failed: ${exported.detail}`);
    if (missingExport.length) parts.push(`d2 emitted boards the tree lacks: ${missingExport.slice(0, 6).join(", ")}`);
    return { status: "fail", detail: parts.join(" | ") };
  });
}

function loadExpected(): Map<string, ExpectedFailure> {
  const list = JSON.parse(readFileSync(path.join(here, "expected-failures.json"), "utf8")) as ExpectedFailure[];
  const map = new Map<string, ExpectedFailure>();
  for (const entry of list) {
    if (!entry.id || (entry.phase !== "passthrough" && entry.phase !== "board") || !entry.reason.trim()) {
      throw new Error("expected-failures.json entries need id, phase, and reason");
    }
    const key = `${entry.phase}\0${entry.id}`;
    if (map.has(key)) throw new Error(`duplicate expected failure ${entry.phase} ${entry.id}`);
    map.set(key, entry);
  }
  return map;
}

async function main(): Promise<void> {
  const started = now();
  const { src, bin } = await prime();
  const loaded = await loadCases(src);
  if (loaded.cases.length < 250) throw new Error(`expected at least 250 D2 test inputs, found ${loaded.cases.length}`);
  const primeMs = now() - started;
  console.log(`prime ${seconds(primeMs)}  inputs ${loaded.cases.length}  non-literal skips ${loaded.skipped.length}`);

  const expected = loadExpected();
  const results: CaseResult[] = new Array(loaded.cases.length);
  let finished = 0;
  const passStarted = now();
  await pool(loaded.cases, async (item) => {
    const index = loaded.cases.indexOf(item);
    const got = await passthroughOne(bin, item);
    results[index] = { item, nativeOk: got.nativeOk, passthrough: got.result, board: { status: "na", detail: "not run" } };
    finished += 1;
    if (finished % 200 === 0 || finished === loaded.cases.length) console.log(`passthrough ${finished}/${loaded.cases.length}`);
  });
  const passMs = now() - passStarted;

  const boardStarted = now();
  const outline = new BoardOutline(bin);
  await outline.start();
  const boardItems = results.filter((result) => result.nativeOk);
  const outlines = new Map<string, string[] | null>();
  let outlined = 0;
  try {
    for (const result of boardItems) {
      try {
        outlines.set(result.item.id, await outline.boards(result.item.text, outlined));
      } catch (error) {
        outlines.set(result.item.id, null);
        result.board = { status: "fail", detail: `d2 lsp failed: ${oneLine(error instanceof Error ? error.message : String(error))}` };
      }
      outlined += 1;
      if (outlined % 200 === 0) console.log(`outline ${outlined}/${boardItems.length}`);
    }
  } finally {
    await outline.stop();
  }
  let boarded = 0;
  await pool(
    boardItems.filter((result) => result.board.status !== "fail"),
    async (result) => {
      result.board = await boardOne(bin, result.item, outlines.get(result.item.id) ?? null);
      boarded += 1;
      if (boarded % 100 === 0 || boarded === boardItems.length) console.log(`board ${boarded}/${boardItems.length}`);
    },
  );
  const boardMs = now() - boardStarted;
  const totalMs = now() - started;

  const unexpected: string[] = [];
  const expectedHits: { entry: ExpectedFailure; detail: string }[] = [];
  const stale: string[] = [];
  let pass = 0;
  const used = new Set<string>();
  for (const result of results) {
    const phases: ["passthrough" | "board", PhaseResult][] = [
      ["passthrough", result.passthrough],
      ["board", result.board],
    ];
    let bad = false;
    for (const [phase, outcome] of phases) {
      if (outcome.status !== "fail") continue;
      const key = `${phase}\0${result.item.id}`;
      const entry = expected.get(key);
      if (!entry) {
        bad = true;
        unexpected.push(`${phase} ${result.item.id}\n  ${outcome.detail}`);
        continue;
      }
      used.add(key);
      expectedHits.push({ entry, detail: outcome.detail });
    }
    if (!bad && phases.every(([phase, outcome]) => outcome.status !== "fail" || expected.has(`${phase}\0${result.item.id}`))) {
      if (phases.some(([, outcome]) => outcome.status === "fail")) {
        /* counted below from expectedHits */
      } else pass += 1;
    }
  }
  for (const [key, entry] of expected) {
    if (used.has(key)) continue;
    const result = results.find((item) => item.item.id === entry.id);
    const outcome = result ? (entry.phase === "passthrough" ? result.passthrough : result.board) : undefined;
    stale.push(`${entry.phase} ${entry.id} (${outcome ? outcome.status : "missing case"}: ${outcome?.detail ?? "not in this corpus"})`);
  }
  const expectedFail = new Set(expectedHits.map((hit) => hit.entry.id)).size;

  const summary = renderSummary({
    primeMs,
    passMs,
    boardMs,
    totalMs,
    pass,
    expectedFail,
    skipped: loaded.skipped.length,
    cases: loaded.cases.length,
    trees: loaded.trees,
    skippedInputs: loaded.skipped,
    expectedHits,
    unexpected,
    stale,
  });
  console.log(summary);
  if (process.env.GITHUB_STEP_SUMMARY) await fs.appendFile(process.env.GITHUB_STEP_SUMMARY, summary);
  if (unexpected.length || stale.length) process.exitCode = 1;
}

function renderSummary(input: {
  primeMs: number;
  passMs: number;
  boardMs: number;
  totalMs: number;
  pass: number;
  expectedFail: number;
  skipped: number;
  cases: number;
  trees: { path: string; reason: string }[];
  skippedInputs: SkippedInput[];
  expectedHits: { entry: ExpectedFailure; detail: string }[];
  unexpected: string[];
  stale: string[];
}): string {
  const lines = [
    "## D2 v0.10.1 corpus",
    "",
    "| Phase | Time |",
    "| --- | --- |",
    `| prime | ${seconds(input.primeMs)} |`,
    `| passthrough | ${seconds(input.passMs)} |`,
    `| board tree | ${seconds(input.boardMs)} |`,
    `| total | ${seconds(input.totalMs)} |`,
    "",
    `Cases: ${input.pass} pass, ${input.expectedFail} expected-fail, ${input.skipped} skipped (${input.cases} inputs run).`,
    "",
  ];
  if (input.trees.length) {
    lines.push("### Excluded trees", "");
    for (const tree of input.trees) lines.push(`- \`${tree.path}\` — ${tree.reason}`);
    lines.push("");
  }
  if (input.skippedInputs.length) {
    lines.push("### Skipped inputs", "");
    const reason = input.skippedInputs[0]?.reason ?? "";
    lines.push(`${input.skippedInputs.length} inputs skipped: ${reason}`);
    for (const item of input.skippedInputs.slice(0, 30)) lines.push(`- \`${item.id}\``);
    if (input.skippedInputs.length > 30) lines.push(`- … ${input.skippedInputs.length - 30} more`);
    lines.push("");
  }
  lines.push("### Expected failures", "");
  if (!input.expectedHits.length) lines.push("None.");
  const upstreamHits = input.expectedHits.filter((hit) => hit.entry.upstream).length;
  if (input.expectedHits.length) {
    lines.push(`${upstreamHits} of these are D2 or layout-engine limitations (\`upstream\`). The rest are d2t mismatches that are not safe to rewrite.`);
    lines.push("");
  }
  for (const hit of input.expectedHits) {
    const kind = hit.entry.upstream ? "D2 limitation" : "d2t";
    lines.push(`- \`${hit.entry.phase}\` \`${hit.entry.id}\` — ${kind}: ${hit.entry.reason} (${hit.detail})`);
  }
  lines.push("");
  if (input.unexpected.length) {
    lines.push("### Unexpected failures", "");
    for (const line of input.unexpected) lines.push(`- ${line.replaceAll("\n", " ")}`);
    lines.push("");
  }
  if (input.stale.length) {
    lines.push("### Stale expected failures", "");
    for (const line of input.stale) lines.push(`- ${line}`);
    lines.push("");
  }
  return `${lines.join("\n")}\n`;
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
});
