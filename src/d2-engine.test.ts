import assert from "node:assert/strict";
import { test } from "node:test";
import { RENDERER_REUSE_CALLS, reuseEngine } from "./d2-session.ts";
import type { WasmD2 } from "./render-wasm.ts";

test("recycle keeps a single worker and terminates it before the next", async () => {
  let live = 0;
  let max = 0;
  let starts = 0;
  const engine = reuseEngine((onDead) => {
    starts += 1;
    live += 1;
    max = Math.max(max, live);
    let gone = false;
    const api: WasmD2 = {
      async renderSVG() {
        return "<svg></svg>";
      },
      async format(source) {
        return source;
      },
      async validate() {
        return { valid: true, diagnostics: [] };
      },
      async dispose() {
        if (gone) return;
        gone = true;
        live -= 1;
        onDead(Promise.resolve());
      },
    };
    return Promise.resolve(api);
  }, 4);
  for (let i = 0; i < 10; i++) assert.equal(await engine.renderSVG("a -> b"), "<svg></svg>");
  assert.equal(max, 1);
  assert.equal(live, 1);
  assert.equal(engine.instances(), 1);
  // 10 calls, a new worker on calls 5 and 9.
  assert.equal(starts, 3);
  await engine.release();
  assert.equal(live, 0);
  assert.equal(engine.instances(), 0);
  assert.equal(engine.released(), true);
  await assert.rejects(engine.renderSVG("a"), /released/);
});

test("release is final: reopen does not construct another worker", async () => {
  let starts = 0;
  const engine = reuseEngine((onDead) => {
    starts += 1;
    const api: WasmD2 = {
      async renderSVG() {
        return "<svg></svg>";
      },
      async dispose() {
        onDead(Promise.resolve());
      },
    };
    return Promise.resolve(api);
  }, 2);
  assert.equal(await engine.renderSVG("a"), "<svg></svg>");
  assert.equal(await engine.renderSVG("b"), "<svg></svg>");
  assert.equal(await engine.renderSVG("c"), "<svg></svg>");
  assert.equal(starts, 2, "recycle still replaces the worker before release");
  const released = engine.release();
  await released;
  engine.reopen();
  await assert.rejects(engine.renderSVG("d"), /released/);
  assert.equal(starts, 2);
  assert.equal(engine.instances(), 0);
  assert.equal(engine.released(), true);
});

test("the next worker is not created until terminate finishes", async () => {
  let starts = 0;
  let release: (() => void) | undefined;
  const engine = reuseEngine((onDead) => {
    starts += 1;
    const api: WasmD2 = {
      async renderSVG() {
        return "<svg></svg>";
      },
      async dispose() {
        await new Promise<void>((resolve) => {
          release = resolve;
        });
        onDead(Promise.resolve());
      },
    };
    return Promise.resolve(api);
  }, 1);
  assert.equal(await engine.renderSVG("a"), "<svg></svg>");
  const second = engine.renderSVG("b");
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(starts, 1);
  assert.equal(engine.instances(), 1);
  const finish = release;
  assert.ok(finish);
  finish();
  assert.equal(await second, "<svg></svg>");
  assert.equal(starts, 2);
  assert.equal(engine.instances(), 1);
  const stopping = engine.release();
  await new Promise((resolve) => setImmediate(resolve));
  assert.ok(release);
  release();
  await stopping;
  assert.equal(engine.instances(), 0);
});

test("format and validate share the render worker", async () => {
  let starts = 0;
  const engine = reuseEngine((onDead) => {
    starts += 1;
    const api: WasmD2 = {
      async renderSVG() {
        return "<svg></svg>";
      },
      async format(source) {
        return source;
      },
      async validate() {
        return { valid: true, diagnostics: [] };
      },
      async dispose() {
        onDead(Promise.resolve());
      },
    };
    return Promise.resolve(api);
  }, RENDERER_REUSE_CALLS);
  assert.equal(await engine.format?.("a -> b"), "a -> b");
  assert.deepEqual(await engine.validate?.("a -> b"), { valid: true, diagnostics: [] });
  assert.equal(starts, 1);
  await engine.release();
  assert.equal(engine.instances(), 0);
});
