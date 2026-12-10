import { spawnSync } from "node:child_process";
import { appendFileSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { CHANGELOG_MD, CHANGELOG_YML, addRelease, parseChangelog, renderChangelog, serializeChangelog, type Change, type ChangeKind } from "../../editors/vscode/scripts/changelog.ts";
import { bumpSemver, compareSemver, formatSemver, parseSemver, type SemVer } from "../../editors/vscode/scripts/semver.ts";

export interface ReleasePoint {
  version: string;
  sha: string;
  kind: "tag" | "branch";
}

export interface MergedPull {
  number: number;
  title: string;
  mergedAt: string;
  mergeCommitSha: string;
}

const VERSION_FILES = ["package.json", "editors/vscode/package.json", "editors/vscode/package-lock.json", CHANGELOG_YML, CHANGELOG_MD];

export function resolveVersion(current: string, bump: string, exact: string): string {
  const parsed = parseSemver(current);
  if (!parsed) throw new Error(`current version ${current} must be major.minor.patch`);
  const trimmed = exact.trim();
  let next: SemVer;
  if (trimmed) {
    const chosen = parseSemver(trimmed);
    if (!chosen) throw new Error(`version ${trimmed} must be major.minor.patch`);
    next = chosen;
  } else if (bump === "patch" || bump === "minor" || bump === "major") {
    next = bumpSemver(parsed, bump);
  } else {
    throw new Error("bump must be patch, minor, or major");
  }
  if (compareSemver(next, parsed) <= 0) throw new Error(`version ${formatSemver(next)} must be greater than ${current}`);
  return formatSemver(next);
}

export function assertPreviewCompatible(version: string, preview: boolean): void {
  const major = parseSemver(version)?.major;
  if (major === 0 && preview !== true) {
    throw new Error('editors/vscode/package.json must set "preview": true for every 0.x release. Remove it at 1.0.0.');
  }
  if (major !== 0 && preview === true) {
    throw new Error('editors/vscode/package.json still has "preview": true; remove it for 1.0.0 and later.');
  }
}

export function releaseConflict(version: string, existing: { branches: string[]; tags: string[]; releases: string[] }): string | null {
  if (existing.branches.includes(`release/${version}`)) return `branch release/${version} already exists`;
  if (existing.tags.includes(`v${version}`)) return `tag v${version} already exists`;
  if (existing.releases.includes(`v${version}`)) return `GitHub release v${version} already exists`;
  return null;
}

/** The highest release tag or release branch. A tag wins when both name the same version. */
export function previousRelease(refs: ReleasePoint[]): ReleasePoint | null {
  const valid = refs.filter((ref) => parseSemver(ref.version));
  valid.sort((a, b) => {
    const byVersion = compareSemver(parseSemver(b.version)!, parseSemver(a.version)!);
    if (byVersion !== 0) return byVersion;
    if (a.kind === b.kind) return 0;
    return a.kind === "tag" ? -1 : 1;
  });
  return valid[0] ?? null;
}

/**
 * Closed pull requests, any base branch.
 * A stacked pull request keeps its parent branch as `base` after its squash
 * commit is on main, so `base=main` drops it. Inclusion is the merge commit.
 */
export function closedPullsPath(repo: string, page: number): string {
  return `repos/${repo}/pulls?state=closed&per_page=100&page=${page}`;
}

/** Fields the release notes read. The full pull payload is larger than spawnSync's default buffer. */
export const PULLS_JQ = "map({number, title, merged_at, merge_commit_sha})";

export function closedPullsArgs(repo: string, page: number): string[] {
  return ["api", "--jq", PULLS_JQ, closedPullsPath(repo, page)];
}

const SKIPPED_TYPES = new Set(["ci", "test", "docs", "chore", "build", "style", "refactor"]);
const KIND_ORDER: Record<ChangeKind, number> = { added: 0, fixed: 1, changed: 2, security: 3 };

/** A user-facing note from a pull request title, or null when the title is release noise. */
export function releaseNote(title: string, number: number): Change | null {
  const clean = title.replace(/[\r\n]+/g, " ").replace(/\s+/g, " ").trim();
  if (/^release\s+\d+\.\d+\.\d+$/i.test(clean)) return null;
  const match = /^(feat|fix|security|sec|perf|ci|test|docs|chore|build|style|refactor)(\([^)]*\))?(!)?:\s+(.+)$/i.exec(clean);
  let body = clean;
  let kind: ChangeKind = "changed";
  if (match) {
    const type = match[1]!.toLowerCase();
    const breaking = Boolean(match[3]);
    body = match[4]!.trim();
    if (SKIPPED_TYPES.has(type)) return null;
    if (breaking || type === "perf") kind = "changed";
    else if (type === "feat") kind = "added";
    else if (type === "fix") kind = "fixed";
    else kind = "security";
  }
  if (!body) return null;
  const first = body[0] ?? "";
  if (first >= "a" && first <= "z") body = first.toUpperCase() + body.slice(1);
  const suffix = `(#${number})`;
  if (!body.includes(suffix)) body = `${body} ${suffix}`;
  return { kind, text: body };
}

