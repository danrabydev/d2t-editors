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

interface GrammarSpan {
  start: number;
  end: number;
  scope: "comment" | "string" | "block-string";
}

const grammar = JSON.parse(readFileSync(join(import.meta.dirname, "..", "editors/vscode/syntaxes/d2t.tmLanguage.json"), "utf8")) as {
  repository: {
    comment: { match: string };
    string: { match: string };
    "block-string": { begin: string; end: string };
  };
};

function escapeRegExp(value: string): string {
  return value.replace(/[\\^$*+?.()|[\]{}]/g, "\\$&");
}

function matchAt(source: string, text: string, index: number): RegExpExecArray | null {
  const re = new RegExp(source, "gmu");
  re.lastIndex = index;
  const found = re.exec(text);
  if (!found || found.index !== index) return null;
  return found;
}

/** Top-level comment and string spans from the TextMate grammar. Block-string bodies stay strings. */
function grammarSpans(text: string): GrammarSpan[] {
  const comment = grammar.repository.comment.match;
  const quoted = grammar.repository.string.match;
  const begin = grammar.repository["block-string"].begin;
  const endSrc = grammar.repository["block-string"].end;
  const spans: GrammarSpan[] = [];
  let i = 0;
  while (i < text.length) {
    const note = matchAt(comment, text, i);
    if (note) {
      spans.push({ start: i, end: i + note[0].length, scope: "comment" });
      i += note[0].length;
      continue;
    }
    const quotedHit = matchAt(quoted, text, i);
    if (quotedHit) {
      spans.push({ start: i, end: i + quotedHit[0].length, scope: "string" });
      i += quotedHit[0].length;
      continue;
    }
    const opened = matchAt(begin, text, i);
    if (opened) {
      const fence = opened[2] ?? "";
      const headerEnd = i + opened[0].length;
      const endRe = new RegExp(endSrc.replace("\\2", () => escapeRegExp(fence)), "gmu");
      endRe.lastIndex = headerEnd;
      const closed = endRe.exec(text);
      const end = closed && closed.index >= headerEnd ? closed.index + closed[0].length : text.length;
      spans.push({ start: i, end, scope: "block-string" });
      i = Math.max(end, i + 1);
      continue;
    }
    i++;
  }
  return spans;
}

function covered(spans: GrammarSpan[], token: Token, scope: GrammarSpan["scope"]): boolean {
  return spans.some((span) => span.scope === scope && span.start <= token.start && span.end >= token.end);
}

function hostSpan(spans: GrammarSpan[], index: number): GrammarSpan | undefined {
  return spans.find((span) => span.start <= index && index < span.end);
}

function closedString(source: string, token: Token): boolean {
  return token.end - token.start >= 2 && source[token.end - 1] === source[token.start];
}

/** The token starts inside a `"""` run, which the grammar splits into strings. */
function overlapsTriple(source: string, index: number): boolean {
  for (let i = Math.max(0, index - 2); i <= index; i++) {
    if (source.startsWith('"""', i) && index < i + 3) return true;
  }
  return false;
}

/**
 * A disagreement the grammar still has. The fixtures below assert each shape,
 * so the test fails when that disagreement disappears or its span changes.
 * TODO(step 8): delete the triple-quote case when `"""` is a comment scope.
 */
function stringGap(source: string, span: GrammarSpan): "triple-quote" | "unclosed-string" | null {
  const body = source.slice(span.start, span.end);
  if (body.includes('"""') || overlapsTriple(source, span.start)) return "triple-quote";
  if (body.includes("\n")) return "unclosed-string";
  return null;
}

