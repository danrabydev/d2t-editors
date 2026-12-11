import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { writeAtomic } from "./atomic-write.ts";
import { compile, MAX_SOURCE_BYTES, sizeFailureResult } from "./compiler.ts";
import type { ReadFile } from "./imports.ts";
import { diagnoseExternal } from "./lint.ts";
import { editorSites, editorSitesAsync, MAX_SITE_CACHE, pendingSiteLoads, resetSiteCache } from "./site-cache.ts";
import { templateSites } from "./templates.ts";

const line = "y: 1\n";
const chunk = line.repeat(40_000);

function readFile(abs: string): ReturnType<ReadFile> {
  try {
    return { ok: true, text: readFileSync(abs, "utf8") };
  } catch {
    return { ok: false, reason: "missing" };
  }
}

function compileIn(dir: string, name: string, source: string) {
  return compile(source, { filename: join(dir, name), readFile, banner: false });
}

test("splicing one import many times stops at the output cap", () => {
  const dir = mkdtempSync(join(tmpdir(), "d2t-fan-"));
  writeFileSync(join(dir, "big.d2t"), chunk);
  writeFileSync(join(dir, "mid.d2t"), "...@big.d2t\n");
  const source = Array.from({ length: 8 }, () => "...@mid.d2t").join("\n") + "\n";
  const out = compileIn(dir, "root.d2t", source);
  assert.equal(out.ok, false);
  assert.ok(out.d2.length <= MAX_SOURCE_BYTES, `output is ${out.d2.length}`);
  const hit = out.diagnostics.find((d) => d.message === `Expanded output exceeds ${MAX_SOURCE_BYTES} bytes`);
  assert.ok(hit, JSON.stringify(out.diagnostics));
  assert.ok(hit.line >= 1);

  const once = compileIn(dir, "once.d2t", "...@big.d2t\n");
  assert.equal(once.ok, true, JSON.stringify(once.diagnostics));
  assert.match(once.d2, /y: 1/);
});

test("a wide import tree stays inside the input cap", () => {
  const dir = mkdtempSync(join(tmpdir(), "d2t-wide-"));
  const names = ["a", "b", "c", "d", "e", "f"];
  for (const name of names) writeFileSync(join(dir, `${name}.d2t`), chunk);
  const source = names.map((name) => `...@${name}.d2t`).join("\n") + "\n";
  const out = compileIn(dir, "root.d2t", source);
  assert.equal(out.ok, false);
  assert.ok(out.d2.length <= MAX_SOURCE_BYTES, `output is ${out.d2.length}`);
  assert.ok(
    out.diagnostics.some((d) => d.message === `Input exceeds ${MAX_SOURCE_BYTES} bytes` || d.message === `Expanded output exceeds ${MAX_SOURCE_BYTES} bytes`),
    JSON.stringify(out.diagnostics),
  );
});

test("repeated JSON splices count toward the input cap", () => {
  const dir = mkdtempSync(join(tmpdir(), "d2t-json-bomb-"));
  writeFileSync(join(dir, "v.json"), JSON.stringify({ k: "x".repeat(200_000) }));
  const source = `vars: {\n${Array.from({ length: 8 }, () => "  k: @v.json").join("\n")}\n}\n`;
  const out = compileIn(dir, "root.d2t", source);
  assert.equal(out.ok, false);
  assert.ok(out.d2.length <= MAX_SOURCE_BYTES, `output is ${out.d2.length}`);
  const hit = out.diagnostics.find((d) => d.message === `Input exceeds ${MAX_SOURCE_BYTES} bytes` || d.message === `Expanded output exceeds ${MAX_SOURCE_BYTES} bytes`);
  assert.ok(hit, JSON.stringify(out.diagnostics));
  assert.ok(hit.line >= 1);

  const once = compileIn(dir, "once.d2t", "vars: {\n  k: @v.json\n}\n");
  assert.equal(once.ok, true, JSON.stringify(once.diagnostics));
  assert.match(once.d2, /k:/);
});

test("a RangeError becomes a diagnostic and any other error still throws", () => {
  const failed = sizeFailureResult(new RangeError("Invalid string length"));
  assert.ok(failed);
  assert.equal(failed.ok, false);
  assert.equal(failed.diagnostics[0]?.message, "Compile stopped: Invalid string length");
  assert.equal(failed.diagnostics[0]?.line, 1);
  assert.equal(sizeFailureResult(new Error("nope")), undefined);
  assert.equal(sizeFailureResult(new RangeError("Maximum call stack size exceeded"))?.ok, false);
});

