import assert from "node:assert/strict";
import { test } from "node:test";
import { compile } from "./compiler.ts";
import type { ReadFile } from "./imports.ts";
import { LineIndex, lex, locateOffset } from "./lexer.ts";
import { maskTemplateCalls, unmaskTemplateCalls } from "./templates.ts";

const readFile: ReadFile = (file) => (file.endsWith("secret.d2t") ? { ok: true, text: "secret: S\n" } : { ok: false, reason: "missing" });

function kinds(source: string) {
  return lex(source).map((tok) => `${tok.kind}${tok.tag ? ":" + tok.tag : ""}${tok.hole ? ":" + tok.hole : ""}:${JSON.stringify(source.slice(tok.start, tok.end))}`);
}

test("the line index matches a walk, including a trailing newline", () => {
  const src = "a\nbb\n";
  const index = new LineIndex(src);
  const walk = (offset: number) => {
    let line = 1;
    let column = 1;
    for (let i = 0; i < offset; i++) {
      if (src[i] === "\n") {
        line++;
        column = 1;
      } else column++;
    }
    return { line, column };
  };
  for (let i = 0; i <= src.length; i++) {
    assert.deepEqual(index.locate(i), walk(i), String(i));
    assert.deepEqual(locateOffset(src, i), walk(i));
  }
});

test("the lexer splits comments, quotes, block strings, and holes", () => {
  const src = 'x: 1 # tail\n"""\nsecret\n"""\ny: "a\\"b"\nz: |md\nkeep\n|\nw: |calc 1 + 2|\n[[if s.c == "#c4552a"]]\n[[end]]\n[[box]]\n';
  const got = kinds(src);
  assert.ok(got.some((item) => item.startsWith("comment:") && item.includes("# tail")));
  assert.ok(got.some((item) => item.startsWith("blockComment:") && item.includes("secret")));
  assert.ok(got.some((item) => item.startsWith("string:") && item.includes('\\"')));
  assert.ok(got.some((item) => item.startsWith("blockString:md:")));
  assert.ok(got.some((item) => item.startsWith("blockString:calc:")));
  assert.ok(got.some((item) => item.includes("hole:control") && item.includes("#c4552a")));
  assert.ok(got.some((item) => item.includes("hole:call") && item.includes("[[box]]")));
});

test("a quoted block string is one span", () => {
  const src = "x: |'\n\tbs\n'|\n";
  const block = lex(src).find((tok) => tok.kind === "blockString");
  assert.equal(block && src.slice(block.start, block.end), "|'\n\tbs\n'|");
});

test("an import inside |md or a block comment is left for d2", () => {
  const md = compile("x: |md\n...@secret.d2t\n|\n", { filename: "/proj/a.d2t", readFile, banner: false });
  assert.equal(md.ok, true, JSON.stringify(md.diagnostics));
  assert.match(md.d2, /\.\.\.@secret\.d2t/);
  assert.equal(md.d2.includes("secret:"), false);

  const quoted = compile("x: |'\n...@secret.d2t\n'|\n", { filename: "/proj/a.d2t", readFile, banner: false });
  assert.match(quoted.d2, /\.\.\.@secret\.d2t/);
  assert.equal(quoted.d2.includes("secret:"), false);

  const comment = compile('"""\n...@secret.d2t\n"""\nx: X\n', { filename: "/proj/a.d2t", readFile, banner: false });
  assert.equal(comment.ok, true, JSON.stringify(comment.diagnostics));
  assert.match(comment.d2, /\.\.\.@secret\.d2t/);
  assert.equal(comment.d2.includes("secret:"), false);

  const live = compile("...@secret.d2t\nx: X\n", { filename: "/proj/a.d2t", readFile, banner: false });
  assert.equal(live.ok, true, JSON.stringify(live.diagnostics));
  assert.match(live.d2, /secret: S/);
  assert.equal(live.d2.includes("...@secret.d2t"), false);
});

test("format masking round-trips a control header that contains a hash", () => {
  const src = '[[if s.c == "#c4552a"]]\nyes\n[[else]]\nno\n[[end]]\n';
  const masked = maskTemplateCalls(src);
  assert.equal(masked.text.includes("#"), false);
  assert.equal(masked.text.includes("[["), false);
  assert.equal(unmaskTemplateCalls(masked.text, masked.slots, masked.sentinel), src);

  const call = '[[call,"#c4552a"]]\n';
  const hidden = maskTemplateCalls(call);
  assert.equal(hidden.text.includes("#"), false);
  assert.equal(unmaskTemplateCalls(hidden.text, hidden.slots, hidden.sentinel), call);

  const note = maskTemplateCalls("x: 1 # keep\n");
  assert.match(note.text, /# keep/);
  assert.equal(unmaskTemplateCalls(note.text, note.slots, note.sentinel), "x: 1 # keep\n");
});

test("format placeholders do not rewrite each other or text that looks like one", () => {
  const nested = "# > see d2th1end\n[[box]]\n";
  const nestedMask = maskTemplateCalls(nested);
  assert.equal(unmaskTemplateCalls(nestedMask.text, nestedMask.slots, nestedMask.sentinel), nested);
  const sentinel = "d2tZm";
  assert.equal(
    unmaskTemplateCalls(`${sentinel}0e ${sentinel}1e`, [`see ${sentinel}1e`, "[[box]]"], sentinel),
    `see ${sentinel}1e [[box]]`,
  );
  const glued = "[[box]]1\n";
  const gluedMask = maskTemplateCalls(glued);
  assert.equal(unmaskTemplateCalls(gluedMask.text, gluedMask.slots, gluedMask.sentinel), glued);

  const planted = "shape: d2th0end\n#> kept [[x]]\n";
  const plantedMask = maskTemplateCalls(planted);
  assert.match(plantedMask.text, /shape: d2th0end/);
  assert.equal(unmaskTemplateCalls(plantedMask.text, plantedMask.slots, plantedMask.sentinel), planted);
});

test("plain lines scale from 100 KB to 1 MB", () => {
  const line = "x: 1\n";
  const sourceOf = (bytes: number) => line.repeat(Math.ceil(bytes / line.length));
  const timeOnce = (src: string) => {
    const started = performance.now();
    const out = compile(src, { banner: false });
    const ms = performance.now() - started;
    assert.equal(out.ok, true, JSON.stringify(out.diagnostics.slice(0, 2)));
    return ms;
  };
  // Drop the first run. The best of the rest avoids a cold start without hiding a trend.
  const best = (src: string) => {
    timeOnce(src);
    let fastest = Infinity;
    for (let i = 0; i < 3; i++) fastest = Math.min(fastest, timeOnce(src));
    return fastest;
  };
  const small = best(sourceOf(100_000));
  const large = best(sourceOf(1_000_000));
  assert.ok(large < 10_000, `1 MB parse took ${Math.round(large)}ms`);
  const ratio = large / small;
  // 10x input. Linear is about 10x. Quadratic is about 100x. 25x still fails O(n^2).
  assert.ok(
    ratio < 25,
    `1 MB took ${ratio.toFixed(1)}x the 100 KB parse (${Math.round(small)}ms vs ${Math.round(large)}ms)`,
  );
});
