import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { dirname, isAbsolute, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");

function runnable(bin: string): boolean {
  return spawnSync(bin, ["--version"], { encoding: "utf8" }).status === 0;
}

/** The d2 the tests use: D2_BIN, then .tools/d2 in this repo, then `d2` on PATH. Undefined when none runs. */
export function findTestD2(): string | undefined {
  const candidates = [process.env.D2_BIN, join(root, ".tools", "d2"), join(root, ".tools", "d2.exe")].filter((c): c is string => !!c && existsSync(c));
  for (const bin of [...candidates, "d2"]) if (runnable(bin)) return bin;
  return undefined;
}

export const TEST_D2 = findTestD2();
export const REQUIRE_D2 = process.env.D2T_REQUIRE_D2 === "1";

/** Environment for a CLI child: D2_BIN is only honoured as an absolute path. */
export const D2_ENV: Record<string, string> = TEST_D2 && isAbsolute(TEST_D2) ? { D2_BIN: TEST_D2 } : {};
