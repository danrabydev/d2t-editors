import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { join } from "node:path";
import { test } from "node:test";
import { resolveCalc } from "./calc.ts";
import { compile } from "./compiler.ts";
import { REQUIRE_D2, TEST_D2 } from "./d2-bin.test-util.ts";
import type { ReadFile } from "./imports.ts";

function resolved(src: string): string {
  return resolveCalc(src.endsWith("\n") ? src : `${src}\n`);
}

test("calc values in vars become literals and leave other substitutions alone", () => {
  const out = resolved(`
vars: {
  a: 1
  b: |calc \${a} * 2 + 10|
  c: ||calc \${missing} | 10||
  tone: {
    fg: |calc "#112233"|
  }
}
box: {
  style.fill: \${b}
}
`);
  assert.match(out, /b: 12/);
  assert.match(out, /c: 10/);
  assert.match(out, /fg: "#112233"/);
  assert.match(out, /style\.fill: \${b}/);
  assert.equal(resolveCalc(out), out);
});

test("scoping uses the nearest vars block, then ancestors, then the root", () => {
  const out = resolved(`
vars: {
  a: 1
  b: |calc \${a} + 10|
}
box: {
  vars: {
    a: 100
    c: |calc \${a} + \${b}|
  }
  inner: {
    vars: {
      d: |calc \${a} * 2|
    }
  }
}
`);
  assert.match(out, /b: 11/);
  assert.match(out, /c: 111/);
  assert.match(out, /d: 200/);

  const root = resolved(`
vars: { a: 3 }
box: {
  inner: {
    vars: { d: |calc \${a} + 1| }
  }
}
`);
  assert.match(root, /d: 4/);
});

test("later bindings and forward references share one scope, and the later duplicate wins", () => {
  assert.match(resolved("vars: {\n  a: |calc ${b} + 1|\n  b: 4\n}\n"), /a: 5/);
  assert.match(resolved("vars: {\n  a: 1\n  b: |calc ${a}|\n  a: 5\n}\n"), /b: 5\n/);
  assert.match(
    resolved("vars: {\n  tone: {\n    fg: |calc ${tone.bg}|\n    bg: red\n  }\n}\n"),
    /fg: "#ff0000"/,
  );
});

test("a missing name stays empty, zero defaults with |, and integral numbers have no decimal", () => {
  assert.match(resolved("vars: {\n  a: |calc ${nope}|\n}\n"), /a: ""/);
  assert.match(resolved("vars: {\n  a: 0\n  b: ||calc ${a} | 10||\n}\n"), /b: 10/);
  assert.match(resolved("vars: {\n  a: 3\n  b: ||calc ${a} | 10||\n}\n"), /b: 3/);
  assert.match(resolved("vars: {\n  n: |calc 10 / 2|\n}\n"), /n: 5\n/);
  assert.match(resolved("vars: {\n  n: |calc 5 / 2|\n}\n"), /n: 2\.5/);
  assert.match(resolved("vars: {\n  c: |calc #fff|\n}\n"), /c: "#ffffff"/);
  assert.match(resolved("vars: {\n  t: |calc 1s + 200ms|\n  u: |calc 200ms + 1s|\n  r: |calc 2\/s|\n}\n"), /t: 1\.2s/);
  assert.match(resolved("vars: {\n  u: |calc 200ms + 1s|\n  r: |calc 1\/s + 1\/s|\n}\n"), /u: 1200ms[\s\S]*r: 2\/s/);
});

test("multiline calc is evaluated, including a field outside vars", () => {
  assert.match(
    resolved("vars: {\n  a: |calc\n    1 +\n    2\n  |\n}\n"),
    /a: 3/,
  );
  const outside = resolved("x: |calc 1 + 1|\nclasses: {\n  box: {\n    style.fill: |calc \"#ffffff\"|\n  }\n}\n");
  assert.match(outside, /x: 2/);
  assert.match(outside, /style\.fill: "#ffffff"/);
  assert.match(resolved('vars: {\n  note: |calc "see # not a comment"|\n}\n'), /note: "see # not a comment"/);
});

