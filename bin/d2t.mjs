#!/usr/bin/env node
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const flag = "--experimental-strip-types";
const native = process.features && process.features.typescript === "strip" && process.execArgv.includes(flag) === false && Number(process.versions.node.split(".")[0]) >= 23;
if (!native && !process.execArgv.includes(flag)) {
  const run = spawnSync(process.execPath, [flag, fileURLToPath(import.meta.url), ...process.argv.slice(2)], {
    stdio: "inherit",
  });
  process.exit(run.status ?? 1);
}

await import("../src/cli.ts");