test("template sites share one expansion budget", () => {
  const calls = Array.from({ length: 12_000 }, () => "[[t]]").join("\n");
  const src = `vars: {\n  templates: {\n    t: {\n      z\n    }\n  }\n}\n${calls}\n`;
  const sites = templateSites(src).filter((site) => site.name === "t");
  assert.equal(sites.filter((site) => site.expanded.includes("z")).length, 10_000);
  assert.ok(sites.length < 10_050, `kept walking: ${sites.length}`);
});

test("CodeLens and hover share a versioned cache of bounded size", () => {
  resetSiteCache();
  let loads = 0;
  const load = () => {
    loads++;
    return { text: "label: [[missing]]\n", foreign: [] };
  };
  const first = editorSites({ document: "doc", version: 1 }, load);
  const again = editorSites({ document: "doc", version: 1 }, load);
  assert.equal(loads, 1);
  assert.equal(first, again);
  editorSites({ document: "doc", version: 2 }, load);
  assert.equal(loads, 2);
  for (let i = 0; i < MAX_SITE_CACHE; i++) editorSites({ document: `other-${i}`, version: 1 }, load);
  const before = loads;
  editorSites({ document: `other-${MAX_SITE_CACHE - 1}`, version: 1 }, load);
  assert.equal(loads, before);
  editorSites({ document: "doc", version: 1 }, load);
  assert.equal(loads, before + 1);
  resetSiteCache();
});

test("a burst of document versions keeps only the latest in-flight load", async () => {
  resetSiteCache();
  const gates: (() => void)[] = [];
  const start = (version: number) =>
    editorSitesAsync({ document: "doc", version }, () => new Promise((resolve) => {
      gates.push(() => resolve({ text: `v${version}-${"x".repeat(32)}`, foreign: [] }));
    }));
  const inflight = [];
  for (let version = 1; version <= 20; version++) inflight.push(start(version));
  assert.equal(pendingSiteLoads(), 1);
  gates[19]?.();
  const latest = await inflight[19];
  assert.match(latest?.text ?? "", /^v20-/);
  assert.equal(pendingSiteLoads(), 0);
  gates[0]?.();
  await inflight[0];
  let reloaded = 0;
  editorSites({ document: "doc", version: 1 }, () => {
    reloaded++;
    return { text: "again", foreign: [] };
  });
  assert.equal(reloaded, 1);
  let cached = 0;
  const hit = editorSites({ document: "doc", version: 20 }, () => {
    cached++;
    return { text: "nope", foreign: [] };
  });
  assert.equal(cached, 0);
  assert.match(hit.text, /^v20-/);
  resetSiteCache();
  const gatesMany: (() => void)[] = [];
  for (let i = 0; i < 20; i++) {
    void editorSitesAsync({ document: `doc-${i}`, version: 1 }, () => new Promise((resolve) => {
      gatesMany.push(() => resolve({ text: "t", foreign: [] }));
    }));
  }
  assert.equal(pendingSiteLoads(), MAX_SITE_CACHE);
  resetSiteCache();
});

test("an exclusive temp file does not follow a planted symlink", () => {
  const dir = mkdtempSync(join(tmpdir(), "d2t-atomic-"));
  const dest = join(dir, "out.d2");
  const secret = join(dir, "secret.txt");
  const tmp = `${dest}.${process.pid}.tmp`;
  writeFileSync(secret, "safe");
  try {
    symlinkSync(secret, tmp);
  } catch {
    return;
  }
  assert.throws(() => writeAtomic(dest, "pwned"));
  assert.equal(readFileSync(secret, "utf8"), "safe");
  assert.equal(existsSync(dest), false);
  writeAtomic(join(dir, "plain.d2"), "a: A\n");
  assert.equal(readFileSync(join(dir, "plain.d2"), "utf8"), "a: A\n");
  assert.equal(existsSync(`${join(dir, "plain.d2")}.${process.pid}.tmp`), false);
});

test("lint timeout via a stub", () => {
  const diags = diagnoseExternal(process.execPath, ["-e", "setInterval(() => {}, 1e9)"], 300);
  assert.equal(diags.length, 1);
  assert.equal(diags[0]?.severity, "error");
  assert.match(diags[0]?.message ?? "", /timed out after 300ms/);
});
