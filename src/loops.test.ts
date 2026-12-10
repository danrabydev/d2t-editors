import assert from "node:assert/strict";
import { test } from "node:test";
import { compile } from "./compiler.ts";

function compiled(src: string) {
  return compile(src.endsWith("\n") ? src : `${src}\n`, { banner: false });
}

test("a loop repeats a vars array at the top level and inside a shape", () => {
  const out = compiled(`vars: {
  steps: [a; b; c]
}
[[for item in steps]]
[[item]]
[[end]]
box: {
  [[for item, i in [a; b; c]]]
    label: [[item]] [[i]]
  [[end]]
}
`);
  assert.equal(out.ok, true, JSON.stringify(out.diagnostics));
  assert.match(out.d2, /a\nb\nc\n/);
  assert.match(out.d2, /label: a 0/);
  assert.match(out.d2, /label: b 1/);
  assert.match(out.d2, /label: c 2/);
  assert.equal(out.d2.includes("[["), false);
});

test("a loop inside a template can call another template, and the binding shadows a parameter", () => {
  const out = compiled(`vars: {
  steps: [qa; review]
  templates: {
    chip: {
      shape: circle
    }
    row(item): {
      [[for step in steps]]
        [[step]] -> [[item]]
        [[chip]]
      [[end]]
    }
  }
}
[[row, outer]]
`);
  assert.equal(out.ok, true, JSON.stringify(out.diagnostics));
  assert.match(out.d2, /qa -> outer/);
  assert.match(out.d2, /review -> outer/);
  assert.match(out.d2, /shape: circle/);
});

test("an inner loop shadows the outer binding", () => {
  const out = compiled(`vars: {
  outer: [a; b]
  inner: [x; y]
}
[[for item in outer]]
[[for item in inner]]
[[item]]
[[end]]
[[end]]
`);
  assert.equal(out.ok, true, JSON.stringify(out.diagnostics));
  assert.match(out.d2, /x\ny\nx\ny/);
  assert.equal(out.d2.includes("\na\n"), false);
});

test("a loop index is multiplied inside calc", () => {
  const out = compiled(`vars: {
  slotWidth: 100
  steps: [a; b]
}
[[for item, i in steps]]
[[item]]: {
  left: |calc \${slotWidth} * [[i]]|
}
[[end]]
`);
  assert.equal(out.ok, true, JSON.stringify(out.diagnostics));
  assert.match(out.d2, /left: 0/);
  assert.match(out.d2, /left: 100/);
});

test("loop errors name the variable and the line", () => {
  const unknown = compiled(`[[for item in missing]]\n[[item]]\n[[end]]\n`);
  assert.equal(unknown.ok, false);
  const missing = unknown.diagnostics.find((d) => d.message === "Unknown loop variable [[missing]]");
  assert.ok(missing);
  assert.equal(missing?.line, 1);

  const open = compiled(`[[for item in [a; b]]]\n[[item]]\n`);
  assert.ok(open.diagnostics.some((d) => d.message === "Unclosed [[for]]" && d.line === 1));

  const stray = compiled(`x: 1\n[[end]]\n`);
  const end = stray.diagnostics.find((d) => d.message === "Stray [[end]]");
  assert.ok(end);
  assert.equal(end?.line, 2);
});

test("a loop reads fields of maps, including three levels and an index", () => {
  const out = compiled(`vars: {
  teams: [{name: Core; lead: {name: Ann}; members: [{name: Bo; skills: [go; ts]}; {name: Cy; skills: [rs]}]}]
}
[[for t in teams]]
[[for m in t.members]]
[[for s in m.skills]]
[[t.name]] [[m.name]] [[s]]
[[end]]
[[end]]
[[t.lead.name]]
[[end]]
[[for row in [[a; b]; [c]]]]
[[row.0]]
[[end]]
`);
  assert.equal(out.ok, true, JSON.stringify(out.diagnostics));
  assert.match(out.d2, /Core Bo go/);
  assert.match(out.d2, /Core Bo ts/);
  assert.match(out.d2, /Core Cy rs/);
  assert.match(out.d2, /Ann/);
  assert.match(out.d2, /\na\n/);
  assert.match(out.d2, /\nc\n/);
});

