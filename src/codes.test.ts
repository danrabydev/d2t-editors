import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { DIAGNOSTIC_CODES } from "./codes.ts";
import { compile, sizeFailureResult, type CompileOptions } from "./compiler.ts";
import { styledResult } from "./styles.ts";
import { diagnosticsFromReport } from "./d2-text.ts";
import { randomSample, rng, structuredSample } from "./fuzz.ts";
import type { ReadFile } from "./imports.ts";

const posix = (file: string) => file.replace(/^[A-Za-z]:/, "").replace(/\\/g, "/");
const files = (map: Record<string, string>): ReadFile => (abs) => {
  const text = map[posix(abs)];
  return text !== undefined ? { ok: true, text } : { ok: false, reason: "missing" };
};

function codesOf(source: string, options: CompileOptions = {}, style = false): string[] {
  const compiled = compile(source, { banner: false, ...options });
  const diagnostics = style
    ? styledResult(compiled, { filename: options.filename, source, readFile: options.readFile }).diagnostics
    : compiled.diagnostics;
  return diagnostics.map((item) => item.code ?? "D2T900");
}

function has(code: string, source: string, options?: CompileOptions, style = false) {
  const got = codesOf(source, options, style);
  assert.ok(got.includes(code), `${code} missing from ${JSON.stringify(source).slice(0, 180)}\n${got.join(",")}`);
}

