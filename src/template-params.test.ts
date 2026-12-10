import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { suggest } from "./complete.ts";
import { compile } from "./compiler.ts";
import { REQUIRE_D2, TEST_D2 } from "./d2-bin.test-util.ts";
import { templateSites } from "./templates.ts";

function compiled(src: string) {
  const out = compile(src.endsWith("\n") ? src : `${src}\n`, { banner: false });
  return out;
}

const body = `vars: {
  templates: {
    step-slot(from, to, col, row=0): {
      [[from]] -> [[to]]
      left: [[col]]
      top: [[row]]
      n: [[1]]
    }
    plain: {
      x: [[1]]
    }
  }
}
`;

test("a signature accepts names, numbers, defaults, and named calls", () => {
  const out = compiled(`${body}
[[step-slot, qa, review, 2]]
[[step-slot, to:review, from:qa, col:3]]
`);
  assert.equal(out.ok, true, JSON.stringify(out.diagnostics));
  assert.match(out.d2, /qa -> review/);
  assert.match(out.d2, /left: 2/);
  assert.match(out.d2, /top: 0/);
  assert.match(out.d2, /n: qa/);
  assert.match(out.d2, /left: 3/);
  assert.equal(out.d2.includes("[["), false);
});

test("a template without a signature still treats from:a as text", () => {
  const out = compiled(`${body}
[[plain, from:a]]
`);
  assert.equal(out.ok, true, JSON.stringify(out.diagnostics));
  assert.match(out.d2, /x: "from:a"/);
});

test("unknown and missing parameters name the template and the parameter", () => {
  const unknown = compiled(`${body}
[[step-slot, x:qa, to:review, col:1]]
`);
  assert.equal(unknown.ok, false);
  assert.ok(unknown.diagnostics.some((d) => d.message === 'Unknown parameter [[x]] in "step-slot"'));

  const missing = compiled(`${body}
[[step-slot, to:review]]
`);
  assert.equal(missing.ok, false);
  assert.ok(missing.diagnostics.some((d) => d.message === "Missing parameter [[from]]"));
  assert.ok(missing.diagnostics.some((d) => d.message === "Missing parameter [[col]]"));
});

test("[[1]] and [[from]] inside a calc use the declared parameter", () => {
  const out = compiled(`vars: {
  slotWidth: 100
  templates: {
    step-slot(col, row=0): {
      left: |calc \${slotWidth} * [[col]]|
      top: |calc \${slotWidth} * [[1]]|
    }
  }
}
[[step-slot, 2]]
`);
  assert.equal(out.ok, true, JSON.stringify(out.diagnostics));
  assert.match(out.d2, /left: 200/);
  assert.match(out.d2, /top: 200/);
});

test("a nested template call inside a signed body still expands", () => {
  const out = compiled(`vars: {
  templates: {
    chip: { shape: circle }
    step-slot(from): {
      label: [[from]]
      [[chip]]
    }
  }
}
[[step-slot, qa]]
`);
  assert.equal(out.ok, true, JSON.stringify(out.diagnostics));
  assert.match(out.d2, /label: qa/);
  assert.match(out.d2, /shape: circle/);
});

test("completion offers the signature and the parameter names", () => {
  const src = `${body}[[step`;
  const names = suggest(src, src.length).map((item) => `${item.label} ${item.detail}`);
  assert.ok(names.some((item) => item.startsWith("step-slot step-slot(from, to, col, row=0)")));

  const call = `${body}[[step-slot, fr`;
  const args = suggest(call, call.length).map((item) => item.label);
  assert.ok(args.includes("from"));
  assert.equal(args.includes("plain"), false);

  const hole = `vars: {
  templates: {
    step-slot(from, to): {
      [[fr
    }
  }
}
`;
  const holes = suggest(hole, hole.indexOf("[[fr") + "[[fr".length).map((item) => item.label);
  assert.deepEqual(holes, ["from"]);
});

test("an imported signature keeps its parameter names", () => {
  const lib = `vars: {
  templates: {
    step-slot(from, row=0): {
      label: [[from]]
      top: [[row]]
    }
  }
}
`;
  const app = `...@lib.d2t
[[step-slot, from:qa]]
`;
  const files: Record<string, string> = { "/proj/lib.d2t": lib, "/proj/app.d2t": app };
  const posix = (file: string) => file.replace(/^[A-Za-z]:/, "").replace(/\\/g, "/");
  const out = compile(app, {
    filename: "/proj/app.d2t",
    banner: false,
    readFile: (file) => (files[posix(file)] ? { ok: true, text: files[posix(file)] } : { ok: false, reason: "missing" }),
  });
  assert.equal(out.ok, true, JSON.stringify(out.diagnostics));
  assert.match(out.d2, /label: qa/);
  assert.match(out.d2, /top: 0/);
});

test("a named hole inside quotes unwraps like a numeric hole", () => {
  const out = compiled(`vars: {
  templates: {
    step(from, to): {
      [[from]] -> [[to]]: "[[from]]"
      same: "[[1]]"
    }
  }
}
[[step, qa.test, cyber.review]]
`);
  assert.equal(out.ok, true, JSON.stringify(out.diagnostics));
  assert.match(out.d2, /"qa\.test" -> "cyber\.review": "qa\.test"/);
  assert.match(out.d2, /same: "qa\.test"/);
  assert.equal(out.d2.includes('""'), false);
  if (!TEST_D2) {
    assert.equal(REQUIRE_D2, false, "D2T_REQUIRE_D2=1 but no runnable d2 was found");
    return;
  }
  const dir = mkdtempSync(join(tmpdir(), "d2t-named-"));
  const file = join(dir, "edge.d2");
  writeFileSync(file, out.d2);
  const validated = spawnSync(TEST_D2, ["validate", file], { encoding: "utf8" });
  assert.equal(validated.status, 0, `${out.d2}\n${validated.stdout}\n${validated.stderr}`);
});

test("a template parameter can be a sub-map", () => {
  const out = compiled(`vars: {
  teams: [{name: Core; lead: {name: Ann}}]
  templates: {
    card(lead): {
      label: [[lead.name]]
    }
  }
}
[[for t in teams]]
[[card, [[t.lead]]]]
[[end]]
`);
  assert.equal(out.ok, true, JSON.stringify(out.diagnostics));
  assert.match(out.d2, /label: Ann/);
});

test("hover records the signature on the call", () => {
  const src = `${body}[[step-slot, qa, review, 1]]\n`;
  const site = templateSites(src).find((item) => item.name === "step-slot");
  assert.equal(site?.signature, "step-slot(from, to, col, row=0)");
  assert.match(site?.expanded ?? "", /qa -> review/);
});