test("cycles name every step, and a name in another container is not a cycle", () => {
  const mutual = compile("vars: {\n  a: |calc ${b} + 1|\n  b: |calc ${a} + 1|\n}\n");
  assert.equal(mutual.ok, false);
  assert.ok(mutual.diagnostics.some((d) => d.message === "Calc cycle: a → b → a"));
  assert.match(mutual.d2, /\|calc \$\{b\}/);

  const self = compile("vars: {\n  a: |calc ${a} + 1|\n}\n");
  assert.ok(self.diagnostics.some((d) => d.message === "Calc cycle: a → a"));

  const triple = compile("vars: {\n  a: |calc ${b}|\n  b: |calc ${c}|\n  c: |calc ${a}|\n}\n");
  assert.ok(triple.diagnostics.some((d) => d.message === "Calc cycle: a → b → c → a"));

  const apart = compile("vars: {\n  a: |calc ${b} + 1|\n}\nbox: {\n  vars: {\n    b: |calc ${a} + 1|\n  }\n}\n");
  assert.equal(apart.ok, true, JSON.stringify(apart.diagnostics));
  assert.match(apart.d2, /a: ""/);
  assert.match(apart.d2, /b: ""/);
});

test("compile reports calc failures and still emits a calc label that is not in vars", () => {
  const div = compile("vars: {\n  a: |calc 1 / 0|\n}\n");
  assert.equal(div.ok, false);
  assert.ok(div.diagnostics.some((d) => d.message.includes("division by zero") && d.message.includes("`a`")));

  const deep = compile(`vars: {\n  a: |calc ${"(".repeat(33)}1${")".repeat(33)}|\n}\n`);
  assert.ok(deep.diagnostics.some((d) => d.message.includes("nesting exceeds 32")));

  const long = compile(`vars: {\n  a: |calc 1${" ".repeat(1000)}|\n}\n`);
  assert.ok(long.diagnostics.some((d) => d.message.includes("exceeds 1000")));

  const label = compile("note,: |calc 1 + 1|\n");
  assert.equal(label.ok, true, JSON.stringify(label.diagnostics));
  assert.match(label.d2, /note: 2\n/);
  assert.equal(label.passthrough, false);
});

test("calc runs after an imported vars block and after a template expands", () => {
  const app = path.resolve("/proj/app.d2t");
  const lib = path.resolve(path.dirname(app), "lib.d2t");
  const readFile: ReadFile = (file) => {
    if (file === lib) return { ok: true, text: "vars: {\n  n: |calc 2 * 3|\n}\n" };
    return { ok: false, reason: "missing" };
  };
  const imported = compile("...@lib.d2t\nbox,: Box\n", { filename: app, readFile });
  assert.equal(imported.ok, true, JSON.stringify(imported.diagnostics));
  assert.match(imported.d2, /n: 6/);

  const templated = compile(`vars: {
  templates: {
    bits: {
      vars: {
        n: |calc 2 + 2|
      }
    }
  }
}
box,: Box {
  [[bits]]
}
`);
  assert.equal(templated.ok, true, JSON.stringify(templated.diagnostics));
  assert.match(templated.d2, /n: 4/);
  assert.doesNotMatch(templated.d2, /templates:/);
});

