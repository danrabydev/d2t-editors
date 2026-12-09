import assert from "node:assert/strict";
import { test } from "node:test";
import { compile } from "./compiler.ts";
import { compileFilled, withFilledReads } from "./compile-async.ts";
import { readResource, type Host, type ReadResult } from "./host.ts";
import {
  createWorkspaceHost,
  FS_DIRECTORY,
  FS_FILE,
  FS_SYMLINK,
  readWorkspaceFile,
  readWorkspaceHost,
  uriHostPath,
  type WorkspaceReader,
  type WorkspaceStat,
} from "./host-workspace.ts";
import { fileUriFromPath } from "./resource-path.ts";
import { styledResult } from "./styles.ts";

const root = "vscode-vfs://github/owner/repo";
const other = "vscode-vfs://github/owner/other";
const app = `${root}/dir/app.d2t`;

function host(options: { trusted?: boolean; second?: boolean; shared?: string; canRead?: boolean; workspace?: string } = {}) {
  return createWorkspaceHost({
    folders: () => {
      const folders = [{ uri: root }];
      if (options.second) folders.push({ uri: other });
      return folders;
    },
    trusted: () => options.trusted !== false,
    inspectSharedRoots: () => ({
      globalValue: options.shared ? [options.shared] : undefined,
      workspaceValue: options.workspace ? [options.workspace] : ["/workspace/should-not-apply"],
      workspaceFolderValue: ["/folder/should-not-apply"],
    }),
    canRead: () => options.canRead !== false,
    log: () => undefined,
  });
}

function memory(files: Record<string, { text: string; type?: number; size?: number }>, calls: { stat: string[]; read: string[] } = { stat: [], read: [] }): WorkspaceReader {
  return {
    async stat(uri) {
      calls.stat.push(uri);
      const hit = files[uri];
      if (!hit) {
        const error = new Error("missing");
        (error as { code?: string }).code = "FileNotFound";
        throw error;
      }
      return { type: hit.type ?? FS_FILE, size: hit.size ?? new TextEncoder().encode(hit.text).byteLength } satisfies WorkspaceStat;
    },
    async readFile(uri) {
      calls.read.push(uri);
      const hit = files[uri];
      if (!hit) {
        const error = new Error("missing");
        (error as { code?: string }).code = "FileNotFound";
        throw error;
      }
      return new TextEncoder().encode(hit.text);
    },
  };
}

test("a file URI keeps a drive colon and encodes a space", () => {
  assert.equal(fileUriFromPath("/opt/lib"), "file:///opt/lib");
  assert.equal(fileUriFromPath("C:\\work\\lib"), "file:///C:/work/lib");
  assert.equal(fileUriFromPath("\\\\server\\share\\lib"), "file://server/share/lib");
  assert.equal(fileUriFromPath("/opt/my lib"), "file:///opt/my%20lib");
  assert.equal(fileUriFromPath("file:///opt/lib"), "file:///opt/lib");
});

test("shared roots are ignored when the workspace is untrusted, and a workspace value is never used", () => {
  const untrusted = host({ trusted: false, shared: "/opt/lib" });
  assert.equal(untrusted.roots().some((item) => item.shared), false);
  assert.deepEqual(
    untrusted.roots().map((item) => item.uri),
    [root],
  );
  const trusted = host({ shared: "/opt/lib", workspace: "/etc/passwd" });
  assert.deepEqual(
    trusted.roots().filter((item) => item.shared).map((item) => item.uri),
    ["file:///opt/lib"],
  );
  assert.equal(trusted.roots().some((item) => item.uri.includes("passwd") || item.uri.includes("workspace")), false);
});

test("an escape is refused before stat, including percent-encoded dot segments", async () => {
  const calls = { stat: [] as string[], read: [] as string[] };
  const reader = memory({ [app]: { text: "box\n" } }, calls);
  const current = host();
  const outside = await readWorkspaceHost(current, reader, `${root}/../secret.d2t`);
  assert.equal(outside.ok, false);
  if (!outside.ok) assert.equal(outside.reason, "outside");
  const encoded = await withFilledReads(current, (resource) => readWorkspaceHost(current, reader, resource), (filled) => readResource(filled, app, "%2e%2e/%2e%2e/secret.d2t"));
  assert.equal(encoded.result.ok, false);
  if (!encoded.result.ok) assert.equal(encoded.result.reason, "outside");
  assert.deepEqual(calls.stat, []);
  assert.deepEqual(calls.read, []);
});

