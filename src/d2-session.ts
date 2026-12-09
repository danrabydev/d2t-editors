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

export function connectD2(worker: D2WorkerPort, wasm: Uint8Array): Promise<WasmD2> {
  const pending = new Map<number, { resolve: (value: unknown) => void; reject: (err: Error) => void }>();
  let nextId = 1;
  let settled = false;
  let ready!: () => void;
  let failed!: (err: Error) => void;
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
        ready();
      }
      return;
    }
    if (message.id == null) {
      if (message.type === "error" && !settled) {
        settled = true;
        failed(new Error(message.error || "D2 worker failed to start"));
      }
      return;
    }
    const waiter = pending.get(message.id);
    if (!waiter) return;
    pending.delete(message.id);
    if (message.type === "result") waiter.resolve(message.data);
    else waiter.reject(new Error(message.error || "D2 worker request failed"));
  };
  worker.onerror = (event) => {
    const err = new Error(event.message || "D2 worker failed");
    if (!settled) {
      settled = true;
      failed(err);
    }
    for (const waiter of pending.values()) waiter.reject(err);
    pending.clear();
  };

  worker.postMessage({ type: "init", data: { wasm, wasmExecContent: null } });

  const send = async (type: string, data: unknown): Promise<unknown> => {
    await opened;
    const id = nextId++;
    return new Promise((resolve, reject) => {
      pending.set(id, { resolve, reject });
      try {
        worker.postMessage({ id, type, data });
      } catch (err) {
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
