import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { compile } from "../../../src/compiler.ts";

const dir = join(import.meta.dirname, "..");
const read = (file: string) => JSON.parse(readFileSync(join(dir, file), "utf8"));
const grammar = read("syntaxes/d2t.tmLanguage.json");
const css = read("syntaxes/d2css.tmLanguage.json");
const manifest = read("package.json");
const example = readFileSync(join(dir, "examples/block-strings.d2t"), "utf8");

/**
 * TextMate runs these patterns in Oniguruma, where ^ is a line anchor and
 * \p{L} needs no flag. JavaScript needs both the m and u flags to do the same.
 */
const flags = "gmu";

interface Span {
  start: number;
  end: number;
  closed: boolean;
  fence: string;
  tag: string;
  header: string;
  closer: string;
  body: string;
  after: string;
}

const block = grammar.repository["block-string"];

function escapeRegExp(value: string): string {
  return value.replace(/[\\^$*+?.()|[\]{}]/g, "\\$&");
}

function matchAt(source: string, text: string, index: number): RegExpExecArray | null {
  const re = new RegExp(source, flags);
  re.lastIndex = index;
  const found = re.exec(text);
  if (!found || found.index !== index) return null;
  return found;
}

/** Left-to-right scan of the grammar's comment, quote, and block-string rules. */
function blockSpans(text: string): Span[] {
  const comment = grammar.repository.comment.match as string;
  const quoted = grammar.repository.string.match as string;
  const begin = block.begin as string;
  const endSrc = block.end as string;
  const spans: Span[] = [];
  let i = 0;
  while (i < text.length) {
    const note = matchAt(comment, text, i);
    if (note) {
      i = note.index + note[0].length;
      continue;
    }
    const quotedHit = matchAt(quoted, text, i);
    if (quotedHit) {
      i = quotedHit.index + quotedHit[0].length;
      continue;
    }
    const opened = matchAt(begin, text, i);
    if (!opened) {
      i++;
      continue;
    }
    const fence = opened[2] ?? "";
    const headerEnd = opened.index + opened[0].length;
    const endRe = new RegExp(endSrc.replace("\\2", () => escapeRegExp(fence)), flags);
    endRe.lastIndex = headerEnd;
    const closed = endRe.exec(text);
    const end = closed ? closed.index + closed[0].length : text.length;
    spans.push({
      start: opened.index,
      end,
      closed: Boolean(closed),
      fence,
      tag: opened[3] ?? "",
      header: opened[0],
      closer: closed ? closed[0] : "",
      body: text.slice(headerEnd, closed ? closed.index : text.length),
      after: text.slice(end, end + 40),
    });
    if (!closed) break;
    i = end;
  }
  return spans;
}

function spanWith(text: string, needle: string): Span {
  const at = text.indexOf(needle);
  assert.ok(at >= 0, needle);
  const span = blockSpans(text).find((item) => item.start <= at && at < item.end);
  assert.ok(span, `no block string covers ${JSON.stringify(needle)}`);
  return span as Span;
}

test("the block-string end is a backreference to the opening fence", () => {
  assert.equal(block.name, "string.quoted.block.d2t");
  assert.equal(block.end, "\\2\\|");
  assert.equal(block.beginCaptures["1"].name, "punctuation.definition.string.begin.d2t");
  assert.equal(block.beginCaptures["3"].name, "constant.other.language.d2t");
  assert.equal(block.endCaptures["0"].name, "punctuation.definition.string.end.d2t");
  assert.equal(block.patterns, undefined);
  assert.equal(block.applyEndPatternLast, undefined);
  assert.equal(JSON.stringify(grammar).includes("text.html.markdown"), false);
  const top = grammar.patterns.map((item: { include: string }) => item.include);
  assert.ok(top.indexOf("#comment") < top.indexOf("#block-string"));
  assert.ok(top.indexOf("#block-string") < top.indexOf("#string"));
  for (const name of ["stylesheet-block", "dollar-block", "quoted-selector"]) {
    const inner = grammar.repository[name].patterns.map((item: { include: string }) => item.include);
    assert.ok(inner.indexOf("#block-string") !== -1, name);
    assert.ok(inner.indexOf("#block-string") < inner.indexOf("#string"), name);
  }
});

