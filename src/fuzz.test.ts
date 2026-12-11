import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { compile, type CompileResult } from "./compiler.ts";
import { REQUIRE_D2, TEST_D2 } from "./d2-bin.test-util.ts";
import { randomSample, rng, shrink, structuredSample, type Sample } from "./fuzz.ts";
import type { ReadFile } from "./imports.ts";
import { lex, type Token } from "./lexer.ts";
import { formatWithD2 } from "./lint.ts";
import { grammarSpans } from "./tm-scan.ts";

const SEEDS = [1, 2, 7, 11, 42, 99, 256, 1024, 0xd27, 0x5eed, 2026, 65535];

function readFiles(files: Record<string, string>): ReadFile {
  return (abs) => {
    const text = files[abs];
    return text === undefined ? { ok: false, reason: "missing" } : { ok: true, text };
  };
}

function runCompile(sample: Sample): CompileResult {
  return compile(sample.source, { filename: "/mem/root.d2t", readFile: readFiles(sample.files), banner: false });
}

function assertClean(result: CompileResult) {
  assert.equal(typeof result.ok, "boolean");
  assert.equal(typeof result.d2, "string");
  assert.ok(Array.isArray(result.diagnostics));
  for (const diag of result.diagnostics) {
    assert.ok(diag.severity === "error" || diag.severity === "warning");
    assert.equal(typeof diag.message, "string");
    assert.equal(typeof diag.line, "number");
    assert.equal(typeof diag.column, "number");
    assert.ok(diag.line >= 1);
    assert.ok(diag.column >= 1);
  }
  const failed = result.diagnostics.some((diag) => diag.severity === "error");
  assert.equal(result.ok, !failed);
}

function samplesFor(seed: number): Sample[] {
  const random = rng(seed);
  const out: Sample[] = [];
  for (let i = 0; i < 4; i++) out.push(structuredSample(random));
  for (let i = 0; i < 4; i++) out.push(randomSample(random));
  return out;
}

function explain(seed: number, sample: Sample, err: unknown): string {
  const message = err instanceof Error ? err.message : String(err);
  const minimal = shrink(sample.source, (candidate) => {
    try {
      assertClean(runCompile({ source: candidate, files: sample.files }));
      return false;
    } catch {
      return true;
    }
  });
  return `seed ${seed}\n${minimal}\n${message}`;
}

test("the seeded generator is stable", () => {
  const first = structuredSample(rng(42)).source;
  const second = structuredSample(rng(42)).source;
  assert.equal(first, second);
  assert.notEqual(first, structuredSample(rng(43)).source);
});

test("compile never throws on the fixed fuzz corpus", () => {
  for (const seed of SEEDS) {
    for (const sample of samplesFor(seed)) {
      try {
        assertClean(runCompile(sample));
      } catch (err) {
        assert.fail(explain(seed, sample, err));
      }
    }
  }
});

test("compile time scales roughly linearly per KB", () => {
  const line = "x: 1\n";
  const sourceOf = (bytes: number) => line.repeat(Math.ceil(bytes / line.length));
  const timeOnce = (src: string) => {
    const started = performance.now();
    const out = compile(src, { banner: false });
    const ms = performance.now() - started;
    assert.equal(out.ok, true, JSON.stringify(out.diagnostics.slice(0, 2)));
    return ms;
  };
  const best = (bytes: number) => {
    const src = sourceOf(bytes);
    timeOnce(src);
    let fastest = Infinity;
    for (let i = 0; i < 3; i++) fastest = Math.min(fastest, timeOnce(src));
    return fastest;
  };
  const small = best(16_000);
  const large = best(160_000);
  const ratio = large / small;
  // 10x input. Linear is about 10x. Quadratic is about 100x.
  assert.ok(ratio < 25, `160 KB took ${ratio.toFixed(1)}x the 16 KB compile (${Math.round(small)}ms vs ${Math.round(large)}ms)`);
});

test("format document is idempotent and preserves compiled output", { skip: !TEST_D2 && !REQUIRE_D2 }, () => {
  assert.ok(TEST_D2, "D2T_REQUIRE_D2=1 but no runnable d2 was found");
  const bin = TEST_D2 as string;
  const planted = "shape: d2th0end\n#> kept [[x]]\n# > see d2th1end\n[[box]]\n";
  const plantedFmt = formatWithD2(planted, bin);
  assert.equal(plantedFmt.ok, true, plantedFmt.ok ? "" : plantedFmt.error);
  if (plantedFmt.ok) {
    assert.equal(compile(plantedFmt.text, { banner: false }).d2, compile(planted, { banner: false }).d2);
  }
  const corpus: string[] = ["a: A\nb: B\na -> b\n", planted];
  for (const seed of SEEDS) {
    for (const sample of samplesFor(seed)) {
      if (sample.source.includes("...@") || sample.source.includes("@data.json")) continue;
      corpus.push(sample.source);
    }
  }
  let formatted = 0;
  for (const source of corpus) {
    const once = formatWithD2(source, bin);
    if (!once.ok) continue;
    const twice = formatWithD2(once.text, bin);
    assert.equal(twice.ok, true, twice.ok ? "" : twice.error);
    if (twice.ok) assert.equal(twice.text, once.text);
    const raw = compile(source, { banner: false });
    const after = compile(once.text, { banner: false });
    assert.equal(after.d2, raw.d2, source.slice(0, 200));
    formatted++;
  }
  assert.ok(formatted > 0);
});

const grammar = JSON.parse(readFileSync(join(import.meta.dirname, "..", "editors/vscode/syntaxes/d2t.tmLanguage.json"), "utf8"));

function scopeOf(token: Token): "comment" | "string" | "block-string" | null {
  if (token.kind === "comment" || token.kind === "blockComment") return "comment";
  if (token.kind === "string") return "string";
  if (token.kind === "blockString") return "block-string";
  return null;
}

function compareScopes(source: string) {
  const spans = grammarSpans(source, grammar);
  for (const token of lex(source)) {
    const scope = scopeOf(token);
    if (!scope) continue;
    const hit = spans.find((span) => span.scope === scope && span.start === token.start && span.end === token.end);
    const where = JSON.stringify(source.slice(token.start, Math.min(source.length, token.end)).slice(0, 80));
    assert.ok(hit, `${token.kind} at ${token.start} ${where}`);
  }
}

test("grammar comment, string, and block-string spans match the lexer", () => {
  const inputs = [
    "# tail\n",
    "#> live\n",
    "# > spaced\n",
    '"a\\nb"\n',
    '"a\\[[b"\n',
    '"unterminated\nnext\n',
    "'q'\n",
    '"""\nsecret [[box]]\n"""\n',
    '"""unterminated',
    "x: |md\nhi\n|\n",
    "foo |md\nhi\n|\n",
    "|calc 1|G\n",
    "|calc (a|, b)|\n",
    "\\[[box]]\n[[box]]\n",
  ];
  for (const seed of SEEDS) {
    for (const sample of samplesFor(seed)) inputs.push(sample.source);
  }
  for (const source of inputs) compareScopes(source);
});
