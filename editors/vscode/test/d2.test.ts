import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { TEST_D2 } from "../../../src/d2-bin.test-util.ts";
import { formatWithD2Async, lintGeneratedAsync } from "../../../src/lint.ts";
import { D2Locator, INSTALL_ACTION, SET_PATH_ACTION, binaryRequiredNotice, compareVersions, guardPath, noticeFor, normalizePath, parseVersion, previewCannotRender, probeList, resolveD2, type D2Resolution } from "../src/d2.ts";

const REAL_D2 = TEST_D2;
const win = process.platform === "win32";

function fakeD2(dir: string, name = "d2"): string {
  mkdirSync(dir, { recursive: true });
  const file = join(dir, name);
  writeFileSync(file, "#!/bin/sh\necho v0.10.1\n");
  chmodSync(file, 0o755);
  return file;
}

test("normalizePath strips one pair of quotes and expands home", () => {
  assert.equal(normalizePath('  "/opt/My Tools/d2"  ', "/home/u"), "/opt/My Tools/d2");
  assert.equal(normalizePath("'/opt/d2'", "/home/u"), "/opt/d2");
  assert.equal(normalizePath("~/bin/d2", "/home/u"), join("/home/u", "bin/d2"));
  assert.equal(normalizePath("${userHome}/bin/d2", "/home/u"), "/home/u/bin/d2");
  assert.equal(normalizePath("d2", "/home/u"), "d2");
  assert.equal(normalizePath("", "/home/u"), "");
});

test("guardPath keeps the CLI rule: absolute file named d2 or d2.exe", { skip: win }, () => {
  const dir = mkdtempSync(join(tmpdir(), "d2t-guard-"));
  const good = fakeD2(join(dir, "My Tools", "d2 bin"));
  assert.equal(guardPath(good), null);
  assert.match(guardPath("d2") ?? "", /absolute/);
  assert.match(guardPath("./d2") ?? "", /absolute/);
  assert.match(guardPath(fakeD2(dir, "d2-wrapper")) ?? "", /called d2/);
  assert.match(guardPath(join(dir, "missing", "d2")) ?? "", /does not exist/);
  assert.match(guardPath(dir + "/") ?? "", /called d2|not a file/);
  const link = join(dir, "link", "d2");
  mkdirSync(join(dir, "link"));
  symlinkSync(fakeD2(join(dir, "real"), "tool"), link);
  assert.equal(guardPath(link), null);
});

test("version parsing and comparison", () => {
  assert.equal(parseVersion("v0.10.1\n"), "0.10.1");
  assert.equal(parseVersion("d2 version 0.7.0-beta"), "0.7.0");
  assert.equal(parseVersion("nope"), null);
  assert.equal(compareVersions("0.9.9", "0.10.1"), -1);
  assert.equal(compareVersions("0.10.1", "0.10.1"), 0);
  assert.equal(compareVersions("1.0.0", "0.10.1"), 1);
});

test("probe list differs per platform", () => {
  assert.ok(probeList("linux", "/home/u", {}).includes(join("/home/u", ".local", "bin", "d2")));
  assert.ok(probeList("darwin", "/Users/u", {}).includes("/opt/homebrew/bin/d2"));
  assert.deepEqual(probeList("win32", "C:\\Users\\u", {}), []);
  assert.ok(probeList("win32", "C:\\Users\\u", { LOCALAPPDATA: "C:\\Users\\u\\AppData\\Local" })[0].endsWith("d2.exe"));
});

