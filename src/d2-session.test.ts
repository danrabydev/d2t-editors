import assert from "node:assert/strict";
import { test } from "node:test";
import { connectD2, createEngineCache, type D2WorkerPort } from "./d2-session.ts";

class FakeWorker implements D2WorkerPort {
  sent: unknown[] = [];
  onmessage: ((event: { data: unknown }) => void) | null = null;
  onerror: ((event: { message?: string }) => void) | null = null;
  postMessage(message: unknown) {
    this.sent.push(message);
    const msg = message as { type?: string; id?: number; data?: unknown };
    if (msg.type === "init") {
      queueMicrotask(() => this.onmessage?.({ data: { type: "ready" } }));
      return;
    }
    queueMicrotask(() => {
      if (msg.type === "format") this.onmessage?.({ data: { id: msg.id, type: "result", data: "formatted\n" } });
      else if (msg.type === "validate") this.onmessage?.({ data: { id: msg.id, type: "result", data: { valid: true, diagnostics: [] } } });
      else if (msg.type === "renderSVG") this.onmessage?.({ data: { id: msg.id, type: "result", data: "<svg></svg>" } });
      else this.onmessage?.({ data: { id: msg.id, type: "error", error: "unknown" } });
    });
  }
  terminate() {}
}

test("the worker is initialized once and format, validate, and render reuse it", async () => {
  const worker = new FakeWorker();
  const wasm = new Uint8Array([1, 2, 3]);
  const engine = await connectD2(worker, wasm);
  const init = worker.sent[0] as { type: string; data: { wasm: Uint8Array; wasmExecContent: null } };
  assert.equal(init.type, "init");
  assert.equal(init.data.wasm, wasm);
  assert.equal(init.data.wasmExecContent, null);
  assert.equal(await engine.format?.("a->b"), "formatted\n");
  assert.deepEqual(await engine.validate?.("a->b"), { valid: true, diagnostics: [] });
  assert.equal(await engine.renderSVG("a->b"), "<svg></svg>");
  const types = worker.sent.map((message) => (message as { type: string }).type);
  assert.deepEqual(types, ["init", "format", "validate", "renderSVG"]);
  const render = worker.sent[3] as { data: { fs: Record<string, string>; inputPath?: string } };
  assert.equal(render.data.fs.index, "a->b");
});

test("init that never becomes ready times out, and the next load starts a fresh worker", async () => {
  let starts = 0;
  let terminated = 0;
  const cache = createEngineCache((onDead) => {
    starts += 1;
    const worker = new FakeWorker();
    worker.postMessage = (message) => {
      worker.sent.push(message);
    };
    const stop = worker.terminate.bind(worker);
    worker.terminate = () => {
      terminated += 1;
      stop();
    };
    return connectD2(worker, new Uint8Array([1]), { timeoutMs: 30, onDead });
  });
  await assert.rejects(cache.load(), /timed out/);
  assert.equal(terminated, 1);
  await assert.rejects(cache.load(), /timed out/);
  assert.equal(starts, 2);
  assert.equal(terminated, 2);
});

test("a request timeout terminates the worker and the next cached load starts another", async () => {
  let starts = 0;
  let terminated = 0;
  const cache = createEngineCache((onDead) => {
    starts += 1;
    const worker = new FakeWorker();
    worker.postMessage = (message) => {
      worker.sent.push(message);
      const msg = message as { type?: string };
      if (msg.type === "init") queueMicrotask(() => worker.onmessage?.({ data: { type: "ready" } }));
    };
    const stop = worker.terminate.bind(worker);
    worker.terminate = () => {
      terminated += 1;
      stop();
    };
    return connectD2(worker, new Uint8Array([1]), { timeoutMs: 20, onDead });
  });
  const engine = await cache.load();
  const format = engine.format;
  assert.ok(format);
  await assert.rejects(format("a->b"), /timed out/);
  assert.equal(terminated, 1);
  await cache.load();
  assert.equal(starts, 2);
});

test("a new worker waits until the previous terminate finishes", async () => {
  let release: (() => void) | undefined;
  let starts = 0;
  const cache = createEngineCache((onDead) => {
    starts += 1;
    const worker = new FakeWorker();
    worker.postMessage = (message) => {
      worker.sent.push(message);
    };
    worker.terminate = () =>
      new Promise<void>((resolve) => {
        release = resolve;
      });
    return connectD2(worker, new Uint8Array([1]), { timeoutMs: 20, onDead });
  });
  const first = cache.load().then(
    () => undefined,
    () => undefined,
  );
  await new Promise((resolve) => setTimeout(resolve, 40));
  assert.equal(starts, 1);
  let secondSettled = false;
  const second = cache.load().then(
    () => {
      secondSettled = true;
    },
    () => {
      secondSettled = true;
    },
  );
  await new Promise((resolve) => setTimeout(resolve, 30));
  assert.equal(starts, 1, "the replacement waits for terminate");
  assert.equal(secondSettled, false);
  assert.ok(release);
  release();
  await first;
  await second;
  assert.equal(starts, 2);
});

test("a worker error before ready rejects the session", async () => {
  const worker = new FakeWorker();
  worker.postMessage = (message) => {
    worker.sent.push(message);
    queueMicrotask(() => worker.onmessage?.({ data: { type: "error", error: "wasm failed" } }));
  };
  await assert.rejects(connectD2(worker, new Uint8Array()), /wasm failed/);
});
