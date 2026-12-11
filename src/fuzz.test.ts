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

/**
 * TODO(step 8): `"""` is a block comment in the lexer and not in the TextMate
 * grammar (`#.*$` only). Keep this true until the grammar scopes `"""`, then
 * flip it so those spans must agree instead of being recorded as a gap.
 */
const TRIPLE_QUOTE_IS_NOT_A_GRAMMAR_COMMENT = true;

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

/**
 * TODO: the grammar string rule requires a closing quote. The lexer also
 * emits a string that stops at a newline. Flip this off if the grammar
 * starts matching those spans.
 */
const UNCLOSED_STRING_IS_NOT_A_GRAMMAR_STRING = true;

/**
 * TODO: the grammar string pattern only treats `\.` as an escape. The lexer
 * skips the character after any backslash, so a string like `"a\[[b"` is one
 * lexer string and not one grammar string.
 */
const STRING_ESCAPES_DIFFER = true;

/**
 * TODO: a block string in the grammar starts only after `:` `{` `;` `&` or
 * at the beginning of a line, and its end pattern closes on `fence|` even
 * when the next character is not a block terminator. The lexer is stricter
 * about the closer and looser about where a fence may start.
 */
const BLOCK_FENCE_RULES_DIFFER = true;

function compareScopes(source: string, strict: boolean) {
  let tripleGaps = 0;
  {
    const spans = grammarSpans(source);
    const tokens = lex(source);
    const inTriple = (index: number) => tokens.some((token) => token.kind === "blockComment" && index >= token.start && index < token.end);
    for (const token of tokens) {
      const where = JSON.stringify(source.slice(token.start, Math.min(source.length, token.end)).slice(0, 80));
      if (token.kind === "blockComment") {
        const asComment = covered(spans, token, "comment");
        if (TRIPLE_QUOTE_IS_NOT_A_GRAMMAR_COMMENT) {
          assert.equal(asComment, false, `TODO(step 8): """ at ${token.start} should become a grammar comment. Flip TRIPLE_QUOTE_IS_NOT_A_GRAMMAR_COMMENT.\n${where}`);
          tripleGaps++;
        } else {
          assert.equal(asComment, true, where);
        }
        continue;
      }
      if (token.kind === "comment") {
        if (covered(spans, token, "comment")) continue;
        const host = hostSpan(spans, token.start);
        const fromTriple = Boolean(host && inTriple(host.start));
        if (fromTriple && TRIPLE_QUOTE_IS_NOT_A_GRAMMAR_COMMENT) {
          assert.equal(covered(spans, token, "comment"), false, `TODO(step 8): comment at ${token.start} sits in a span opened by """`);
          continue;
        }
        if (host?.scope === "string" && UNCLOSED_STRING_IS_NOT_A_GRAMMAR_STRING) {
          assert.equal(covered(spans, token, "comment"), false, `TODO: comment at ${token.start} is inside a grammar string that crossed a newline`);
          continue;
        }
        if (host?.scope === "block-string" && BLOCK_FENCE_RULES_DIFFER) {
          assert.equal(covered(spans, token, "comment"), false, `TODO: comment at ${token.start} is inside a grammar block string the lexer already closed`);
          continue;
        }
        assert.equal(covered(spans, token, "comment"), true, `comment at ${token.start} ${where}`);
      } else if (token.kind === "string") {
        if (covered(spans, token, "string")) continue;
        const closed = token.end - token.start >= 2 && source[token.end - 1] === source[token.start];
        const escaped = source.slice(token.start, token.end).includes("\\");
        if (!strict) {
          assert.equal(covered(spans, token, "string"), false, `TODO: string at ${token.start} is a quote-pairing gap (unclosed, escaped, or split by """)`);
          continue;
        }
        if (!closed && UNCLOSED_STRING_IS_NOT_A_GRAMMAR_STRING) {
          assert.equal(covered(spans, token, "string"), false, `TODO: unclosed string at ${token.start} should stay unmatched until the grammar accepts it`);
          continue;
        }
        if (!strict && escaped && STRING_ESCAPES_DIFFER) {
          assert.equal(covered(spans, token, "string"), false, `TODO: escaped string at ${token.start} should stay unmatched until the grammar escape matches the lexer`);
          continue;
        }
        assert.equal(covered(spans, token, "string"), true, `string at ${token.start} ${where}`);
      } else if (token.kind === "blockString") {
        if (covered(spans, token, "block-string")) continue;
        if (!strict && BLOCK_FENCE_RULES_DIFFER) {
          assert.equal(covered(spans, token, "block-string"), false, `TODO: block string at ${token.start} differs because the fence rules differ`);
          continue;
        }
        assert.equal(covered(spans, token, "block-string"), true, `block string at ${token.start} ${where}`);
      }
    }
  }
  return tripleGaps;
}

test("grammar comment and string scopes agree with the lexer, except known gaps", () => {
  const fixtures = ['# tail\n', '"a\\nb"\n', "'q'\n", "x: |md\nhi\n|\n", '"""\nsecret\n"""\n'];
  let tripleGaps = 0;
  for (const source of fixtures) tripleGaps += compareScopes(source, true);
  for (const seed of SEEDS) {
    const random = rng(seed);
    for (let i = 0; i < 4; i++) tripleGaps += compareScopes(structuredSample(random).source, true);
    for (let i = 0; i < 4; i++) tripleGaps += compareScopes(randomSample(random).source, false);
  }
  assert.ok(tripleGaps > 0, "the triple-quote gap was not exercised");
});
