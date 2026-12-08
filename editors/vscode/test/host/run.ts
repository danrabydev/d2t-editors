import { spawn, spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { delimiter, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { downloadAndUnzipVSCode } from "@vscode/test-electron";
import { stageD2 } from "../../scripts/stage-d2.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const extensionRoot = resolve(here, "..", "..");
const version = process.env.VSCODE_VERSION ?? "1.85.0";
const scenarios = (process.env.SCENARIOS ?? "trusted,untrusted,nod2").split(",");
const scenarioTimeoutSeconds = Number(process.env.D2T_SCENARIO_TIMEOUT ?? 150);
const cachePath = process.env.VSCODE_TEST_CACHE ?? join(extensionRoot, ".vscode-test");

function build() {
  const esbuild = join(extensionRoot, "node_modules", ".bin", process.platform === "win32" ? "esbuild.cmd" : "esbuild");
  const common = ["--bundle", "--platform=node", "--format=cjs", "--external:vscode", "--log-level=warning"];
  for (const args of [
    ["src/extension.ts", `--outfile=dist/extension.js`, "--external:@d2lang/d2"],
    ["test/host/suite.ts", `--outfile=dist-test/suite.js`],
  ]) {
    const result = spawnSync(esbuild, [...args, ...common], { cwd: extensionRoot, stdio: "inherit", shell: process.platform === "win32" });
    if (result.status !== 0) process.exit(result.status ?? 1);
  }
}

function killTree(pid: number | undefined) {
  if (!pid) return;
  if (process.platform === "win32") {
    spawnSync("taskkill", ["/pid", String(pid), "/t", "/f"], { stdio: "ignore" });
    return;
  }
  try {
    process.kill(-pid, "SIGKILL");
  } catch {
    try {
      process.kill(pid, "SIGKILL");
    } catch {}
  }
}

function withoutD2(pathValue: string): string {
  return pathValue
    .split(delimiter)
    .filter((dir) => dir && !existsSync(join(dir, "d2")) && !existsSync(join(dir, "d2.exe")))
    .join(delimiter);
}

async function runScenario(name: string, vscodeExecutablePath: string): Promise<boolean> {
  const root = mkdtempSync(join(tmpdir(), `d2t-host-${name}-`));
  const ws = join(root, "My Workspace");
  const userData = join(root, "user");
  const extensions = join(root, "extensions");
  const home = join(root, "home");
  for (const dir of [ws, join(userData, "User"), extensions, home]) mkdirSync(dir, { recursive: true });
  for (const sub of ["lib", "cy"]) mkdirSync(join(ws, sub));
  writeFileSync(join(ws, "seed.d2t"), "seed,: Seed\n");
  writeFileSync(
    join(userData, "User", "settings.json"),
    JSON.stringify({
      "security.workspace.trust.enabled": name === "untrusted",
      "security.workspace.trust.startupPrompt": "never",
      "security.workspace.trust.banner": "never",
      "d2t.compileOn": "change",
      "telemetry.telemetryLevel": "off",
      "update.mode": "none",
      "workbench.startupEditor": "none",
      "workbench.enableExperiments": false,
    }),
  );

  const env: Record<string, string> = {
    D2T_SCENARIO: name,
    D2T_WS: ws,
    D2T_SPY_LOG: join(root, "spy.log"),
  };
  const realD2 = process.env.D2_BIN;
  if (name === "trusted" && realD2) {
    env.D2_BIN = realD2;
    env.D2T_REAL_D2 = realD2;
    // d2 reads these over a file's own d2-config. The preview must not pass them on.
    env.D2_PAD = "100";
    env.D2_THEME = "1";
  } else {
    env.D2_BIN = "";
  }
  if (name === "nod2") {
    env.PATH = withoutD2(process.env.PATH ?? "");
    // A throwaway HOME hangs the extension host on macOS (stable VS Code, no login keychain), so only the
    // fixed probe locations can be checked there. See the check in the scenario loop.
    if (process.platform !== "darwin") {
      env.HOME = home;
      env.USERPROFILE = home;
      env.LOCALAPPDATA = home;
    }
  }
  if (name === "untrusted") {
    const spyDir = join(root, "spy-bin");
    mkdirSync(spyDir, { recursive: true });
    if (process.platform !== "win32") {
      writeFileSync(join(spyDir, "d2"), '#!/bin/sh\necho "$@" >> "$D2T_SPY_LOG"\nexit 0\n', { mode: 0o755 });
      env.PATH = `${spyDir}${delimiter}${process.env.PATH ?? ""}`;
    }
  }

  // runTests() always passes --disable-workspace-trust, which makes Restricted Mode untestable.
  const args = [
    ws,
    "--no-sandbox",
    "--disable-gpu",
    "--disable-gpu-sandbox",
    "--disable-updates",
    "--disable-extensions",
    "--skip-welcome",
    "--skip-release-notes",
    "--no-cached-data",
    `--user-data-dir=${userData}`,
    `--extensions-dir=${extensions}`,
    `--extensionDevelopmentPath=${extensionRoot}`,
    `--extensionTestsPath=${join(extensionRoot, "dist-test", "suite.js")}`,
  ];
  if (name !== "untrusted") args.push("--disable-workspace-trust");
  const code = await new Promise<number | null>((done) => {
    const child = spawn(vscodeExecutablePath, args, {
      env: { ...process.env, ...env },
      stdio: "inherit",
      detached: process.platform !== "win32",
    });
    const timer = setTimeout(() => {
      console.error(`scenario ${name} exceeded ${scenarioTimeoutSeconds}s, killing VS Code`);
      killTree(child.pid);
      done(124);
    }, scenarioTimeoutSeconds * 1000);
    child.on("exit", (exitCode, signal) => {
      clearTimeout(timer);
      done(exitCode ?? (signal ? 1 : null));
    });
    child.on("error", (err) => {
      clearTimeout(timer);
      console.error(err);
      done(1);
    });
  });
  if (code !== 0) console.error(`scenario ${name} failed with exit code ${code}`);
  return code === 0;
}

build();
stageD2();
cpSync(join(extensionRoot, "..", "..", "LICENSE"), join(extensionRoot, "LICENSE"));
const executable = await downloadAndUnzipVSCode({ version, cachePath });
let failed = 0;
const macProbes = ["/opt/homebrew/bin/d2", "/usr/local/bin/d2", join(homedir(), ".local", "bin", "d2")];
for (const name of scenarios) {
  if (name === "nod2" && process.platform === "darwin" && macProbes.some((p) => existsSync(p))) {
    console.log("\nskipping scenario nod2: d2 is installed in a location the extension probes");
    continue;
  }
  console.log(`\n=== VS Code ${version}, scenario ${name} ===`);
  if (!(await runScenario(name, executable))) failed++;
}
process.exit(failed ? 1 : 0);