test("the reported ||md block ends before {shape: rectangle} and the following lines", () => {
  const text = `e: {
  shape: circle
}
f: ||md
  I AM **F**
|| {shape: rectangle}

a -> b
b -> c
b <- d
e <-> f
`;
  const spans = blockSpans(text);
  assert.equal(spans.length, 1);
  const span = spans[0]!;
  assert.equal(span.closed, true);
  assert.equal(span.fence, "|");
  assert.equal(span.tag, "md");
  assert.equal(span.closer, "||");
  assert.equal(span.body.includes("I AM **F**"), true);
  assert.equal(span.after.startsWith(" {shape: rectangle}"), true);
  assert.equal(span.after.includes("a -> b"), true);
  assert.equal(text.slice(span.end).includes("e <-> f"), true);
  assert.equal(text.slice(span.end).includes("string"), false);

  const key = grammar.repository.key.match as string;
  const keyHit = new RegExp(key, flags).exec(span.after);
  assert.ok(keyHit, span.after);
  assert.equal(keyHit?.[2], "shape");
});

test("examples/block-strings.d2t covers every fence, tag, and trailing token", () => {
  const spans = blockSpans(example);
  assert.ok(spans.every((span) => span.closed));
  const described = spans.map((span) => `${JSON.stringify(span.fence)}:${span.tag || "-"}`);
  for (const form of [
    `"|":md`,
    `"":md`,
    `"":-`,
    `"|":-`,
    `"||":-`,
    `"|||":go`,
    "\"`\":md",
    "\"``\":ts",
    "\"```\":latex",
    `"":go`,
    `"":ts`,
    `"":latex`,
    `"":tex`,
  ]) {
    assert.ok(described.includes(form), `${form} missing from ${described.join(" ")}`);
  }

  const reported = spanWith(example, "I AM **F**");
  assert.equal(reported.closer, "||");
  assert.equal(reported.after.startsWith(" {shape: rectangle}"), true);

  const table = spanWith(example, "| a | b |");
  assert.equal(table.fence, "|");
  assert.equal(table.closer, "||");
  assert.equal(table.body.includes("|---|---|"), true);
  assert.equal(table.body.includes("||"), false);

  const triple = spanWith(example, "a | pipe | and || two ||");
  assert.equal(triple.fence, "||");
  assert.equal(triple.closer, "|||");

  const quad = spanWith(example, 'fmt.Println("|||")');
  assert.equal(quad.fence, "|||");
  assert.equal(quad.tag, "go");
  assert.equal(quad.closer, "||||");

  const ticks = spanWith(example, "a | pipe and a ` tick");
  assert.equal(ticks.fence, "`");
  assert.equal(ticks.closer, "`|");

  const ticks2 = spanWith(example, "const x = `|");
  assert.equal(ticks2.fence, "``");
  assert.equal(ticks2.tag, "ts");
  assert.equal(ticks2.closer, "``|");
  assert.equal(ticks2.body.includes("`|"), true);

  const ticks3 = spanWith(example, "`| and ``| stay");
  assert.equal(ticks3.fence, "```");
  assert.equal(ticks3.closer, "```|");

  const edge = spanWith(example, "**e** and **f**");
  assert.equal(edge.tag, "md");
  assert.equal(edge.fence, "");
  assert.equal(edge.closer, "|");
  assert.equal(edge.body.includes("# both ways"), true);

  const label = spanWith(example, "**label**");
  assert.equal(label.tag, "md");
  assert.equal(label.closer, "|");
  assert.equal(label.body.includes("# inside a map"), true);

  const tooltip = spanWith(example, "||md one line");
  assert.equal(tooltip.tag, "md");
  assert.equal(tooltip.fence, "|");
  assert.equal(tooltip.closer, "||");

  const tagged = spanWith(example, "**bold**");
  assert.equal(tagged.tag, "md");
  assert.equal(tagged.closer, "|");
  assert.equal(tagged.after.startsWith(" {shape: document}"), true);

  const done = spanWith(example, " done ");
  assert.equal(done.closer, "|");
  assert.equal(done.after.startsWith("; link:"), true);
  const key = grammar.repository.key.match as string;
  const comment = grammar.repository.comment.match as string;
  const keyHit = new RegExp(key, flags).exec(done.after);
  assert.equal(keyHit?.[2], "link");
  const commentAt = done.after.indexOf("#");
  const commentHit = matchAt(comment, done.after, commentAt);
  assert.equal(commentHit?.[0], "# tail");

  assert.equal(blockSpans(example).some((span) => span.body.includes("in a comment")), false);
  const out = compile(example, { banner: false, filename: "block-strings.d2t" });
  assert.equal(out.ok, true, JSON.stringify(out.diagnostics));
  assert.match(out.d2, /\|\| \{/);
  assert.match(out.d2, /shape: rectangle/);
});

test("a pipe in a comment, a quote, or an unquoted label does not open a block string", () => {
  const text = `# a | in a comment
a: use | pipe
b: hello, | world
c: see [ | note
d: "keep | this"
e: 'keep | this'
`;
  assert.deepEqual(blockSpans(text), []);
});

test("single-line closers leave ; { # and a following key outside the string", () => {
  const text = "s: | done |; t: Next # tail\n";
  const span = blockSpans(text)[0];
  assert.ok(span);
  assert.equal(span?.closed, true);
  assert.equal(span?.body, " done ");
  assert.equal(span?.after.startsWith("; t: Next # tail"), true);
  const key = grammar.repository.key.match as string;
  const keyHit = new RegExp(key, flags).exec(span?.after ?? "");
  assert.equal(keyHit?.[2], "t");
});

test("D2 fences other than pipes and backticks close on the mirrored delimiter", () => {
  const text = `q: |'
  bs
'|
star: |*
  s
*|
hash: |#
  h
#|
plus: |+md
  z
+|
amp: &|md
  filtered
|
brace: {|md
  z
|}
uni: |café
  é
|
glued: |md| hello |
open: |md
  no closer
`;
  const spans = blockSpans(text);
  const fence = (value: string) => spans.find((span) => span.fence === value);
  assert.equal(fence("'")?.closer, "'|");
  assert.equal(fence("*")?.closer, "*|");
  assert.equal(fence("#")?.closer, "#|");
  assert.equal(fence("+")?.tag, "md");
  assert.equal(fence("+")?.closer, "+|");
  const filtered = spans.find((span) => span.body.includes("filtered"));
  assert.equal(filtered?.tag, "md");
  assert.equal(filtered?.fence, "");
  assert.equal(filtered?.closer, "|");
  const braced = spans.find((span) => span.after.startsWith("}"));
  assert.equal(braced?.tag, "md");
  assert.equal(braced?.closer, "|");
  assert.equal(spans.find((span) => span.tag === "café")?.closer, "|");
  const glued = spans.find((span) => span.tag === "md|");
  assert.equal(glued?.body, " hello ");
  assert.equal(glued?.closer, "|");
  const open = spans.find((span) => span.body.includes("no closer"));
  assert.equal(open?.closed, false);
  assert.equal(open?.end, text.length);
});

test("a CRLF block string still ends on the matching fence", () => {
  const text = "f:\r\n||md\r\n  hi\r\n|| {shape: rectangle}\r\n";
  const span = blockSpans(text)[0];
  assert.equal(span?.closed, true);
  assert.equal(span?.closer, "||");
  assert.equal(span?.after.startsWith(" {shape: rectangle}"), true);
});

test("a shorter pipe run does not match the end pattern of a longer fence", () => {
  const endSrc = block.end as string;
  const pipes = "| a | b |\n|---|\n||\n|||";
  const two = new RegExp(endSrc.replace("\\2", () => escapeRegExp("|")), flags);
  two.lastIndex = 0;
  const first = two.exec(pipes);
  assert.equal(first?.[0], "||");
  assert.equal(pipes.slice(0, first?.index).includes("| a |"), true);
  const three = new RegExp(endSrc.replace("\\2", () => escapeRegExp("||")), flags);
  three.lastIndex = 0;
  assert.equal(three.exec(pipes)?.[0], "|||");
});

test(".d2css has no block-string rule, and this extension does not grammar-inject .d2", () => {
  assert.equal(css.repository["block-string"], undefined);
  assert.equal(JSON.stringify(css).includes("string.quoted.block"), false);
  const value = css.repository["unquoted-value"].match as string;
  const hit = new RegExp(value, flags).exec("a|b|c");
  assert.equal(hit?.[0], "a|b|c");
  const languages = manifest.contributes.grammars.map((item: { language: string }) => item.language);
  assert.deepEqual(languages, ["d2t", "d2css"]);
  assert.equal(manifest.contributes.grammars.some((item: { injectTo?: unknown }) => item.injectTo), false);
});