test("resolution order: setting, then D2_BIN, then PATH, then probes", { skip: win }, async () => {
  const dir = mkdtempSync(join(tmpdir(), "d2t-resolve-"));
  const fromSetting = fakeD2(join(dir, "setting dir"));
  const fromEnv = fakeD2(join(dir, "env"));
  const ok = async () => ({ ok: true as const, output: "v0.10.1" });

  const s = await resolveD2({ setting: fromSetting, env: { D2_BIN: fromEnv }, probe: ok });
  assert.ok(s.ok && s.source === "setting" && s.bin === fromSetting);
  const e = await resolveD2({ setting: "d2", env: { D2_BIN: fromEnv }, probe: ok });
  assert.ok(e.ok && e.source === "D2_BIN" && e.bin === fromEnv);
  const p = await resolveD2({ setting: "", env: {}, probe: ok });
  assert.ok(p.ok && p.source === "PATH" && p.bin === "d2");

  const home = join(dir, "home");
  const probed = fakeD2(join(home, ".local", "bin"));
  const seen: string[] = [];
  const r = await resolveD2({
    setting: "d2",
    env: {},
    home,
    platform: "linux",
    probe: async (bin) => {
      seen.push(bin);
      return bin === probed ? { ok: true, output: "v0.9.0" } : { ok: false, error: "spawn d2 ENOENT", notFound: true };
    },
  });
  assert.ok(r.ok && r.source === "probe" && r.bin === probed && r.older);
  assert.equal(seen[0], "d2");
});

test("a bad explicit setting is an error, not a silent fallback", async () => {
  const never = async () => {
    throw new Error("must not probe");
  };
  const rel = await resolveD2({ setting: "./bin/d2", env: {}, probe: never });
  assert.ok(!rel.ok && rel.reason === "invalid" && /d2t\.d2Path/.test(rel.detail));
  const named = await resolveD2({ setting: "/usr/bin/true", env: {}, probe: never });
  assert.ok(!named.ok && named.reason === "invalid");
  const badEnv = await resolveD2({ setting: "", env: { D2_BIN: "relative/d2" }, probe: never });
  assert.ok(!badEnv.ok && badEnv.reason === "invalid" && /D2_BIN/.test(badEnv.detail));
});

test("missing and not-runnable are distinct", async () => {
  const missing = await resolveD2({ setting: "", env: {}, home: "/nonexistent", platform: "linux", probe: async () => ({ ok: false, error: "ENOENT", notFound: true }) });
  assert.ok(!missing.ok && missing.reason === "missing");
  const broken = await resolveD2({ setting: "", env: {}, probe: async () => ({ ok: false, error: "EACCES", notFound: false }) });
  assert.ok(!broken.ok && broken.reason === "not-runnable");
  const noVersion = await resolveD2({ setting: "", env: {}, probe: async () => ({ ok: true, output: "hello" }) });
  assert.ok(!noVersion.ok && noVersion.reason === "not-runnable");
});

test("the locator never resolves in an untrusted workspace", async () => {
  let calls = 0;
  const locator = new D2Locator(() => "d2", () => false, 30_000, async () => {
    calls++;
    return { ok: true, bin: "d2", version: "0.10.1", source: "PATH", older: false };
  });
  const found = await locator.get();
  assert.ok(!found.ok && found.reason === "untrusted");
  assert.equal(calls, 0);
});

test("the locator caches a hit, retries a miss after the ttl, and shares one in-flight lookup", async () => {
  let calls = 0;
  let present = false;
  const resolver = async (): Promise<D2Resolution> => {
    calls++;
    await new Promise((r) => setTimeout(r, 10));
    return present ? { ok: true, bin: "d2", version: "0.10.1", source: "PATH", older: false } : { ok: false, reason: "missing", detail: "nope", tried: [] };
  };
  const locator = new D2Locator(() => "d2", () => true, 40, resolver);
  const [a, b] = await Promise.all([locator.get(), locator.get()]);
  assert.ok(!a.ok && !b.ok);
  assert.equal(calls, 1);
  await locator.get();
  assert.equal(calls, 1, "miss is cached inside the ttl");
  present = true;
  await new Promise((r) => setTimeout(r, 60));
  assert.ok((await locator.get()).ok);
  assert.equal(calls, 2);
  await locator.get();
  assert.equal(calls, 2, "hit is cached");
  locator.invalidate();
  await locator.get();
  assert.equal(calls, 3);
});