export function changelogEntries(pulls: MergedPull[], shas: ReadonlySet<string>): Change[] {
  const chosen = pulls.filter((pull) => shas.has(pull.mergeCommitSha));
  chosen.sort((a, b) => a.mergedAt.localeCompare(b.mergedAt) || a.number - b.number);
  const notes: Change[] = [];
  for (const pull of chosen) {
    const note = releaseNote(pull.title, pull.number);
    if (note) notes.push(note);
  }
  if (notes.length === 0) return [{ text: "Maintenance release." }];
  notes.sort((a, b) => KIND_ORDER[a.kind ?? "changed"] - KIND_ORDER[b.kind ?? "changed"]);
  return notes;
}

/** Replace the first `times` occurrences of the root package version, nowhere else. */
export function replaceRootVersion(text: string, from: string, to: string, times: number): string {
  const needle = `"version": "${from}"`;
  let seen = 0;
  let start = 0;
  let out = "";
  while (seen < times) {
    const at = text.indexOf(needle, start);
    if (at < 0) throw new Error(`found ${seen} of ${times} root version fields for ${from}`);
    out += text.slice(start, at) + `"version": "${to}"`;
    start = at + needle.length;
    seen++;
  }
  return out + text.slice(start);
}

/** Larger than one page of pull requests, and larger than spawnSync's 1 MiB default. */
const MAX_COMMAND_BUFFER = 64 * 1024 * 1024;
/** How much of each stream is copied into a thrown error. The rest is not logged. */
const FAILURE_DETAIL_CAP = 4096;

function capDetail(text: string): string {
  const trimmed = text.trim();
  if (trimmed.length <= FAILURE_DETAIL_CAP) return trimmed;
  return `${trimmed.slice(0, FAILURE_DETAIL_CAP)}\n… truncated ${trimmed.length - FAILURE_DETAIL_CAP} characters`;
}

export function commandFailure(
  command: string,
  args: string[],
  result: { error?: { code?: string; name?: string; message?: string } | null; stdout?: string | null; stderr?: string | null },
): string {
  const error = result.error;
  const named = error ? `${error.code || error.name || "Error"}: ${error.message ?? ""}`.trim() : "";
  const detail = [named, capDetail(result.stderr ?? ""), capDetail(result.stdout ?? "")].filter(Boolean).join("\n");
  return `${command} ${args.join(" ")} failed: ${detail || "unknown error"}`;
}

function run(command: string, args: string[], allowFail = false): { status: number; stdout: string; stderr: string } {
  const result = spawnSync(command, args, { encoding: "utf8", maxBuffer: MAX_COMMAND_BUFFER });
  const stdout = result.stdout ?? "";
  const stderr = result.stderr ?? "";
  if ((result.status ?? 1) !== 0 && !allowFail) {
    throw new Error(commandFailure(command, args, { error: result.error, stdout, stderr }));
  }
  return { status: result.status ?? 1, stdout, stderr };
}

function readJson(path: string): { version: string; preview?: boolean; packages?: { "": { version: string } } } {
  return JSON.parse(readFileSync(path, "utf8")) as { version: string; preview?: boolean; packages?: { "": { version: string } } };
}

function releasePoints(): ReleasePoint[] {
  run("git", ["fetch", "origin", "+refs/tags/*:refs/tags/*", "+refs/heads/release/*:refs/remotes/origin/release/*"]);
  const listed = run("git", ["for-each-ref", "--format=%(refname:short)%00%(*objectname)%00%(objectname)", "refs/tags", "refs/remotes/origin/release"]).stdout;
  const points: ReleasePoint[] = [];
  for (const line of listed.split("\n")) {
    if (!line) continue;
    const [name, peeled, object] = line.split("\0");
    const sha = peeled || object;
    if (!name || !sha) continue;
    const tag = /^v(\d+\.\d+\.\d+)$/.exec(name);
    if (tag && parseSemver(tag[1])) points.push({ version: tag[1], sha, kind: "tag" });
    const branch = /^(?:origin\/)?release\/(\d+\.\d+\.\d+)$/.exec(name);
    if (branch && parseSemver(branch[1])) points.push({ version: branch[1], sha, kind: "branch" });
  }
  return points;
}

function remoteNames(kind: "heads" | "tags", ref: string): string[] {
  const listed = run("git", ["ls-remote", `--${kind}`, "origin", ref]).stdout;
  return listed.split("\n").map((line) => line.split("\t")[1]?.replace(/\^\{\}$/, "")).filter((name): name is string => !!name);
}

function releaseExists(tag: string): boolean {
  const repo = process.env.GITHUB_REPOSITORY;
  if (!repo) throw new Error("GITHUB_REPOSITORY is required");
  return run("gh", ["release", "view", tag, "--repo", repo], true).status === 0;
}

