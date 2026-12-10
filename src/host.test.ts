import assert from "node:assert/strict";
import { chmodSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { test } from "node:test";
import { createVsCodeHost } from "./host-vscode.ts";
import { fsHostPath, toFs } from "./fs-resource.ts";
import { readResource, renderWith, sharedRootPaths, sharedRootsFromInspect, type Host, type Renderer } from "./host.ts";
import { fileUriFromPath, isUri } from "./resource-path.ts";
import { createNodeHost } from "./host-node.ts";
import { createWorkspaceHost, FS_DIRECTORY, FS_FILE, FS_SYMLINK, type WorkspaceStat } from "./host-workspace.ts";
import { runHostConformance, runNonFileRootConformance, type HostLayout } from "./host-conformance.ts";

function nodeHost(layout: HostLayout): Host {
  return createNodeHost({
    roots: rootsOf(layout),
    canRead: layout.disk,
    log: () => undefined,
    resolveBinary: async () => ({ bin: null, detail: "not used" }),
  });
}

function vscodeHost(layout: HostLayout): Host {
  return createVsCodeHost({
    folders: () => {
      const folders = [{ uri: pathToFileURL(layout.root).href }];
      if (layout.second) folders.push({ uri: pathToFileURL(layout.second).href });
      return folders;
    },
    trusted: () => true,
    inspectSharedRoots: () =>
      layout.shared
        ? { globalValue: [layout.shared], workspaceValue: [path.join(tmpdir(), "d2t-workspace-should-not-apply")] }
        : { workspaceValue: [path.join(tmpdir(), "d2t-workspace-should-not-apply")] },
    canRead: () => layout.disk,
    fileAccess: () => true,
    log: () => undefined,
    resolveBinary: async () => ({ bin: null, detail: "not used" }),
  });
}

function nodeSyncReader() {
  return {
    stat(uri: string): WorkspaceStat {
      let st;
      try {
        st = lstatSync(fileURLToPath(uri));
      } catch (err) {
        const error = err instanceof Error ? err : new Error(String(err));
        (error as { code?: string }).code = (err as { code?: string }).code;
        throw error;
      }
      let type = 0;
      if (st.isSymbolicLink()) type |= FS_SYMLINK;
      else if (st.isDirectory()) type |= FS_DIRECTORY;
      else if (st.isFile()) type |= FS_FILE;
      return { type, size: st.size };
    },
    readFile(uri: string) {
      return readFileSync(fileURLToPath(uri));
    },
  };
}

function workspaceHost(layout: HostLayout): Host {
  return createWorkspaceHost({
    folders: () => {
      const folders = [{ uri: fileUriFromPath(layout.root) }];
      if (layout.second) folders.push({ uri: fileUriFromPath(layout.second) });
      return folders;
    },
    trusted: () => true,
    inspectSharedRoots: () =>
      layout.shared
        ? { globalValue: [layout.shared], workspaceValue: [path.join(tmpdir(), "d2t-workspace-should-not-apply")] }
        : { workspaceValue: [path.join(tmpdir(), "d2t-workspace-should-not-apply")] },
    canRead: () => layout.disk,
    log: () => undefined,
    syncReader: nodeSyncReader(),
  });
}

function rootsOf(layout: HostLayout) {
  const roots = [{ uri: pathToFileURL(layout.root).href, shared: false }];
  if (layout.second) roots.push({ uri: pathToFileURL(layout.second).href, shared: false });
  if (layout.shared) roots.push({ uri: pathToFileURL(layout.shared).href, shared: true });
  return roots;
}

runHostConformance("node", nodeHost);
runHostConformance("vscode", vscodeHost);
runHostConformance("workspace", workspaceHost);
runNonFileRootConformance("vscode", (root, open) =>
  createVsCodeHost({
    folders: () => [{ uri: root }],
    trusted: () => true,
    inspectSharedRoots: () => ({}),
    canRead: () => true,
    fileAccess: () => false,
    openText: (resource) => open.get(resource),
    log: () => undefined,
    resolveBinary: async () => ({ bin: null }),
  }),
);

test("a directory symlink and its real path are the same folder", () => {
  if (process.platform === "win32") return;
  const root = mkdtempSync(path.join(tmpdir(), "d2t-rel-"));
  const real = path.join(root, "real");
  mkdirSync(real);
  writeFileSync(path.join(real, "a.d2t"), "a\n");
  const link = path.join(root, "link");
  symlinkSync(real, link, "dir");
  assert.equal(fsHostPath.relative(link, path.join(real, "a.d2t")), "a.d2t");
});

test("a Windows drive path is a filesystem path, not a URI", () => {
  assert.equal(toFs("C:\\Users\\me\\app.d2t"), "C:\\Users\\me\\app.d2t");
  assert.equal(isUri("C:\\Users\\me\\app.d2t"), false);
  assert.equal(isUri("file:///C:/Users/me/app.d2t"), true);
  assert.equal(isUri("vscode-vfs://github/owner/repo/a.d2t"), true);
  if (process.platform !== "win32") return;
  const root = "C:\\work\\proj";
  const file = "C:\\work\\proj\\lib.d2t";
  const host = createVsCodeHost({
    folders: () => [{ uri: root }],
    trusted: () => true,
    inspectSharedRoots: () => ({}),
    canRead: () => true,
    fileAccess: () => false,
    openText: (resource) => (resource === file ? "drive\n" : undefined),
    log: () => undefined,
    resolveBinary: async () => ({ bin: null }),
  });
  assert.equal(host.path.resolve(path.join(root, "app.d2t"), "lib.d2t"), file);
  const rel = host.path.relative(host.roots()[0].uri, file);
  assert.equal(rel === "lib.d2t" || rel.endsWith("\\lib.d2t"), true);
});

test("shared roots come from policy, then machine, then user, and never from a workspace", () => {
  assert.deepEqual(sharedRootPaths({ policy: ["/policy"], machine: ["/machine"], user: ["/user"], workspace: ["/workspace"], folder: ["/folder"] }, true), ["/policy"]);
  assert.deepEqual(sharedRootPaths({ machine: ["/machine"], user: ["/user"], workspace: ["/workspace"] }, true), ["/machine"]);
  assert.deepEqual(sharedRootPaths({ user: ["/user"], workspace: ["/workspace"], folder: ["/folder"] }, true), ["/user"]);
  assert.deepEqual(sharedRootPaths({ policy: [], user: ["/user"] }, true), []);
  assert.deepEqual(sharedRootPaths({ user: ["../secret", "  ", 4, "/opt/lib", "\\\\server\\share"] }, true), ["/opt/lib", "\\\\server\\share"]);
  assert.deepEqual(sharedRootPaths({ user: ["C:foo", "C:foo/bar", "/opt/lib"] }, true), ["/opt/lib"]);
  assert.deepEqual(sharedRootPaths({ user: ["/opt/lib"], policy: ["/opt/lib"] }, false), []);
});

test("inspect() policy in defaultValue replaces the user list, including an empty policy", () => {
  const policySet = {
    defaultValue: ["/opt/policy"],
    globalValue: ["/home/user"],
    workspaceValue: ["/ws"],
    workspaceFolderValue: ["/folder"],
  };
  assert.deepEqual(sharedRootsFromInspect(policySet, true), ["/opt/policy"]);
  const policyEmpty = { defaultValue: [], globalValue: ["/home/user"], workspaceValue: ["/ws"] };
  assert.deepEqual(sharedRootsFromInspect(policyEmpty, true), []);
  const userOnly = { globalValue: ["/home/user", "C:foo", "../secret"], workspaceValue: ["/ws"] };
  assert.deepEqual(sharedRootsFromInspect(userOnly, true), ["/home/user"]);
  const workspaceOnly = { workspaceValue: ["/ws"], workspaceFolderValue: ["/folder"] };
  assert.deepEqual(sharedRootsFromInspect(workspaceOnly, true), []);
  assert.deepEqual(sharedRootsFromInspect(policySet, false), []);
  assert.deepEqual(sharedRootsFromInspect(userOnly, false), []);
});

test("the core rejects an escape even when the host would return the bytes", () => {
  const root = mkdtempSync(path.join(tmpdir(), "d2t-sloppy-"));
  let reads = 0;
  const host: Host = {
    roots: () => [{ uri: pathToFileURL(root).href, shared: false }],
    canRead: () => true,
    read: () => {
      reads += 1;
      return { ok: true, text: "pwned\n" };
    },
    path: fsHostPath,
    renderers: () => [],
    log: () => undefined,
  };
  const got = readResource(host, path.join(root, "app.d2t"), "../secret.d2t");
  assert.equal(got.result.ok, false);
  assert.equal(!got.result.ok && got.result.reason, "outside");
  assert.equal(reads, 0);
});

test("vscode roots include every workspace folder URI, and a non-file document is read from the editor", () => {
  const root = "vscode-vfs://github/owner/repo";
  const app = `${root}/dir/app.d2t`;
  let loaded = false;
  const host = createVsCodeHost({
    folders: () => [{ uri: root }, { uri: "vscode-vfs://github/owner/other" }],
    trusted: () => true,
    inspectSharedRoots: () => ({ globalValue: ["/opt/shared"], workspaceValue: ["/etc/passwd"], workspaceFolderValue: ["/folder"] }),
    canRead: () => true,
    fileAccess: () => false,
    openText: (resource) => (resource === `${root}/dir/lib.d2t` ? "from-editor\n" : undefined),
    log: () => undefined,
    resolveBinary: async () => {
      loaded = true;
      return { bin: null, detail: "web has no binary" };
    },
  });
  assert.equal(loaded, false);
  assert.deepEqual(
    host.roots().map((item) => item.uri),
    [root, "vscode-vfs://github/owner/other", pathToFileURL("/opt/shared").href],
  );
  assert.equal(host.roots().filter((item) => item.shared).length, 1);
  const got = readResource(host, app, "lib.d2t");
  assert.equal(got.result.ok && got.result.text, "from-editor\n");
  const escape = readResource(host, app, "../../secret.d2t");
  assert.equal(!escape.result.ok && escape.result.reason, "outside");
  const closed = readResource(host, app, "closed.d2t");
  assert.equal(!closed.result.ok && closed.result.reason, "unavailable");
  const untrusted = createVsCodeHost({
    folders: () => [{ uri: root }],
    trusted: () => false,
    inspectSharedRoots: () => ({ defaultValue: ["/opt/shared"], globalValue: ["/home/user"], workspaceValue: ["/ws"] }),
    canRead: () => true,
    fileAccess: () => false,
    log: () => undefined,
    resolveBinary: async () => ({ bin: null }),
  });
  assert.equal(untrusted.roots().some((item) => item.shared), false);
});

test("the renderer chain prefers the binary and loads the next factory only when the binary cannot start", async () => {
  const calls: string[] = [];
  const svg = (id: string): Renderer => ({
    info: async () => ({ id, available: true, version: id === "binary" ? "0.10.1" : "wasm", formats: ["svg"] }),
    render: async () => {
      calls.push(id);
      if (id === "binary") return { ok: false, unavailable: true, renderer: id, message: "spawn failed" };
      return { ok: true, output: "<svg></svg>", renderer: id };
    },
  });
  let wasmBuilt = false;
  const host: Host = {
    roots: () => [],
    canRead: () => false,
    read: () => ({ ok: false, reason: "unavailable" }),
    path: fsHostPath,
    renderers: () => [
      async () => svg("binary"),
      async () => {
        wasmBuilt = true;
        return svg("wasm");
      },
    ],
    log: () => undefined,
  };
  assert.equal(wasmBuilt, false);
  const result = await renderWith(host, { format: "svg", source: "x\n" });
  assert.equal(wasmBuilt, true);
  assert.deepEqual(calls, ["binary", "wasm"]);
  assert.equal(result.ok && result.output, "<svg></svg>");
  assert.equal(result.ok && result.renderer, "wasm");

  const stopped: Host = {
    ...host,
    renderers: () => [
      async () => ({
        info: async () => ({ id: "binary", available: true, version: "0.10.1", formats: ["svg"] }),
        render: async () => ({ ok: false, renderer: "binary", message: "d2: generated 1:1: nope" }),
      }),
      async () => {
        throw new Error("wasm should not load after a diagram error");
      },
    ],
  };
  const error = await renderWith(stopped, { format: "svg", source: "x\n" });
  assert.equal(error.ok, false);
  assert.match(!error.ok ? error.message : "", /nope/);
});

test("the binary renderer reports availability, version, and svg, and is not constructed until render", { skip: process.platform === "win32" }, async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "d2t-bin-"));
  const spy = path.join(dir, "d2");
  writeFileSync(spy, '#!/bin/sh\nif [ "$1" = "--version" ]; then echo "v0.10.1"; exit 0; fi\nprintf "%s\\n" "$@" > "$0.args"\ncat > /dev/null\necho "<svg></svg>"\n');
  chmodSync(spy, 0o755);
  let constructed = false;
  const host = createNodeHost({
    roots: [],
    log: () => undefined,
    resolveBinary: async () => {
      constructed = true;
      return { bin: spy };
    },
  });
  assert.equal(constructed, false);
  const renderer = await host.renderers()[0]();
  assert.equal(constructed, false);
  const info = await renderer.info();
  assert.equal(constructed, true);
  assert.equal(info.id, "binary");
  assert.equal(info.available, true);
  assert.equal(info.version, "0.10.1");
  assert.deepEqual([...info.formats], ["svg", "png", "pdf"]);
  const drawn = await renderer.render({ format: "svg", source: "a -> b\n", cwd: dir, target: "" });
  assert.equal(drawn.ok, true);
  assert.equal(readFileSync(`${spy}.args`, "utf8"), "--target\n\n-\n-\n");
  const missing = createNodeHost({
    roots: [],
    log: () => undefined,
    resolveBinary: async () => ({ bin: null, detail: "d2 was not found" }),
  });
  const none = await (await missing.renderers()[0]()).info();
  assert.equal(none.available, false);
  assert.equal(none.detail, "d2 was not found");
});

