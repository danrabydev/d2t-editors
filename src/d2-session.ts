/**
 * Talks to the packaged `@d2lang/d2` browser worker.
 *
 * The worker is a module script, not a blob URL. The same `d2.wasm` the Node
 * build reads is posted once on `init`. Later calls reuse that worker.
 * This module does not import Node.
 */

import type { WasmCompileInput, WasmCompileOptions, WasmD2, WasmValidationReport } from "./render-wasm.ts";

export interface D2WorkerPort {
  postMessage(message: unknown): void;
  terminate(): void;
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

export function createEngineCache<T>(start: (onDead: () => void) => Promise<T>) {
  let pending: Promise<T> | undefined;
  return {
    load(): Promise<T> {
      if (!pending) {
        pending = start(() => {
          pending = undefined;
        }).catch((err) => {
          pending = undefined;
          throw err;
        });
      }
      return pending;
    },
  };
}

export function connectD2(worker: D2WorkerPort, wasm: Uint8Array, options?: { timeoutMs?: number; onDead?: () => void }): Promise<WasmD2> {
  const pending = new Map<number, { resolve: (value: unknown) => void; reject: (err: Error) => void }>();
  let nextId = 1;
  let settled = false;
  let dead = false;
  let ready!: () => void;
  let failed!: (err: Error) => void;
  const timeoutMs = options?.timeoutMs ?? DEFAULT_TIMEOUT_MS;

  let initTimer: ReturnType<typeof setTimeout> | undefined;
  const clearInit = () => {
    if (initTimer) clearTimeout(initTimer);
    initTimer = undefined;
  };
  const failAll = (err: Error) => {
    if (dead) return;
    dead = true;
    clearInit();
    try {
      worker.terminate();
    } catch {
      /* already gone */
    }
    options?.onDead?.();
    if (!settled) {
      settled = true;
      failed(err);
    }
    for (const waiter of pending.values()) waiter.reject(err);
    pending.clear();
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
    dispose: async () => {
      worker.terminate();
    },
  }));

  function normalize(input: string | WasmCompileInput, options?: WasmCompileOptions): WasmCompileInput {
    if (typeof input === "string") return { fs: { index: input }, options };
    return { ...input, options: { ...options, ...input.options } };
  }
}
