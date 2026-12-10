# Changelog

## Unreleased

- feat: vars load JSON with team: @team.json or vars: @data.json, before D2 sees the import
- feat: [[p.name]] and [[for m in t.members]] read dotted fields of maps and arrays in loops, templates, [[if]], and calc. A map or array alone in [[if]] is truthy; comparing one is an error
- feat: [[if cond]] [[elsif cond]] [[else]] [[end]] keeps one branch, and calc + - * / % are numeric ("230" + 1 is 231, "a" + 1 is an error). Those markers stay text inside a quoted string
- feat: [[for item, i in steps]] repeats a block for each value in a vars array
- feat: a template can name its parameters, as step-slot(from, to, col, row=0), and a call can pass them by name
- fix: an unquoted ${...} stays a D2 substitution, in a value, a label, a spread, and on a nested key path
- feat: d2t.codeLens.enabled, d2t.codeLens.edit, d2t.codeLens.missing, and d2t.codeLens.level turn CodeLens down without a reload
- fix: calc fills template arguments, then vars, then the expression, including round(), floor(), and ceil(); a calc argument closes before a comma or ]]
- fix: a shape block is written id: { ... }, and the next block of that same shape joins it only when no statement sits between them
- docs: nest fields under a template id by writing [[1]]: { ... }; nothing is nested implicitly
- fix: template parameters inside a calc expression are substituted before the calc runs
- docs: the Marketplace listing describes templates, stable ids, the live preview, and VS Code for the Web
- The extension listing is no longer marked preview, ready for 1.0.0
- fix: pin minimatch to 11.0.12 so the extension toolchain is outside the vulnerable 10.x range
- fix: when a diagram asks for TALA, the bundled renderer says so once and draws with dagre
- fix: scenarios and steps nested with a dotted key show in the board tree, and an unreadable tree returns the preview to the root
- fix: the preview says why it cannot render when d2 cannot be used
- docs: name the fonts d2 v0.10.1 bundles, including Source Sans Pro and D2 Appendix
- fix: block strings, a continued connection, and a UTF-16 LE diagram compile the way d2 accepts them
- ci: install extension dependencies before the unit tests, and run the web extension tests
- feat: the preview opens the board you click, keeps it while you edit, and Back returns to the previous board
- fix: a worker that never becomes ready is dropped, and the desktop bundled renderer inlines PNG, JPEG, GIF, and WebP from their original bytes
- fix: web preview inlines PNG, JPEG, GIF, and WebP icons as the original bytes and skips an SVG over 8 MB. A format that returns after the file changed is dropped. When d2 is missing, the sibling .d2 is written before the bundled renderer validates, and the install dialog is not shown
- feat: the web preview renders SVG with the bundled D2 worker, including boards. Validate and format use that renderer when the d2 binary is missing. Save SVG works on the web. PNG and PDF still need the binary. Remote icons are not downloaded on the web
- fix: a web compile that writes the sibling still publishes and clears compiler diagnostics, and a superseded template-only run does not delete the sibling
- fix: a web compile drops a superseded run before it writes, refuses a symbolic link on any path component, and will not read a sibling .d2 over 1,000,000 bytes. d2t.compileOn is restricted, so an untrusted workspace cannot turn writes on
- feat: VS Code for the Web compiles through the workspace file system. Highlighting, completion, rename, hover, snippets, compiler diagnostics, and .d2css format work there
- fix: a block string ends on the fence that opened it, so text after the closer is not highlighted as a string
- fix: `.d2css` format stays fast on long lines, and unquoted values keep `//` and words
- feat: highlight `.d2css` selectors, properties, strings, colors, numbers, and comments
- feat: format `.d2css` in the editor without running d2, including in Restricted Mode
- feat: file icons for `.d2t` and `.d2css`
- feat: the preview renders SVG with the bundled D2 library when the d2 binary is missing or fails to start
- feat: imports may cross workspace folders, and `d2t.sharedRoots` allows absolute and UNC paths from user, machine, or policy settings
- feat: the preview shows a board tree and renders the root board of a multi-board file
- feat: import a `.d2css` with `stylesheet: @file`, and style layers, scenarios, and steps
- feat: a class selector also styles connections that have that class
- feat: stylesheet output is one block per shape or connection, with style nested
- docs: the extension guide is written for users, with a cheatsheet and a PDF
- fix: the style pass no longer hangs on a stray root `}` or a half-typed `$#id` block
- fix: `#id` after a combinator matches that element's own key, and `$#id` is the short form of an id selector
- feat: saving a sibling `.d2css` recompiles the diagram and refreshes open previews
- feat: highlight `.d2css` files and root `stylesheet` / `$selector` blocks
- docs: styles and calculations guides
- docs: demo GIF of templates, styles, and calculations

