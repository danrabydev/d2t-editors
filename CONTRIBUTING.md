# Contributing

d2t is proprietary software (see [LICENSE](LICENSE)). Outside code contributions are not accepted for now, because a contribution would need a written license to Dan Raby that can also be passed on to the D2 Licensor (see section 6 of the license), and there is no process for that yet. Pull requests from outside the project will be closed.

Bug reports, questions and ideas are welcome as issues on [danrabydev/d2t-editors](https://github.com/danrabydev/d2t-editors/issues). Use the bug or feature form, and add the `vscode`, `obsidian`, or `jetbrains` label for the editor it concerns. Report security problems as described in [SECURITY.md](SECURITY.md), not in a public issue.

## Development

Node.js 22.18 or newer. The root CLI has no install step.

```bash
npm test
node bin/d2t.mjs compile examples --no-banner
npm run demo:gif
```

The extension guide (`editors/vscode/README.md`) is the user-facing page. Keep contributor notes here. The cheatsheet is `editors/vscode/CHEATSHEET.md`. When it changes, regenerate the PDF and commit it:

```bash
npm run cheatsheet:pdf
```

That writes `docs/d2t-cheatsheet.pdf`. It needs Chrome (`D2T_CHROME`, or `google-chrome` on `PATH`), the same browser the preview page tests use. `npm test` fails if that PDF is missing or is not one or two pages. CLI flags, including `--layout` (`dagre`, `elk`, or `tala`), are in the repository README. A behavior change must update [docs/SPEC.md](docs/SPEC.md) in the same change.

`npm run demo:gif` rebuilds `docs/d2t-demo.gif` from `scripts/demo/scenes/`. It needs `d2` 0.11.0 (`D2_BIN`, or `.tools/d2`, the same binary the tests use), Chrome, and `ffmpeg`. Those are optional local tools. The script does not install npm packages. The extension README points at that file with a relative path, so it does not name a version. `pack.mjs` rewrites the image to `https://raw.githubusercontent.com/danrabydev/d2t-editors/v<version>/docs/d2t-demo.gif` from the version in `package.json`. The repository README uses the `main` raw URL.

The tests find `d2` in this order: `D2_BIN` (an absolute path to an executable named `d2`), `.tools/d2` in the repo (gitignored; 0.11.0 is what we test on), then `d2` on `PATH`. With none, the validate tests skip. CI sets `D2T_REQUIRE_D2=1`, which turns a missing `d2` into a failure.

Extension work uses the toolchain pinned in `editors/vscode`:

```bash
cd editors/vscode
npm ci --ignore-scripts
npm run typecheck
xvfb-run -a npm run test:host   # drop xvfb-run off Linux
```

`test:host` downloads VS Code (cached in `editors/vscode/.vscode-test`, gitignored) and runs the extension host tests in three scenarios: `trusted`, `untrusted` (Restricted Mode, `d2` must never be spawned and the WASM renderer must not load) and `nod2` (a trusted workspace with no `d2` anywhere, so the preview uses the bundled SVG renderer). Environment: `VSCODE_VERSION` (default `1.85.0`, or `stable`), `SCENARIOS` (comma list), `D2_BIN` (a real `d2` for the trusted scenario), `D2T_ONLY` (substring of a test name). Create directories a test needs in `test/host/run.ts`, not inside a test: VS Code's file watcher can miss files written into a directory created a moment earlier. The host user settings pin `d2t.compileOn` to `change` (the shipped default is `off`), and the preview cases override it per workspace. The preview tests read panel state through the extension command `d2t._previewState`, because the webview DOM is not reachable from the extension host. The preview page itself (zoom, pan, keys) is tested in headless Chrome over the DevTools protocol by `editors/vscode/test/page.browser.test.ts`; it runs when `D2T_CHROME` names a Chrome binary (CI sets it on Linux) and is skipped otherwise. `test/host/cases/preview-keys.ts` sends real key presses with `xdotool` and runs only where it is installed. The zoom, pan and key logic lives as plain JS text in `src/preview-view.ts`, so the unit tests evaluate the code that ships. `npm run test:web` in `editors/vscode` runs a headless VS Code for the Web smoke test (`@vscode/test-web`). The first run downloads a VS Code web build into `editors/vscode/.vscode-test-web` (gitignored) and needs the Playwright Chromium that `@vscode/test-web` installs. It is not part of `npm test`. `npm ci --ignore-scripts` skips that browser install; run `node node_modules/@playwright/browser-chromium/install.js` in `editors/vscode` first.

CI is `.github/workflows/release.yml`. On every pull request, and on pushes to `main` and `release/**`, the unit tests and the extension host tests run on Linux, Windows and macOS. The host matrix also covers VS Code 1.85.0 and stable. The unit job installs `editors/vscode` dependencies before `npm test`, so the bundled-D2 parity test runs. The web smoke test runs on Linux. Publish jobs run on a push to `release/*`, and when **manual release** (`.github/workflows/manual-release.yml`) calls this workflow with that ref. See [RELEASING.md](RELEASING.md).

`[[name]]` inserts `vars.templates.name`. `[[name, arg, ...]]` passes positional arguments, read in the body as `[[1]]`, `[[2]]`. An edge label hole is `"[[3]]"`, because a bare `[[3]]` after `:` is an array. Do not expand placeholders inside block strings, except a `|calc` expression, which is filled in before it runs. A `#` comment inside a loop or template body does expand `[[...]]`, flattened to one line. A `#` comment anywhere else stays literal. To nest fields under a template id, write `[[1]]: { ... }`. Nothing is nested implicitly.

`...@file.d2`, `key: @file.d2`, and extensionless `@file` pass through to d2. `...@file.d2t` is the d2t spread: templates merge in, and the rest of that file is inserted. A template in the importing file wins. Between imports, the earlier one wins. A file that is only templates writes no `.d2`. Watch recompiles importers, including transitive ones.

Do not send `[[...]]` through `d2 fmt` as-is. It treats `#` inside a call as a comment and turns `"#c4552a"` into `" # c4552a"`. Format with `formatWithD2` in `src/lint.ts`.

Snippets: `editors/vscode/snippets/colors.json`, `icons.json` and `icon-sets.json` are generated. Run `node --experimental-strip-types editors/vscode/scripts/gen-snippets.ts` after changing the color table or `scripts/icons-index.json`; `--fetch` refreshes the index from icons.d2lang.com. Never edit the three files by hand: a test compares them byte for byte. `classes.json` and `templates.json` are hand-written. Template snippets (`[[`) are `.d2t` only.

`THIRD_PARTY_NOTICES.md` lists everything d2t ships, runs or references that is not Dan Raby's. Update it when you refresh the icon index (its counts), change a dev dependency, or add anything from a third party, and cite the source of each license.

Generated `examples/*.d2` and `editors/vscode/examples/*.d2` are gitignored.

## Pull requests

The pull request title is the release note. Start it with a conventional prefix (`feat:`, `fix:`, `perf:`, or `security:`), say what changed for a user, and keep it to 72 characters. Do not edit `editors/vscode/changelog.yml` or `editors/vscode/CHANGELOG.md` in a pull request. **manual release** turns those titles into the changelog. It leaves out `ci:`, `test:`, `docs:`, `chore:`, `build:`, `style:`, and `refactor:`, and a back-merge titled `Release x.y.z`.

## Package

Bump `version` in `package.json` and `editors/vscode/package.json` to the same number. The changelog source is `editors/vscode/changelog.yml` (newest release first, no Unreleased section). `editors/vscode/CHANGELOG.md` is generated from it: `node --experimental-strip-types editors/vscode/scripts/changelog.ts`. **manual release** writes the next version from pull request titles. From the repo root:

```bash
node editors/vscode/pack.mjs
```

That copies the root `LICENSE` and `THIRD_PARTY_NOTICES.md` next to the extension (the copies are gitignored), bundles `editors/vscode/src/extension.ts` into `editors/vscode/dist/extension.js` (gitignored), compares `vsce ls` with `editors/vscode/vsix-files.txt`, rewrites relative readme images to `https://raw.githubusercontent.com/danrabydev/d2t-editors/v<version>/...`, runs `vsce package --no-dependencies --no-rewrite-relative-links`, and checks the packaged readme. If the file list changed on purpose, run `node editors/vscode/pack.mjs --update-list` and commit `vsix-files.txt`. The tools come from `npm ci` in `editors/vscode`; `pack.mjs` never fetches anything else. The VSIX and `SHA256SUMS` are gitignored. Releases attach them; do not commit them.

The source readme may use a relative image, which is what GitHub renders. The guard reads the packaged readme and fails on any image that is not an `https://raw.githubusercontent.com/danrabydev/d2t-editors/v<version>/...` URL, and on any SVG. The Extensions page uses `icon` in `package.json` for the header mark.

Publishing is described in [RELEASING.md](RELEASING.md).
