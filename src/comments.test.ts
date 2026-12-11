import assert from "node:assert/strict";
import { test } from "node:test";
import { compile } from "./compiler.ts";

function compiled(src: string) {
  return compile(src.endsWith("\n") ? src : `${src}\n`, { banner: false });
}

test("a #> comment expands inside a loop and a template, and a plain # stays literal", () => {
  const loop = compiled(`vars: {
  steps: [{id: 1}; {id: 2}]
}
[[for item in steps]]
#> [[item.id]]
# [[item.id]]
[[end]]
# [[item.id]] stays
`);
  assert.equal(loop.ok, true, JSON.stringify(loop.diagnostics));
  assert.match(loop.d2, /#> 1\n/);
  assert.match(loop.d2, /#> 2\n/);
  assert.match(loop.d2, /# \[\[item\.id\]\]\n/);
  assert.match(loop.d2, /# \[\[item\.id\]\] stays/);

  const plain = compiled(`[[if 1]]
# [[nope]]
#> [[nope]]
shown
[[end]]
`);
  assert.equal(plain.ok, true, JSON.stringify(plain.diagnostics));
  assert.match(plain.d2, /# \[\[nope\]\]/);
  assert.match(plain.d2, /#> \[\[nope\]\]/);
  assert.match(plain.d2, /\nshown\n/);

  const template = compiled(`vars: {
  templates: {
    test: {
      #> [[1]] is an object
      #> [[2]] is it's value
      #> [[3]][[4]] other stuff
      # [[1]] stays
    }
  }
}
[[test,a,b,c,d]]
`);
  assert.equal(template.ok, true, JSON.stringify(template.diagnostics));
  assert.match(template.d2, /#> a is an object/);
  assert.match(template.d2, /#> b is it's value/);
  assert.match(template.d2, /#> cd other stuff/);
  assert.match(template.d2, /# \[\[1\]\] stays/);
});

test("a value substituted into a hash comment stays on that line", () => {
  const out = compiled(`vars: {
  steps: [|md
hello
evil: 1
|]
}
[[for item in steps]]
#> [[item]]
x: [[item]]
[[end]]
`);
  assert.equal(out.ok, true, JSON.stringify(out.diagnostics));
  assert.match(out.d2, /#> \|md hello evil: 1 \|\nx: \|md\n/);
});

test("a block comment inside a loop still expands, including newlines in the value", () => {
  const id = compiled(`vars: {
  steps: [{id: 1}]
}
[[for item in steps]]
"""
[[item.id]]
"""
[[end]]
`);
  assert.equal(id.ok, true, JSON.stringify(id.diagnostics));
  assert.match(id.d2, /"""\n1\n"""/);

  const lines = compiled(`vars: {
  steps: [|md
hello
world
|]
}
[[for item in steps]]
"""
[[item]]
"""
[[end]]
`);
  assert.equal(lines.ok, true, JSON.stringify(lines.diagnostics));
  assert.match(lines.d2, /"""\n\|md\nhello\nworld\n\|\n"""/);
});

test("an undefined var in a live comment is an error, and a plain hash comment is not", () => {
  const comment = compiled(`vars: {
  steps: [{id: 1}]
}
[[for item in steps]]
#> [[item.nope]]
[[end]]
`);
  assert.equal(comment.ok, false);
  assert.ok(comment.diagnostics.some((d) => d.message === "Unknown key [[item.nope]]"), JSON.stringify(comment.diagnostics));

  const inert = compiled(`vars: {
  steps: [{id: 1}]
}
[[for item in steps]]
# [[item.nope]]
[[end]]
`);
  assert.equal(inert.ok, true, JSON.stringify(inert.diagnostics));
  assert.match(inert.d2, /# \[\[item\.nope\]\]/);

  const value = compiled(`vars: {
  steps: [{id: 1}]
}
[[for item in steps]]
label: [[item.nope]]
[[end]]
`);
  assert.equal(value.ok, false);
  assert.ok(value.diagnostics.some((d) => d.message === "Unknown key [[item.nope]]"));
});

test("comment substitutions count toward the expansion and output caps", () => {
  const many = compiled(`vars: {
  steps: [a]
}
[[for item in steps]]
#> ${"[[item]]".repeat(10_001)}
[[end]]
`);
  assert.equal(many.ok, false);
  assert.ok(many.diagnostics.some((d) => d.message === "Expansions exceed 10000"), JSON.stringify(many.diagnostics));

  const line = "y".repeat(2000);
  const steps = Array.from({ length: 600 }, () => "a").join("; ");
  const wide = compiled(`vars: {
  templates: {
    big: {
${line}
    }
  }
  steps: [${steps}]
}
[[for item in steps]]
#> [[big]]
[[end]]
`);
  assert.equal(wide.ok, false);
  assert.ok(wide.diagnostics.some((d) => d.message === "Expanded output exceeds 1000000 bytes"), JSON.stringify(wide.diagnostics));
});

test("a hash comment does not treat [[end]] as a placeholder", () => {
  const out = compiled(`vars: {
  steps: [a]
}
[[for item in steps]]
# [[end]] still closes
[[item]]
[[end]]
`);
  assert.equal(out.ok, true, JSON.stringify(out.diagnostics));
  assert.match(out.d2, /# \[\[end\]\] still closes/);
  assert.match(out.d2, /\na\n/);
});
