import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdtempSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { D2_ENV, TEST_D2 } from "./d2-bin.test-util.ts";

const bin = join(import.meta.dirname, "..", "bin", "d2t.mjs");

function run(args: string[], cwd?: string, env?: NodeJS.ProcessEnv) {
  return spawnSync(process.execPath, ["--experimental-strip-types", bin, ...args], {
    encoding: "utf8",
    cwd,
    env: env ? { ...process.env, ...env } : process.env,
  });
}

test("--help names strict mode, live comments, and the map location", () => {
  const result = run(["help"]);
  assert.equal(result.status, 0);
  assert.match(result.stdout, /--strict/);
  assert.match(result.stdout, /#> text/);
  assert.match(result.stdout, /beside the output/);
});

test("compile writes a sibling .d2 and a source map", () => {
  const dir = mkdtempSync(join(tmpdir(), "d2t-cli-"));
  writeFileSync(join(dir, "app.d2t"), "app,: Application\napi,app: API\napi -> app\n");
  const result = run(["compile", join(dir, "app.d2t"), "--map", "--no-banner"]);
  assert.equal(result.status, 0, result.stderr);
  const d2 = readFileSync(join(dir, "app.d2"), "utf8");
  assert.match(d2, /app: Application\napp\.api: API\napp\.api -> app/);
  const map = JSON.parse(readFileSync(join(dir, "app.d2t.map.json"), "utf8")) as { objects: { id: string; path: string }[] };
  assert.equal(map.objects.find((o) => o.id === "api")?.path, "app.api");
});

test("a source map for --out is written beside the output file", () => {
  const dir = mkdtempSync(join(tmpdir(), "d2t-map-"));
  const srcDir = join(dir, "src");
  const outDir = join(dir, "out");
  mkdirSync(srcDir);
  writeFileSync(join(srcDir, "app.d2t"), "app,: Application\n");
  const result = run(["compile", join(srcDir, "app.d2t"), "--out", outDir, "--map", "--no-banner"]);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(existsSync(join(srcDir, "app.d2t.map.json")), false);
  assert.equal(existsSync(join(outDir, "app.d2t.map.json")), true);
  assert.match(readFileSync(join(outDir, "app.d2"), "utf8"), /app: Application/);
});

test("--strict exits non-zero on a warning and the default does not", () => {
  const dir = mkdtempSync(join(tmpdir(), "d2t-strict-"));
  const src = join(dir, "app.d2t");
  writeFileSync(src, "app,: App\napi,app,future: API\n");
  const loose = run(["compile", src, "--no-banner"]);
  assert.equal(loose.status, 0, loose.stderr);
  assert.match(loose.stderr, /D2T081/);
  const strict = run(["compile", src, "--strict", "--no-banner"]);
  assert.equal(strict.status, 1, strict.stderr);
  assert.match(strict.stderr, /warning D2T081/);
  assert.match(readFileSync(join(dir, "app.d2"), "utf8"), /api: API/);
});

test("relative spread imports are validated beside the source", { skip: !TEST_D2 }, () => {
  const root = mkdtempSync(join(tmpdir(), "d2t-imp-"));
  const sub = join(root, "sub");
  mkdirSync(sub);
  writeFileSync(join(root, "colors.d2"), "x: { style.fill: red }\n");
  writeFileSync(join(sub, "app.d2t"), "...@../colors\napp,: App\n");
  const result = run(["compile", join(sub, "app.d2t"), "--no-banner"], undefined, D2_ENV);
  assert.equal(result.status, 0, result.stderr);
  assert.match(readFileSync(join(sub, "app.d2"), "utf8"), /\.\.\.@\.\.\/colors\n/);
});

test("d2 validate errors skip the write", { skip: !TEST_D2 }, () => {
  const dir = mkdtempSync(join(tmpdir(), "d2t-cli-"));
  const src = join(dir, "bad.d2t");
  writeFileSync(src, "x: {\n  shape: notashape\n}\n");
  const result = run(["compile", src, "--no-banner"], undefined, D2_ENV);
  assert.equal(result.status, 1, result.stderr);
  assert.match(result.stderr, /unknown shape/);
  assert.equal(
    (() => {
      try {
        return readFileSync(join(dir, "bad.d2"), "utf8");
      } catch {
        return "";
      }
    })(),
    "",
  );
});

test("compile refuses to overwrite on errors unless --force", () => {
  const dir = mkdtempSync(join(tmpdir(), "d2t-cli-"));
  const src = join(dir, "bad.d2t");
  writeFileSync(src, "b,missing: Orphan\n");
  const first = run(["compile", src, "--no-banner"]);
  assert.equal(first.status, 1);
  assert.equal(
    (() => {
      try {
        return readFileSync(join(dir, "bad.d2"), "utf8");
      } catch {
        return "";
      }
    })(),
    "",
  );
  const forced = run(["compile", src, "--force", "--no-banner"]);
  assert.equal(forced.status, 1);
  assert.match(readFileSync(join(dir, "bad.d2"), "utf8"), /b: Orphan/);
});

test("watch picks up a new .d2t and a later edit", async () => {
  const dir = mkdtempSync(join(tmpdir(), "d2t-watch-"));
  const child = spawn(process.execPath, ["--experimental-strip-types", bin, "watch", dir, "--no-banner", "--interval", "80"], {
    stdio: ["ignore", "pipe", "pipe"],
  });
  let log = "";
  child.stderr?.on("data", (buf: Buffer) => {
    log += buf.toString();
  });
  const waitFor = async (needle: string) => {
    const start = Date.now();
    while (!log.includes(needle)) {
      if (Date.now() - start > 4000) throw new Error(`timed out waiting for ${needle}\n${log}`);
      await new Promise((r) => setTimeout(r, 40));
    }
  };
  await waitFor("watching");
  writeFileSync(join(dir, "box.d2t"), "box,: Box\n");
  await waitFor("box.d2");
  assert.match(readFileSync(join(dir, "box.d2"), "utf8"), /box: Box/);
  writeFileSync(join(dir, "box.d2t"), "box,: Crate\n");
  const start = Date.now();
  while (!readFileSync(join(dir, "box.d2"), "utf8").includes("Crate")) {
    if (Date.now() - start > 4000) throw new Error(readFileSync(join(dir, "box.d2"), "utf8"));
    await new Promise((r) => setTimeout(r, 40));
  }
  child.kill("SIGTERM");
});

test("layout other than dagre, elk, or tala is refused", () => {
  const result = run(["compile", "--layout", "dot"]);
  assert.equal(result.status, 2);
  assert.match(result.stderr, /dagre, elk, or tala/);
});

test("--layout tala is accepted and passed to d2", { skip: process.platform === "win32" }, () => {
  const dir = mkdtempSync(join(tmpdir(), "d2t-tala-"));
  const log = join(dir, "args");
  const d2 = join(dir, "d2");
  writeFileSync(
    d2,
    `#!/bin/sh
printf '%s\\n' "$@" >> ${JSON.stringify(log)}
case "$1" in
  --version) echo v0.11.0 ;;
  validate) exit 0 ;;
esac
exit 0
`,
  );
  chmodSync(d2, 0o755);
  writeFileSync(join(dir, "app.d2t"), "a -> b -> c\n");
  const result = run(["compile", join(dir, "app.d2t"), "--no-banner", "--render", "--layout", "tala"], dir, { D2_BIN: d2 });
  assert.equal(result.status, 0, result.stderr);
  assert.match(readFileSync(log, "utf8"), /--layout\ntala\n/);
});

test("a file outside the input root is not written through --out", () => {
  const proj = mkdtempSync(join(tmpdir(), "d2t-proj-"));
  const other = mkdtempSync(join(tmpdir(), "d2t-other-"));
  const out = mkdtempSync(join(tmpdir(), "d2t-out-"));
  writeFileSync(join(proj, "in.d2t"), "app,: App\n");
  writeFileSync(join(other, "evil.d2t"), "app,: App\n");
  const result = run(["compile", "--out", out, "--no-banner", proj, join(other, "evil.d2t")]);
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /refusing/);
  assert.equal(readFileSync(join(out, "in.d2"), "utf8").includes("app:"), true);
});

