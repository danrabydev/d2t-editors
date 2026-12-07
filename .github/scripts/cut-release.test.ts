import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { changelogEntries, closedPullsPath, previousRelease, releaseConflict, replaceRootVersion, resolveVersion, assertPreviewCompatible, type MergedPull, type ReleasePoint } from "./cut-release.ts";

test("bump and an exact version", () => {
  assert.equal(resolveVersion("0.3.2", "patch", ""), "0.3.3");
  assert.equal(resolveVersion("0.3.2", "minor", ""), "0.4.0");
  assert.equal(resolveVersion("0.3.2", "major", ""), "1.0.0");
  assert.equal(resolveVersion("0.3.2", "patch", "  0.9.0  "), "0.9.0");
  assert.equal(resolveVersion("0.3.2", "minor", "   "), "0.4.0");
  assert.throws(() => resolveVersion("0.3.2", "patch", "0.3.2"), /greater than 0\.3\.2/);
  assert.throws(() => resolveVersion("0.3.2", "patch", "01.2.3"), /major\.minor\.patch/);
  assert.throws(() => resolveVersion("0.3.2", "other", ""), /patch, minor, or major/);
});

test("preview stays for 0.x and is refused at 1.0.0", () => {
  assert.doesNotThrow(() => assertPreviewCompatible("0.3.3", true));
  assert.throws(() => assertPreviewCompatible("0.4.0", false), /preview": true/);
  assert.throws(() => assertPreviewCompatible("1.0.0", true), /remove it for 1\.0\.0/);
});

test("an existing branch, tag, or GitHub release is a conflict", () => {
  assert.equal(releaseConflict("0.3.2", { branches: [], tags: [], releases: [] }), null);
  assert.match(releaseConflict("0.3.2", { branches: ["release/0.3.2"], tags: [], releases: [] }) ?? "", /branch/);
  assert.match(releaseConflict("0.3.2", { branches: [], tags: ["v0.3.2"], releases: [] }) ?? "", /tag/);
  assert.match(releaseConflict("0.3.2", { branches: [], tags: [], releases: ["v0.3.2"] }) ?? "", /GitHub release/);
});

test("the previous release is the highest version, and a tag wins a tie", () => {
  const refs: ReleasePoint[] = [
    { version: "0.3.1", sha: "branch", kind: "branch" },
    { version: "0.3.0", sha: "old", kind: "tag" },
    { version: "0.3.1", sha: "tag", kind: "tag" },
    { version: "not-a-version", sha: "nope", kind: "tag" },
  ];
  assert.deepEqual(previousRelease(refs), { version: "0.3.1", sha: "tag", kind: "tag" });
  assert.equal(previousRelease([]), null);
});

test("changelog entries are merged pull request titles since the previous release, oldest first", () => {
  const pulls: MergedPull[] = [
    { number: 3, title: "feat: legend", mergedAt: "2026-12-06T23:00:00Z", mergeCommitSha: "aaa" },
    { number: 5, title: "Release prep: 0.3.2", mergedAt: "2026-12-06T23:40:00Z", mergeCommitSha: "bbb" },
    { number: 1, title: "older", mergedAt: "2026-12-01T00:00:00Z", mergeCommitSha: "old" },
  ];
  assert.deepEqual(changelogEntries(pulls, new Set(["bbb", "aaa"])), ["feat: legend (#3)", "Release prep: 0.3.2 (#5)"]);
  assert.deepEqual(changelogEntries(pulls, new Set()), ["No pull requests merged since the previous release."]);
  assert.deepEqual(changelogEntries([{ number: 4, title: "already (#4)", mergedAt: "2026-12-02T00:00:00Z", mergeCommitSha: "c" }], new Set(["c"])), ["already (#4)"]);
  const stacked = { number: 13, title: "feat: apply stylesheet rules on compiled D2", mergedAt: "2026-12-07T13:46:49Z", mergeCommitSha: "b55860f" };
  assert.deepEqual(changelogEntries([stacked], new Set(["b55860f"])), ["feat: apply stylesheet rules on compiled D2 (#13)"]);
});

test("closed pull requests are listed without a base=main filter", () => {
  const path = closedPullsPath("danrabydev/d2t-editors", 2);
  assert.match(path, /state=closed/);
  assert.match(path, /page=2/);
  assert.equal(path.includes("base="), false);
});

test("version replacement touches only the root package version fields", () => {
  const version = JSON.parse(readFileSync("package.json", "utf8")).version as string;
  for (const [path, times] of [["package.json", 1], ["editors/vscode/package.json", 1], ["editors/vscode/package-lock.json", 2]] as const) {
    const before = readFileSync(path, "utf8");
    const after = replaceRootVersion(before, version, "9.9.9", times);
    const beforeLines = before.split("\n");
    const afterLines = after.split("\n");
    assert.equal(afterLines.length, beforeLines.length);
    const changed = beforeLines.filter((line, index) => line !== afterLines[index]);
    assert.equal(changed.length, times);
    for (const line of changed) assert.match(line, new RegExp(`"version": "${version.replace(/\./g, "\\.")}"`));
  }
  const lockBefore = JSON.parse(readFileSync("editors/vscode/package-lock.json", "utf8")) as { packages: Record<string, { version?: string }> };
  const lockAfter = JSON.parse(replaceRootVersion(readFileSync("editors/vscode/package-lock.json", "utf8"), version, "9.9.9", 2)) as {
    version: string;
    packages: Record<string, { version?: string }>;
  };
  assert.equal(lockAfter.version, "9.9.9");
  assert.equal(lockAfter.packages[""].version, "9.9.9");
  assert.equal(lockAfter.packages["node_modules/@typespec/ts-http-runtime"].version, lockBefore.packages["node_modules/@typespec/ts-http-runtime"].version);
});
