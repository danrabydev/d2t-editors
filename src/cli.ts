import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { writeAtomic } from "./atomic-write.ts";
import { pathToFileURL } from "node:url";
import { attachCodes, compile, formatDiagnostic, MAX_SOURCE_BYTES, type CompileResult } from "./compiler.ts";
import { escapesRoot, insideRoot } from "./confine.ts";
import { createNodeHost } from "./host-node.ts";
import { renderWith, type Host } from "./host.ts";
import { lintGenerated } from "./lint.ts";
import { styledResult } from "./styles.ts";

interface Flags {
  command: "compile" | "watch" | "help";
  paths: string[];
  out?: string;
  outFile?: string;
  map: boolean;
  strict: boolean;
  banner: boolean;
  render: boolean;
  layout?: string;
  importRoot?: string;
  stdout: boolean;
  force: boolean;
  intervalMs: number;
  skipSiblingD2css: boolean;
}

const HELP = `d2t — compile stable-identity D2 (.d2t) to ordinary D2 (.d2)

Usage
  d2t compile [path...] [options]
  d2t watch   [path...] [options]
  d2t help

Paths may be .d2t files or directories (searched recursively). With no path,
compile reads stdin when it is piped, and watch uses the current directory.

Options
  -o, --output <file>   Write one input to this .d2 file
      --out <dir>       Mirror the input tree into this directory
      --stdout          Print D2 to stdout (single input or stdin)
      --map             Write <name>.d2t.map.json beside the output .d2
      --no-banner       Do not prepend a generated-file comment
      --no-sibling-d2css
                        Skip the same-name .d2css beside the diagram.
                        index.d2 and index.d2t both use index.d2css.
      --force           Write .d2 even when the compile has errors
      --strict          Exit non-zero when the compile reports a warning.
                        Errors already do. The default exit ignores warnings.
      --render          After a successful write, run \`d2\` to make an SVG
      --layout <name>   Offline layout passed to d2: dagre, elk, or tala.
      --import-root <dir>  Folder that ...@file.d2t imports may read from.
                        Default: the current directory when the input is inside
                        it, otherwise the input's own folder.
      --interval <ms>   Watch poll interval (default 250)
  -h, --help            Show this help

Templates, comments, and budgets
  vars.templates.name: { ... }    a block of D2, expanded wherever [[name]] is written
  [[name]]                        template body. [[name, arg, arg]] passes arguments
  [[1]] [[2]] [[1.name]]          arguments, inside the template body only.
                                  [[1.name]] reads argument 1, then .name
  \\[[                            a literal [[
  #> text [[name]]                live comment, only inside a loop or template.
                                  A plain # comment is copied. A value is flattened
                                  onto that one line. Top-level #> stays inert.
  """ ... """                     block comment. Holes inside it expand in a loop
                                  or template body. An unterminated """ is an error.
  |calc ...|                      filled in, then evaluated. Other block strings
                                  are copied with [[ left as text.
  Nest fields under an id by writing [[1]]: { ... }. Nothing is nested implicitly.
  Caps: source and expanded output 1000000 bytes, 10000 expansions, loop nest 8,
  loop iterations 1000, template/if depth 32, calc 1000 characters and depth 32.
  ...@file.d2t                    spread that .d2t file. Its templates merge in
                                  (this file wins; the earlier import wins otherwise)
                                  and its other content is inserted here.
                                  A file that is only templates writes no .d2.
  ...@file.d2  key: @file.d2      left for d2, including extensionless @file

Convention
  id,parent: Label      stable id, parent id
  id,: Label            root (empty parent)
  child -> other        connections use stable ids, not paths

Files that do not use a comma key are copied through unchanged.
When d2 is on PATH (or D2_BIN is set), the generated text is validated before
the .d2 file is written. Validation uses that file's directory, so
...@../colors resolves the same way d2 will. d2 errors skip the write unless
--force is set.
`;

