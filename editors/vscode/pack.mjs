import { spawnSync } from "node:child_process";
import { copyFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";

const dir = dirname(fileURLToPath(import.meta.url));
const version = JSON.parse(readFileSync(join(dir, "package.json"), "utf8")).version;
const vsix = join(dir, `d2t-${version}.vsix`);
const listFile = join(dir, "vsix-files.txt");
const updateList = process.argv.includes("--update-list");

for (const file of ["LICENSE", "THIRD_PARTY_NOTICES.md"]) copyFileSync(join(dir, "..", "..", file), join(dir, file));

function run(cmd, args, capture = false) {
  const result = spawnSync(cmd, args, { cwd: dir, stdio: capture ? ["inherit", "pipe", "inherit"] : "inherit", encoding: "utf8", shell: process.platform === "win32" });
  if (result.status !== 0) process.exit(result.status ?? 1);
  return result.stdout;
}

// Tools come from devDependencies (npm ci). --no-install refuses to fetch anything else.
run("npx", ["--no-install", "esbuild", "src/extension.ts", "--bundle", "--platform=node", "--format=cjs", "--external:vscode", "--outfile=dist/extension.js"]);

const listed = run("npx", ["--no-install", "vsce", "ls", "--no-dependencies"], true)
  .split(/\r?\n/)
  .map((line) => line.trim())
  .filter(Boolean)
  .sort()
  .join("\n");
if (updateList) {
  writeFileSync(listFile, `${listed}\n`);
  console.log("wrote", listFile);
} else if (!existsSync(listFile) || readFileSync(listFile, "utf8").trim() !== listed) {
  console.error("The files that would go into the vsix changed. Review them, then run: node editors/vscode/pack.mjs --update-list\n");
  console.error(listed);
  process.exit(1);
}

const packageArgs = ["--no-install", "vsce", "package", "--no-dependencies", "--no-rewrite-relative-links"];
if (process.argv.includes("--pre-release")) {
  packageArgs.push("--pre-release");
}

// vsce --baseImagesUrl joins the path as written. ../../docs/d2t-demo.gif
// would climb out of v<version>/. Rewrite relative images to a repo-root raw
// URL first. Other relative links stay as written, because the rewriter stays off.
const readmePath = join(dir, "README.md");
const readmeSource = readFileSync(readmePath, "utf8");
const rawBase = `https://raw.githubusercontent.com/danrabydev/d2t-editors/v${version}/`;
function packagedImageUrl(urlPath) {
  const pathOnly = urlPath.split(/[?#]/)[0];
  const suffix = urlPath.slice(pathOnly.length);
  if (/^[a-z][a-z0-9+.-]*:/i.test(pathOnly) || pathOnly.startsWith("#")) return null;
  const rel = relative(join(dir, "..", ".."), join(dir, pathOnly)).split(sep).join("/");
  if (!rel || rel.startsWith("..")) throw new Error(`readme image is outside the repository: ${urlPath}`);
  return `${rawBase}${rel}${suffix}`;
}
function rewriteReadmeImages(text) {
  const markdown = text.replace(/!\[([^\]]*)\]\(\s*<?([^)\s>]+)>?\s*\)/g, (all, alt, url) => {
    const next = packagedImageUrl(url);
    return next ? `![${alt}](${next})` : all;
  });
  return markdown.replace(/(<img\b[^>]*\bsrc\s*=\s*["'])([^"']+)(["'])/gi, (all, pre, url, post) => {
    const next = packagedImageUrl(url);
    return next ? `${pre}${next}${post}` : all;
  });
}
writeFileSync(readmePath, rewriteReadmeImages(readmeSource));
try {
  run("npx", packageArgs);
} finally {
  writeFileSync(readmePath, readmeSource);
}

const readme = spawnSync("unzip", ["-p", vsix, "extension/readme.md"], { encoding: "utf8" });
if (readme.status !== 0) {
  console.error(readme.stderr || "could not read extension/readme.md from the vsix");
  process.exit(readme.status ?? 1);
}

// The Extensions page only loads absolute https images. Raw URLs are pinned to the release tag.
const allowedPrefix = `https://raw.githubusercontent.com/danrabydev/d2t-editors/v${version}/`;
const urls = [
  ...[...readme.stdout.matchAll(/!\[[^\]]*\]\(\s*<?([^)\s>]+)/g)].map((m) => m[1]),
  ...[...readme.stdout.matchAll(/<img\b[^>]*\bsrc\s*=\s*["']([^"']+)["']/gi)].map((m) => m[1]),
];
const bad = urls.filter((url) => !url.startsWith(allowedPrefix) || /\.svg(\?|#|$)/i.test(url));
if (bad.length) {
  console.error(`readme images must be https URLs under ${allowedPrefix} and not SVG. Found:\n${bad.join("\n")}`);
  process.exit(1);
}
console.log(`readme images ok (${urls.length})`, vsix);
