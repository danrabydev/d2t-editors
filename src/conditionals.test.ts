import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { compile } from "./compiler.ts";
import { REQUIRE_D2, TEST_D2 } from "./d2-bin.test-util.ts";

function compiled(src: string) {
  return compile(src.endsWith("\n") ? src : `${src}\n`, { banner: false });
}

function d2(src: string): string {
  const out = compiled(src);
  assert.equal(out.ok, true, JSON.stringify(out.diagnostics));
  return out.d2;
}

test("a condition keeps one branch at the top level and inside a shape", () => {
  const out = d2(`vars: {
  show: true
}
[[if show]]
shown
[[else]]
hidden
[[end]]
box: {
  vars: { show: false }
  [[if show]]
  on
  [[else]]
  off
  [[end]]
}
[[if 0]]
zero
[[elsif false]]
no
[[elsif 1]]
yes
[[else]]
fallback
[[end]]
`);
  assert.match(out, /\nshown\n/);
  assert.match(out, /off/);
  assert.equal(out.includes("hidden"), false);
  assert.equal(out.includes("on\n"), false);
  assert.match(out, /^yes$/m);
  assert.equal(out.includes("zero"), false);
  assert.equal(out.includes("fallback"), false);
  assert.equal(out.includes("[["), false);
});

test("truthiness follows JavaScript, including a quoted var and a missing name", () => {
  const out = d2(`vars: {
  z: 0
  e: ""
  f: false
  t: true
  s: "0"
  q: "1"
  u: 1
}
[[if z]]Z[[else]]notz[[end]]
[[if e]]E[[else]]note[[end]]
[[if f]]F[[else]]notf[[end]]
[[if t]]T[[end]]
[[if s]]S[[end]]
[[if missing]]M[[else]]notm[[end]]
[[if q == 1]]qloose[[end]]
[[if q === 1]]qstrict[[else]]qnot[[end]]
[[if u == "1"]]uloose[[end]]
[[if "" == 0]]emptyloose[[end]]
[[if red]]colored[[else]]plain[[end]]
`);
  assert.match(out, /notz/);
  assert.match(out, /note/);
  assert.match(out, /notf/);
  assert.match(out, /T/);
  assert.match(out, /S/);
  assert.match(out, /notm/);
  assert.match(out, /qloose/);
  assert.match(out, /qnot/);
  assert.equal(out.includes("qstrict"), false);
  assert.match(out, /uloose/);
  assert.match(out, /emptyloose/);
  assert.match(out, /plain/);
  assert.equal(out.includes("colored"), false);
  assert.equal(out.includes("\nZ\n") || out.startsWith("Z"), false);
});

test("an if inside a for uses the index, and the loop's end stays the loop's end", () => {
  const out = d2(`[[for item, i in [a; b; c]]]
[[if i]]
[[item]]
[[end]]
[[end]]
`);
  assert.equal(out.includes("[["), false);
  assert.match(out, /b/);
  assert.match(out, /c/);
  assert.equal(/\ba\b/.test(out), false);
});

test("a loop binding shadows a template parameter, which shadows a var", () => {
  const out = d2(`vars: {
  show: false
  templates: {
    t(show): {
      [[if show]]
      on
      [[else]]
      off
      [[end]]
      [[for item in [x]]]
        [[if item == "x"]]
        [[item]]
        [[end]]
      [[end]]
    }
    u: {
      [[if show]]
      inner
      [[else]]
      quiet
      [[end]]
    }
  }
}
[[t, true]]
[[t, 0]]
box: {
  vars: { show: true }
  [[u]]
}
`);
  assert.match(out, /on/);
  assert.match(out, /off/);
  assert.match(out, /\nx\n|\nx$/m);
  assert.match(out, /inner/);
  assert.equal(out.includes("quiet"), false);
});

test("a map or array alone is truthy and cannot be compared", () => {
  const out = compiled(`vars: {
  teams: [{name: Core; members: []; lead: {name: Ann}}]
}
[[for t in teams]]
[[if t.members]]
empty-array
[[end]]
[[if t.lead]]
has-lead
[[end]]
[[if t.nope]]
missing
[[else]]
absent
[[end]]
[[end]]
`);
  assert.equal(out.ok, true, JSON.stringify(out.diagnostics));
  assert.match(out.d2, /empty-array/);
  assert.match(out.d2, /has-lead/);
  assert.match(out.d2, /absent/);
  assert.equal(out.d2.includes("missing"), false);

  const eq = compiled(`vars: {\n  teams: [{members: []}]\n}\n[[for t in teams]]\n[[if t.members == 1]]\nx\n[[end]]\n[[end]]\n`);
  assert.ok(eq.diagnostics.some((d) => d.message.includes("[[t.members]] is an array; compare a field or use it alone")));
  const strict = compiled(`vars: {\n  teams: [{members: []}]\n}\n[[for t in teams]]\n[[if t.members === 1]]\nx\n[[end]]\n[[end]]\n`);
  assert.ok(strict.diagnostics.some((d) => d.message.includes("[[t.members]] is an array; compare a field or use it alone")));
});

test("a condition reads a dotted path and a missing key is falsy", () => {
  const out = d2(`vars: {
  teams: [{name: Core; lead: {name: Ann}; age: 4}]
}
[[for t in teams]]
[[if t.lead.name == "Ann"]]
yes
[[elsif t.missing]]
no
[[end]]
[[if t.age > 3]]
older
[[end]]
[[end]]
`);
  assert.match(out, /yes/);
  assert.match(out, /older/);
  assert.equal(out.includes("no"), false);

  const scalar = compiled(`vars: {\n  teams: [{name: Ann}]\n}\n[[for t in teams]]\n[[if t.name.foo]]\nx\n[[end]]\n[[end]]\n`);
  const hit = scalar.diagnostics.find((d) => d.message === "Bad condition: [[t.name.foo]] is a scalar");
  assert.ok(hit, JSON.stringify(scalar.diagnostics));
  assert.equal(hit?.line, 5);
});