test("every diagnostic code is produced by a source", () => {
  const sample = files({ "/p/a.d2t": "x: 1\n" });
  assert.equal(sample("/p/a.d2t").ok, true);
  assert.equal(sample("D:\\p\\a.d2t").ok, true);
  const seen = new Set<string>();
  const cases: { code: string; source: string; options?: CompileOptions; style?: boolean }[] = [];
  const add = (code: string, source: string, options?: CompileOptions, style = false) => cases.push({ code, source, options, style });

  add("D2T001", "x".repeat(1_000_001));
  add("D2T020", "box: {\n");
  add("D2T021", "vars: {\n");
  add("D2T022", "box: |calc 1\n");
  add("D2T023", "box: { label: |md hello |calc 1 + 1| there | }\n");
  add("D2T024", '|calc "box"|: Hello\n');
  add("D2T025", "box:\n");
  add("D2T026", "a ->\n");
  add("D2T027", "@lib: box\n");
  add("D2T028", "vars: { steps: [a] }\n[[for item in steps]]\nx: [[item]]\n");
  add("D2T029", "[[if 1]]\na\n[[else]]\nb\n[[elsif 0]]\nc\n[[end]]\n");
  add("D2T030", "[[if 1]]\na\n[[else]]\nb\n[[else]]\nc\n[[end]]\n");
  add("D2T031", "[[elsif 1]]\n");
  add("D2T032", "[[else]]\n");
  add("D2T033", "[[end]]\n");
  add("D2T034", '"""\nopen\n');
  add("D2T035", "[[if 1]]\nx: 1\n");
  add("D2T036", "box: |md\nhello\n");
  add("D2T037", "[[for from -> in nodes]]\nx\n[[end]]\n");
  add("D2T038", "vars: { nodes: [a; b] }\n[[for a -> a in nodes]]\n[[a]]\n[[end]]\n");
  add("D2T040", "[[nope]]\n");
  add("D2T041", "vars: { templates: { a: { [[b]] }; b: { [[a]] } } }\n[[a]]\n");
  add("D2T042", "vars: {\n  templates: {\n    step-slot(from, to, col, row=0): {\n      [[from]] -> [[to]]\n    }\n  }\n}\n[[step-slot, x:qa, to:review, col:1]]\n");
  add("D2T043", "vars: { templates: { t(a): { x: [[a]] } } }\n[[t]]\n");
  add("D2T044", "vars: { templates: { t(a): { x: [[a]] } } }\n[[t, a: 1, a: 2]]\n");
  add("D2T045", "vars: { templates: { t: { x: 1 }; t: { y: 2 } } }\n[[t]]\n");
  add("D2T046", "vars: { templates: { t(: { x: 1 } } }\n");
  add("D2T047", "vars: { templates: { t(a =, b): { x: [[a]] } } }\n");
  add("D2T048", "vars: { templates: { t(a, a): { x: [[a]] } } }\n");
  add("D2T049", "vars: { t: { lead: { name: Ann } }; templates: { who(lead): { x: [[lead]] } } }\n[[who, [[t.lead]]]]\n");
  add("D2T060", "vars: { t: { name: Ann } }\n[[if 1]]\nx: [[t.nope]]\n[[end]]\n");
  add("D2T061", "[[for item in missing]]\nx: [[item]]\n[[end]]\n");
  add("D2T062", "vars: { steps: 1 }\n[[for item in steps]]\nx: [[item]]\n[[end]]\n");
  add("D2T063", "b,missing: Orphan\n");
  add("D2T064", "c,d: C\nd,c: D\n");
  add("D2T065", "border,external: B\nexternal,: Outside\nborder,other: C\n");
  add("D2T066", '"inner.red,": Taken\nred,: Red\ninner: {\n  red: Child\n}\n');
  add("D2T067", 'app,: App\n"",app: Child\n');
  add("D2T068", "vars: { t: { name: Ann } }\n[[if t.name.foo]]\nx: 1\n[[end]]\n");
  add("D2T080", "a.b,c: Box\n");
  add("D2T081", "app,: App\napi,app,future: API\n");
  add("D2T082", "label,: Hi\n");
  add("D2T083", "inner: {\n  a: A\n  b: B\n  inner-inner: {\n    a: A2\n    b: B2\n    a -> b: deep\n  }\n  a -> b: mid\n}\na -> b: top\n");
  add("D2T011", `x: [[${"a.".repeat(40)}b]]\n`);
  add("D2T012", `x: |calc ${"1+".repeat(600)}1|\n`);
  add("D2T013", `x: |calc ${"(".repeat(40)}1${")".repeat(40)}|\n`);
  add("D2T300", "x: |calc 1e999|\n");
  add("D2T301", "x: |calc |\n");
  add("D2T302", "x: |calc ${}|\n");
  add("D2T303", "x: |calc\n\"hi\n|\n");
  add("D2T304", "x: |calc #12|\n");
  add("D2T305", "x: |calc 1 $ 2|\n");
  add("D2T306", "x: |calc rgba(1, 2, 3, 0.5)|\n");
  add("D2T307", "x: |calc notacolor|\n");
  add("D2T308", "x: |calc 1 2|\n");
  add("D2T309", "x: |calc ()|\n");
  add("D2T310", "x: |calc darken(\"#fff\", \"no\")|\n");
  add("D2T311", "x: |calc (\"a\")/s|\n");
  add("D2T312", "vars: { t: { members: [a; b] } }\n[[if t.members == 1]]\nyes\n[[end]]\n");
  add("D2T313", "x: |calc +\"a\"|\n");
  add("D2T314", "x: |calc 1s < 2|\n");
  add("D2T315", "x: |calc 1s + 2/s|\n");
  add("D2T316", "x: |calc \"a\" + 1|\n");
  add("D2T317", "x: |calc 1 / 0|\n");
  add("D2T318", "x: |calc 1 + 1s|\n");
  add("D2T319", "vars: { a: |calc ${b}|; b: |calc ${a}| }\n");
  add("D2T321", "left: |calc 1.5|\n");
  add("D2T322", "x: |calc nope(1)|\n");
  add("D2T323", "x: |calc round()|\n");
  add("D2T324", "x: |calc round(1, 0)|\n");
  add("D2T325", "x: |calc round(1s)|\n");
  add("D2T326", "[[if]]\nx: 1\n[[end]]\n");
  add("D2T327", '...@|calc "a.d2"|\n');

  const steps = Array.from({ length: 600 }, () => "a").join("; ");
  add("D2T003", `vars: { steps: [${steps}] }\n[[for item in steps]]\n${"x".repeat(2000)}\n[[end]]\n`);
  const many = Array.from({ length: 1001 }, () => "a").join("; ");
  add("D2T008", `vars: { steps: [${many}] }\n[[for item in steps]]\nx: 1\n[[end]]\n`);
  const hundred = Array.from({ length: 101 }, () => "a").join("; ");
  add("D2T005", `vars: { steps: [${hundred}] }\n[[for a in steps]]\n[[for b in steps]]\nx: 1\n[[end]]\n[[end]]\n`);
  add("D2T006", `vars: { steps: [a] }\n${"[[for a in steps]]\n".repeat(9)}x: 1\n${"[[end]]\n".repeat(9)}`);
  add("D2T007", `${"[[if 1]]\n".repeat(33)}x: 1\n${"[[end]]\n".repeat(33)}`);
  add("D2T009", `${"x: {\n".repeat(70)}\n`);

  const chain: Record<string, string> = {};
  for (let i = 0; i < 34; i++) chain[`/p/${i}.d2t`] = i < 33 ? `...@${i + 1}.d2t\n` : "x: 1\n";
  add("D2T010", chain["/p/0.d2t"], { filename: "/p/0.d2t", readFile: files(chain) });

  const wide: Record<string, string> = {
    "/p/app.d2t": "...@a.d2t\n",
    "/p/a.d2t": "x".repeat(600_000),
  };
  add("D2T002", `${"y".repeat(600_000)}\n...@a.d2t\n`, { filename: "/p/app.d2t", readFile: files({ "/p/a.d2t": "z".repeat(600_000) }) });

  add("D2T100", "...@missing.d2t\n", { filename: "/p/app.d2t", readFile: files({}) });
  add("D2T101", "...@lib.d2t\n");
  add("D2T102", "box: @lib.d2t\n", { filename: "/p/app.d2t", readFile: files({ "/p/lib.d2t": "x: 1\n" }) });
  add("D2T103", "...@b.d2t\n", { filename: "/p/a.d2t", readFile: files({ "/p/a.d2t": "...@b.d2t\n", "/p/b.d2t": "...@a.d2t\n" }) });
  add("D2T104", "...@b.d2t\n", { filename: "/p/a.d2t", readFile: files({ "/p/a.d2t": "...@b.d2t\n", "/p/b.d2t": "...@a.d2t\n" }) });
  add("D2T084", "...@a.d2t\n...@b.d2t\n", {
    filename: "/p/app.d2t",
    readFile: files({
      "/p/a.d2t": "vars: { templates: { t: { x: 1 } } }\n",
      "/p/b.d2t": "vars: { templates: { t: { y: 2 } } }\n",
    }),
  });
  add("D2T110", "vars: { n: @data.json }\n", { filename: "/p/app.d2t", readFile: files({}) });
  add("D2T111", "vars: { n: @data.json }\n");
  add("D2T120", "a: A\n}\nb: B\n", undefined, true);

  const failed = sizeFailureResult(new RangeError("Invalid string length"));
  assert.equal(failed?.diagnostics[0]?.code, "D2T004");
  seen.add("D2T004");
  const external = diagnosticsFromReport({ diagnostics: [{ message: "unknown shape", line: 2, column: 3 }] });
  assert.equal(external[0]?.code, "D2T121");
  seen.add("D2T121");

  const misses: string[] = [];
  for (const item of cases) {
    const got = codesOf(item.source, item.options, item.style);
    if (got.includes(item.code)) seen.add(item.code);
    else misses.push(`${item.code} got ${got.join(",") || "(none)"} from ${JSON.stringify(item.source).slice(0, 80)}`);
  }
  const missing = DIAGNOSTIC_CODES.map((row) => row.code).filter((code) => !seen.has(code));
  assert.deepEqual(missing, [], misses.join("\n"));
  for (const item of cases) has(item.code, item.source, item.options, item.style);
});

