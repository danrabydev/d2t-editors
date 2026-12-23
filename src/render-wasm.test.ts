import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdtempSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { test } from "node:test";
import { createNodeHost } from "./host-node.ts";
import { exportNeedsBinary, renderWith, type Host, type RenderResult } from "./host.ts";
import { WASM_D2_VERSION, createWasmRenderer, diagramFiles, noteBinaryVersion, resetVersionWarning, type WasmD2, type WasmLoader } from "./render-wasm.ts";
import { fsHostPath } from "./fs-resource.ts";

const unix = process.platform !== "win32";

function logs() {
  const lines: { level: string; message: string }[] = [];
  return { lines, log: (level: "info" | "warn" | "error", message: string) => lines.push({ level, message }) };
}

function fakeEngine(seen: { calls: number; input?: unknown }): WasmLoader {
  return async () => {
    seen.calls++;
    const engine: WasmD2 = {
      async renderSVG(input) {
        seen.input = input;
        return '<svg xmlns="http://www.w3.org/2000/svg"></svg>';
      },
      async dispose() {},
    };
    return engine;
  };
}

function hostAt(dir: string, options: { resolveBinary?: () => Promise<{ bin: string | null; version?: string; detail?: string; fallback?: boolean }>; load?: WasmLoader; web?: boolean; allowWasm?: boolean; log?: Host["log"] }): Host {
  return createNodeHost({
    roots: [{ uri: pathToFileURL(dir).href, shared: false }],
    log: options.log ?? (() => undefined),
    resolveBinary: options.resolveBinary,
    loadWasm: options.load,
    web: options.web,
    allowWasm: options.allowWasm,
  });
}

function svgScript(file: string) {
  writeFileSync(file, '#!/bin/sh\ncat > /dev/null\necho \'<svg></svg>\'\n');
  chmodSync(file, 0o755);
}

test("chain selection uses the binary when it renders, and does not load WASM", { skip: !unix }, async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "d2t-chain-ok-"));
  const bin = path.join(dir, "d2");
  svgScript(bin);
  const seen = { calls: 0, input: undefined as unknown };
  let resolved = 0;
  const host = hostAt(dir, {
    resolveBinary: async () => {
      resolved++;
      return { bin, version: WASM_D2_VERSION };
    },
    load: fakeEngine(seen),
  });
  assert.equal(resolved, 0);
  assert.equal(seen.calls, 0);
  const result = await renderWith(host, { format: "svg", source: "a -> b\n", cwd: dir });
  assert.equal(result.ok, true);
  assert.equal(result.ok && result.renderer, "binary");
  assert.equal(seen.calls, 0);
  assert.equal(resolved, 1);
});

test("a missing binary and a spawn error load WASM once", async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "d2t-chain-miss-"));
  const seen = { calls: 0, input: undefined as unknown };
  const missing = hostAt(dir, {
    resolveBinary: async () => ({ bin: null, detail: "d2 was not found", fallback: true }),
    load: fakeEngine(seen),
  });
  const first = await renderWith(missing, { format: "svg", source: "a -> b\n", cwd: dir });
  const second = await renderWith(missing, { format: "svg", source: "a -> b\n", cwd: dir });
  assert.equal(first.ok && first.renderer, "wasm");
  assert.equal(second.ok && second.renderer, "wasm");
  assert.equal(seen.calls, 1, "the package loader runs once");

  const spawned = { calls: 0, input: undefined as unknown };
  const broken = hostAt(dir, {
    resolveBinary: async () => ({ bin: path.join(dir, "missing", "d2"), version: WASM_D2_VERSION }),
    load: fakeEngine(spawned),
  });
  const fell = await renderWith(broken, { format: "svg", source: "a -> b\n", cwd: dir });
  assert.equal(fell.ok && fell.renderer, "wasm");
  assert.equal(spawned.calls, 1);
});

test("an invalid d2 path does not load WASM", async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "d2t-chain-bad-"));
  const seen = { calls: 0, input: undefined as unknown };
  const host = hostAt(dir, {
    resolveBinary: async () => ({ bin: null, detail: "d2t.d2Path does not exist: /nope/d2", fallback: false }),
    load: fakeEngine(seen),
  });
  const result = await renderWith(host, { format: "svg", source: "a -> b\n", cwd: dir });
  assert.equal(result.ok, false);
  assert.match(!result.ok ? result.message : "", /d2t\.d2Path/);
  assert.equal(seen.calls, 0);
});

