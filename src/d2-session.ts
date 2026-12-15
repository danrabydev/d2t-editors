/**
 * Talks to the packaged `@d2lang/d2` browser worker.
 *
 * The worker is a module script, not a blob URL. The same `d2.wasm` the Node
 * build reads is posted once on `init`. Later calls reuse that worker until
 * {@link reuseEngine} retires it. This module does not import Node.
 */

import type { WasmCompileInput, WasmCompileOptions, WasmD2, WasmValidationReport } from "./render-wasm.ts";

export interface D2WorkerPort {
  postMessage(message: unknown): void;
  /** Node's `worker.terminate()` resolves when the thread has exited. */
  terminate(): void | Promise<void>;
  onmessage: ((event: { data: unknown }) => void) | null;
  onerror: ((event: { message?: string }) => void) | null;
}

interface Reply {
  id?: number;
  type?: string;
  data?: unknown;
  error?: string;
}

const DEFAULT_TIMEOUT_MS = 30_000;

/**
 * How many render, format, or validate calls one worker handles.
 * The packaged renderer never shrinks its WASM memory, and a new instance
 * reserves a multi-gigabyte address range, so a fresh worker replaces the
 * old one only after the old `terminate` has finished.
 */
export const RENDERER_REUSE_CALLS = 8;

export function createEngineCache<T>(start: (onDead: (stopped?: Promise<void> | void) => void) => Promise<T>) {
  let pending: Promise<T> | undefined;
  let closing: Promise<void> = Promise.resolve();
  let generation = 0;
  return {
    load(): Promise<T> {
      if (pending) return pending;
      const generationAtStart = ++generation;
      const run = closing.then(() =>
        start((stopped) => {
          if (generation === generationAtStart) pending = undefined;
          closing = Promise.resolve(stopped).then(
            () => undefined,
            () => undefined,
          );
        }),
      );
      pending = run.then(
        (value) => value,
        (err) => {
          if (generation === generationAtStart) pending = undefined;
          throw err;
        },
      );
      return pending;
    },
  };
}

export function connectD2(worker: D2WorkerPort, wasm: Uint8Array, options?: { timeoutMs?: number; onDead?: (stopped?: Promise<void>) => void }): Promise<WasmD2> {
  const pending = new Map<number, { resolve: (value: unknown) => void; reject: (err: Error) => void }>();
  let nextId = 1;
  let settled = false;
  let dead = false;
  let ready!: () => void;
  let failed!: (err: Error) => void;
  let closing: Promise<void> = Promise.resolve();
  const timeoutMs = options?.timeoutMs ?? DEFAULT_TIMEOUT_MS;

  let initTimer: ReturnType<typeof setTimeout> | undefined;
  const clearInit = () => {
    if (initTimer) clearTimeout(initTimer);
    initTimer = undefined;
  };
  const failAll = (err: Error): Promise<void> => {
    if (dead) return closing;
    dead = true;
    clearInit();
    let stopped: Promise<void>;
    try {
      stopped = Promise.resolve(worker.terminate()).then(
        () => undefined,
        () => undefined,
      );
    } catch {
      stopped = Promise.resolve();
    }
    closing = stopped;
    worker.onmessage = null;
    worker.onerror = null;
    options?.onDead?.(stopped);
    if (!settled) {
      settled = true;
      failed(err);
    }
    for (const waiter of pending.values()) waiter.reject(err);
    pending.clear();
    return stopped;
  };
  const opened = new Promise<void>((resolve, reject) => {
    ready = resolve;
    failed = reject;
  });

  worker.onmessage = (event) => {
    const message = event.data as Reply;
    if (!message || typeof message !== "object") return;
    if (message.type === "ready") {
      if (!settled) {
        settled = true;
        clearInit();
        ready();
      }
      return;
    }
    if (message.id == null) {
      if (message.type === "error" && !settled) failAll(new Error(message.error || "D2 worker failed to start"));
      return;
    }
    const waiter = pending.get(message.id);
    if (!waiter) return;
    pending.delete(message.id);
    if (message.type === "result") waiter.resolve(message.data);
    else waiter.reject(new Error(message.error || "D2 worker request failed"));
  };
  worker.onerror = (event) => {
    failAll(new Error(event.message || "D2 worker failed"));
  };

  worker.postMessage({ type: "init", data: { wasm, wasmExecContent: null } });
  initTimer = setTimeout(() => failAll(new Error("D2 worker timed out")), timeoutMs);

  const send = async (type: string, data: unknown): Promise<unknown> => {
    await opened;
    if (dead) throw new Error("D2 worker is no longer running");
    const id = nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        failAll(new Error("D2 worker timed out"));
      }, timeoutMs);
      pending.set(id, {
        resolve: (value) => {
          clearTimeout(timer);
          resolve(value);
        },
        reject: (err) => {
          clearTimeout(timer);
          reject(err);
        },
      });
      try {
        worker.postMessage({ id, type, data });
      } catch (err) {
        clearTimeout(timer);
        pending.delete(id);
        reject(err instanceof Error ? err : new Error(String(err)));
      }
    });
  };

  return opened.then(() => ({
    renderSVG: (input, options) => send("renderSVG", normalize(input, options)) as Promise<string>,
    format: (source) => send("format", source) as Promise<string>,
    validate: (input, options) => send("validate", normalize(input, options)) as Promise<WasmValidationReport>,
    dispose: () => failAll(new Error("D2 worker is no longer running")),
  }));

  function normalize(input: string | WasmCompileInput, options?: WasmCompileOptions): WasmCompileInput {
    if (typeof input === "string") return { fs: { index: input }, options };
    return { ...input, options: { ...options, ...input.options } };
  }
}

