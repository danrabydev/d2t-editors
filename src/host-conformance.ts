/**
 * Confinement checks every host runs: symlink refusal, `..` refusal,
 * shared-root rules for absolute paths, and a clear diagnostic when the
 * host cannot read files.
 */

import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { readResource, type Host } from "./host.ts";
import { linkImports } from "./imports.ts";

export interface HostLayout {
  root: string;
  second?: string;
  shared?: string;
  disk: boolean;
}

export function runHostConformance(name: string, create: (layout: HostLayout) => Host): void {
  test(`${name}: reads a file inside a root and refuses one outside it`, () => {
    const layout = makeLayout();
    writeFileSync(path.join(layout.root, "lib.d2t"), "inside\n");
    writeFileSync(layout.outside, "secret\n");
    const host = create(layout);
    const inside = host.read(path.join(layout.root, "lib.d2t"));
    assert.equal(inside.ok && inside.text, "inside\n");
    const outside = host.read(layout.outside);
    assert.equal(outside.ok, false);
    assert.equal(!outside.ok && outside.reason, "outside");
  });

  test(`${name}: the core rejects a .. escape before the file is used`, () => {
    const layout = makeLayout();
    writeFileSync(layout.outside, "LEAKED-BYTES\n");
    const host = create(layout);
    const spec = path.relative(layout.root, layout.outside).split(path.sep).join("/");
    const got = readResource(host, path.join(layout.root, "app.d2t"), spec);
    assert.equal(got.result.ok, false);
    assert.equal(!got.result.ok && got.result.reason, "outside");
    const linked = linkImports(`...@${spec}\napp,: App\n`, path.join(layout.root, "app.d2t"), undefined, host);
    assert.match(linked.diagnostics[0]?.message ?? "", /outside the project folder/);
    assert.equal(linked.text.includes("LEAKED-BYTES"), false);
  });

  test(`${name}: an absolute spec inside a workspace root is refused, and one inside a shared root is read`, () => {
    const layout = makeLayout({ shared: true });
    const sharedFile = path.join(layout.shared as string, "lib.d2t");
    writeFileSync(path.join(layout.root, "inside.d2t"), "local\n");
    writeFileSync(sharedFile, "shared\n");
    const host = create(layout);
    const local = readResource(host, path.join(layout.root, "app.d2t"), path.join(layout.root, "inside.d2t"));
    assert.equal(local.result.ok, false);
    assert.equal(!local.result.ok && local.result.reason, "outside");
    assert.equal(host.read(path.join(layout.root, "inside.d2t")).ok, true, "the provider can still read a relative file in the workspace");
    const shared = readResource(host, path.join(layout.root, "app.d2t"), sharedFile);
    assert.equal(shared.result.ok && shared.result.text, "shared\n");
  });

  test(`${name}: a second root allows a cross-folder import`, () => {
    const layout = makeLayout({ second: true });
    writeFileSync(path.join(layout.second as string, "lib.d2t"), "other-folder\n");
    const host = create(layout);
    const spec = path.relative(layout.root, path.join(layout.second as string, "lib.d2t")).split(path.sep).join("/");
    const got = readResource(host, path.join(layout.root, "app.d2t"), spec);
    assert.equal(got.result.ok && got.result.text, "other-folder\n");
  });

  test(`${name}: a directory whose name starts with two dots stays inside the root`, () => {
    const layout = makeLayout();
    mkdirSync(path.join(layout.root, "..lib"));
    writeFileSync(path.join(layout.root, "..lib", "a.d2t"), "dots\n");
    const host = create(layout);
    const got = readResource(host, path.join(layout.root, "app.d2t"), "..lib/a.d2t");
    assert.equal(got.result.ok && got.result.text, "dots\n");
  });

  test(`${name}: a symlinked file is refused, and a directory link that leaves the root is outside`, { skip: process.platform === "win32" }, () => {
    const layout = makeLayout();
    writeFileSync(path.join(layout.root, "real.d2t"), "real\n");
    symlinkSync(path.join(layout.root, "real.d2t"), path.join(layout.root, "link.d2t"));
    const host = create(layout);
    const link = host.read(path.join(layout.root, "link.d2t"));
    assert.equal(link.ok, false);
    assert.equal(!link.ok && link.reason, "symlink");
    symlinkSync(path.dirname(layout.outside), path.join(layout.root, "vendor"), "dir");
    const escaped = readResource(host, path.join(layout.root, "app.d2t"), "vendor/secret.d2t");
    assert.equal(escaped.result.ok, false);
    assert.equal(!escaped.result.ok && escaped.result.reason, "outside");
    assert.equal(readFileSync(layout.outside, "utf8"), "secret\n");
  });

  test(`${name}: a host with no disk says so instead of skipping the import`, () => {
    const layout = makeLayout({ disk: false });
    writeFileSync(path.join(layout.root, "lib.d2t"), "hidden\n");
    const host = create({ ...layout, disk: false });
    const read = host.read(path.join(layout.root, "lib.d2t"));
    assert.equal(read.ok, false);
    assert.equal(!read.ok && read.reason, "unavailable");
    const linked = linkImports("...@lib.d2t\napp,: App\n", path.join(layout.root, "app.d2t"), undefined, host);
    assert.match(linked.diagnostics[0]?.message ?? "", /cannot read files/);
    assert.equal(linked.diagnostics.some((item) => /no such file/.test(item.message)), false);
    assert.equal(linked.text.includes("hidden"), false);
    assert.deepEqual(linked.imports, []);
  });

  test(`${name}: a UNC spec is absolute and is refused without a shared root`, () => {
    const layout = makeLayout();
    const host = create(layout);
    assert.equal(host.path.isUnc("\\\\server\\share\\lib.d2t"), true);
    assert.equal(host.path.isAbsolute("\\\\server\\share\\lib.d2t"), true);
    assert.equal(host.path.isAbsolute("C:\\lib\\a.d2t"), true);
    assert.equal(host.path.isAbsolute("..lib/a.d2t"), false);
    const got = readResource(host, path.join(layout.root, "app.d2t"), "\\\\server\\share\\lib.d2t");
    assert.equal(got.result.ok, false);
    assert.equal(!got.result.ok && got.result.reason, "outside");
  });
}