function parseArgs(argv: string[]): Flags {
  const flags: Flags = {
    command: "compile",
    paths: [],
    map: false,
    strict: false,
    banner: true,
    render: false,
    stdout: false,
    force: false,
    intervalMs: 250,
    skipSiblingD2css: false,
  };
  const args = [...argv];
  if (args[0] === "help" || args[0] === "--help" || args[0] === "-h") {
    flags.command = "help";
    return flags;
  }
  if (args[0] === "compile" || args[0] === "watch") {
    flags.command = args.shift() as "compile" | "watch";
  }
  while (args.length) {
    const a = args.shift() as string;
    if (a === "--help" || a === "-h") {
      flags.command = "help";
      return flags;
    }
    if (a === "--map") flags.map = true;
    else if (a === "--strict") flags.strict = true;
    else if (a === "--no-banner") flags.banner = false;
    else if (a === "--no-sibling-d2css") flags.skipSiblingD2css = true;
    else if (a === "--force") flags.force = true;
    else if (a === "--render") flags.render = true;
    else if (a === "--stdout") flags.stdout = true;
    else if (a === "--out") flags.out = need(args, a);
    else if (a === "-o" || a === "--output") flags.outFile = need(args, a);
    else if (a === "--layout") flags.layout = need(args, a);
    else if (a === "--import-root") flags.importRoot = path.resolve(need(args, a));
    else if (a === "--interval") flags.intervalMs = Number(need(args, a));
    else if (a.startsWith("-")) {
      console.error(`d2t: unknown option ${a}`);
      flags.command = "help";
      return flags;
    } else flags.paths.push(a);
  }
  return flags;
}

const OFFLINE_LAYOUTS = new Set(["dagre", "elk", "tala"]);

function rejectLayout(layout: string | undefined) {
  if (!layout) return;
  if (OFFLINE_LAYOUTS.has(layout)) return;
  console.error(`d2t: --layout must be dagre, elk, or tala. "${layout}" is refused because it is not an offline engine.`);
  process.exit(2);
}

function need(args: string[], flag: string): string {
  const v = args.shift();
  if (!v) {
    console.error(`d2t: ${flag} needs a value`);
    process.exit(2);
  }
  return v;
}

function collect(inputPaths: string[]): string[] {
  const out: string[] = [];
  const walk = (p: string) => {
    if (!fs.existsSync(p)) {
      console.error(`d2t: not found: ${p}`);
      process.exit(2);
    }
    const st = fs.lstatSync(p);
    if (st.isSymbolicLink()) {
      console.error(`[d2t] skip symlink ${p}`);
      return;
    }
    if (st.isDirectory()) {
      for (const name of fs.readdirSync(p)) {
        if (name === "node_modules" || name === ".git" || name === "dist" || name === ".tools") continue;
        walk(path.join(p, name));
      }
    } else if (p.endsWith(".d2t")) out.push(p);
  };
  for (const p of inputPaths) walk(path.resolve(p));
  return [...new Set(out)].sort();
}

function destination(src: string, flags: Flags, root: string): string {
  if (flags.outFile) return path.resolve(flags.outFile);
  const rel = path.relative(root, src);
  if (escapesRoot(rel)) {
    throw new Error(`refusing to compile ${src} outside ${root}`);
  }
  const renamed = rel.replace(/\.d2t$/, ".d2");
  if (flags.out) return path.resolve(flags.out, renamed);
  return src.replace(/\.d2t$/, ".d2");
}

function confined(dest: string, root: string) {
  const resolvedRoot = fs.realpathSync(root);
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  const resolvedParent = fs.realpathSync(path.dirname(dest));
  const rel = path.relative(resolvedRoot, resolvedParent);
  if (escapesRoot(rel)) {
    throw new Error(`refusing to write ${dest} outside ${resolvedRoot}`);
  }
}

function findD2(): string | null {
  const fromEnv = process.env.D2_BIN;
  if (fromEnv) {
    const base = path.basename(fromEnv).toLowerCase();
    if (!path.isAbsolute(fromEnv) || (base !== "d2" && base !== "d2.exe")) {
      console.error("d2t: D2_BIN must be an absolute path to an executable named d2");
      return null;
    }
    let st: fs.Stats;
    try {
      st = fs.statSync(fromEnv);
    } catch {
      console.error(`d2t: D2_BIN not found: ${fromEnv}`);
      return null;
    }
    if (!st.isFile()) {
      console.error("d2t: D2_BIN is not a file");
      return null;
    }
    return fromEnv;
  }
  const which = spawnSync("d2", ["--version"], { encoding: "utf8", shell: false });
  if (which.status === 0) return "d2";
  return null;
}

async function renderDiagram(d2File: string, flags: Flags, host: Host): Promise<boolean> {
  const svg = d2File.replace(/\.d2$/, ".svg");
  const result = await renderWith(host, { format: "svg", inputFile: d2File, outputFile: svg, layout: flags.layout });
  if (!result.ok) {
    console.error(result.unavailable ? "d2t: --render needs d2 on PATH (or D2_BIN). Skipping SVG." : result.message);
    return false;
  }
  console.error(`[d2t] rendered ${svg}`);
  return true;
}

