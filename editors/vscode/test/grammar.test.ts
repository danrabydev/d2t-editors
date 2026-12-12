import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { compile } from "../../../src/compiler.ts";
import { lex, type Token } from "../../../src/lexer.ts";
import { grammarSpans } from "../../../src/tm-scan.ts";

const dir = join(import.meta.dirname, "..");
const read = (file: string) => JSON.parse(readFileSync(join(dir, file), "utf8"));
const grammar = read("syntaxes/d2t.tmLanguage.json");
const css = read("syntaxes/d2css.tmLanguage.json");
const manifest = read("package.json");
const example = readFileSync(join(dir, "examples/block-strings.d2t"), "utf8");

function scopeOf(token: Token): "comment" | "string" | "block-string" | null {
  if (token.kind === "comment" || token.kind === "blockComment") return "comment";
  if (token.kind === "string") return "string";
  if (token.kind === "blockString") return "block-string";
  return null;
}

function assertAgrees(text: string) {
  const spans = grammarSpans(text, grammar);
  for (const token of lex(text)) {
    const scope = scopeOf(token);
    if (!scope) continue;
    const hit = spans.find((span) => span.scope === scope && span.start === token.start && span.end === token.end);
    const where = JSON.stringify(text.slice(token.start, Math.min(text.length, token.end)).slice(0, 80));
    assert.ok(hit, `${token.kind} at ${token.start} ${where}`);
  }
}

test("the grammar scopes block comments, live comments, and lexer strings", () => {
  const block = grammar.repository["block-comment"];
  assert.equal(block.name, "comment.block.d2t");
  assert.equal(block.begin, '"""');
  assert.equal(block.end, '"""');
  assert.deepEqual(block.patterns, [{ include: "#for-pair" }, { include: "#template-call" }]);
  assert.equal(grammar.repository.comment.patterns[0].name, "comment.line.live.number-sign.d2t");
  assert.match(grammar.repository["template-call"].match, /^\(\?<!\\/);
  const opening = grammar.repository["block-string"].patterns[0];
  assert.equal(opening.captures["1"].name, "punctuation.definition.string.begin.d2t");
  assert.equal(opening.captures["4"].name, "constant.other.language.d2t");
  const top = grammar.patterns.map((item: { include: string }) => item.include);
  assert.ok(top.indexOf("#block-comment") < top.indexOf("#string"));
  assert.ok(top.indexOf("#comment") < top.indexOf("#block-string"));
  for (const name of ["stylesheet-block", "dollar-block", "quoted-selector"]) {
    const inner = grammar.repository[name].patterns.map((item: { include: string }) => item.include);
    assert.ok(inner.includes("#block-comment"), name);
    assert.ok(inner.indexOf("#block-string") < inner.indexOf("#string"), name);
  }
});

test("comment, string, and block-string spans match the lexer", () => {
  const texts = [
    example,
    "# tail\n#> live [[x]]\n# > spaced\n",
    '"unterminated\nnext\n"a\\[[b"\n"a\\\n b"\n',
    '"""\nsecret [[box]]\n"""\n"""open',
    "foo |md\nhi\n|\n|calc 1|G\n|calc (a|, b)|\n|calc round(min(max(1, 2), 3), 4)|\n",
    "s: | done |; t: Next # tail\n",
    "f:\r\n||md\r\n  hi\r\n|| {shape: rectangle}\r\n",
    "q: |'\n  bs\n'|\n",
    "x: |md\n  no closer\n",
    "a: use | pipe\nb: hello\n",
    "# a | in a comment\nd: \"keep | this\"\ne: 'keep | this'\n",
    "\\[[box]]\n[[box]]\n",
    `e: {
  shape: circle
}
f: ||md
  I AM **F**
|| {shape: rectangle}
`,
  ];
  for (const text of texts) assertAgrees(text);
  const out = compile(example, { banner: false, filename: "block-strings.d2t" });
  assert.equal(out.ok, true, JSON.stringify(out.diagnostics));
});

test("a pairwise for header scopes -> apart from a connection arrow", () => {
  const rule = grammar.repository["for-pair"];
  assert.equal(rule.captures["3"].name, "keyword.operator.pairwise.d2t");
  assert.equal(rule.captures["1"].name, "keyword.control.for.d2t");
  assert.equal(rule.captures["2"].name, "variable.parameter.d2t");
  assert.equal(rule.captures["4"].name, "variable.parameter.d2t");
  const re = new RegExp(rule.match, "gmu");
  const text = "a -> b\n[[for from -> to in nodes]]\n[[for a->b in [x; y]]]\n[[for from -> to in t.members]]\n";
  const hits: string[] = [];
  for (let found = re.exec(text); found; found = re.exec(text)) {
    hits.push(found[0]);
    assert.equal(found[3], "->");
  }
  assert.deepEqual(hits, ["[[for from -> to in nodes]]", "[[for a->b in [x; y]]]", "[[for from -> to in t.members]]"]);
  const top = grammar.patterns.map((item: { include: string }) => item.include);
  assert.ok(top.indexOf("#for-pair") < top.indexOf("#arrow"));
  assert.ok(top.indexOf("#for-pair") < top.indexOf("#template-call"));
  assertAgrees(text);
});

test("an escaped bracket is not a template call", () => {
  const text = "\\[[box]]\n[[box]]\n";
  const re = new RegExp(grammar.repository["template-call"].match, "gmu");
  const hits: number[] = [];
  for (let found = re.exec(text); found; found = re.exec(text)) hits.push(found.index);
  assert.deepEqual(hits, [text.lastIndexOf("[[")]);
});

test(".d2css has no block-string rule, and this extension does not grammar-inject .d2", () => {
  assert.equal(css.repository["block-string"], undefined);
  assert.equal(JSON.stringify(css).includes("string.quoted.block"), false);
  const value = css.repository["unquoted-value"].match as string;
  const hit = new RegExp(value, "gmu").exec("a|b|c");
  assert.equal(hit?.[0], "a|b|c");
  const languages = manifest.contributes.grammars.map((item: { language: string }) => item.language);
  assert.deepEqual(languages, ["d2t", "d2css"]);
  assert.equal(manifest.contributes.grammars.some((item: { injectTo?: unknown }) => item.injectTo), false);
});
