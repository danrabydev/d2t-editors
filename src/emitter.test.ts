import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { compile } from "./compiler.ts";
import { REQUIRE_D2, TEST_D2 } from "./d2-bin.test-util.ts";

function compiled(src: string) {
  const out = compile(src.endsWith("\n") ? src : `${src}\n`, { banner: false });
  assert.equal(out.ok, true, JSON.stringify(out.diagnostics));
  return out.d2;
}

function validD2(source: string, name: string) {
  if (!TEST_D2) {
    assert.equal(REQUIRE_D2, false, "D2T_REQUIRE_D2=1 but no runnable d2 was found");
    return;
  }
  const dir = mkdtempSync(join(tmpdir(), "d2t-"));
  const file = join(dir, `${name}.d2`);
  writeFileSync(file, source);
  const validated = spawnSync(TEST_D2, ["validate", file], { encoding: "utf8" });
  assert.equal(validated.status, 0, `d2 validate failed for ${name}:\n${source}\n${validated.stdout}\n${validated.stderr}`);
  const rendered = spawnSync(TEST_D2, ["--layout", "elk", "--pad", "8", file, join(dir, `${name}.svg`)], { encoding: "utf8" });
  assert.equal(rendered.status, 0, `d2 render failed for ${name}:\n${rendered.stderr}`);
}

test("a path template emits dotted identifier paths unquoted", () => {
  const d2 = compiled(`vars: {
  templates: {
    path(data): {
      [[data.from]] -> [[data.to]]
    }
  }
}
[[path, {from: c1.app1; to: c1.app2}]]
`);
  assert.equal(d2, "c1.app1 -> c1.app2\n");
  validD2(d2, "dotted-path");

  const quoted = compiled(`vars: {
  templates: {
    path(data): {
      [[data.from]] -> [[data.to]]
    }
  }
}
[[path, {from: "c1.app1"; to: c1.app2}]]
`);
  assert.equal(quoted, '"c1.app1" -> c1.app2\n');
  validD2(quoted, "quoted-dotted-path");
});

test("dotted values that are not identifier paths stay quoted", () => {
  const d2 = compiled(`vars: {
  templates: {
    show(row): {
      num: [[row.num]]
      gap: [[row.gap]]
      lead: [[row.lead]]
      trail: [[row.trail]]
      space: [[row.space]]
      words: [[row.words]]
      file: [[row.file]]
      path: [[row.path]]
      url: [[row.url]]
      quoted: [[row.quoted]]
    }
  }
}
[[show, {num: 1.5; gap: a..b; lead: .a; trail: a.; space: a.b c; words: My App; file: a.1; path: c1.app-1.api_2; url: https://example.com/a; quoted: "c1.app1"}]]
`);
  assert.equal(
    d2,
    `num: 1.5
gap: "a..b"
lead: ".a"
trail: "a."
space: "a.b c"
words: "My App"
file: "a.1"
path: c1.app-1.api_2
url: "https://example.com/a"
quoted: "c1.app1"
`,
  );
  validD2(d2, "dotted-edges");
});

test("an inline map in a template body emits valid D2 without stray semicolon lines", () => {
  const d2 = compiled(`classes: {
  appservice: {
    style.fill: "#ffffff"
  }
}
vars: {
  templates: {
    node: {
      [[1]]: {shape: circle; class: [appservice]; label.near: bottom-left}
    }
  }
}
[[node, app]]
`);
  assert.equal(
    d2,
    `classes: {
  appservice: {
    style.fill: "#ffffff"
  }
}
app: {
  shape: circle
  class: [appservice]
  label.near: bottom-left
}
`,
  );
  assert.equal(/^\s*;\s*$/m.test(d2), false);
  validD2(d2, "inline-map");
});

test("a semicolon before a comment is padding, and a semicolon inside a block comment stays", () => {
  const d2 = compiled(`a: A {
  shape: circle; # kept
  class: [appservice]
}
"""
keep ;
"""
b: B
`);
  assert.equal(
    d2,
    `a: A {
  shape: circle
  # kept
  class: [appservice]
}
"""
keep ;
"""
b: B
`,
  );
  assert.equal(/^\s*;\s*$/m.test(d2), false);
  validD2(d2, "semicolon-comment");
});