/** `<name>.d2t.map.json` in the output file's directory. In-place compiles keep it beside the source. */
function mapBesideOutput(src: string, generated: string): string {
  const name = path.basename(src).replace(/\.d2t$/i, "") + ".d2t.map.json";
  return path.join(path.dirname(path.resolve(generated)), name);
}

function writeMap(src: string, generated: string, result: CompileResult) {
  const mapPath = mapBesideOutput(src, generated);
  const body = {
    source: src,
    generated,
    ok: result.ok,
    passthrough: result.passthrough,
    objects: result.objects,
    links: result.links,
    diagnostics: result.diagnostics,
  };
  writeAtomic(mapPath, `${JSON.stringify(body, null, 2)}\n`);
}

/** Imports may read inside this folder only. The core does not derive this itself. */
function importBoundary(src: string, flags: Flags, root: string): string {
  if (flags.importRoot) return flags.importRoot;
  const cwd = process.cwd();
  return insideRoot(src, cwd) ? cwd : root;
}

function hostFor(boundary: string): Host {
  return createNodeHost({
    roots: [{ uri: pathToFileURL(boundary).href, shared: false }],
    log: (level, message) => {
      if (level === "error") console.error(message);
    },
    resolveBinary: async () => {
      const bin = findD2();
      return { bin, detail: bin ? undefined : "d2 was not found" };
    },
  });
}

function compileSource(filename: string, source: string, flags: Flags, host: Host, nearFile?: string): CompileResult {
  const result = styledResult(compile(source, { banner: flags.banner, filename, host }), {
    filename,
    source,
    skipSiblingD2css: flags.skipSiblingD2css,
    host,
  });
  if (result.templateOnly || !result.ok) return result;
  return lintResult(result, nearFile);
}

function lintResult(result: CompileResult, nearFile?: string): CompileResult {
  if (!result.ok) return result;
  const bin = findD2();
  if (!bin) return result;
  const extra = lintGenerated(result.d2, bin, nearFile);
  if (!extra.length) return result;
  const diagnostics = attachCodes([...result.diagnostics, ...extra]);
  return { ...result, diagnostics, ok: !diagnostics.some((d) => d.severity === "error") };
}

function exitStatus(result: CompileResult, flags: Flags): number {
  if (!result.ok) return 1;
  if (flags.strict && result.diagnostics.some((item) => item.severity === "warning")) return 1;
  return 0;
}

function report(filename: string, result: CompileResult) {
  for (const d of result.diagnostics) console.error(formatDiagnostic(d, filename));
}

/** Compile one file. Status 0 on success, 1 on errors. */
async function compileFile(src: string, flags: Flags, root: string): Promise<{ status: number; imports: string[] }> {
  const info = fs.lstatSync(src);
  if (info.isSymbolicLink()) {
    console.error(`[d2t] skip symlink ${src}`);
    return { status: 1, imports: [] };
  }
  if (info.size > MAX_SOURCE_BYTES) {
    console.error(`[d2t] ${src}: source exceeds ${MAX_SOURCE_BYTES} bytes`);
    return { status: 1, imports: [] };
  }
  const source = fs.readFileSync(src, "utf8");
  const dest = flags.stdout ? src : destination(src, flags, root);
  if (!flags.stdout && !flags.outFile) {
    const writeRoot = flags.out ? path.resolve(flags.out) : path.dirname(path.resolve(src));
    if (flags.out) fs.mkdirSync(writeRoot, { recursive: true });
    confined(dest, writeRoot);
  } else if (!flags.stdout) {
    fs.mkdirSync(path.dirname(dest), { recursive: true });
  }
  const host = hostFor(importBoundary(src, flags, root));
  const result = compileSource(src, source, flags, host, dest);
  report(src, result);
  if (result.templateOnly && result.ok) {
    if (!flags.stdout && fs.existsSync(dest)) fs.unlinkSync(dest);
    console.error(`[d2t] templates only ${src}`);
    return { status: exitStatus(result, flags), imports: result.dependencies };
  }
  if (!result.ok && !flags.force) {
    console.error(`[d2t] skipped ${src} (${result.diagnostics.filter((d) => d.severity === "error").length} error)`);
    return { status: 1, imports: result.dependencies };
  }
  if (flags.stdout) {
    process.stdout.write(result.d2);
    return { status: exitStatus(result, flags), imports: result.dependencies };
  }
  writeAtomic(dest, result.d2);
  if (flags.map) writeMap(src, dest, result);
  const n = result.objects.length;
  const e = result.links.length;
  const note = result.passthrough ? "passthrough" : `${n} object${n === 1 ? "" : "s"}, ${e} connection${e === 1 ? "" : "s"}`;
  console.error(`[d2t] wrote ${dest} (${note})`);
  if (flags.render && result.ok) await renderDiagram(dest, flags, host);
  return { status: exitStatus(result, flags), imports: result.dependencies };
}