test("async validate and format against a real d2", { skip: !REAL_D2 || win }, async () => {
  const dir = mkdtempSync(join(tmpdir(), "d2t-async-"));
  const near = join(dir, "My Diagram.d2");
  const good = await lintGeneratedAsync("a -> b\n", REAL_D2 as string, near);
  assert.deepEqual(good, []);
  const bad = await lintGeneratedAsync("x: {\n  shape: notashape\n}\n", REAL_D2 as string, near);
  assert.ok(bad.length > 0 && bad[0].severity === "error" && /unknown shape/.test(bad[0].message));
  assert.deepEqual(
    (await import("node:fs")).readdirSync(dir).filter((f) => f.startsWith(".d2t-lint")),
    [],
    "temp file is removed",
  );
  const fmt = await formatWithD2Async('a:   "x"\nb: {\n[[call,"#c4552a"]]\n}\n', REAL_D2 as string);
  assert.ok(fmt.ok && fmt.text.includes('[[call,"#c4552a"]]'));
  const ctl = new AbortController();
  ctl.abort();
  assert.deepEqual(await lintGeneratedAsync("a -> b\n", REAL_D2 as string, near, ctl.signal), []);
  const missing = await formatWithD2Async("a: b\n", join(dir, "no", "d2"));
  assert.ok(!missing.ok);
});

test("every unusable-d2 notice offers the install page, except in Restricted Mode", async () => {
  const dir = mkdtempSync(join(tmpdir(), "d2t-notice-"));
  const cases: Array<[string, Extract<D2Resolution, { ok: false }>]> = [];
  const missingPath = await resolveD2({ setting: join(dir, "nope", "d2"), env: {}, platform: process.platform, home: dir });
  const notRunnable = await resolveD2({ setting: fakeD2(dir, "d2"), env: {}, platform: process.platform, home: dir, probe: async () => ({ ok: false, error: "boom", notFound: false }) });
  const absent = await resolveD2({ setting: "d2", env: {}, platform: "linux", home: dir, probe: async () => ({ ok: false, error: "spawn d2 ENOENT", notFound: true }) });
  for (const [name, found] of [["invalid path", missingPath], ["not runnable", notRunnable], ["missing", absent]] as const) {
    assert.ok(!found.ok, name);
    cases.push([name, found]);
  }
  assert.deepEqual(cases.map(([, f]) => f.reason), ["invalid", "not-runnable", "missing"]);
  for (const [name, found] of cases) {
    assert.deepEqual(noticeFor(found).actions, [INSTALL_ACTION, SET_PATH_ACTION], name);
  }
  assert.match(noticeFor(missingPath as Extract<D2Resolution, { ok: false }>).message, /does not exist/);
  const untrusted = await new D2Locator(() => "d2", () => false).get();
  assert.ok(!untrusted.ok);
  assert.deepEqual(noticeFor(untrusted).actions, []);
  assert.match(previewCannotRender(missingPath as Extract<D2Resolution, { ok: false }>), /cannot render/);
  assert.match(previewCannotRender(missingPath as Extract<D2Resolution, { ok: false }>), /d2t\.d2Path/);
  assert.match(previewCannotRender(notRunnable as Extract<D2Resolution, { ok: false }>), /cannot render/);
  assert.match(previewCannotRender(notRunnable as Extract<D2Resolution, { ok: false }>), /boom/);
  assert.match(previewCannotRender(absent as Extract<D2Resolution, { ok: false }>), /bundled renderer/);
  assert.match(previewCannotRender(untrusted), /cannot render/);
  assert.match(previewCannotRender(untrusted), /Restricted Mode/);
  const exportNotice = binaryRequiredNotice("PNG export needs the d2 binary. The bundled WASM renderer only writes SVG.");
  assert.equal(exportNotice.level, "warning");
  assert.match(exportNotice.message, /needs the d2 binary/);
  assert.deepEqual(exportNotice.actions, [INSTALL_ACTION, SET_PATH_ACTION]);
});
