/**
 * One D2 worker for the life of the web extension.
 * The wasm bytes are the copy already packaged for the desktop fallback.
 */

import * as vscode from "vscode";
import { connectD2, createEngineCache } from "../../../src/d2-session.ts";

interface WorkerLike {
  postMessage(message: unknown): void;
  terminate(): void;
  onmessage: ((event: { data: unknown }) => void) | null;
  onerror: ((event: { message?: string }) => void) | null;
}
import type { WasmD2 } from "../../../src/render-wasm.ts";

let extensionContext: vscode.ExtensionContext | undefined;

const cache = createEngineCache((onDead) => {
  const context = extensionContext;
  if (!context) return Promise.reject(new Error("d2t: the extension is not active"));
  return start(context, onDead);
});

export function loadBrowserD2(context: vscode.ExtensionContext): Promise<WasmD2> {
  extensionContext = context;
  return cache.load();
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

async function start(context: vscode.ExtensionContext, onDead: () => void): Promise<WasmD2> {
  const wasmUri = vscode.Uri.joinPath(context.extensionUri, "dist", "d2", "wasm", "d2.wasm");
  const workerUri = vscode.Uri.joinPath(context.extensionUri, "dist", "d2", "browser", "worker.js");
  const wasm = await readBytes(wasmUri);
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
