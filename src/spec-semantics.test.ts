import assert from "node:assert/strict";
import { test } from "node:test";
import { compile } from "./compiler.ts";
import { parseLiteral } from "./evaluate.ts";
import { lex } from "./lexer.ts";
import { expandTemplates } from "./templates.ts";

function compiled(src: string) {
  return compile(src.endsWith("\n") ? src : `${src}\n`, { banner: false });
}

test("a backslash before [[ emits a literal [[ and any other backslash stays", () => {
  const out = compiled(`vars: {
  templates: {
    name: {
      Ann
    }
  }
}
label: \\[[name]]
path: C:\\temp
`);
  assert.equal(out.ok, true, JSON.stringify(out.diagnostics));
  assert.match(out.d2, /label: \[\[name\]\]/);
  assert.match(out.d2, /path: C:\\temp/);
  assert.equal(out.d2.includes("Ann"), false);

  const live = compiled(`vars: {
  templates: {
    name: {
      Ann
    }
  }
}
label: [[name]]
`);
  assert.equal(live.ok, true, JSON.stringify(live.diagnostics));
  assert.match(live.d2, /label: Ann/);
});

test("the lexer leaves \\[[ as text instead of a call hole", () => {
  const source = "label: \\[[name]]\n";
  const tokens = lex(source);
  assert.equal(tokens.some((token) => token.hole === "call"), false);
  assert.ok(tokens.some((token) => token.kind === "text" && source.slice(token.start, token.end).includes("\\[[name]]")));
});

test("a trailing #> is live inside a loop and a trailing # is not", () => {
  const out = compiled(`vars: {
  steps: [{id: 1}]
}
[[for item in steps]]
label: x #> [[item.id]]
other: y # [[item.id]]
[[end]]
#> [[item.id]]
`);
  assert.equal(out.ok, true, JSON.stringify(out.diagnostics));
  assert.match(out.d2, /label: x #> 1/);
  assert.match(out.d2, /#> \[\[item\.id\]\]/);
  const text = expandTemplates(`vars: {
  steps: [{id: 1}]
}
[[for item in steps]]
label: x #> [[item.id]]
other: y # [[item.id]]
[[end]]
#> [[item.id]]
`).text;
  assert.match(text, /other: y # \[\[item\.id\]\]/);
  assert.match(text, /label: x #> 1/);
});

test("== and != compare color names and hex, and === stays strict", () => {
  const same = compiled(`vars: {
  tone: red
}
[[if tone == #ff0000]]
yes
[[end]]
[[if tone != #00ff00]]
diff
[[end]]
[[if tone === #ff0000]]
strict
[[end]]
[[if missing == #ff0000]]
nope
[[end]]
`);
  assert.equal(same.ok, true, JSON.stringify(same.diagnostics));
  assert.match(same.d2, /\nyes\n/);
  assert.match(same.d2, /\ndiff\n/);
  assert.equal(same.d2.includes("strict"), false);
  assert.equal(same.d2.includes("nope"), false);
});

test("[[1.name]] reads the positional parameter, and headers stay names only", () => {
  const out = compiled(`vars: {
  templates: {
    who: {
      label: [[1.name]]
    }
  }
}
[[who, {name: Ann}]]
`);
  assert.equal(out.ok, true, JSON.stringify(out.diagnostics));
  assert.match(out.d2, /label: Ann/);

  const header = compiled(`vars: {
  items: [{name: Ann}]
}
[[for item in 1.items]]
[[item.name]]
[[end]]
`);
  assert.equal(header.ok, false);
  assert.ok(header.diagnostics.some((d) => d.message === "Unclosed [[for]]"), JSON.stringify(header.diagnostics));

  const cond = compiled(`[[if 1.name]]
shown
[[end]]
`);
  assert.equal(cond.ok, false);
  assert.ok(cond.diagnostics.some((d) => d.message.startsWith("Bad condition")), JSON.stringify(cond.diagnostics));
  assert.equal(cond.d2.includes("shown"), false);
});

test("a CSS color name in var text stays a string, and a bare calc name stays a color", () => {
  const named = compiled(`vars: {
  tone: red
  shown: |calc \${tone}|
  painted: |calc red|
}
`);
  assert.equal(named.ok, true, JSON.stringify(named.diagnostics));
  assert.match(named.d2, /shown: "red"/);
  assert.match(named.d2, /painted: "#ff0000"/);

  assert.deepEqual(parseLiteral("red"), "red");
  assert.deepEqual(parseLiteral("#fff"), { type: "color", hex: "#ffffff" });
  assert.deepEqual(parseLiteral("#ff0000"), { type: "color", hex: "#ff0000" });
});

test("a block comment escapes a substituted \"\"\" and an open block is an error", () => {
  const escaped = compiled(`vars: {
  steps: [|
"""
|]
}
[[for item in steps]]
"""
[[item]]
"""
[[end]]
`);
  assert.equal(escaped.ok, true, JSON.stringify(escaped.diagnostics));
  assert.match(escaped.d2, /"""\n\|\n""\\"\n\|\n"""/);

  const literal = compiled(`vars: {
  steps: [a]
}
[[for item in steps]]
"""
|md
[[item]]
|
"""
[[end]]
`);
  assert.equal(literal.ok, true, JSON.stringify(literal.diagnostics));
  assert.match(literal.d2, /\|md\n\[\[item\]\]\n\|/);

  const open = compiled(`"""\nstill\n`);
  assert.equal(open.ok, false);
  const hit = open.diagnostics.find((d) => d.message === 'Unterminated """');
  assert.ok(hit, JSON.stringify(open.diagnostics));
  assert.equal(hit.line, 1);
});

test("holes in vars are expanded before [[if]] and ${} read them", () => {
  const out = compiled(`vars: {
  templates: {
    two: {
      4
    }
  }
  n: [[two]]
}
[[if n == 4]]
yes
[[end]]
m: |calc \${n}|
`);
  assert.equal(out.ok, true, JSON.stringify(out.diagnostics));
  assert.match(out.d2, /\nyes\n/);
  assert.match(out.d2, /m: 4/);
  assert.match(out.d2, /n: 4/);

  const calc = compiled(`vars: {
  n: |calc 2 * 2|
}
[[if n == 4]]
yes
[[end]]
m: |calc \${n}|
`);
  assert.equal(calc.ok, true, JSON.stringify(calc.diagnostics));
  assert.match(calc.d2, /\nyes\n/);
  assert.match(calc.d2, /m: 4/);

  const untouched = compiled(`vars: {
  n: 4
}
[[if n == 4]]
yes
[[end]]
`);
  assert.equal(untouched.ok, true, JSON.stringify(untouched.diagnostics));
  assert.match(untouched.d2, /\nyes\n/);
  assert.match(untouched.d2, /n: 4/);

  const word = compiled(`vars: {
  templates: {
    two: {
      4
    }
  }
  note: templates
  n: [[two]]
}
`);
  assert.equal(word.ok, true, JSON.stringify(word.diagnostics));
  assert.match(word.d2, /n: 4\n/);
  assert.equal(word.d2.includes("n: 44"), false);
});