test("structural markers inside a quoted string stay text", () => {
  const out = d2(`vars: {
  templates: {
    t(name): {
      label: "[[name]] [[if 0]] [[elsif 1]] [[else]] [[end]] [[for item in steps]]"
    }
  }
}
[[t, qa]]
`);
  assert.match(out, /label: "qa \[\[if 0\]\] \[\[elsif 1\]\] \[\[else\]\] \[\[end\]\] \[\[for item in steps\]\]"/);
  assert.equal(out.includes("Unknown template"), false);
});

test("nested ifs and markers inside a markdown block stay in place", () => {
  const out = d2(`[[if 1]]
[[if 0]]
no
[[else]]
yes
[[end]]
[[end]]
note: |md
  keep [[if]] [[end]] and [[item]]
|
`);
  assert.match(out, /yes/);
  assert.equal(out.includes("\nno\n"), false);
  assert.match(out, /keep \[\[if\]\] \[\[end\]\] and \[\[item\]\]/);
});

test("condition errors name the line once", () => {
  const open = compiled("[[if 1]]\nx\n");
  assert.ok(open.diagnostics.some((d) => d.message === "Unclosed [[if]]" && d.line === 1));

  const stray = compiled("x: 1\n[[else]]\n");
  assert.ok(stray.diagnostics.some((d) => d.message === "Stray [[else]]" && d.line === 2));

  const elsif = compiled("[[elsif 1]]\n");
  assert.ok(elsif.diagnostics.some((d) => d.message === "Stray [[elsif]]" && d.line === 1));

  const after = compiled("[[if 0]]\na\n[[else]]\nb\n[[elsif 1]]\nc\n[[end]]\n");
  const afterHits = after.diagnostics.filter((d) => d.message === "[[elsif]] after [[else]]");
  assert.equal(afterHits.length, 1);
  assert.equal(afterHits[0]?.line, 5);
  assert.equal(after.d2.includes("c"), false);

  const twice = compiled("[[if 0]]\na\n[[else]]\nb\n[[else]]\nc\n[[end]]\n");
  assert.equal(twice.diagnostics.filter((d) => d.message === "duplicate [[else]]").length, 1);
  assert.match(twice.d2, /b/);
  assert.equal(twice.d2.includes("\nc\n"), false);

  const bad = compiled('x: 1\n[[if "a" + 1]]\ny\n[[end]]\n');
  const hit = bad.diagnostics.find((d) => d.message.includes("cannot add string and number"));
  assert.ok(hit);
  assert.equal(hit?.line, 2);

  const empty = compiled("[[if]]\nx\n[[end]]\n");
  assert.ok(empty.diagnostics.some((d) => d.message === "Bad condition: empty expression" && d.line === 1));
});

test("an if counts toward combined depth and not the loop nest cap", () => {
  let deep = "";
  for (let n = 0; n < 33; n++) deep += "[[if 1]]\n";
  deep += "x\n";
  for (let n = 0; n < 33; n++) deep += "[[end]]\n";
  const nested = compiled(deep);
  assert.ok(nested.diagnostics.some((d) => d.message === "Template and loop nesting exceeds 32"));

  let ifs = "[[for item in [a; b]]]\n";
  for (let n = 0; n < 9; n++) ifs += "[[if 1]]\n";
  ifs += "[[item]]\n";
  for (let n = 0; n < 9; n++) ifs += "[[end]]\n";
  ifs += "[[end]]\n";
  const loop = compiled(ifs);
  assert.equal(loop.ok, true, JSON.stringify(loop.diagnostics));
  assert.equal(loop.diagnostics.some((d) => d.message.includes("Loop nesting")), false);
  assert.match(loop.d2, /a/);
  assert.match(loop.d2, /b/);
});

test("a bad condition inside a loop is reported once", () => {
  const out = compiled(`vars: { steps: [a; b; c] }
[[for item in steps]]
[[if "a" + 1]]
[[item]]
[[end]]
[[end]]
`);
  const hits = out.diagnostics.filter((d) => d.message.includes("cannot add string and number"));
  assert.equal(hits.length, 1);
});

test("calc arithmetic is numeric on a field", () => {
  const out = d2(`vars: {
  n: |calc "230" + 1|
  m: |calc "230" * 2|
  p: |calc true + 1|
  q: |calc 1 == "1"|
}
box: {
  label: |calc \${n}|
}
`);
  assert.match(out, /n: 231/);
  assert.match(out, /m: 460/);
  assert.match(out, /p: 2/);
  assert.match(out, /q: true/);
  assert.match(out, /label: 231/);

  const bad = compiled('n: |calc "a" + 1|\n');
  assert.equal(bad.ok, false);
  assert.ok(bad.diagnostics.some((d) => d.line === 1 && d.message.includes("cannot add string and number")));
});

test("d2 accepts a diagram built with a condition", () => {
  if (!TEST_D2) {
    assert.equal(REQUIRE_D2, false);
    return;
  }
  const out = d2(`direction: right
[[if 1]]
a -> b: kept
[[else]]
a -> b: dropped
[[end]]
`);
  assert.match(out, /kept/);
  assert.equal(out.includes("dropped"), false);
  const dir = mkdtempSync(join(tmpdir(), "d2t-if-"));
  const file = join(dir, "if.d2");
  writeFileSync(file, out);
  const validated = spawnSync(TEST_D2, ["validate", file], { encoding: "utf8" });
  assert.equal(validated.status, 0, `${out}\n${validated.stdout}\n${validated.stderr}`);
});