test("a symlink and a directory are refused, and an over-size file is refused before it is read", async () => {
  const link = `${root}/dir/link.d2t`;
  const dir = `${root}/dir`;
  const big = `${root}/dir/big.d2t`;
  const calls = { stat: [] as string[], read: [] as string[] };
  const reader = memory(
    {
      [link]: { text: "nope\n", type: FS_FILE | FS_SYMLINK },
      [dir]: { text: "", type: FS_DIRECTORY },
      [big]: { text: "x", size: 1_000_001 },
    },
    calls,
  );
  const current = host();
  const symlink = await readWorkspaceFile(reader, link);
  const directory = await readWorkspaceFile(reader, dir);
  const oversize = await readWorkspaceFile(reader, big);
  assert.equal(!symlink.ok && symlink.reason, "symlink");
  assert.equal(!directory.ok && directory.reason, "directory");
  assert.equal(!oversize.ok && oversize.reason, "oversize");
  assert.deepEqual(calls.read, []);
  assert.deepEqual(calls.stat, [link, dir, big]);
});

test("a relative import may cross workspace folders, and an absolute import needs a trusted shared root", async () => {
  const lib = `${other}/lib.d2t`;
  const sharedFile = "file:///opt/lib/a.d2t";
  const calls = { stat: [] as string[], read: [] as string[] };
  const reader = memory(
    {
      [lib]: { text: "shared-lib\n" },
      [sharedFile]: { text: "from-shared\n" },
      [`${root}/secret.d2t`]: { text: "nope\n" },
    },
    calls,
  );
  const multi = host({ second: true, shared: "/opt/lib" });
  const got = await withFilledReads(multi, (resource) => readWorkspaceHost(multi, reader, resource), (filled) => readResource(filled, app, "../../other/lib.d2t"));
  assert.equal(got.result.ok && got.result.text, "shared-lib\n");
  const absolute = await withFilledReads(multi, (resource) => readWorkspaceHost(multi, reader, resource), (filled) => readResource(filled, app, "/opt/lib/a.d2t"));
  assert.equal(absolute.result.ok && absolute.result.text, "from-shared\n");
  const locked = host({ trusted: false, shared: "/opt/lib", second: true });
  const before = calls.read.length;
  const refused = await withFilledReads(locked, (resource) => readWorkspaceHost(locked, reader, resource), (filled) => readResource(filled, app, "/opt/lib/a.d2t"));
  assert.equal(refused.result.ok, false);
  if (!refused.result.ok) assert.equal(refused.result.reason, "outside");
  assert.equal(calls.read.length, before);
});

test("an async workspace compile matches a synchronous compile byte for byte", async () => {
  const lib = `${root}/dir/lib.d2t`;
  const css = `${root}/dir/app.d2css`;
  const source = "...@lib.d2t\nbox,: Box {\n  [[t]]\n}\n";
  const files: Record<string, string> = {
    [lib]: "vars: {\n  templates: {\n    t: {\n      shape: hexagon\n    }\n  }\n}\n",
    [css]: '#box {\n  style.fill: "#abcabc"\n}\n',
  };
  const sync: Host = {
    roots: () => [{ uri: root, shared: false }],
    canRead: () => true,
    path: uriHostPath,
    read(resource): ReadResult {
      const text = files[resource];
      return text === undefined ? { ok: false, reason: "missing" } : { ok: true, text };
    },
    renderers: () => [],
    log: () => undefined,
  };
  const expected = styledResult(compile(source, { banner: true, filename: app, host: sync }), { filename: app, source, host: sync });
  const calls = { stat: [] as string[], read: [] as string[] };
  const reader = memory(
    Object.fromEntries(Object.entries(files).map(([uri, text]) => [uri, { text }])),
    calls,
  );
  const asyncHost = host();
  const got = await compileFilled(source, { banner: true, filename: app, host: asyncHost }, (resource) => readWorkspaceHost(asyncHost, reader, resource));
  assert.equal(got.d2, expected.d2);
  assert.equal(got.ok, expected.ok);
  assert.match(got.d2, /shape: hexagon/);
  assert.match(got.d2, /#abcabc/);
  assert.ok(calls.read.includes(lib));
  assert.ok(calls.read.includes(css));
});
