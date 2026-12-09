import assert from "node:assert/strict";
import { test } from "node:test";
import { peelTemplates, templateSites } from "../../../src/templates.ts";
import {
  defaultCodeLensSettings,
  parseCodeLensSettings,
  showCodeLens,
  type CodeLensKind,
  type CodeLensSettings,
} from "../src/code-lens.ts";

const all: CodeLensSettings = { ...defaultCodeLensSettings };

function kinds(settings: CodeLensSettings): Record<string, boolean> {
  const out: Record<string, boolean> = {};
  for (const kind of ["edit", "missing"] as CodeLensKind[]) {
    out[`${kind}-top`] = showCodeLens(kind, false, settings);
    out[`${kind}-nested`] = showCodeLens(kind, true, settings);
  }
  return out;
}

test("defaults show every lens, including a warning and a call inside a template", () => {
  assert.deepEqual(parseCodeLensSettings({}), all);
  assert.deepEqual(kinds(all), {
    "edit-top": true,
    "edit-nested": true,
    "missing-top": true,
    "missing-nested": true,
  });
});

test("codeLens.enabled false hides every lens", () => {
  const off = parseCodeLensSettings({ enabled: false, level: "all", edit: true, missing: true });
  assert.deepEqual(kinds(off), {
    "edit-top": false,
    "edit-nested": false,
    "missing-top": false,
    "missing-nested": false,
  });
});

test("codeLens.level off hides every lens even when the master switch is on", () => {
  const off = parseCodeLensSettings({ enabled: true, level: "off" });
  assert.equal(showCodeLens("edit", false, off), false);
  assert.equal(showCodeLens("missing", false, off), false);
});

test("codeLens.level minimal keeps only the jump lens on calls outside a template", () => {
  const minimal = parseCodeLensSettings({ level: "minimal" });
  assert.deepEqual(kinds(minimal), {
    "edit-top": true,
    "edit-nested": false,
    "missing-top": false,
    "missing-nested": false,
  });
  assert.equal(showCodeLens("edit", false, parseCodeLensSettings({ level: "minimal", edit: false })), false);
});

test("codeLens.edit false hides the jump lens and leaves the warning", () => {
  const editOff = parseCodeLensSettings({ edit: false });
  assert.equal(showCodeLens("edit", false, editOff), false);
  assert.equal(showCodeLens("missing", false, editOff), true);
  assert.equal(showCodeLens("missing", true, editOff), true);
});

test("codeLens.missing false hides the warning lens and leaves the jump", () => {
  const missingOff = parseCodeLensSettings({ missing: false });
  assert.equal(showCodeLens("missing", false, missingOff), false);
  assert.equal(showCodeLens("edit", false, missingOff), true);
  assert.equal(showCodeLens("edit", true, missingOff), true);
});

test("an unknown level stays on all", () => {
  assert.equal(parseCodeLensSettings({ level: "loud" }).level, "all");
  assert.equal(parseCodeLensSettings({ level: "" }).level, "all");
});

test("a call inside a template body is nested and a diagram call is not", () => {
  const src = `vars: {
  templates: {
    inner: { x: 1 }
    outer: { [[inner]] }
  }
}
[[outer]]
[[missing]]
`;
  const cuts = peelTemplates(src).cuts;
  const nested = (offset: number) => cuts.some((cut) => offset >= cut.start && offset < cut.end);
  const sites = templateSites(src);
  const inner = sites.find((site) => site.name === "inner");
  const outer = sites.find((site) => site.name === "outer");
  const missing = sites.find((site) => site.name === "missing");
  assert.ok(inner && nested(inner.start));
  assert.ok(outer && !nested(outer.start));
  assert.ok(missing && missing.definition < 0 && !nested(missing.start));
  const minimal = parseCodeLensSettings({ level: "minimal" });
  assert.equal(showCodeLens(inner.definition < 0 ? "missing" : "edit", nested(inner.start), minimal), false);
  assert.equal(showCodeLens("edit", nested(outer.start), minimal), true);
  assert.equal(showCodeLens("missing", nested(missing.start), minimal), false);
});
