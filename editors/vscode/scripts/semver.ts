export interface SemVer {
  major: number;
  minor: number;
  patch: number;
}

export function formatSemver(version: SemVer): string {
  return `${version.major}.${version.minor}.${version.patch}`;
}

/** major.minor.patch with no extra text and no leading zeros. */
export function parseSemver(value: string): SemVer | null {
  const match = /^(\d+)\.(\d+)\.(\d+)$/.exec(value);
  if (!match) return null;
  const version = { major: Number(match[1]), minor: Number(match[2]), patch: Number(match[3]) };
  if (formatSemver(version) !== value) return null;
  return version;
}

export function compareSemver(a: SemVer, b: SemVer): number {
  return a.major - b.major || a.minor - b.minor || a.patch - b.patch;
}

export function bumpSemver(current: SemVer, part: "patch" | "minor" | "major"): SemVer {
  if (part === "major") return { major: current.major + 1, minor: 0, patch: 0 };
  if (part === "minor") return { major: current.major, minor: current.minor + 1, patch: 0 };
  return { major: current.major, minor: current.minor, patch: current.patch + 1 };
}