test("a broad compile never emits D2T900", () => {
  const sources = [
    "x: |calc 1 / 0|\n",
    "vars: { t: { members: [a; b] } }\n[[if t.members == 1]]\nyes\n[[end]]\n",
    "left: |calc 1.5|\n",
    "app,: App\napi,app,future: API\n",
    '"""\nopen\n',
    "[[nope]]\n",
    "[[for item in missing]]\nx: [[item]]\n[[end]]\n",
    "a: A\n}\nb: B\n",
  ];
  for (const seed of [1, 2, 7, 11, 42, 99, 256, 1024, 2026, 65535]) {
    const random = rng(seed);
    for (let i = 0; i < 4; i++) sources.push(structuredSample(random).source, randomSample(random).source);
  }
  const unknown: string[] = [];
  for (const source of sources) {
    const compiled = compile(source, { banner: false });
    const diagnostics = source.includes("}\n")
      ? styledResult(compiled, { source }).diagnostics
      : compiled.diagnostics;
    for (const item of diagnostics) {
      assert.ok(item.code, item.message);
      if (item.code === "D2T900") unknown.push(item.message);
      assert.ok(DIAGNOSTIC_CODES.some((row) => row.code === item.code), `${item.code} ${item.message}`);
    }
  }
  assert.deepEqual(unknown, []);
});

test("the diagnostic table lists every code", () => {
  const doc = readFileSync(join(import.meta.dirname, "..", "docs", "DIAGNOSTICS.md"), "utf8");
  const seen = new Set<string>();
  for (const row of DIAGNOSTIC_CODES) {
    assert.equal(seen.has(row.code), false, row.code);
    seen.add(row.code);
    assert.ok(doc.includes(row.code), row.code);
  }
});