test("symlinks are not compiled", () => {
  const dir = mkdtempSync(join(tmpdir(), "d2t-link-"));
  const real = join(dir, "real.d2t");
  writeFileSync(real, "app,: App\n");
  symlinkSync(real, join(dir, "link.d2t"));
  const result = run(["compile", join(dir, "link.d2t"), "--no-banner"]);
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /symlink/);
});

test("a template-only file writes no diagram and watch follows imports", async () => {
  const dir = mkdtempSync(join(tmpdir(), "d2t-lib-"));
  writeFileSync(
    join(dir, "templates.d2t"),
    "vars: {\n  templates: {\n    service: {\n      shape: hexagon\n    }\n  }\n}\n",
  );
  writeFileSync(join(dir, "mid.d2t"), "...@templates.d2t\n");
  writeFileSync(join(dir, "app.d2t"), "...@mid.d2t\napp,: App {\n  api,app: API {\n    [[service]]\n  }\n}\n");
  const once = run(["compile", dir, "--no-banner"]);
  assert.equal(once.status, 0, once.stderr);
  assert.equal(existsSync(join(dir, "templates.d2")), false);
  assert.equal(existsSync(join(dir, "mid.d2")), false);
  assert.match(readFileSync(join(dir, "app.d2"), "utf8"), /shape: hexagon/);

  const child = spawn(process.execPath, ["--experimental-strip-types", bin, "watch", dir, "--no-banner", "--interval", "80"], {
    stdio: ["ignore", "pipe", "pipe"],
  });
  let log = "";
  child.stderr?.on("data", (buf: Buffer) => {
    log += buf.toString();
  });
  const waitFor = async (needle: string) => {
    const start = Date.now();
    while (!log.includes(needle)) {
      if (Date.now() - start > 4000) throw new Error(`timed out waiting for ${needle}\n${log}`);
      await new Promise((r) => setTimeout(r, 40));
    }
  };
  await waitFor("watching");
  await waitFor("templates only");
  writeFileSync(
    join(dir, "templates.d2t"),
    "vars: {\n  templates: {\n    service: {\n      shape: cylinder\n    }\n  }\n}\n",
  );
  const start = Date.now();
  while (!readFileSync(join(dir, "app.d2"), "utf8").includes("cylinder")) {
    if (Date.now() - start > 4000) throw new Error(`${log}\n${readFileSync(join(dir, "app.d2"), "utf8")}`);
    await new Promise((r) => setTimeout(r, 40));
  }
  assert.equal(existsSync(join(dir, "templates.d2")), false);
  child.kill("SIGTERM");
});

