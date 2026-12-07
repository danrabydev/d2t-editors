import assert from "node:assert/strict";
import { test } from "node:test";
import { d2tForStylesheet, isD2cssFile, isD2tFile, parseCompileOn, shouldCompile, siblingName, type CompileOn, type Trigger } from "../src/policy.ts";

const triggers: Trigger[] = ["type", "save", "disk", "startup", "dependent", "settings", "manual"];
const table = (compileOn: CompileOn, watch: boolean, open: boolean) =>
  Object.fromEntries(triggers.map((t) => [t, shouldCompile(t, { compileOn, watch }, open)]));

test("compileOn=change compiles as you type, on save, and on disk changes", () => {
  assert.deepEqual(table("change", true, true), { type: true, save: true, disk: true, startup: true, dependent: true, settings: true, manual: true });
});

test("compileOn=save does not compile while typing", () => {
  const t = table("save", true, true);
  assert.equal(t.type, false);
  assert.equal(t.save, true);
  assert.equal(t.disk, true);
});

test("compileOn=off only compiles on request", () => {
  for (const open of [true, false]) {
    const t = table("off", true, open);
    for (const trigger of triggers) assert.equal(t[trigger], trigger === "manual", trigger);
  }
});

test("watch=false limits automatic compiles to open files", () => {
  const closed = table("change", false, false);
  assert.deepEqual([closed.disk, closed.startup, closed.dependent, closed.settings, closed.manual], [false, false, false, false, true]);
  const open = table("change", false, true);
  assert.deepEqual([open.type, open.save, open.disk, open.startup, open.dependent], [true, true, false, true, true]);
});

test("the default and unknown compileOn values are off, because the preview replaces auto-compile", () => {
  assert.equal(parseCompileOn(undefined), "off");
  assert.equal(parseCompileOn("always"), "off");
  assert.equal(parseCompileOn("save"), "save");
  assert.equal(parseCompileOn("change"), "change");
  assert.equal(parseCompileOn("off"), "off");
});

test("extension matching and the sibling name ignore case", () => {
  assert.ok(isD2tFile("/p/a.d2t") && isD2tFile("C:\\p\\A.D2T") && isD2tFile("x.D2t"));
  assert.ok(!isD2tFile("/p/a.d2") && !isD2tFile("/p/a.d2t.map.json") && !isD2tFile("/p/d2t"));
  assert.equal(siblingName("/p/My Diagram.d2t"), "My Diagram.d2");
  assert.equal(siblingName("C:\\p\\A.D2T"), "A.d2");
  assert.equal(siblingName("/p/a.d2t.d2t"), "a.d2t.d2");
});

test("a stylesheet names the sibling .d2t", () => {
  assert.equal(isD2cssFile("/p/index.d2css"), true);
  assert.equal(isD2cssFile("/p/index.D2CSS"), true);
  assert.equal(isD2cssFile("/p/index.d2t"), false);
  assert.equal(d2tForStylesheet("/p/index.d2css"), "/p/index.d2t");
  assert.equal(d2tForStylesheet("C:\\p\\App.D2CSS"), "C:\\p\\App.d2t");
  assert.equal(d2tForStylesheet("/p/index.d2t"), null);
});