function mergedPulls(): MergedPull[] {
  const repo = process.env.GITHUB_REPOSITORY;
  if (!repo) throw new Error("GITHUB_REPOSITORY is required");
  const pulls: MergedPull[] = [];
  for (let page = 1; page <= 30; page++) {
    const batch = JSON.parse(run("gh", closedPullsArgs(repo, page)).stdout) as Array<{
      number: number;
      title: string;
      merged_at: string | null;
      merge_commit_sha: string | null;
    }>;
    if (!Array.isArray(batch)) throw new Error("pull list was not an array");
    for (const pull of batch) {
      if (pull.merged_at && pull.merge_commit_sha) {
        pulls.push({ number: pull.number, title: pull.title, mergedAt: pull.merged_at, mergeCommitSha: pull.merge_commit_sha });
      }
    }
    if (batch.length < 100) return pulls;
  }
  throw new Error("too many closed pull requests to list");
}

function assertOnlyVersionLines(path: string, from: string, to: string, times: number): void {
  const diff = run("git", ["diff", "-U0", "--", path]).stdout;
  const changed = diff.split("\n").filter((line) => /^[+-]/.test(line) && !line.startsWith("+++") && !line.startsWith("---"));
  if (changed.length !== times * 2) throw new Error(`${path} changed ${changed.length} lines, expected ${times * 2}:\n${diff}`);
  for (const line of changed) {
    const body = line.slice(1).trim();
    if (body !== `"version": "${from}",` && body !== `"version": "${to}",`) {
      throw new Error(`${path} changed an unexpected line: ${line}`);
    }
  }
}

function cut(): void {
  if (process.env.GITHUB_REF !== "refs/heads/main") throw new Error("Run manual release from the main branch.");
  const head = run("git", ["rev-parse", "HEAD"]).stdout.trim();
  const main = run("git", ["rev-parse", "origin/main"]).stdout.trim();
  if (head !== main) throw new Error(`refusing to cut a release from ${head}; origin/main is ${main}`);

  const root = readJson("package.json");
  const extension = readJson("editors/vscode/package.json");
  const lock = readJson("editors/vscode/package-lock.json");
  if (root.version !== extension.version) throw new Error(`package.json ${root.version} and editors/vscode/package.json ${extension.version} must match`);
  if (lock.version !== root.version || lock.packages?.[""].version !== root.version) {
    throw new Error("package-lock.json root version does not match package.json");
  }
  const version = resolveVersion(root.version, process.env.BUMP ?? "", process.env.EXACT ?? "");
  assertPreviewCompatible(version, extension.preview === true);
  const conflict = releaseConflict(version, {
    branches: remoteNames("heads", `refs/heads/release/${version}`).map((name) => name.replace(/^refs\/heads\//, "")),
    tags: remoteNames("tags", `refs/tags/v${version}`).map((name) => name.replace(/^refs\/tags\//, "")),
    releases: releaseExists(`v${version}`) ? [`v${version}`] : [],
  });
  if (conflict) throw new Error(conflict);

  const previous = previousRelease(releasePoints());
  const range = previous ? `${previous.sha}..HEAD` : "HEAD";
  const shas = new Set(run("git", ["rev-list", range]).stdout.split("\n").filter(Boolean));
  const notes = changelogEntries(mergedPulls(), shas);
  const changelog = addRelease(parseChangelog(readFileSync(CHANGELOG_YML, "utf8")), {
    version,
    changes: notes,
  });
  writeFileSync(CHANGELOG_YML, serializeChangelog(changelog));
  writeFileSync(CHANGELOG_MD, renderChangelog(changelog));
  for (const [path, times] of [["package.json", 1], ["editors/vscode/package.json", 1], ["editors/vscode/package-lock.json", 2]] as const) {
    writeFileSync(path, replaceRootVersion(readFileSync(path, "utf8"), root.version, version, times));
    assertOnlyVersionLines(path, root.version, version, times);
  }
  const status = run("git", ["status", "--porcelain"]).stdout.split("\n").filter(Boolean);
  for (const line of status) {
    const path = line.slice(3);
    if (!VERSION_FILES.includes(path)) throw new Error(`unexpected change: ${line}`);
  }
  run("git", ["add", "--", ...VERSION_FILES]);
  run("git", ["-c", "user.name=github-actions[bot]", "-c", "user.email=41898282+github-actions[bot]@users.noreply.github.com", "commit", "-m", `release: ${version}`]);
  run("git", ["push", "origin", `HEAD:refs/heads/release/${version}`]);
  const output = process.env.GITHUB_OUTPUT;
  if (!output) throw new Error("GITHUB_OUTPUT is required");
  appendFileSync(output, `version=${version}\nref=refs/heads/release/${version}\n`);
}

function isDirectRun(): boolean {
  const entry = process.argv[1];
  if (!entry) return false;
  try {
    return import.meta.url === pathToFileURL(realpathSync(entry)).href;
  } catch {
    return false;
  }
}

if (isDirectRun()) {
  try {
    cut();
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(1);
  }
}
