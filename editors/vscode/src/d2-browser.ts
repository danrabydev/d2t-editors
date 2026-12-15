/**
 * One D2 worker for the life of a web session, replaced after a bounded
 * number of calls and released when the extension deactivates.
 * The wasm bytes are the copy already packaged for the desktop fallback.
 * A new worker is not started until the previous one has finished terminating.
 */

import * as vscode from "vscode";
import { connectD2, reuseEngine, type D2WorkerPort, type ReusedRenderer } from "../../../src/d2-session.ts";
import type { WasmD2 } from "../../../src/render-wasm.ts";

interface WorkerLike extends D2WorkerPort {
  onmessage: ((event: { data: unknown }) => void) | null;
  onerror: ((event: { message?: string }) => void) | null;
}

let extensionContext: vscode.ExtensionContext | undefined;
let wasmBytes: Uint8Array | undefined;
let wasmEpoch = 0;

const engine: ReusedRenderer = reuseEngine((onDead) => {
  const context = extensionContext;
  if (!context) return Promise.reject(new Error("d2t: the extension is not active"));
  return start(context, onDead);
});

export function loadBrowserD2(context: vscode.ExtensionContext): Promise<WasmD2> {
  extensionContext = context;
  if (engine.released()) return Promise.reject(new Error("d2t renderer was released"));
  return Promise.resolve(engine);
}

/** Terminate the worker and drop the cached wasm bytes. */
export function releaseBrowserD2(): Promise<void> {
  wasmEpoch += 1;
  wasmBytes = undefined;
  extensionContext = undefined;
  return engine.release();
}

async function wasmBinary(context: vscode.ExtensionContext): Promise<Uint8Array> {
  if (wasmBytes) return wasmBytes;
  const epoch = wasmEpoch;
  const wasmUri = vscode.Uri.joinPath(context.extensionUri, "dist", "d2", "wasm", "d2.wasm");
  const bytes = await readBytes(wasmUri);
  if (epoch === wasmEpoch) wasmBytes = bytes;
  return bytes;
}

async function readBytes(uri: vscode.Uri): Promise<Uint8Array> {
  try {
    return await vscode.workspace.fs.readFile(uri);
  } catch {
    const response = await fetch(uri.toString());
    if (!response.ok) throw new Error(`could not read ${uri.path}`);
    return new Uint8Array(await response.arrayBuffer());
  }
}

async function start(context: vscode.ExtensionContext, onDead: (stopped?: Promise<void> | void) => void): Promise<WasmD2> {
  const wasm = await wasmBinary(context);
  const workerUri = vscode.Uri.joinPath(context.extensionUri, "dist", "d2", "browser", "worker.js");
  const WorkerCtor = (globalThis as unknown as { Worker: new (url: string) => WorkerLike }).Worker;
  const worker = new WorkerCtor(workerUri.toString());
  return connectD2(
    {
      postMessage: (message) => worker.postMessage(message),
      terminate: () => worker.terminate(),
      set onmessage(handler: ((event: { data: unknown }) => void) | null) {
        worker.onmessage = (event: { data: unknown }) => handler?.({ data: event.data });
      },
      set onerror(handler: ((event: { message?: string }) => void) | null) {
        worker.onerror = (event: { message?: string }) => handler?.({ message: event.message });
      },
    },
    wasm,
    { onDead },
  );
}