test("a symlink d2t import is refused", () => {
  const dir = mkdtempSync(join(tmpdir(), "d2t-sym-"));
  const real = join(dir, "real.d2t");
  writeFileSync(real, "vars: {\n  templates: {\n    service: { shape: hexagon }\n  }\n}\n");
  symlinkSync(real, join(dir, "link.d2t"));
  writeFileSync(join(dir, "app.d2t"), "...@link.d2t\napp,: App {\n  [[service]]\n}\n");
  const result = run(["compile", join(dir, "app.d2t"), "--no-banner"]);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /symbolic links are not imported/);
});

test("oversized input is refused", () => {
  const dir = mkdtempSync(join(tmpdir(), "d2t-big-"));
  writeFileSync(join(dir, "big.d2t"), "a".repeat(1_000_001));
  const result = run(["compile", join(dir, "big.d2t"), "--no-banner"]);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /exceeds/);
});

function importFixture() {
  const dir = mkdtempSync(join(tmpdir(), "d2t-bound-"));
  mkdirSync(join(dir, "shared"));
  mkdirSync(join(dir, "app"));
  writeFileSync(join(dir, "shared", "lib.d2t"), "vars: {\n  templates: {\n    service: { shape: hexagon }\n  }\n}\n");
  writeFileSync(join(dir, "app", "main.d2t"), "...@../shared/lib.d2t\napp,: App {\n  [[service]]\n}\n");
  return dir;
}

test("an import outside the input's folder is refused by default", () => {
  const dir = importFixture();
  const result = run(["compile", join(dir, "app", "main.d2t"), "--no-banner"], mkdtempSync(join(tmpdir(), "d2t-cwd-")));
  assert.equal(result.status, 1);
  assert.match(result.stderr, /outside the project folder/);
  assert.equal(existsSync(join(dir, "app", "main.d2")), false);
});

test("--import-root widens the boundary, and the current directory counts when it contains the input", () => {
  const dir = importFixture();
  const widened = run(["compile", join(dir, "app", "main.d2t"), "--no-banner", "--import-root", dir], mkdtempSync(join(tmpdir(), "d2t-cwd-")));
  assert.equal(widened.status, 0, widened.stderr);
  assert.match(readFileSync(join(dir, "app", "main.d2"), "utf8"), /hexagon/);
  const again = importFixture();
  const fromRoot = run(["compile", "app/main.d2t", "--no-banner"], again);
  assert.equal(fromRoot.status, 0, fromRoot.stderr);
});

test("an import through a directory symlink that leaves the boundary is refused", () => {
  const dir = importFixture();
  const other = mkdtempSync(join(tmpdir(), "d2t-other-"));
  writeFileSync(join(other, "lib.d2t"), "vars: {\n  templates: {\n    service: { shape: hexagon }\n  }\n}\n");
  symlinkSync(other, join(dir, "app", "vendor"));
  writeFileSync(join(dir, "app", "main.d2t"), "...@vendor/lib.d2t\napp,: App {\n  [[service]]\n}\n");
  const result = run(["compile", "app/main.d2t", "--no-banner"], dir);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /outside the project folder/);
});

test("a folder whose name starts with two dots is not treated as outside the root", () => {
  const dir = mkdtempSync(join(tmpdir(), "d2t-dots-"));
  mkdirSync(join(dir, "..lib"));
  writeFileSync(join(dir, "..lib", "tpl.d2t"), "vars: {\n  templates: {\n    service: { shape: hexagon }\n  }\n}\n");
  writeFileSync(join(dir, "..lib", "app.d2t"), "...@tpl.d2t\napp,: App {\n  [[service]]\n}\n");
  const result = run(["compile", dir, "--no-banner", "--out", join(dir, "out")]);
  assert.equal(result.status, 0, result.stderr);
  assert.match(readFileSync(join(dir, "out", "..lib", "app.d2"), "utf8"), /hexagon/);
});