test("a map written as a value, an unknown key, and a non-array are errors", () => {
  const maps = compiled(`vars: {\n  steps: [{ a: 1 }]\n}\n[[for item in steps]]\n[[item]]\n[[end]]\n`);
  assert.ok(maps.diagnostics.some((d) => d.message === "[[item]] is a map" && d.line === 5));

  const missing = compiled(`vars: {\n  steps: [{ a: 1 }]\n}\n[[for item in steps]]\n[[item.nope]]\n[[end]]\n`);
  assert.ok(missing.diagnostics.some((d) => d.message === "Unknown key [[item.nope]]"));

  const scalar = compiled(`vars: {\n  n: 1\n}\n[[for item in n]]\n[[item]]\n[[end]]\n`);
  assert.ok(scalar.diagnostics.some((d) => d.message === "Loop variable [[n]] is not an array"));
});

test("a loop stops at the iteration cap", () => {
  const many = `vars: {\n  steps: [${Array.from({ length: 1001 }, (_, i) => `n${i}`).join("; ")}]\n}\n[[for item in steps]]\n[[item]]\n[[end]]\n`;
  const capped = compiled(many);
  assert.ok(capped.diagnostics.some((d) => d.message === "Loop exceeds 1000 iterations"));
});

test("__proto__ is an ordinary map key", () => {
  const out = compiled(`[[for item in [{__proto__: {polluted: yes}; name: ok}]]]\n[[item.__proto__.polluted]] [[item.name]]\n[[end]]\n`);
  assert.equal(out.ok, true, JSON.stringify(out.diagnostics));
  assert.match(out.d2, /yes ok/);
  assert.equal(({} as { polluted?: string }).polluted, undefined);
});

test("loop nesting stops at 8 and is reported once", () => {
  let src = "vars: { steps: [a; b] }\n[[for item in steps]]\n";
  for (let n = 0; n < 9; n++) src += "[[for item in steps]]\n";
  src += "[[item]]\n";
  for (let n = 0; n < 9; n++) src += "[[end]]\n";
  src += "[[end]]\n";
  const out = compiled(src);
  const hits = out.diagnostics.filter((d) => d.message === "Loop nesting exceeds 8");
  assert.equal(hits.length, 1);
});

test("[[end]] and [[item]] inside a markdown block stay text", () => {
  const out = compiled(`vars: {
  steps: [qa; review]
}
[[for item in steps]]
note: |md
  keep [[end]] and [[item]]
|
[[item]]
[[end]]
`);
  assert.equal(out.ok, true, JSON.stringify(out.diagnostics));
  assert.equal(out.d2.match(/keep \[\[end\]\] and \[\[item\]\]/g)?.length, 2);
  assert.match(out.d2, /\nqa\n/);
  assert.match(out.d2, /\nreview\n/);
});

test("the output cap counts template expansions and loop expansions", () => {
  const line = "y".repeat(2000);
  const calls = Array.from({ length: 800 }, () => "[[big]]").join("\n");
  const templates = compiled(`vars: {
  templates: {
    big: {
${line}
    }
  }
}
${calls}
`);
  assert.ok(templates.diagnostics.some((d) => d.message === "Expanded output exceeds 1000000 bytes"));
  assert.equal(templates.ok, false);

  const small = compiled(`vars: {\n  templates: {\n    big: {\n${line}\n    }\n  }\n}\n[[big]]\n`);
  assert.equal(small.ok, true, JSON.stringify(small.diagnostics));

  const steps = Array.from({ length: 600 }, () => "a").join("; ");
  const loop = compiled(`vars: {\n  steps: [${steps}]\n}\n[[for item in steps]]\n${line}\n[[end]]\n`);
  assert.ok(loop.diagnostics.some((d) => d.message === "Expanded output exceeds 1000000 bytes"));
  assert.equal(loop.ok, false);
});
