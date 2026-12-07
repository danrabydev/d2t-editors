import { readFileSync, realpathSync, writeFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { compareSemver, formatSemver, parseSemver } from "./semver.ts";

export const CHANGELOG_YML = "editors/vscode/changelog.yml";
export const CHANGELOG_MD = "editors/vscode/CHANGELOG.md";

export interface Change {
  text: string;
  changes?: Change[];
}

export interface Release {
  version: string;
  summary?: string;
  changes?: Change[];
}

export interface Changelog {
  releases: Release[];
}

const HEADER = [
  "# Newest release first.",
  "# editors/vscode/CHANGELOG.md is generated from this file.",
  "# Edit this file, then run: node --experimental-strip-types editors/vscode/scripts/changelog.ts",
];

export function quote(value: string): string {
  return `"${value.replace(/\\/g, "\\\\").replace(/"/g, '\\"').replace(/\n/g, "\\n").replace(/\t/g, "\\t")}"`;
}

export function unquote(raw: string, where: string): string {
  if (raw.length < 2 || !raw.startsWith('"') || !raw.endsWith('"')) {
    throw new Error(`${where}: expected a double-quoted string`);
  }
  let out = "";
  for (let i = 1; i < raw.length - 1; i++) {
    const char = raw[i];
    if (char !== "\\") {
      out += char;
      continue;
    }
    const next = raw[++i];
    if (next === "\\" || next === '"') out += next;
    else if (next === "n") out += "\n";
    else if (next === "t") out += "\t";
    else throw new Error(`${where}: bad escape \\${next ?? ""}`);
  }
  return out;
}

export function serializeChangelog(doc: Changelog): string {
  const lines = [...HEADER, "releases:"];
  for (const release of doc.releases) {
    lines.push(`  - version: ${quote(release.version)}`);
    if (release.summary) lines.push(`    summary: ${quote(release.summary)}`);
    if (release.changes?.length) {
      lines.push("    changes:");
      for (const change of release.changes) lines.push(...serializeChange(change, 6));
    }
  }
  return `${lines.join("\n")}\n`;
}

function serializeChange(change: Change, indent: number): string[] {
  const pad = " ".repeat(indent);
  if (!change.changes?.length) return [`${pad}- ${quote(change.text)}`];
  return [
    `${pad}- text: ${quote(change.text)}`,
    `${pad}  changes:`,
    ...change.changes.flatMap((child) => serializeChange(child, indent + 4)),
  ];
}

export function parseChangelog(text: string): Changelog {
  const lines = text.replace(/\r\n/g, "\n").split("\n");
  if (lines.length && lines[lines.length - 1] === "") lines.pop();
  const idx = { i: 0 };
  while (idx.i < lines.length && (lines[idx.i].startsWith("#") || lines[idx.i].trim() === "")) idx.i++;
  if (lines[idx.i] !== "releases:") throw new Error(`line ${idx.i + 1}: expected releases:`);
  idx.i++;
  const releases: Release[] = [];
  while (idx.i < lines.length) {
    if (lines[idx.i].trim() === "") {
      idx.i++;
      continue;
    }
    const versionLine = lines[idx.i];
    if (!versionLine.startsWith("  - version: ")) throw new Error(`line ${idx.i + 1}: expected a version`);
    const version = unquote(versionLine.slice("  - version: ".length), `line ${idx.i + 1}`);
    idx.i++;
    let summary: string | undefined;
    if (idx.i < lines.length && lines[idx.i].startsWith("    summary: ")) {
      summary = unquote(lines[idx.i].slice("    summary: ".length), `line ${idx.i + 1}`);
      idx.i++;
    }
    let changes: Change[] | undefined;
    if (idx.i < lines.length && lines[idx.i] === "    changes:") {
      idx.i++;
      changes = parseChanges(lines, idx, 6);
    }
    releases.push(summary ? { version, summary, changes } : { version, changes });
  }
  validate(releases);
  return { releases };
}

function parseChanges(lines: string[], idx: { i: number }, indent: number): Change[] {
  const prefix = `${" ".repeat(indent)}- `;
  const changes: Change[] = [];
  while (idx.i < lines.length) {
    const line = lines[idx.i];
    if (!line.startsWith(prefix)) break;
    const rest = line.slice(prefix.length);
    const at = idx.i + 1;
    idx.i++;
    if (rest.startsWith("text: ")) {
      const text = unquote(rest.slice("text: ".length), `line ${at}`);
      const nested = `${" ".repeat(indent + 2)}changes:`;
      if (lines[idx.i] !== nested) throw new Error(`line ${idx.i + 1}: expected nested changes`);
      idx.i++;
      changes.push({ text, changes: parseChanges(lines, idx, indent + 4) });
    } else {
      changes.push({ text: unquote(rest, `line ${at}`) });
    }
  }
  if (changes.length === 0) throw new Error(`line ${idx.i + 1}: expected a change`);
  return changes;
}

function checkChanges(changes: Change[], version: string): void {
  for (const change of changes) {
    if (!change.text.trim()) throw new Error(`release ${version} has an empty change`);
    if (change.changes?.length) checkChanges(change.changes, version);
  }
}

export const UNRELEASED = "Unreleased";

export function isUnreleased(version: string): boolean {
  return version === UNRELEASED;
}

function validate(releases: Release[]): void {
  if (releases.length === 0) throw new Error("changelog has no releases");
  const seen = new Set<string>();
  let previous: ReturnType<typeof parseSemver> = null;
  for (let index = 0; index < releases.length; index++) {
    const release = releases[index]!;
    if (isUnreleased(release.version)) {
      if (index !== 0) throw new Error("Unreleased must be the first entry");
      if (!release.summary && !release.changes?.length) throw new Error("Unreleased has no notes");
      continue;
    }
    const version = parseSemver(release.version);
    if (!version) throw new Error(`version ${release.version} must be major.minor.patch`);
    if (seen.has(release.version)) throw new Error(`duplicate version ${release.version}`);
    seen.add(release.version);
    if (previous && compareSemver(previous, version) <= 0) {
      throw new Error(`releases must be newest first: ${formatSemver(previous)} is not newer than ${release.version}`);
    }
    previous = version;
    if (!release.summary && !release.changes?.length) throw new Error(`release ${release.version} has no notes`);
    if (release.changes?.length) checkChanges(release.changes, release.version);
  }
}

export function renderChangelog(doc: Changelog): string {
  const lines = ["# Changelog", ""];
  doc.releases.forEach((release, index) => {
    lines.push(`## ${release.version}`, "");
    if (release.summary) {
      lines.push(release.summary);
      if (release.changes?.length) lines.push("");
    }
    for (const change of release.changes ?? []) lines.push(...renderChange(change, 0));
    if (index !== doc.releases.length - 1) lines.push("");
  });
  return `${lines.join("\n")}\n`;
}

function renderChange(change: Change, indent: number): string[] {
  const lines = [`${" ".repeat(indent)}- ${change.text}`];
  for (const child of change.changes ?? []) lines.push(...renderChange(child, indent + 2));
  return lines;
}

/** Insert a release at the top. It must be newer than the current first release. */
export function addRelease(doc: Changelog, release: Release): Changelog {
  const version = parseSemver(release.version);
  if (!version) throw new Error(`version ${release.version} must be major.minor.patch`);
  if (doc.releases.some((existing) => existing.version === release.version)) {
    throw new Error(`changelog already has ${release.version}`);
  }
  const head = doc.releases.find((existing) => !isUnreleased(existing.version));
  if (head) {
    const headVersion = parseSemver(head.version);
    if (!headVersion || compareSemver(version, headVersion) <= 0) {
      throw new Error(`version ${release.version} must be greater than ${head.version}`);
    }
  }
  if (!release.summary && !release.changes?.length) throw new Error(`release ${release.version} has no notes`);
  // Unreleased stays at the top. The cut does not fold those notes into the version.
  if (doc.releases[0] && isUnreleased(doc.releases[0].version)) {
    return { releases: [doc.releases[0], release, ...doc.releases.slice(1)] };
  }
  return { releases: [release, ...doc.releases] };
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
  const check = process.argv.includes("--check");
  const doc = parseChangelog(readFileSync(CHANGELOG_YML, "utf8"));
  const markdown = renderChangelog(doc);
  if (check) {
    const current = readFileSync(CHANGELOG_MD, "utf8").replace(/\r\n/g, "\n");
    if (current !== markdown) {
      console.error("CHANGELOG.md does not match changelog.yml. Run editors/vscode/scripts/changelog.ts");
      process.exit(1);
    }
  } else {
    writeFileSync(CHANGELOG_MD, markdown);
  }
}
