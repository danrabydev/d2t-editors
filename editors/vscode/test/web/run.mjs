/**
 * Builds the browser extension and runs a headless VS Code for the Web smoke test.
 * Not part of `npm test`: it downloads a VS Code web build on first run.
 */

import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";
import { bundleBrowser } from "../../pack.mjs";
import { stageD2 } from "../../scripts/stage-d2.mjs";

const require = createRequire(import.meta.url);
const dir = dirname(fileURLToPath(import.meta.url));
const extension = join(dir, "..", "..");

const esbuild = require("esbuild");
const { runTests } = require("@vscode/test-web");

await bundleBrowser();
stageD2();
await esbuild.build({
  entryPoints: [join(dir, "suite.ts")],
  bundle: true,
  format: "cjs",
  platform: "browser",
  target: "es2022",
  external: ["vscode"],
  outfile: join(extension, "dist", "web-suite.js"),
});

const workspace = mkdtempSync(join(tmpdir(), "d2t-web-"));
writeFileSync(join(workspace, "hello.d2t"), "api,: API\n");
writeFileSync(join(workspace, "boards.d2t"), "x: X\nlayers: {\n  night: {\n    y: Y\n  }\n}\n");
writeFileSync(join(workspace, "bad.d2t"), "child,missing: Child\n");
writeFileSync(join(workspace, "theme.d2css"), 'hexagon {\nstyle.fill: "#abc"\n}\n');

await runTests({
  browserType: "chromium",
  extensionDevelopmentPath: extension,
  extensionTestsPath: join(extension, "dist", "web-suite.js"),
  folderPath: workspace,
  headless: true,
  quality: "stable",
  port: 8934,
  browserOptions: ["--disable-gpu", "--disable-dev-shm-usage"],
  testRunnerDataDir: join(extension, ".vscode-test-web"),
});
