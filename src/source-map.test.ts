import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { compile, type Diagnostic } from "./compiler.ts";
import type { ReadFile } from "./imports.ts";

function compiled(src: string, opts: { filename?: string; readFile?: ReadFile } = {}) {
  const text = src.endsWith("\n") ? src : `${src}\n`;
  return compile(text, { banner: false, filename: opts.filename ?? "/proj/app.d2t", readFile: opts.readFile });
}

function hit(diags: Diagnostic[], message: string) {
  return diags.find((d) => d.message.includes(message));
}

test("a calc error in a template points at the template, not the generated file", () => {
  const src = `vars: {\n  templates: {\n    t: {\n      n: |calc "a" + 1|\n    }\n  }\n}\n[[t]]\n`;
  const out = compiled(src);
  const diag = hit(out.diagnostics, "cannot add string and number");
  assert.ok(diag, JSON.stringify(out.diagnostics));
  assert.equal(diag?.line, 4);
  assert.equal(src.split("\n")[3]?.includes("|calc"), true);
});

test("a calc repeated by a loop is reported once on the loop header", () => {
  const src = `vars: { steps: [a; b; c] }\n[[for item in steps]]\nn: |calc "a" + 1|\n[[end]]\n`;
  const out = compiled(src);
  const hits = out.diagnostics.filter((d) => d.message.includes("cannot add string and number"));
  assert.equal(hits.length, 1);
  assert.equal(hits[0]?.line, 2);
  assert.equal(src.split("\n")[1]?.startsWith("[[for"), true);
});

test("an unknown key repeated by a loop is reported once on the loop header", () => {
  const src = `vars: {\n  steps: [{id: 1}; {id: 2}]\n}\n[[for item in steps]]\n[[item.nope]]\n[[end]]\n`;
  const out = compiled(src);
  const hits = out.diagnostics.filter((d) => d.message === "Unknown key [[item.nope]]");
  assert.equal(hits.length, 1);
  assert.equal(hits[0]?.line, 4);
});

test("a condition inside a loop stays on the if header", () => {
  const src = `vars: { steps: [a; b; c] }\n[[for item in steps]]\n[[if "a" + 1]]\n[[item]]\n[[end]]\n[[end]]\n`;
  const out = compiled(src);
  const hits = out.diagnostics.filter((d) => d.message.includes("cannot add string and number"));
  assert.equal(hits.length, 1);
  assert.equal(hits[0]?.line, 3);
});

test("an unknown loop variable points at the for header", () => {
  const src = "[[for item in nope]]\nx\n[[end]]\n";
  const out = compiled(src);
  const diag = hit(out.diagnostics, "Unknown loop variable");
  assert.ok(diag);
  assert.equal(diag?.line, 1);
  assert.equal(diag?.column, 1);
  assert.ok((diag?.length ?? 0) >= src.indexOf("]]") + 2);
});

test("an error in an imported template points at the call and names the template", () => {
  const dir = mkdtempSync(join(tmpdir(), "d2t-map-"));
  const lib = `vars: {\n  templates: {\n    t: {\n      n: |calc "a" + 1|\n      [[missing]]\n    }\n  }\n}\n`;
  writeFileSync(join(dir, "lib.d2t"), lib);
  const readFile: ReadFile = (file) => (file.endsWith("lib.d2t") ? { ok: true, text: readFileSync(join(dir, "lib.d2t"), "utf8") } : { ok: false, reason: "missing" });
  const src = "...@lib.d2t\n\n[[t]]\n";
  const out = compiled(src, { filename: join(dir, "app.d2t"), readFile });
  const calc = hit(out.diagnostics, "cannot add string and number");
  const missing = hit(out.diagnostics, 'Unknown template "missing"');
  assert.ok(calc, JSON.stringify(out.diagnostics));
  assert.ok(missing, JSON.stringify(out.diagnostics));
  assert.equal(calc?.line, 3);
  assert.equal(missing?.line, 3);
  assert.equal(calc?.related?.[0]?.message, "template t");
  assert.equal(calc?.related?.[0]?.line, 3);
  assert.equal(missing?.related?.[0]?.line, 3);
  assert.ok(calc?.related?.[0]?.file?.endsWith("lib.d2t"));
});
