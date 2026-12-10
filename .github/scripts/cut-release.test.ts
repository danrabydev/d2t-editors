import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { changelogEntries, closedPullsArgs, commandFailure, previousRelease, releaseConflict, replaceRootVersion, resolveVersion, assertPreviewCompatible, type MergedPull, type ReleasePoint } from "./cut-release.ts";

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

test("changelog entries group user-facing titles and drop noise", () => {
  const pulls: MergedPull[] = [
    { number: 3, title: "feat: legend", mergedAt: "2026-12-06T23:00:00Z", mergeCommitSha: "aaa" },
    { number: 16, title: "fix: keep quotes", mergedAt: "2026-12-06T23:20:00Z", mergeCommitSha: "fix" },
    { number: 17, title: "security: lock the token", mergedAt: "2026-12-06T23:30:00Z", mergeCommitSha: "sec" },
    { number: 18, title: "sec(token): rotate", mergedAt: "2026-12-06T23:31:00Z", mergeCommitSha: "sec2" },
    { number: 19, title: "perf: fewer walks", mergedAt: "2026-12-06T23:32:00Z", mergeCommitSha: "perf" },
    { number: 20, title: "feat!: rename the command", mergedAt: "2026-12-06T23:33:00Z", mergeCommitSha: "bang" },
    { number: 5, title: "Release prep: 0.3.2", mergedAt: "2026-12-06T23:40:00Z", mergeCommitSha: "bbb" },
    { number: 8, title: "Release 1.0.2", mergedAt: "2026-12-06T23:50:00Z", mergeCommitSha: "rel" },
    { number: 9, title: "ci: install deps", mergedAt: "2026-12-06T23:51:00Z", mergeCommitSha: "ci" },
    { number: 10, title: "test: flake", mergedAt: "2026-12-06T23:52:00Z", mergeCommitSha: "te" },
    { number: 11, title: "docs: readme", mergedAt: "2026-12-06T23:53:00Z", mergeCommitSha: "do" },
    { number: 12, title: "chore: tidy", mergedAt: "2026-12-06T23:54:00Z", mergeCommitSha: "ch" },
    { number: 13, title: "build: pack", mergedAt: "2026-12-06T23:55:00Z", mergeCommitSha: "bu" },
    { number: 14, title: "style: whitespace", mergedAt: "2026-12-06T23:56:00Z", mergeCommitSha: "st" },
    { number: 15, title: "refactor: rename private helper", mergedAt: "2026-12-06T23:57:00Z", mergeCommitSha: "re" },
    { number: 1, title: "older", mergedAt: "2026-12-01T00:00:00Z", mergeCommitSha: "old" },
  ];
  const included = new Set(pulls.map((pull) => pull.mergeCommitSha).filter((sha) => sha !== "old"));
  assert.deepEqual(changelogEntries(pulls, included), [
    { kind: "added", text: "Legend (#3)" },
    { kind: "fixed", text: "Keep quotes (#16)" },
    { kind: "changed", text: "Fewer walks (#19)" },
    { kind: "changed", text: "Rename the command (#20)" },
    { kind: "changed", text: "Release prep: 0.3.2 (#5)" },
    { kind: "security", text: "Lock the token (#17)" },
    { kind: "security", text: "Rotate (#18)" },
  ]);
  assert.deepEqual(changelogEntries(pulls, new Set()), [{ text: "Maintenance release." }]);
  assert.deepEqual(
    changelogEntries([{ number: 2, title: "Release 1.0.0", mergedAt: "2026-12-02T00:00:00Z", mergeCommitSha: "back" }], new Set(["back"])),
    [{ text: "Maintenance release." }],
  );
  assert.deepEqual(
    changelogEntries([{ number: 4, title: "already (#4)", mergedAt: "2026-12-02T00:00:00Z", mergeCommitSha: "c" }], new Set(["c"])),
    [{ kind: "changed", text: "Already (#4)" }],
  );
  const stacked = { number: 13, title: "feat: apply stylesheet rules on compiled D2", mergedAt: "2026-12-07T13:46:49Z", mergeCommitSha: "b55860f" };
  assert.deepEqual(changelogEntries([stacked], new Set(["b55860f"])), [
    { kind: "added", text: "Apply stylesheet rules on compiled D2 (#13)" },
  ]);
});

test("closed pull requests are listed without a base=main filter", () => {
  const args = closedPullsArgs("danrabydev/d2t-editors", 2);
  assert.deepEqual(args.slice(0, 3), ["api", "--jq", "map({number, title, merged_at, merge_commit_sha})"]);
  const path = args[3] ?? "";
  assert.match(path, /state=closed/);
  assert.match(path, /page=2/);
  assert.equal(path.includes("base="), false);
});

test("a command that overflows its output buffer names that error", () => {
  const message = commandFailure("gh", ["api", "repos/danrabydev/d2t-editors/pulls"], {
    error: { code: "ENOBUFS", message: "spawnSync gh ENOBUFS" },
    stdout: "",
    stderr: "",
  });
  assert.match(message, /gh api repos\/danrabydev\/d2t-editors\/pulls failed/);
  assert.match(message, /ENOBUFS/);

  const marker = "TAIL-MARKER";
  const stream = `${"x".repeat(5000)}${marker}`;
  const capped = commandFailure("gh", ["api", "repos/danrabydev/d2t-editors/pulls"], {
    error: { code: "ENOBUFS", message: "spawnSync gh ENOBUFS" },
    stdout: stream,
    stderr: stream,
  });
  assert.match(capped, /ENOBUFS/);
  assert.equal(capped.includes(marker), false);
  assert.equal((capped.match(/truncated \d+ characters/g) ?? []).length, 2);
  assert.ok(capped.length < 4096 * 2 + 400, String(capped.length));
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