test("a file over 1000000 bytes is refused from its size, before the bytes are read", () => {
  const dir = mkdtempSync(path.join(tmpdir(), "d2t-oversize-"));
  const big = path.join(dir, "big.d2");
  writeFileSync(big, Buffer.alloc(1_000_001));
  const host = createNodeHost({ roots: [{ uri: pathToFileURL(dir).href, shared: false }], log: () => undefined });
  const refused = host.read(big);
  assert.equal(refused.ok, false);
  if (!refused.ok) assert.equal(refused.reason, "oversize");
  const small = path.join(dir, "small.d2");
  writeFileSync(small, "x: X\n");
  const allowed = host.read(small);
  assert.equal(allowed.ok, true);
  if (allowed.ok) assert.equal(allowed.text, "x: X\n");
});

test("the extension pins @d2lang/d2 and the CLI does not depend on it", () => {
  const root = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")) as { dependencies?: Record<string, string> };
  const extension = JSON.parse(readFileSync(new URL("../editors/vscode/package.json", import.meta.url), "utf8")) as {
    dependencies?: Record<string, string>;
    devDependencies?: Record<string, string>;
  };
  assert.equal(root.dependencies, undefined);
  assert.equal(extension.dependencies?.["@d2lang/d2"], "0.4.0");
  assert.equal(extension.devDependencies?.["@d2lang/d2"], undefined);
});
