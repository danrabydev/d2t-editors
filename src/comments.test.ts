import assert from "node:assert/strict";
import { test } from "node:test";
import { compile } from "./compiler.ts";

function compiled(src: string) {
  return compile(src.endsWith("\n") ? src : `${src}\n`, { banner: false });
}

test("hash comments stay literal, and a block comment inside a loop already expands", () => {
  const loop = compiled(`vars: {
  steps: [{id: 1}]
}
[[for item in steps]]
# [[item.id]]
"""
[[item.id]]
"""
[[end]]
`);
  assert.equal(loop.ok, true, JSON.stringify(loop.diagnostics));
  assert.match(loop.d2, /# \[\[item\.id\]\]/);
  assert.match(loop.d2, /"""\n1\n"""/);

  const template = compiled(`vars: {
  templates: {
    note: {
      # [[1]]
    }
  }
}
[[note, kept]]
# [[note]] stays
`);
  assert.equal(template.ok, true, JSON.stringify(template.diagnostics));
  assert.match(template.d2, /# \[\[1\]\]/);
  assert.match(template.d2, /# \[\[note\]\] stays/);
});