test("a web host uses only WASM and does not resolve a binary", async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "d2t-chain-web-"));
  const seen = { calls: 0, input: undefined as unknown };
  const host = hostAt(dir, {
    web: true,
    resolveBinary: async () => {
      throw new Error("web host must not resolve d2");
    },
    load: fakeEngine(seen),
  });
  const result = await renderWith(host, { format: "svg", source: "a -> b\n", cwd: dir });
  assert.equal(result.ok && result.renderer, "wasm");
  assert.equal(seen.calls, 1);
  const info = await (await host.renderers()[0]()).info();
  assert.equal(info.id, "wasm");
  assert.equal(info.version, WASM_D2_VERSION);
  assert.deepEqual([...info.formats], ["svg"]);
  assert.equal(seen.calls, 1, "info does not load the package");
});

test("Restricted Mode does not load WASM", async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "d2t-chain-trust-"));
  const seen = { calls: 0, input: undefined as unknown };
  const host = hostAt(dir, {
    allowWasm: false,
    resolveBinary: async () => ({ bin: null, detail: "Restricted Mode: d2t never runs d2 in an untrusted workspace", fallback: false }),
    load: fakeEngine(seen),
  });
  const result = await renderWith(host, { format: "svg", source: "a -> b\n", cwd: dir });
  assert.equal(result.ok, false);
  assert.match(!result.ok ? result.message : "", /Restricted Mode/);
  assert.equal(seen.calls, 0);
  assert.equal(host.renderers().length, 1);
});

test("PNG and PDF export say the d2 binary is required and do not load WASM", async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "d2t-chain-export-"));
  const seen = { calls: 0, input: undefined as unknown };
  const host = hostAt(dir, {
    web: true,
    load: fakeEngine(seen),
  });
  for (const format of ["png", "pdf"] as const) {
    const result = await renderWith(host, { format, source: "a -> b\n", cwd: dir });
    assert.equal(result.ok, false);
    assert.equal(!result.ok && result.needsBinary, true);
    assert.equal(!result.ok && result.message, exportNeedsBinary(format));
  }
  assert.equal(seen.calls, 0);
  const layout = await renderWith(host, { format: "svg", source: "a -> b\n", cwd: dir, layout: "dot" });
  assert.equal(layout.ok, false);
  assert.equal(!layout.ok && layout.needsBinary, true);
  assert.match(!layout.ok ? layout.message : "", /dagre, elk, and tala/);
  assert.equal(seen.calls, 0, "refusing an unknown layout does not load WASM");
});

test("layout tala is passed through to the bundled renderer", async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "d2t-chain-tala-"));
  const seen = { calls: 0, input: undefined as unknown };
  const host = hostAt(dir, { web: true, load: fakeEngine(seen) });
  const source = "vars: {\n  d2-config: {\n    layout-engine: tala\n  }\n}\na -> b\n";
  const drawn = await renderWith(host, { format: "svg", source, cwd: dir, layout: "tala" });
  assert.equal(drawn.ok, true);
  const input = seen.input as { fs: Record<string, string>; options?: { layout?: string } };
  const blob = Object.values(input.fs).join("\n");
  assert.match(blob, /layout-engine:\s*tala/);
  assert.equal(blob.includes("dagre"), false);
  assert.equal(input.options?.layout, "tala");
});

test("the version mismatch warning is logged once", () => {
  resetVersionWarning();
  const same = logs();
  noteBinaryVersion(same.log, WASM_D2_VERSION);
  noteBinaryVersion(same.log, undefined);
  assert.deepEqual(same.lines, []);
  const warn = logs();
  noteBinaryVersion(warn.log, "0.9.0");
  noteBinaryVersion(warn.log, "0.11.2");
  assert.equal(warn.lines.length, 1);
  assert.equal(warn.lines[0].level, "warn");
  assert.match(warn.lines[0].message, /0\.9\.0/);
  assert.match(warn.lines[0].message, new RegExp(WASM_D2_VERSION));
  resetVersionWarning();
});

test("a binary whose version differs warns once and still does not load WASM", { skip: !unix }, async () => {
  resetVersionWarning();
  const dir = mkdtempSync(path.join(tmpdir(), "d2t-chain-ver-"));
  const bin = path.join(dir, "d2");
  svgScript(bin);
  const seen = { calls: 0, input: undefined as unknown };
  const recorded = logs();
  const host = hostAt(dir, {
    resolveBinary: async () => ({ bin, version: "0.9.0" }),
    load: fakeEngine(seen),
    log: recorded.log,
  });
  await renderWith(host, { format: "svg", source: "a -> b\n", cwd: dir });
  await renderWith(host, { format: "svg", source: "a -> b\n", cwd: dir });
  assert.equal(seen.calls, 0);
  assert.equal(recorded.lines.filter((line) => line.level === "warn").length, 1);
  resetVersionWarning();
});

