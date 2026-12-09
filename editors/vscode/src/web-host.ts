/**
 * Shared workspace host for the web extension and its preview.
 * File reads go through `vscode.workspace.fs`.
 */

import * as vscode from "vscode";
import { insideAnyRoot, type Host, type LogLevel, type ReadResult } from "../../../src/host.ts";
import { containingRoot, createWorkspaceHost, readWorkspaceBytes, readWorkspaceHost, type WorkspaceReader } from "../../../src/host-workspace.ts";
import { normalizeUri } from "../../../src/resource-path.ts";

export interface ReadOverlay {
  uri: string;
  text: string;
}

export function statWorkspace(uri: string) {
  return reader.stat(uri);
}

const reader: WorkspaceReader = {
  async stat(uri) {
    const stat = await vscode.workspace.fs.stat(vscode.Uri.parse(uri));
    return { type: stat.type, size: stat.size };
  },
  readFile(uri) {
    return Promise.resolve(vscode.workspace.fs.readFile(vscode.Uri.parse(uri)));
  },
};

let writeLog: (level: LogLevel, message: string) => void = () => undefined;

export function setWorkspaceLog(log: (level: LogLevel, message: string) => void) {
  writeLog = log;
}

export function extensionHost(): Host {
  return createWorkspaceHost({
    folders: () => (vscode.workspace.workspaceFolders ?? []).map((folder) => ({ uri: folder.uri.toString() })),
    trusted: () => vscode.workspace.isTrusted,
    inspectSharedRoots: () => vscode.workspace.getConfiguration("d2t").inspect<string[]>("sharedRoots"),
    canRead: () => true,
    log: (level, message) => writeLog(level, message),
  });
}

function textFor(resource: string, overlay?: ReadOverlay): string | undefined {
  const want = normalizeUri(resource);
  if (overlay && normalizeUri(overlay.uri) === want) return overlay.text;
  const doc = vscode.workspace.textDocuments.find((item) => normalizeUri(item.uri.toString()) === want);
  return doc?.getText();
}

/** Raw bytes for a binary icon. Text reads stay on {@link readThrough}. */
export async function readBytesThrough(host: Host, resource: string): Promise<Uint8Array | undefined> {
  const root = containingRoot(host.roots(), resource);
  if (!root) return undefined;
  const got = await readWorkspaceBytes(reader, root, resource);
  return got.ok ? got.bytes : undefined;
}

export async function readThrough(host: Host, resource: string, overlay?: ReadOverlay): Promise<ReadResult> {
  const open = textFor(resource, overlay);
  const got = await readWorkspaceHost(host, reader, resource);
  if (open === undefined) return got;
  if (got.ok || (!got.ok && got.reason === "missing" && insideAnyRoot(host, host.path.normalize(resource)))) return { ok: true, text: open };
  if (!got.ok && got.reason === "missing") return { ok: false, reason: "outside" };
  return got;
}

export function resourceId(uri: vscode.Uri): string {
  return uri.toString();
}
