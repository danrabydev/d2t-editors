import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { compile } from "./compiler.ts";
import { REQUIRE_D2, TEST_D2 } from "./d2-bin.test-util.ts";

function compiled(src: string): string {
  const out = compile(src.endsWith("\n") ? src : `${src}\n`, { banner: false });
  assert.equal(out.ok, true, JSON.stringify(out.diagnostics));
  return out.d2;
}

test("an unquoted ${var} is a value, not a block", () => {
  assert.equal(compiled("a: ${n.m}"), "a: ${n.m}\n");
  assert.equal(compiled("a: ${ n.m }"), "a: ${ n.m }\n");
  assert.equal(compiled("a: $ { n.m }"), "a: $ { n.m }\n");
  assert.equal(compiled("a: hello ${n.m} there"), "a: hello ${n.m} there\n");
  assert.equal(compiled("a: ${n.m} and ${n.m}"), "a: ${n.m} and ${n.m}\n");
});

test("a substitution can still be followed by a real block", () => {
  const d2 = compiled("a: ${n.m} {\n  shape: circle\n}\n");
  assert.match(d2, /^a: \$\{n\.m\} \{\n/);
  assert.match(d2, /shape: circle/);
  assert.equal(d2.includes("$\n") || d2.includes("$ {"), false);
});

test("${} stays in labels, spreads, nested key paths, quotes, and arrays", () => {
  const d2 = compiled(`
vars: {
  n.m: hello
  x: {
    label: hi
  }
  more: [blue; green]
}
box: {
  label: \${n.m}
  tooltip: see \${n.m} now
  foo.bar.baz: \${n.m}
  a -> b: \${n.m}
  colors: [\${n.m}; ...\${more}]
  ...\${x}
}
quoted: "\${n.m}"
note: |md
  see \${n.m}
|
edge: {
  a -> b: hello \${n.m} there
}
`);
  assert.match(d2, /label: \$\{n\.m\}/);
  assert.match(d2, /tooltip: see \$\{n\.m\} now/);
  assert.match(d2, /foo\.bar\.baz: \$\{n\.m\}/);
  assert.match(d2, /a -> b: \$\{n\.m\}/);
  assert.match(d2, /colors: \[\$\{n\.m\}; \.\.\.\$\{more\}\]/);
  assert.match(d2, /\.\.\.\$\{x\}/);
  assert.match(d2, /quoted: "\$\{n\.m\}"/);
  assert.match(d2, /see \$\{n\.m\}/);
  assert.match(d2, /hello \$\{n\.m\} there/);
  assert.equal(d2.includes("$ {"), false);
});

test("a root edge label keeps ${} once the file is rewritten", () => {
  const d2 = compiled("box: x\na -> b: ${n.m}\n");
  assert.match(d2, /box: x/);
  assert.match(d2, /a -> b: \$\{n\.m\}/);
});

test("a template argument that is ${} is left for d2", () => {
  const d2 = compiled(`vars: {
  templates: {
    t: {
      box: [[1]]
    }
  }
}
[[t,${"${n.m}"}]]
`);
  assert.match(d2, /box: \$\{n\.m\}/);
  assert.equal(d2.includes("$ {"), false);
});

test("plain ${} is not evaluated, and |calc still is", () => {
  const d2 = compiled(`vars: {
  n: 3
}
wide: {
  width: |calc \${n} * 2|
}
caption: \${n}
`);
  assert.match(d2, /width: 6/);
  assert.match(d2, /caption: \$\{n\}/);
});

test("a value that is only $ still opens a block on the next line", () => {
  const d2 = compiled("a: $\n{\n  child: 1\n}\n");
  assert.match(d2, /a: \$ \{/);
  assert.match(d2, /child: 1/);
});

test("d2 v0.10.1 compiles a diagram whose substitutions were left intact", () => {
  if (!TEST_D2) {
    assert.equal(REQUIRE_D2, false, "D2T_REQUIRE_D2=1 but no runnable d2 was found");
    return;
  }
  const src = `vars: {
  n.m: hello
  x: {
    label: hi
  }
  more: [blue; green]
}
a: \${n.m}
b: hello \${n.m} there
c: "\${n.m}"
d: \${ n.m }
box: \${n.m} {
  shape: circle
  label: \${n.m}
  tooltip: see \${n.m}
  foo.bar.baz: \${n.m}
  a -> b: \${n.m}
  colors: [\${n.m}; ...\${more}]
}
...${"${x}"}
wide: {
  width: |calc 20 + 1|
}
`;
  const out = compile(src, { banner: false });
  assert.equal(out.ok, true, JSON.stringify(out.diagnostics));
  assert.match(out.d2, /a: \$\{n\.m\}/);
  assert.equal(out.d2.includes("$\n") || /: \$ \{/.test(out.d2), false);
  const dir = mkdtempSync(join(tmpdir(), "d2t-subst-"));
  const file = join(dir, "subst.d2");
  writeFileSync(file, out.d2);
  const validated = spawnSync(TEST_D2, ["validate", file], { encoding: "utf8" });
  assert.equal(validated.status, 0, `${out.d2}\n${validated.stdout}\n${validated.stderr}`);
  const rendered = spawnSync(TEST_D2, ["--layout", "elk", "--pad", "8", file, join(dir, "subst.svg")], {
    encoding: "utf8",
  });
  assert.equal(rendered.status, 0, rendered.stderr);
});