/**
 * Extra checks for a host that can use a non-file root, such as a VS Code
 * virtual workspace. `..` in any position, percent-encoded dots, and encoded
 * separators must not stay inside the root.
 */
export function runNonFileRootConformance(name: string, create: (root: string, open: Map<string, string>) => Host): void {
  const root = "vscode-vfs://github/owner/repo";
  const app = `${root}/dir/app.d2t`;
  const open = new Map<string, string>([[`${root}/dir/lib.d2t`, "inside-uri\n"]]);

  test(`${name}: a dot segment in a non-file URI stays inside the root`, () => {
    const host = create(root, open);
    const got = readResource(host, app, "./lib.d2t");
    assert.equal(got.result.ok && got.result.text, "inside-uri\n");
  });

  test(`${name}: a later .. segment in a non-file URI leaves the root`, () => {
    const host = create(root, open);
    const got = readResource(host, app, "../../secret.d2t");
    assert.equal(got.result.ok, false);
    assert.equal(!got.result.ok && got.result.reason, "outside");
    const linked = linkImports("...@../../secret.d2t\n", app, undefined, host);
    assert.match(linked.diagnostics[0]?.message ?? "", /outside the project folder/);
  });

  test(`${name}: percent-encoded dots and separators in a non-file URI are refused`, () => {
    const host = create(root, open);
    const encodedDots = readResource(host, app, "%2e%2e/%2e%2e/secret.d2t");
    assert.equal(encodedDots.result.ok, false);
    assert.equal(!encodedDots.result.ok && encodedDots.result.reason, "outside");
    const encodedSlash = readResource(host, app, "lib%2fsecret.d2t");
    assert.equal(encodedSlash.result.ok, false);
    assert.equal(!encodedSlash.result.ok && encodedSlash.result.reason, "outside");
    const encodedBackslash = readResource(host, `${root}/app.d2t`, "lib%5Csecret.d2t");
    assert.equal(encodedBackslash.result.ok, false);
    assert.equal(!encodedBackslash.result.ok && encodedBackslash.result.reason, "outside");
  });
}

function makeLayout(options: { shared?: boolean; second?: boolean; disk?: boolean } = {}): HostLayout & { outside: string } {
  const root = mkdtempSync(path.join(tmpdir(), "d2t-host-"));
  const outsideDir = mkdtempSync(path.join(tmpdir(), "d2t-host-out-"));
  const outside = path.join(outsideDir, "secret.d2t");
  writeFileSync(outside, "secret\n");
  const second = options.second ? mkdtempSync(path.join(tmpdir(), "d2t-host-b-")) : undefined;
  const shared = options.shared ? mkdtempSync(path.join(tmpdir(), "d2t-host-s-")) : undefined;
  return { root, second, shared, disk: options.disk !== false, outside };
}