test("WASM file access stays inside the host and does not follow a symlink", async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "d2t-chain-fs-"));
  const outside = mkdtempSync(path.join(tmpdir(), "d2t-chain-out-"));
  mkdirSync(path.join(dir, "lib"), { recursive: true });
  writeFileSync(path.join(dir, "colors.d2"), "colors: Blue\n");
  writeFileSync(path.join(dir, "lib", "box.d2"), "box: @../colors\n");
  writeFileSync(path.join(outside, "secret.d2"), "HIDDEN_SENTINEL\n");
  if (unix) symlinkSync(path.join(outside, "secret.d2"), path.join(dir, "linked.d2"));
  const seen = { calls: 0, input: undefined as unknown };
  const host = hostAt(dir, { web: true, load: fakeEngine(seen) });
  const source = ["x: @colors", "y: @lib/box", "z: @../secret", unix ? "w: @linked" : "w: Local", `abs: @"${path.join(outside, "secret.d2")}"`].join("\n");
  const result = await renderWith(host, { format: "svg", source, cwd: dir, target: "" });
  assert.equal(result.ok, true);
  const input = seen.input as { fs: Record<string, string>; inputPath: string; options?: { target?: string; layout?: string } };
  assert.equal(input.inputPath, "index.d2");
  assert.equal(input.fs["colors.d2"], "colors: Blue\n");
  assert.equal(input.fs["lib/box.d2"], "box: @../colors\n");
  assert.equal(input.fs["lib/colors.d2"], undefined);
  assert.equal(input.options?.target, "");
  assert.equal(input.options?.layout, undefined);
  const blob = JSON.stringify(input.fs);
  assert.equal(blob.includes("HIDDEN_SENTINEL"), false);
  const direct = diagramFiles(
    {
      read: host.read.bind(host),
      path: host.path,
      roots: host.roots.bind(host),
      canRead: host.canRead.bind(host),
      log: () => undefined,
    },
    source,
    dir,
  );
  assert.equal(JSON.stringify(direct.fs).includes("HIDDEN_SENTINEL"), false);
});

