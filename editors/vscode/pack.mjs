import { spawnSync } from "node:child_process";
import { copyFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { stageD2 } from "./scripts/stage-d2.mjs";

const require = createRequire(import.meta.url);

const dir = dirname(fileURLToPath(import.meta.url));
const version = JSON.parse(readFileSync(join(dir, "package.json"), "utf8")).version;
const vsix = join(dir, `d2t-${version}.vsix`);
const listFile = join(dir, "vsix-files.txt");
const readmePath = join(dir, "README.md");
const rawBase = `https://raw.githubusercontent.com/danrabydev/d2t-editors/v${version}/`;

function run(cmd, args, capture = false) {
  const result = spawnSync(cmd, args, { cwd: dir, stdio: capture ? ["inherit", "pipe", "inherit"] : "inherit", encoding: "utf8", shell: process.platform === "win32" });
  if (result.status !== 0) {
    const error = new Error(`${cmd} exited ${result.status ?? 1}`);
    error.status = result.status ?? 1;
    throw error;
  }
  return result.stdout;
}

/** Relative image paths become a raw URL under v<version>. https URLs are left alone. */
export function packagedImageUrl(urlPath) {
  const pathOnly = urlPath.split(/[?#]/)[0];
  const suffix = urlPath.slice(pathOnly.length);
  if (pathOnly.startsWith("#")) return null;
  const scheme = /^([a-z][a-z0-9+.-]*):/i.exec(pathOnly);
  if (scheme) {
    if (scheme[1].toLowerCase() !== "https") throw new Error(`readme image must be a relative path or https URL: ${urlPath}`);
    return null;
  }
  if (pathOnly.startsWith("/") || pathOnly.startsWith("\\")) throw new Error(`readme image must be a relative path: ${urlPath}`);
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

function packageVsix() {
  const readmeSource = readFileSync(readmePath, "utf8");
  // vsce --baseImagesUrl joins the path as written. ../../docs/d2t-demo.gif
  // would climb out of v<version>/. Rewrite relative images to a repo-root raw
  // URL first. Other relative links stay as written, because the rewriter stays off.
  writeFileSync(readmePath, rewriteReadmeImages(readmeSource));
  let code = 0;
  try {
    if (process.env.D2T_PACK_FAIL === "1") {
      const error = new Error("simulated package failure");
      error.status = 1;
      throw error;
    }
    const packageArgs = ["--no-install", "vsce", "package", "--no-dependencies", "--no-rewrite-relative-links"];
    if (process.argv.includes("--pre-release")) packageArgs.push("--pre-release");
    run("npx", packageArgs);
    const readme = spawnSync("unzip", ["-p", vsix, "extension/readme.md"], { encoding: "utf8" });
    if (readme.status !== 0) {
      console.error(readme.stderr || "could not read extension/readme.md from the vsix");
      code = readme.status ?? 1;
    } else {
      // The Extensions page only loads absolute https images. Raw URLs are pinned to the release tag.
      const urls = [
        ...[...readme.stdout.matchAll(/!\[[^\]]*\]\(\s*<?([^)\s>]+)/g)].map((m) => m[1]),
        ...[...readme.stdout.matchAll(/<img\b[^>]*\bsrc\s*=\s*["']([^"']+)["']/gi)].map((m) => m[1]),
      ];
      const bad = urls.filter((url) => !url.startsWith(rawBase) || /\.svg(\?|#|$)/i.test(url));
      if (bad.length) {
        console.error(`readme images must be https URLs under ${rawBase} and not SVG. Found:\n${bad.join("\n")}`);
        code = 1;
      } else {
        console.log(`readme images ok (${urls.length})`, vsix);
      }
    }
  } catch (err) {
    console.error(err.message || err);
    code = err.status ?? 1;
  } finally {
    writeFileSync(readmePath, readmeSource);
  }
  return code;
}

/** Import and require specifiers that must not appear in the browser bundle. */
const NODE_BUILTIN = /(?:\bfrom\s*|\brequire\s*\(\s*|\bimport\s*\(\s*|\bimport\s+)["'](?:node:)?(?:fs|path|child_process|worker_threads|os|crypto|url|module)(?:\/[^"']*)?["']/g;

export function nodeBuiltinsIn(source) {
  return [...source.matchAll(NODE_BUILTIN)].map((match) => match[0]);
}

export async function bundleBrowser() {
  const esbuild = require("esbuild");
  const repoSrc = join(dir, "..", "..", "src");
  const outfile = join(dir, "dist", "extension.browser.js");
  await esbuild.build({
    entryPoints: [join(dir, "src", "extension.browser.ts")],
    bundle: true,
    platform: "browser",
    format: "cjs",
    target: "es2022",
    external: ["vscode"],
    outfile,
    plugins: [
      {
        name: "browser-import-path",
        setup(build) {
          build.onResolve({ filter: /^node:path$/ }, () => ({ path: join(repoSrc, "browser-path.ts") }));
          build.onResolve({ filter: /render-binary\.ts$/ }, (args) => {
            if (args.path.endsWith("render-binary.browser.ts")) return undefined;
            return { path: join(dir, "src", "render-binary.browser.ts") };
          });
          build.onResolve({ filter: /^(?:node:|(?:fs|path|child_process|worker_threads|os|crypto|url|module)(?:\/|$))/ }, (args) => {
            return { errors: [{ text: `browser bundle cannot import ${args.path}` }] };
          });
          build.onResolve({ filter: /import-path\.ts$/ }, (args) => {
            if (args.path.endsWith("import-path.browser.ts")) return undefined;
            return { path: join(repoSrc, "import-path.browser.ts") };
          });
        },
      },
    ],
  });
  const bundled = readFileSync(outfile, "utf8");
  const hits = nodeBuiltinsIn(bundled);
  if (hits.length) {
    console.error(`browser bundle imports Node built-ins:\n${hits.join("\n")}`);
    return 1;
  }
  console.log("browser bundle has no Node built-ins", outfile);
  return 0;
}

async function main() {
  for (const file of ["LICENSE", "THIRD_PARTY_NOTICES.md"]) copyFileSync(join(dir, "..", "..", file), join(dir, file));
  if (process.env.D2T_PACK_FAIL === "1") return packageVsix();

  // Tools come from devDependencies (npm ci). --no-install refuses to fetch anything else.
  run("npx", ["--no-install", "esbuild", "src/extension.ts", "--bundle", "--platform=node", "--format=cjs", "--external:vscode", "--external:@d2lang/d2", "--outfile=dist/extension.js"]);
  if ((await bundleBrowser()) !== 0) return 1;
  stageD2();

  const listed = run("npx", ["--no-install", "vsce", "ls", "--no-dependencies"], true)
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
    .sort()
    .join("\n");
  const updateList = process.argv.includes("--update-list");
  if (updateList) {
    writeFileSync(listFile, `${listed}\n`);
    console.log("wrote", listFile);
    return 0;
  }
  if (!existsSync(listFile) || readFileSync(listFile, "utf8").trim() !== listed) {
    console.error("The files that would go into the vsix changed. Review them, then run: node editors/vscode/pack.mjs --update-list\n");
    console.error(listed);
    return 1;
  }
  return packageVsix();
}

const entry = process.argv[1] ? pathToFileURL(resolve(process.argv[1])).href : "";
if (import.meta.url === entry) {
  main().then(
    (code) => {
      process.exitCode = code ?? 0;
    },
    (err) => {
      console.error(err instanceof Error ? err.message : err);
      process.exitCode = 1;
    },
  );
}
