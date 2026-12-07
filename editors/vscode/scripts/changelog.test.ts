import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { CHANGELOG_MD, CHANGELOG_YML, addRelease, parseChangelog, quote, renderChangelog, serializeChangelog, unquote, type Changelog } from "./changelog.ts";
import { compareSemver, parseSemver } from "./semver.ts";

const read = (path: string) => readFileSync(path, "utf8").replace(/\r\n/g, "\n");

function fixture(): Changelog {
  return {
    releases: [
      {
        version: "0.2.0",
        summary: "Second.",
        changes: [{ text: "parent:", changes: [{ text: "child" }] }],
      },
      { version: "0.1.0", changes: [{ text: "first" }] },
    ],
  };
}

test("changelog.yml round-trips to CHANGELOG.md and is newest first", () => {
  const yaml = read(CHANGELOG_YML);
  const doc = parseChangelog(yaml);
  assert.equal(serializeChangelog(doc), yaml);
  assert.equal(renderChangelog(doc), read(CHANGELOG_MD));
  const versions = doc.releases.map((release) => parseSemver(release.version));
  assert.ok(versions.length > 0 && versions.every((version) => version));
  for (let i = 1; i < versions.length; i++) {
    assert.ok(compareSemver(versions[i - 1]!, versions[i]!) > 0);
  }
});

test("a nested change round-trips through yaml and markdown", () => {
  const doc = fixture();
  assert.deepEqual(parseChangelog(serializeChangelog(doc)), doc);
  assert.match(renderChangelog(doc), /\n {2}- child\n/);
});

test("quoting keeps quotes, backslashes, and newlines", () => {
  const value = 'say "hi" \\\n\tnext';
  assert.equal(unquote(quote(value), "test"), value);
});

test("addRelease puts a newer release first and refuses a duplicate or an older one", () => {
  const doc = fixture();
  const next = addRelease(doc, { version: "0.3.3", changes: [{ text: "feat: example (#9)" }] });
  assert.equal(next.releases[0].version, "0.3.3");
  assert.equal(next.releases[1].version, "0.2.0");
  assert.match(renderChangelog(next), /^# Changelog\n\n## 0\.3\.3\n\n- feat: example \(#9\)\n\n## 0\.2\.0\n/);
  assert.throws(() => addRelease(doc, { version: "0.2.0", changes: [{ text: "again" }] }), /already has 0\.2\.0/);
  assert.throws(() => addRelease(next, { version: "0.3.3", changes: [{ text: "again" }] }), /already has 0\.3\.3/);
  assert.throws(() => addRelease(doc, { version: "0.1.5", changes: [{ text: "older" }] }), /greater than 0\.2\.0/);
});