test("the WASM renderer source does not touch the filesystem itself", () => {
  const src = readFileSync(new URL("./render-wasm.ts", import.meta.url), "utf8");
  assert.doesNotMatch(src, /from ["']node:fs/);
  assert.doesNotMatch(src, /import\(["']node:fs/);
  assert.equal(src.includes(WASM_D2_VERSION), true);
  const extension = readFileSync(new URL("../editors/vscode/src/extension.ts", import.meta.url), "utf8");
  // Passed into the renderer chain, and called only when format or validate falls back because d2 did not start.
  assert.equal((extension.match(/loadBundledD2\(\)/g) ?? []).length, 2);
  assert.ok(extension.includes("loadWasm: loadBundledD2"));
  assert.ok(extension.includes("reopenBundledD2()"));
  assert.ok(extension.includes("releaseBundledD2()"));
});

test("the desktop wasm fallback inlines a PNG from the original bytes", async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "d2t-icon-"));
  const png = Uint8Array.of(0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0xff);
  writeFileSync(path.join(dir, "a.png"), png);
  const seen = { calls: 0, input: undefined as unknown };
  const host = hostAt(dir, {
    resolveBinary: async () => ({ bin: null, detail: "missing" }),
    load: fakeEngine(seen),
  });
  const drawn = await renderWith(host, { format: "svg", source: "box: { icon: ./a.png }\n", cwd: dir });
  assert.equal(drawn.ok, true);
  const input = seen.input as { fs: Record<string, string> };
  const encoded = /base64,([A-Za-z0-9+/=]+)/.exec(Object.values(input.fs).join("\n"))?.[1] ?? "";
  assert.deepEqual(Uint8Array.from(Buffer.from(encoded, "base64")), png);
});

test("info does not call the loader, and a second renderer reuses it", async () => {
  const files = {
    read: () => ({ ok: false as const, reason: "unavailable" as const }),
    path: fsHostPath,
    roots: () => [],
    canRead: () => false,
    log: () => undefined,
  };
  const seen = { calls: 0, input: undefined as unknown };
  const load = fakeEngine(seen);
  const renderer = createWasmRenderer(load, files);
  await renderer.info();
  assert.equal(seen.calls, 0);
  const drawn = await renderer.render({ format: "svg", source: "a -> b\n" });
  assert.equal((drawn as RenderResult).ok, true);
  await createWasmRenderer(load, files).render({ format: "svg", source: "a -> b\n" });
  assert.equal(seen.calls, 1);
});

test("the installed @d2lang/d2 module reports D2 0.12.0 and renders SVG", async (t) => {
  const entry = fileURLToPath(new URL("../editors/vscode/node_modules/@d2lang/d2/dist/node-esm/index.js", import.meta.url));
  if (!existsSync(entry)) {
    t.skip("@d2lang/d2 is not installed");
    return;
  }
  const mod = (await import(pathToFileURL(entry).href)) as { D2: new () => WasmD2 & { version(): Promise<string> } };
  const d2 = new mod.D2();
  try {
    assert.equal(await d2.version(), `v${WASM_D2_VERSION}`);
    const svg = await d2.renderSVG({ fs: { "index.d2": "a -> b\n" }, inputPath: "index.d2", options: { target: "" } });
    assert.match(svg, /<svg/);
    const tight = await d2.renderSVG({
      fs: { "index.d2": "vars: {\n  d2-config: {\n    pad: 0\n  }\n}\nx -> y\n" },
      inputPath: "index.d2",
      options: { target: "" },
    });
    const padded = await d2.renderSVG({
      fs: { "index.d2": "vars: {\n  d2-config: {\n    pad: 80\n  }\n}\nx -> y\n" },
      inputPath: "index.d2",
      options: { target: "" },
    });
    const width = (text: string) => Number(/viewBox="[^"]*"/.exec(text)?.[0].split(/[\s"]+/)[3]);
    assert.ok(width(padded) > width(tight), "vars.d2-config.pad is left to the renderer");
    const nested = await d2.renderSVG({
      fs: { "sub/index.d2": "x: @../lib/box\n", "lib/box.d2": "box: Box\n" },
      inputPath: "sub/index.d2",
      options: { target: "" },
    });
    assert.match(nested, /Box/);
    const chain = "a -> b -> c\nb -> d\n";
    const withEngine = (engine: string) => `vars: {\n  d2-config: {\n    layout-engine: ${engine}\n  }\n}\n${chain}`;
    const dir = mkdtempSync(path.join(tmpdir(), "d2t-wasm-tala-"));
    const host = hostAt(dir, { web: true, load: async () => d2 });
    const tala = await renderWith(host, { format: "svg", source: withEngine("tala"), cwd: dir });
    const dagre = await renderWith(host, { format: "svg", source: withEngine("dagre"), cwd: dir });
    assert.equal(tala.ok, true, tala.ok ? "" : tala.message);
    assert.equal(dagre.ok, true, dagre.ok ? "" : dagre.message);
    assert.notEqual(tala.ok && tala.output, dagre.ok && dagre.output);
    const hierarchy = "org: {\n  shape: hierarchy {\n    orthogonal: false\n  }\n  a -> b -> c\n}\n";
    const hierarchyTala = await renderWith(host, { format: "svg", source: hierarchy, cwd: dir, layout: "tala" });
    const hierarchyDagre = await renderWith(host, { format: "svg", source: hierarchy, cwd: dir, layout: "dagre" });
    assert.equal(hierarchyTala.ok, true, hierarchyTala.ok ? "" : hierarchyTala.message);
    assert.equal(hierarchyDagre.ok, true, hierarchyDagre.ok ? "" : hierarchyDagre.message);
    assert.notEqual(hierarchyTala.ok && hierarchyTala.output, hierarchyDagre.ok && hierarchyDagre.output);
    const modern = "org: {\n  layout: hierarchical {\n    orthogonal: false\n  }\n  a -> b -> c\n}\n";
    const modernTala = await renderWith(host, { format: "svg", source: modern, cwd: dir, layout: "tala" });
    assert.equal(modernTala.ok, true, modernTala.ok ? "" : modernTala.message);
    const sequence = await renderWith(host, { format: "svg", source: "layout: sequence\na -> b: hi\n", cwd: dir });
    assert.equal(sequence.ok, true, sequence.ok ? "" : sequence.message);
  } finally {
    await d2.dispose();
  }
});
