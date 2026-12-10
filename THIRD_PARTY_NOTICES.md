# Third-party notices

d2t's [LICENSE](LICENSE) covers only Dan Raby's own work. This file lists the third-party material that d2t contains, refers to or works with: its source, its owner, its license or terms, and how d2t uses it. Dan Raby claims no rights in any of it. Each owner's terms govern its material. This file is for information and grants no rights.

Every source below was checked on December 6, 2026. **TO VERIFY** marks a fact that could not be confirmed from its source.

How d2t uses each item:

- **Shipped**: the item, or data derived from it, is in the extension package or the repository.
- **Run alongside**: d2t runs or calls it while working. The user installs it separately, and d2t does not ship it.
- **Referenced**: d2t only names it or links to it.
- **Development only**: used to build, test or package d2t, and never shipped.

## Shipped

### @d2lang/d2

- **Source:** https://www.npmjs.com/package/@d2lang/d2, version 0.4.0, published from https://github.com/d2lang/d2 (`d2js/js`). Checked December 10, 2026. The registry record is MPL-2.0, has no dependencies, and carries an npm provenance attestation (`https://slsa.dev/provenance/v1`). `d2.version()` reports `v0.11.0`.
- **Owner:** the license file says "Copyright 2022 Terrastruct Inc." See [D2 and the d2 program](#d2-and-the-d2-program) for the later change in who maintains D2.
- **License:** Mozilla Public License 2.0. The package's `LICENSE.txt` is copied into the VSIX at `dist/d2/LICENSE.txt`.
- **How d2t uses it:** shipped, inside the VS Code extension only. The CLI does not depend on it. `editors/vscode/scripts/stage-d2.mjs` copies the Node build into `dist/d2` when the VSIX is packed. The extension loads that copy the first time a diagram is rendered and the `d2` binary is missing or fails to start. It is not loaded at activation, and it is not loaded when the binary renders. Restricted Mode does not load it.
- **What is copied into the VSIX:**
  - `dist/node-esm/index.js` and `dist/node-esm/worker.js` (the Node entry and its worker thread)
  - `dist/wasm/d2.wasm` (12,813,659 bytes) and `dist/wasm/wasm_exec.js` (the TinyGo runtime glue)
  - `LICENSE.txt` and `THIRD_PARTY_NOTICES.txt`
  - a `package.json` with `"type": "module"` so Node treats those files as ESM
- **What is not copied:** `dist/browser/index.js` (5,977,295 bytes; the browser bundle, which embeds a second copy of the WebAssembly module). The web extension does not ship that file. It posts the shared `dist/wasm/d2.wasm` into `dist/browser/worker.js`, which is copied to `dist/d2/browser/worker.js`. `dist/node-cjs/` and `cli/d2-svg.js` are not copied.
- **The module's own filesystem read:** the Node entry reads `d2.wasm` and `wasm_exec.js` from `dist/d2/wasm` next to itself. That is the extension's own packaged module, not a diagram file, and it is not a download. Diagram `@` imports are read through the host, which refuses symbolic links and paths outside the allowed roots.
- **One local change:** `dist/d2/node-esm/worker.js` has a prelude, added by `stage-d2.mjs`, that sets `globalThis.crypto.getRandomValues` from Node's `crypto` when the host does not provide it. VS Code 1.85's extension host has no Web Crypto object inside a worker thread, and the Go WebAssembly runtime stops without `getRandomValues`. The rest of the file is the published worker.
- **Notices inside the module:** `dist/d2/THIRD_PARTY_NOTICES.txt` is the package's own notice file, shipped unchanged. It covers, among other things, Dagro (MIT, from Dagre and Graphlib), rough-go (MIT, from Rough.js), Go's `golang.org/x/image` and related modules (BSD), mathjax-go (Apache-2.0), Eclipse Layout Kernel (EPL-2.0), Source Sans Pro, Source Code Pro, Fuzzy Bubbles, D2 Appendix (a subset of Source Sans Pro), and Noto Color Emoji (SIL Open Font License 1.1), and the TinyGo runtime (BSD, with the Go standard library's license). The fonts are compiled into `d2.wasm` and can be embedded in the SVG it writes.

### D2 icon index

- **Source:** https://icons.d2lang.com/icons.json. `editors/vscode/scripts/icons-index.json` is a copy of it (1,523 file paths, identical to the live file). `editors/vscode/scripts/gen-snippets.ts` turns it into `editors/vscode/snippets/icons.json` and `editors/vscode/snippets/icon-sets.json`. Each snippet holds an icon's path and its address under https://icons.terrastruct.com/.
- **Owner:** the D2 project. **TO VERIFY** whether Terrastruct, Inc. or The Hack Foundation (Hack Club) owns it.
- **License:** none stated in the file or on either site. **TO VERIFY.** https://icons.terrastruct.com/ describes the icons as "A collection of hand-picked icons and graphics for use in D2 diagrams" and says "These hosted icons are provided, free, for your convenience".
- **How d2t uses it:** shipped. The copy of the index is in the repository and is left out of the extension package. The two snippet files made from it ship in the package. No icon image ships.

### esbuild module helpers

- **Source:** esbuild 0.28.2, https://github.com/evanw/esbuild. It builds `editors/vscode/dist/extension.js` and adds a short block of module helpers (`__create`, `__defProp`, `__toESM` and similar) at the top of that file.
- **Owner:** Evan Wallace.
- **License:** MIT, https://github.com/evanw/esbuild/blob/main/LICENSE.md. The notice is reproduced at the end of this file.
- **How d2t uses it:** shipped in the extension package as part of the bundle.

### CSS color keywords

- **Source:** the named-color table in CSS Color Module Level 4 (W3C), https://www.w3.org/TR/css-color-4/#named-colors.
- **What d2t uses:** 14 keywords and their hex values (red, orange, yellow, lime, green, teal, cyan, blue, indigo, purple, magenta, pink, brown and gray) in `editors/vscode/scripts/gen-snippets.ts` and the color snippets. All 14 values match the table. d2t copies no text from the specification.
- **How d2t uses it:** shipped, as snippet values.

### D2 language syntax

- **Source:** the D2 language, https://d2lang.com. See [D2 and the d2 program](#d2-and-the-d2-program) for its owner and license.
- **What d2t uses:** D2 keywords and values (shape names, style keys, directions and fill patterns) in `src/complete.ts`, the keyword pattern in `editors/vscode/syntaxes/d2t.tmLanguage.json`, and D2 syntax in the examples, snippets and documentation.
- **How d2t uses it:** shipped, for compatibility with D2. On December 6, 2026, d2t was compared line by line with d2lang/d2 (commit 4d70117), d2lang/d2-docs (commit 8bd6778) and the grammar of d2lang/d2-vscode. No source code, grammar or documentation text is copied. The only lines in common are generic: an HTML viewport tag, a Node.js import, a line-comment pattern (`#.*$`) and one line of D2 table syntax in a test.

## Run alongside d2t

### D2 and the d2 program

- **Source:** https://github.com/d2lang/d2 (formerly terrastruct/d2).
- **Owner:** the license file says "Copyright 2022 Terrastruct Inc." https://d2lang.com/sponsor/ says "In August 2026, I donated D2 to Hack Club so it could continue as an independent nonprofit project" and "D2 is fiscally sponsored by The Hack Foundation, the 501(c)(3) nonprofit behind Hack Club." https://d2lang.com/blog/d2-non-profit/ says of Terrastruct: "The company is shutting down". **TO VERIFY** who holds the copyright now.
- **License:** Mozilla Public License 2.0, https://github.com/d2lang/d2/blob/master/LICENSE.txt.
- **How d2t uses it:** run alongside, for the native program. d2t runs the d2 program that the user installs (`d2 validate`, `d2 fmt`, `d2 --version`, and rendering through `d2 - -` and the CLI's `--render`). The WASM build of the same project is a separate shipped item; see [@d2lang/d2](#d2langd2). CI downloads d2 v0.11.0 from https://github.com/d2lang/d2/releases and checks its checksum before running the tests (`.github/scripts/install-d2.sh`). That download is neither committed nor redistributed. The corpus workflow (`.github/workflows/d2-corpus.yml`) also checks out https://github.com/d2lang/d2 at tag v0.11.0, sparsely and only on the runner, and runs those test inputs through d2t. The sources are not committed.
- **Fonts in d2's output:** d2 v0.11.0 bundles Source Sans Pro, Source Code Pro, and Fuzzy Bubbles under the SIL Open Font License 1.1. D2 Appendix Regular and Bold are subsets of Source Sans Pro, used for SVG footnotes. Noto Color Emoji version 2.051 is bundled under the same license. d2 can embed these fonts in the SVG it renders (https://github.com/d2lang/d2/blob/v0.11.0/d2renderers/d2fonts/NOTICE.txt). The preview's Save SVG command writes d2's output unchanged.

### Icons at icons.terrastruct.com

- **Source:** the images at https://icons.terrastruct.com/, in ten folders: aws (778 paths), azure (262), dev (123), essentials (100), gcp (109), arrows (43), social (37), emotions (33), tech (21) and infra (17).
- **Owners and terms:**
  - `aws/`: Amazon Web Services architecture icons. https://aws.amazon.com/architecture/icons/ says: "We allow customers and partners to use these toolkits and assets to create architecture diagrams."
  - `azure/`: Microsoft Azure architecture icons. https://learn.microsoft.com/en-us/azure/architecture/icons/ says: "Microsoft permits the use of these icons in architectural diagrams, training materials, or documentation. You can copy, distribute, and display the icons only for the permitted use unless granted explicit permission by Microsoft. Microsoft reserves all other rights."
  - `gcp/`: Google Cloud icons. https://cloud.google.com/icons states no terms. **TO VERIFY.**
  - `dev/`, `essentials/`, `arrows/`, `social/`, `emotions/`, `tech/` and `infra/`: source, owner and license **TO VERIFY**. Many show other companies' logos, which are their owners' trademarks.
- **How d2t uses them:** referenced. A snippet inserts an icon's URL into your diagram. d2 downloads the image when it renders and may embed it in the SVG it writes. Your use of an icon is governed by its owner's terms.

### TALA

- **Source:** `d2layouts/d2talalayout` in https://github.com/d2lang/d2 at tag v0.11.0. https://github.com/terrastruct/TALA is an earlier, archived repository.
- **Owner:** the D2 license file says "Copyright 2022 Terrastruct Inc."
- **License:** `d2layouts/d2talalayout/README.md` at that tag says TALA does not carry a separate primary license in D2, and that its runtime source is covered by D2's repository license, which is Mozilla Public License 2.0. The same paragraph says files derived from third-party code retain their own notices and license terms. This is not a claim that every historical TALA file, or the archived terrastruct/TALA repository, is MPL-2.0. That archived repository's license file said TALA was closed-source.
- **How d2t uses it:** referenced. d2t neither ships nor runs TALA. The d2t CLI rejects `--layout tala`. d2t's preview does not use TALA either: `applyTalaFallback` rewrites `layout-engine: tala` to dagre and says so once, so the preview draws those diagrams with dagre. The bundled `@d2lang/d2` 0.4.0 package can lay out with TALA (`d2js/internal/d2wasm/functions.go` at v0.11.0 accepts layout `tala` and calls `d2talalayout.DefaultLayout`); the preview does not ask it to. A `layout-engine: tala` setting is passed through to an installed `d2`. D2 v0.11.0 builds TALA into that program (`internal/d2cli/layout.go` registers `tala`, and `layout_tala.go` calls `d2talalayout.Layout`), so that `d2` uses TALA for the diagram.

### Visual Studio Code and its extension API

- **Owner:** Microsoft Corporation.
- **License:** the Visual Studio Code product is under the Microsoft Software License Terms, https://code.visualstudio.com/license. Its open-source code (Code - OSS) is MIT, https://github.com/microsoft/vscode/blob/main/LICENSE.txt.
- **How d2t uses it:** run alongside. The extension runs inside VS Code and calls the `vscode` API that VS Code provides. The bundle leaves that module out (`--external:vscode`). The host tests download VS Code builds into the gitignored `editors/vscode/.vscode-test` folder.
- **Product icons:** the extension names four codicons (`open-preview`, `refresh`, `edit` and `warning`), which VS Code draws. Codicons are CC-BY-4.0 for the icons and MIT for the code, https://github.com/microsoft/vscode-codicons. Referenced only.
- **Fonts:** none ship with d2t. The preview uses VS Code's own font and color settings.

### Node.js

- **Owner:** Node.js contributors ("Copyright Node.js contributors. All rights reserved.").
- **License:** MIT, with bundled components under their own licenses, https://github.com/nodejs/node/blob/main/LICENSE.
- **How d2t uses it:** run alongside. The CLI needs Node.js 22.18 or newer. d2t ships no part of it.

### Other D2 projects

- **D2 extension for VS Code (`d2lang.d2lang`):** BSD-3-Clause, "Copyright 2022 Terrastruct, Inc.", https://github.com/d2lang/d2-vscode/blob/master/LICENSE.txt. Referenced: the extension's README names it as an extension that provides the `d2` language. d2t's grammar and language configuration were written separately.
- **D2 documentation:** BSD-3-Clause, "Copyright 2022 Terrastruct, Inc.", https://github.com/d2lang/d2-docs/blob/master/LICENSE.txt. Referenced: the extension's README and its missing-d2 message link to https://d2lang.com/tour/install.

## Development only

The extension is packaged with `--no-dependencies`. The Node build of `@d2lang/d2` is copied into the VSIX by `pack.mjs`, as described under Shipped. The root CLI has no dependencies. None of the development packages below are shipped.

### npm packages

`editors/vscode/package.json` pins eight development packages. Their licenses, as published on the npm registry (`https://registry.npmjs.org/<name>/<version>`):

| Package | Version | License |
| --- | --- | --- |
| @types/node | 22.20.7 | MIT |
| @types/vscode | 1.85.0 | MIT |
| @vscode/test-electron | 3.1.0 | MIT |
| @vscode/test-web | 0.0.81 | MIT |
| @vscode/vsce | 4.1.1 | MIT |
| esbuild | 0.28.2 | MIT |
| ovsx | 1.4.0 | EPL-2.0 |
| typescript | 7.0.2 | Apache-2.0 |

`editors/vscode/package-lock.json` records 379 packages besides the lockfile root. `@d2lang/d2` 0.4.0 (MPL-2.0) is the runtime dependency. The other 378 are development-only, with the same declared licenses as before: MIT (300), Apache-2.0 (34), ISC (17), SEE LICENSE IN LICENSE.txt (10), Artistic-2.0 (5), BSD-2-Clause (3), BlueOak-1.0.0 (3), BSD-3-Clause (2), MIT OR GPL-3.0-or-later (1, jszip), EPL-2.0 (1, ovsx), MIT AND Zlib (1, pako) and 0BSD (1). Apart from the eight development packages above and `@d2lang/d2`, these are the licenses the lockfile declares; they were not checked one by one.

The ten SEE LICENSE packages are `@vscode/vsce-sign` and its platform builds, which `@vscode/vsce` installs. Their Microsoft Software License Terms allow use "only with Microsoft Visual Studio, Visual Studio for Mac, Visual Studio Code, Azure DevOps, Team Foundation Server, Code Spaces and successor Microsoft products and services ... to develop and test your applications", and forbid users to "share, publish, rent or lease the software" (`LICENSE.txt` in https://registry.npmjs.org/@vscode/vsce-sign/-/vsce-sign-2.1.1.tgz).

### GitHub Actions

The CI workflow uses `actions/checkout`, `actions/setup-node`, `actions/upload-artifact` and `actions/download-artifact`. Each is MIT, "Copyright (c) 2018 GitHub, Inc. and contributors" (the `LICENSE` file in each repository under https://github.com/actions).

### Test tools

The tests use Google Chrome (headless page tests), `xdotool` (key presses) and `xvfb-run` (a virtual display on Linux) when a machine has them. d2t copies and ships nothing from them. Licenses **TO VERIFY**.

## Names and trademarks

D2 (U.S. Reg. No. 7,335,520) and TALA (U.S. Reg. No. 7,470,940) are registered trademarks of Terrastruct, Inc. (https://tsdr.uspto.gov/statusview/sn97678851 and https://tsdr.uspto.gov/statusview/sn97690549). Other product names in d2t, including the names in icon paths, are trademarks of their owners. d2t uses these names only to say what it works with. d2t is not made, endorsed or supported by Terrastruct, Inc., The Hack Foundation (Hack Club), the D2 project, Microsoft, Amazon or Google.

## esbuild license

```
MIT License

Copyright (c) 2020 Evan Wallace

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```