test("template parameters inside a calc expression are substituted before it runs", () => {
  const out = compile(`vars: {
  templates: {
    color: {
      [[1]]: [[2]]
      text[[1]]: [[3]]
      pale[[1]]: |calc contrast([[2]], [[3]]) |
      lift[[1]]: |calc lighten([[2]], 30) |
      shade[[1]]: |calc darken([[2]], 6) |
      deep[[1]]: ||calc darken([[2]], 6)||
      quoted[[1]]: |calc "[[2]]"|
      note: |md [[1]] |
    }
    tone: {
      tuned: |calc lighten(\${d}, [[1]]) |
    }
  }
  d: "#34abef"
  paper: "#f7f5f2"
  hot: |calc lighten(\${d}, 30) |
  [[color,red,"#FF0000","#000000"]]
  [[tone,30]]
}
`, { banner: false });
  assert.equal(out.ok, true, JSON.stringify(out.diagnostics));
  assert.match(out.d2, /red: "#FF0000"/);
  assert.match(out.d2, /textred: "#000000"/);
  assert.match(out.d2, /palered: "#000000"/);
  assert.match(out.d2, /liftred: "#ff9999"/);
  assert.match(out.d2, /shadered: "#e00000"/);
  assert.match(out.d2, /deepred: "#e00000"/);
  assert.match(out.d2, /quotedred: "#FF0000"/);
  assert.match(out.d2, /note: \|md \[\[1\]\] \|/);
  assert.match(out.d2, /hot: "#c2e6fa"/);
  assert.match(out.d2, /tuned: "#c2e6fa"/);
  assert.doesNotMatch(out.d2, /contrast\(|lighten\(|darken\(|\[\[2\]\]|\[\[3\]\]/);
});

test("the calc example compiles to D2 0.10.1", () => {
  const source = readFileSync(join(import.meta.dirname, "../examples/calc.d2t"), "utf8");
  const mirror = readFileSync(join(import.meta.dirname, "../editors/vscode/examples/calc.d2t"), "utf8");
  assert.equal(mirror, source);
  const out = compile(source, { banner: false, filename: join(import.meta.dirname, "../examples/calc.d2t") });
  assert.equal(out.ok, true, JSON.stringify(out.diagnostics));
  assert.match(source, /contrast\(\$\{fill\}, \$\{paper\}\)/);
  assert.match(out.d2, /gap: 100\n/);
  assert.match(out.d2, /fill: "#102335"/);
  assert.match(out.d2, /text: "#f7f5f2"/);
  assert.match(out.d2, /style\.fill: \$\{fill\}/);
  assert.match(out.d2, /style\.font-color: \$\{text\}/);
  assert.match(out.d2, /pace: 1200ms/);
  assert.match(out.d2, /spin: 2\/s/);
  assert.match(out.d2, /delay: 1\.2s/);
  assert.match(out.d2, /icon\.style\.animated: \$\{spin\}/);
  assert.match(out.d2, /icon\.style\.animated: \$\{pace\}/);
  assert.doesNotMatch(out.d2, /\|calc/);
  if (!TEST_D2) {
    assert.equal(REQUIRE_D2, false, "D2T_REQUIRE_D2=1 but no runnable d2 was found");
    return;
  }
  const dir = mkdtempSync(join(tmpdir(), "d2t-calc-"));
  const file = join(dir, "calc.d2");
  writeFileSync(file, out.d2);
  const validated = spawnSync(TEST_D2, ["validate", file], { encoding: "utf8" });
  assert.equal(validated.status, 0, `${out.d2}\n${validated.stdout}\n${validated.stderr}`);
});

test("quoted hex colors and nested calc parentheses stay values", () => {
  const out = resolved(`vars: {
  base: "#336699"
  unit: 4
  accent: |calc darken(\${base}, 10)|
  w: |calc \${unit} * (3 + 1)|
  plain: |calc darken("#336699", 10)|
}
box: { style.fill: \${accent} }
`);
  assert.match(out, /accent: "#[0-9a-f]{6}"/);
  assert.match(out, /w: 16/);
  assert.match(out, /plain: "#[0-9a-f]{6}"/);
  assert.match(out, /style\.fill: \${accent}/);
  assert.doesNotMatch(out, /unterminated/);
});

test("a bare # in a calc expression is an invalid hex color", { timeout: 3000 }, () => {
  const started = Date.now();
  const out = compile("vars: {\n  c: |calc 1 + #|\n}\n", { banner: false });
  assert.ok(Date.now() - started < 1000, "calc hung");
  const messages = out.diagnostics.map((item) => item.message).join("\n");
  assert.match(messages, /invalid hex color/);
  assert.doesNotMatch(messages, /unterminated/);
});

test("round, floor, and ceil snap numbers and reject the rest", () => {
  const out = resolved(`vars: {
  a: |calc round(1.5)|
  b: |calc round(-1.5)|
  c: |calc round(5, 2)|
  d: |calc floor(5, 2)|
  e: |calc ceil(5, 2)|
  f: |calc floor(-1.1)|
  g: |calc ceil(-1.1)|
}
`);
  assert.match(out, /a: 2\n/);
  assert.match(out, /b: -2\n/);
  assert.match(out, /c: 6\n/);
  assert.match(out, /d: 4\n/);
  assert.match(out, /e: 6\n/);
  assert.match(out, /f: -2\n/);
  assert.match(out, /g: -1\n/);

  const arity = compile("vars: { a: |calc round()| }\n", { banner: false });
  assert.ok(arity.diagnostics.some((d) => d.message.includes("round() expects 1 or 2")));
  const step = compile("vars: { a: |calc round(1, 0)| }\n", { banner: false });
  assert.ok(step.diagnostics.some((d) => d.message.includes("step must be a finite number greater than 0")));
  const duration = compile("vars: { a: |calc round(1s)| }\n", { banner: false });
  assert.ok(duration.diagnostics.some((d) => d.message.includes("expects a number, not a duration")));
  const nested = resolved(`vars: {
  ink: "#888888"
  w: 10
  n: |calc round(ceil(\${w} / 3) * 3 + 10, 25)|
  c: |calc lighten(darken(\${ink}, 20), 20)|
}
`);
  assert.match(nested, /n: 25\n/);
  assert.match(nested, /c: "#[0-9a-f]{6}"/);
  const deep = "round(".repeat(33) + "1" + ")".repeat(33);
  const capped = compile(`vars: { a: |calc ${deep}| }\n`, { banner: false });
  assert.ok(capped.diagnostics.some((d) => d.message.includes("nesting exceeds 32")));
});

test("template arguments are filled, then vars, then calc, before or after templates", () => {
  const body = `templates: {
    step-slot: {
      [[1]] -> [[2]]
      [[2]]: {
        left: |calc round(\${slotWidth} * [[3]])|
      }
    }
  }`;
  const call = "[[step-slot,a,b,${slotsAcross},${rowIdx}]]\n";
  const before = `vars: {
  slotWidth: 200
  rowIdx: 0
  slotsAcross: |calc 6 / 4|
  ${body}
}
${call}`;
  const after = `vars: {
  slotWidth: 200
  rowIdx: 0
  ${body}
  slotsAcross: |calc 6 / 4|
}
${call}`;
  for (const src of [before, after]) {
    const out = compile(src, { banner: false });
    assert.equal(out.ok, true, JSON.stringify(out.diagnostics) + out.d2);
    assert.match(out.d2, /slotsAcross: 1\.5/);
    assert.match(out.d2, /left: 300\n/);
    assert.doesNotMatch(out.d2, /\[\[3\]\]/);
  }
  const cycle = compile("vars: {\n  a: |calc ${b} + 1|\n  b: |calc ${a}|\n}\n", { banner: false });
  assert.ok(cycle.diagnostics.some((d) => d.message.includes("Calc cycle")));
});

test("calc is a field value anywhere, and is refused as a key, an import path, or inside md", () => {
  const out = compile(`vars: { n: 2 }
box: {
  tooltip: |calc "hi"|
  near: |calc "center"|
  label: |calc "L"|
}
a -> b: |calc "go"|
layers: { L: { p: { grid-rows: |calc 1 + 1| } } }
scenarios: { S: { p: { grid-gap: |calc 2| } } }
steps: { 1: { p: { vertical-gap: |calc 3| } } }
*: { style.opacity: |calc \${n} / 10| }
`, { banner: false });
  assert.equal(out.ok, true, JSON.stringify(out.diagnostics));
  assert.match(out.d2, /tooltip: "hi"/);
  assert.match(out.d2, /near: "center"/);
  assert.match(out.d2, /a -> b: "go"/);
  assert.match(out.d2, /grid-rows: 2/);
  assert.match(out.d2, /grid-gap: 2/);
  assert.match(out.d2, /vertical-gap: 3/);
  assert.match(out.d2, /style\.opacity: 0\.2/);

  const fractional = compile("box: { left: |calc 1.5| }\n", { banner: false });
  assert.ok(fractional.diagnostics.some((d) => d.message.includes("`left` must be an integer; use round()")));
  assert.match(fractional.d2, /left: 1\.5/);

  const key = compile('|calc "box"|: Hello\n', { banner: false });
  assert.ok(key.diagnostics.some((d) => d.message.includes("cannot be a key")));
  const md = compile("box: { label: |md hello |calc 1 + 1| there | }\n", { banner: false });
  assert.ok(md.diagnostics.some((d) => d.message.includes("not evaluated inside a md string")));
  assert.match(md.d2, /\|calc 1 \+ 1\|/);
  const imported = compile('...@|calc "a.d2"|\n', { banner: false });
  assert.ok(imported.diagnostics.some((d) => d.message.includes("cannot be an import path")));
  assert.match(imported.d2, /\|calc "a\.d2"\|/);

  const open = compile("box: {\n  left: |calc ${n} * 2\n}\n", { banner: false });
  const openDiag = open.diagnostics.find((d) => d.message.includes("Unterminated |calc"));
  assert.ok(openDiag, JSON.stringify(open.diagnostics));
  assert.equal(openDiag.line, 2);
});

test("a calc template argument closes before a comma or ]]", () => {
  const out = compile(`vars: {
  slotWidth: 200
  templates: {
    step: {
      [[1]]: {
        label: [[2]]
        left: [[3]]
        top: [[4]]
      }
    }
    t: {
      n: [[1]]
    }
  }
}
[[step,1:qa.test some new thing,2:cyber.review some new thing,3:|calc \${slotWidth} * 2|,4:0]]
[[t,|calc round(5, 2)|]]
[[t,|calc 1 + 1|]]
`, { banner: false });
  assert.equal(out.ok, true, JSON.stringify(out.diagnostics) + out.d2);
  assert.doesNotMatch(out.diagnostics.map((d) => d.message).join("\n"), /Unterminated/);
  assert.match(out.d2, /left: 400\n/);
  assert.match(out.d2, /top: 0\n/);
  assert.match(out.d2, /qa\.test some new thing/);
  assert.match(out.d2, /cyber\.review some new thing/);
  assert.match(out.d2, /n: 6\n/);
  assert.match(out.d2, /n: 2\n/);
  const kept = resolved("vars: { n: |calc 0 | 10| }\n");
  assert.match(kept, /n: 10/);
});

test("calc fills a dotted loop path", () => {
  const out = compile(`vars: {
  people: [{age: 4}]
}
[[for m in people]]
n: |calc [[m.age]] * 2|
[[end]]
`, { banner: false });
  assert.equal(out.ok, true, JSON.stringify(out.diagnostics));
  assert.match(out.d2, /n: 8/);
});

test("a calc string result is capped and the error names the var", () => {
  const seed = "a".repeat(1001);
  const out = compile(`vars: {\n  seed: "${seed}"\n  v1: |calc \${seed}|\n}\n`, { banner: false });
  assert.equal(out.ok, false);
  assert.ok(
    out.diagnostics.some((d) => d.message.includes("`v1`") && d.message.includes("exceeds 1000")),
    JSON.stringify(out.diagnostics),
  );
  const small = compile('vars: { v: |calc "abcd"| }\n', { banner: false });
  assert.equal(small.ok, true, JSON.stringify(small.diagnostics));
  assert.match(small.d2, /v: "abcd"/);
});