function knownGap(source: string, token: Token, spans: GrammarSpan[]): "triple-quote" | "unclosed-string" | "block-fence" | null {
  if (token.kind === "blockComment") return covered(spans, token, "comment") ? null : "triple-quote";
  const host = hostSpan(spans, token.start);
  if (token.kind === "string" && !covered(spans, token, "string")) {
    if (!closedString(source, token)) return "unclosed-string";
    if (overlapsTriple(source, token.start)) return "triple-quote";
    if (host?.scope === "string") return stringGap(source, host);
    return null;
  }
  if (token.kind === "blockString" && !covered(spans, token, "block-string")) {
    if (host?.scope === "string") {
      const gap = stringGap(source, host);
      if (gap) return gap;
    }
    const began = matchAt(grammar.repository["block-string"].begin, source, token.start);
    if (!began) return "block-fence";
    const fence = spans.find((span) => span.scope === "block-string" && span.start === token.start);
    if (fence && fence.end < token.end) return "block-fence";
    return null;
  }
  if (token.kind === "comment" && !covered(spans, token, "comment")) {
    if (!host) return null;
    if (host.scope === "block-string") return "block-fence";
    if (host.scope === "string") return stringGap(source, host);
  }
  return null;
}

function compareScopes(source: string) {
  const spans = grammarSpans(source);
  for (const token of lex(source)) {
    if (token.kind !== "comment" && token.kind !== "string" && token.kind !== "blockString" && token.kind !== "blockComment") continue;
    if (knownGap(source, token, spans)) continue;
    const scope = token.kind === "comment" || token.kind === "blockComment" ? "comment" : token.kind === "string" ? "string" : "block-string";
    const where = JSON.stringify(source.slice(token.start, Math.min(source.length, token.end)).slice(0, 80));
    assert.equal(covered(spans, token, scope), true, `${token.kind} at ${token.start} ${where}`);
  }
}

test("known grammar gaps keep the shape step 8 can flip", () => {
  // TODO(step 8): """ is one lexer block comment. The grammar has no comment
  // span there; it splits the quotes into strings. This fails when that
  // comment scope appears, or when the string split changes.
  const triple = '"""\nsecret\n"""\n';
  const block = lex(triple).find((token) => token.kind === "blockComment");
  assert.ok(block);
  assert.equal(triple.slice(block.start, block.end), '"""\nsecret\n"""');
  const tripleSpans = grammarSpans(triple);
  assert.equal(tripleSpans.some((span) => span.scope === "comment"), false);
  assert.deepEqual(
    tripleSpans.map((span) => span.scope),
    ["string", "string", "string"],
  );

  // The grammar string rule requires a closing quote. The lexer stops at the newline.
  const open = '"unterminated\nnext\n';
  const openTok = lex(open).find((token) => token.kind === "string");
  assert.ok(openTok);
  assert.equal(open.slice(openTok.start, openTok.end), '"unterminated');
  assert.equal(grammarSpans(open).some((span) => span.scope === "string"), false);

  // The grammar closes on the next `|`. The lexer keeps going when that `|` is not a block terminator.
  const calc = "|calc 1|G\n";
  const calcTok = lex(calc).find((token) => token.kind === "blockString");
  assert.ok(calcTok);
  assert.equal(calc.slice(calcTok.start, calcTok.end), "|calc 1|G");
  const calcSpan = grammarSpans(calc).find((span) => span.scope === "block-string");
  assert.ok(calcSpan);
  assert.equal(calc.slice(calcSpan.start, calcSpan.end), "|calc 1|");

  // A fence that does not follow `:` `{` `;` `&` or a line start is a lexer block string only.
  const mid = "foo |md\nhi\n|\n";
  const midTok = lex(mid).find((token) => token.kind === "blockString");
  assert.ok(midTok);
  assert.equal(mid.slice(midTok.start, midTok.end), "|md\nhi\n|");
  assert.equal(covered(grammarSpans(mid), midTok, "block-string"), false);

  // Not a gap: a backslash inside a closed string matches in both.
  const escaped = '"a\\[[b"\n';
  const esc = lex(escaped).find((token) => token.kind === "string");
  assert.ok(esc);
  assert.equal(covered(grammarSpans(escaped), esc, "string"), true);
});

test("grammar comment and string scopes agree with the lexer, except known gaps", () => {
  const inputs = ['# tail\n', '"a\\nb"\n', "'q'\n", "x: |md\nhi\n|\n"];
  for (const seed of SEEDS) {
    for (const sample of samplesFor(seed)) inputs.push(sample.source);
  }
  for (const source of inputs) compareScopes(source);
});