function workerGone(err: unknown): boolean {
  const message = err instanceof Error ? err.message : "";
  return message === "D2 worker is no longer running" || message === "D2 worker timed out" || message === "D2 worker failed" || /terminated/i.test(message);
}

export interface ReusedRenderer extends WasmD2 {
  /** Workers that have been created and not yet finished terminating. */
  instances(): number;
  /** True after {@link ReusedRenderer.release}. Recycle does not set this. */
  released(): boolean;
  /**
   * Clear a temporary close. A call after {@link ReusedRenderer.release} does nothing:
   * deactivate must not grow a new worker.
   */
  reopen(): void;
  /** Terminate the current worker and refuse every later start, including `reopen`. */
  release(): Promise<void>;
}

/**
 * One WASM worker for every caller.
 * The next worker is not constructed until the previous `terminate` settles,
 * so two address-space reservations are not held at once.
 */
export function reuseEngine(start: (onDead: (stopped?: Promise<void> | void) => void) => Promise<WasmD2>, calls = RENDERER_REUSE_CALLS): ReusedRenderer {
  let current: Promise<WasmD2> | undefined;
  let closing: Promise<void> = Promise.resolve();
  let tail: Promise<unknown> = Promise.resolve();
  let used = 0;
  let live = 0;
  let closed = false;
  /** Set by {@link ReusedRenderer.release}. `reopen` cannot undo it. Recycle does not set it. */
  let sealed = false;
  let generation = 0;

  const enqueue = <T>(run: () => Promise<T>): Promise<T> => {
    const next = tail.then(run, run);
    tail = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  };

  const noteDead = (gen: number, stopped: Promise<void> | void, counted: { on: boolean }) => {
    if (generation !== gen) return;
    current = undefined;
    const done = Promise.resolve(stopped).then(
      () => {
        if (!counted.on) return;
        counted.on = false;
        live = Math.max(0, live - 1);
      },
      () => {
        if (!counted.on) return;
        counted.on = false;
        live = Math.max(0, live - 1);
      },
    );
    closing = done.then(
      () => undefined,
      () => undefined,
    );
  };

  const obtain = async (): Promise<WasmD2> => {
    await closing;
    if (current) return current;
    const gen = ++generation;
    const counted = { on: false };
    let pending!: Promise<WasmD2>;
    pending = start((stopped) => noteDead(gen, stopped, counted)).then((engine) => {
      if (generation === gen && current === pending) {
        counted.on = true;
        live += 1;
      }
      return engine;
    });
    current = pending;
    pending.catch(() => {
      if (generation === gen) current = undefined;
    });
    return pending;
  };

  const drop = async () => {
    const gen = generation;
    const pending = current;
    current = undefined;
    used = 0;
    if (!pending) {
      await closing;
      return;
    }
    const engine = await pending.catch(() => undefined);
    if (engine && generation === gen) await engine.dispose();
    await closing;
  };

  const call = <T>(op: (engine: WasmD2) => Promise<T>): Promise<T> =>
    enqueue(async () => {
      if (closed) throw new Error("d2t renderer was released");
      if (used >= calls) await drop();
      const engine = await obtain();
      const gen = generation;
      try {
        return await op(engine);
      } catch (err) {
        if (workerGone(err)) await drop();
        throw err;
      } finally {
        if (generation === gen && current) used += 1;
      }
    });

  return {
    instances: () => live,
    released: () => sealed,
    reopen() {
      if (sealed) return;
      closed = false;
    },
    release() {
      sealed = true;
      closed = true;
      return enqueue(() => drop());
    },
    renderSVG: (input, options) => call((engine) => engine.renderSVG(input, options)),
    format: (source) =>
      call((engine) => {
        if (!engine.format) return Promise.reject(new Error("the bundled renderer cannot format"));
        return engine.format(source);
      }),
    validate: (input, options) =>
      call((engine) => {
        if (!engine.validate) return Promise.reject(new Error("the bundled renderer cannot validate"));
        return engine.validate(input, options);
      }),
    dispose: () => enqueue(() => drop()),
  };
}
