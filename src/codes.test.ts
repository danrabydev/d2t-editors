import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { codeFor, DIAGNOSTIC_CODES } from "./codes.ts";
import { compile } from "./compiler.ts";
import { randomSample, rng, structuredSample } from "./fuzz.ts";

const samples = [
  ["Source exceeds 1000000 bytes", "D2T001"],
  ["Expanded output exceeds 1000000 bytes", "D2T003"],
  ["Unterminated |calc block; add the closing |", "D2T022"],
  ['Unterminated """', "D2T034"],
  ["Unknown template \"box\"", "D2T040"],
  ["Unknown key [[item.nope]]", "D2T060"],
  ["Extra key components after parent in \"a,b,c\" were ignored", "D2T081"],
  ["Template \"box\" from lib.d2t is hidden by a template in this file", "D2T084"],
  ["division by zero", "D2T317"],
  ["Calc cycle: a → b → a", "D2T319"],
  ["d2: generated 1:1: unknown shape", "D2T121"],
] as const;

test("known messages keep their codes", () => {
  const seen = new Set<string>();
  for (const row of DIAGNOSTIC_CODES) {
    assert.equal(seen.has(row.code), false, row.code);
    seen.add(row.code);
    assert.match(row.code, /^D2T\d{3}$/);
  }
  for (const [message, code] of samples) assert.equal(codeFor(message), code, message);
  const doc = readFileSync(join(import.meta.dirname, "..", "docs", "DIAGNOSTICS.md"), "utf8");
  for (const row of DIAGNOSTIC_CODES) assert.ok(doc.includes(row.code), row.code);
});

test("compiled diagnostics use a listed code", () => {
  const sources = [
    "app,: App\napi,app,future: API\n",
    '"""\nopen\n',
    "[[nope]]\n",
    "[[for item in missing]]\nx: [[item]]\n[[end]]\n",
    "x: |calc 1 / 0|\n",
  ];
  const seeds = [1, 7, 42, 99, 2026];
  for (const seed of seeds) {
    const random = rng(seed);
    for (let i = 0; i < 4; i++) sources.push(structuredSample(random).source, randomSample(random).source);
  }
  const unknown = new Set<string>();
  for (const source of sources) {
    for (const item of compile(source, { banner: false }).diagnostics) {
      assert.equal(item.code, codeFor(item.message));
      if (item.code === "D2T900") unknown.add(item.message);
    }
  }
  assert.deepEqual([...unknown], []);
});