function compileStdin(flags: Flags): number {
  const source = fs.readFileSync(0, "utf8");
  const result = compileSource("stdin.d2t", source, flags, hostFor(flags.importRoot ?? process.cwd()));
  report("stdin.d2t", result);
  if (!result.ok && !flags.force) return 1;
  process.stdout.write(result.d2);
  return exitStatus(result, flags);
}

function rootOf(paths: string[]): string {
  if (paths.length === 1 && fs.existsSync(paths[0]) && fs.statSync(paths[0]).isDirectory()) {
    return path.resolve(paths[0]);
  }
  const dirs = paths.map((p) => (fs.existsSync(p) && fs.statSync(p).isDirectory() ? path.resolve(p) : path.dirname(path.resolve(p))));
  return dirs[0] ?? process.cwd();
}

function watch(flags: Flags): void {
  const inputs = flags.paths.length ? flags.paths : ["."];
  const root = rootOf(inputs);
  const stamps = new Map<string, string>();
  const deps = new Map<string, string[]>();
  const tick = async () => {
    let files: string[] = [];
    try {
      files = collect(inputs);
    } catch {
      return;
    }
    const watched = new Set(files);
    for (const list of deps.values()) for (const dep of list) watched.add(dep);
    const changed = new Set<string>();
    for (const file of watched) {
      let sig = "missing";
      try {
        const st = fs.statSync(file);
        sig = `${st.mtimeMs}:${st.size}`;
      } catch {
        /* missing import */
      }
      if (stamps.get(file) === sig) continue;
      stamps.set(file, sig);
      changed.add(file);
    }
    const needs = (file: string, seen = new Set<string>()): boolean => {
      if (changed.has(file)) return true;
      if (seen.has(file)) return false;
      seen.add(file);
      return (deps.get(file) ?? []).some((dep) => changed.has(dep) || needs(dep, seen));
    };
    for (const file of files) {
      if (!needs(file)) continue;
      try {
        const result = await compileFile(file, flags, root);
        deps.set(file, result.imports);
      } catch (err) {
        console.error(`[d2t] ${file}: ${(err as Error).message}`);
      }
    }
  };
  console.error(`[d2t] watching ${inputs.map((p) => path.resolve(p)).join(", ")} (*.d2t → *.d2)`);
  void tick();
  const timer = setInterval(() => void tick(), Number.isFinite(flags.intervalMs) && flags.intervalMs >= 50 ? flags.intervalMs : 250);
  const stop = () => {
    clearInterval(timer);
    process.exit(0);
  };
  process.on("SIGINT", stop);
  process.on("SIGTERM", stop);
}

async function main(argv: string[]) {
  const flags = parseArgs(argv);
  if (flags.command === "help") {
    process.stdout.write(HELP);
    return;
  }
  rejectLayout(flags.layout);
  if (flags.command === "watch") {
    watch(flags);
    return;
  }
  if (!flags.paths.length) {
    if (process.stdin.isTTY) {
      process.stdout.write(HELP);
      process.exit(2);
    }
    process.exit(compileStdin(flags));
  }
  if (flags.stdout && flags.paths.length !== 1) {
    console.error("d2t: --stdout accepts a single file");
    process.exit(2);
  }
  if (flags.outFile && flags.paths.length !== 1) {
    console.error("d2t: -o accepts a single file");
    process.exit(2);
  }
  const root = rootOf(flags.paths);
  const files = collect(flags.paths);
  if (!files.length) {
    console.error("d2t: no .d2t files found");
    process.exit(2);
  }
  let failed = 0;
  for (const file of files) {
    try {
      if ((await compileFile(file, flags, root)).status !== 0) failed++;
    } catch (err) {
      console.error(`[d2t] ${file}: ${(err as Error).message}`);
      failed++;
    }
  }
  process.exit(failed ? 1 : 0);
}

void main(process.argv.slice(2));