## 1.1.0

- Release 1.0.2 (#53)
- fix: emit id: { ... } and merge only consecutive shape blocks (#54)
- fix: evaluate calc on any field after arguments and vars (#55)
- feat: settings to turn CodeLens down without a reload (#56)
- fix: keep an unquoted ${var} as a D2 substitution (#57)
- feat: name template parameters in the signature (#58)
- feat: repeat a block with [[for item in steps]] (#60)
- feat: [[if]] branches and numeric calc arithmetic (#61)

## 1.0.2

- Release 1.0.1 (#51)
- docs: nest template fields only with an explicit block (#52)

## 1.0.1

- Release 1.0.0 (#49)
- fix: substitute template parameters inside calc expressions (#50)

## 1.0.0

- Release 0.3.10 (#39)
- feat: open the preview board you click (#40)
- ci: run web tests and the WASM parity check (#41)
- fix: corpus triage for D2 v0.10.1 expected failures (#43)
- fix: nested boards, preview errors, and font names (#44)
- fix: fall back from TALA in the bundled renderer (#45)
- fix: pin minimatch 11.0.12 in the extension toolchain (#46)
- fix: drop the Marketplace preview flag for 1.0.0 (#47)
- docs: update the Marketplace listing for 1.0 (#48)

## 0.3.10

- Release 0.3.9 (#34)
- Fix block-string highlighting so the closer matches the opening fence (#35)
- feat: compile d2t in VS Code for the Web (#36)
- feat: render SVG on the web with the bundled D2 worker (#37)

## 0.3.9

- Release 0.3.8 (#31)
- Highlight and format .d2css, and add file icons (#32)
- docs: feature images for README (#33)

## 0.3.8

- Release 0.3.7 (#23)
- Show a board tree in the d2t preview (#24)
- Scope repeated shape names and create missing endpoints (#25)
- test: check d2t against D2 v0.10.1 test inputs (#27)
- Compile, imports, and preview take a host provider (#26)
- Keep sequence-diagram edges on the diagram's actors (#28)
- Render SVG with bundled D2 when the d2 binary cannot start (#29)
- Fix D2 corpus passthrough and board-tree mismatches (#30)

## 0.3.7

- Release 0.3.6 (#20)
- feat: style layers, scenarios, and steps from stylesheet imports (#21)
- docs: add a looping demo GIF for the README (#22)

## 0.3.6

- Release 0.3.5 (#18)
- Style connections by class, and group stylesheet output (#19)

## 0.3.5

- Release 0.3.4 (#16)
- fix: style pass hang, relative #id, and $#id (#17)

## 0.3.4

- Release 0.3.3 (#10)
- ci: merge the release back-merge pull request in the pipeline (#11)
- feat: add no-op calc and stylesheet hooks (#12)
- feat: apply stylesheet rules on compiled D2 (#13)

## 0.3.3

- test: fix flaky macOS zoom host test (#7)
- ci: manual release workflow (#6)
- test: decouple changelog tests from the live changelog (#9)

## 0.3.2

Pre-release (odd minor). Snippets that build a preview legend for the built-in colors and icons.

- `color-legend` builds a preview page. `vars.colors` holds every shade, and one container per base color holds its four swatches. The plain shade is a child named `base`, so the container and the swatch do not share a key.
- `icon-legend` builds a preview page. One grid per icon catalog, each icon labeled with its file name.
- Both snippets are offered in `.d2t` and `.d2`. Put them in one file to preview every color and every icon together.

## 0.3.1

Pre-release (odd minor). No changes to how the extension behaves.

- The source is now public in [danrabydev/d2t-editors](https://github.com/danrabydev/d2t-editors), which is also where issues and releases live.
- Added a security policy that points to private vulnerability reporting, and `SHA256SUMS` on each GitHub release.
- Releases now publish straight from d2t-editors.

## 0.3.0

First Marketplace publish: a preview listing and a pre-release build (odd minor). Install the pre-release from the Visual Studio Marketplace, or download the VSIX from the [d2t-editors releases](https://github.com/danrabydev/d2t-editors/releases) and use **Extensions: Install from VSIX…**. File issues at [d2t-editors](https://github.com/danrabydev/d2t-editors/issues).

- Live preview: **d2t: Open Preview to the Side** renders the open `.d2t` with `d2` and refreshes as you type. Zoom, pan, Refresh, Save SVG, `vars: { d2-config }`, and theme following (including a fix so the theme kind comes from the color-theme change event).
- `d2t.compileOn` now defaults to `off`: the extension writes no sibling `.d2` unless you set `save` or `change`, or run **d2t: Compile File**.
- Snippets for `.d2t`, and the color, icon and class ones also in `.d2` (setting `d2t.snippetsForD2Files`, default on; d2t still does not claim the `d2` language). Colors, icons from the icons.d2lang.com index, classes, and template snippets (`.d2t` only). Details under 0.1.19 below.
- An invalid or unrunnable `d2t.d2Path` offers **Install d2** and **Set d2 path**.
- Release pipeline: CI on pull requests and on pushes to `main` and `release/**`. Package and publish run only from a push to `release/<version>`, in the `release` environment (Open VSX stays behind `PUBLISH_OPENVSX`). After a successful Marketplace publish, this repository's `v<version>` GitHub release is created or updated (`--clobber`) with the CHANGELOG notes, the VSIX, and `SHA256SUMS`. Odd 0.x minors are packaged and published with `--pre-release`.
- The packaged extension includes `THIRD_PARTY_NOTICES.md`.
- Source, issues, and packaged VSIX releases live in [danrabydev/d2t-editors](https://github.com/danrabydev/d2t-editors).

## 0.1.19

- Snippets for `.d2t`, and the color, icon and class ones also in `.d2` (setting `d2t.snippetsForD2Files`, default on; d2t still does not claim the `d2` language):
  - Colors: `colorvar-`, `palettevar-`, `color-` and `all-color-vars`, for 14 colors in four shades (plain, dark, light, pale). The scheme is documented in the README.
  - Icons: `icon-`, `iconclass-`, `all-icon-classes` and one `all-icon-classes-{catalog}` per catalog, generated from the icons.d2lang.com index (1523 icons) by `scripts/gen-snippets.ts`.
  - Classes: `classes`, `class`, `nodeclass`.
  - Templates, `.d2t` only: `templates`, `template`, `[[`, `param`, `edgeparam`, `import`, `linkclass`, `pattern-service`, `pattern-link`.

## 0.1.18

- Live preview: **d2t: Open Preview to the Side** renders the open `.d2t` with `d2` and refreshes as you type. Zoom, pan, Refresh, Save SVG, `vars: { d2-config }` and theme following.
- `d2t.compileOn` now defaults to `off`: the extension writes no sibling `.d2` unless you set `save` or `change`, or run **d2t: Compile File**.
