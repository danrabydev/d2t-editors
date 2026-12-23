# Changelog

## 1.8.0
### Added
- Support D2 0.12.0 (#93)

### Changed
- Resolve stable ids inside scenarios, steps, and layers (#92)

## 1.7.0
### Fixed
- Release renderer and preview memory (#90)
- Match D2 case-insensitive ID resolution (#89)

## 1.6.0
### Added
- Add pairwise loop syntax [[for from -> to in nodes]] (#86)

### Fixed
- Unquote dotted identifier paths and clean up inline map output (#87)

## 1.5.0
### Fixed
- Run every test file in CI (#76)
- Map diagnostics back to d2t source (#79)
- Align preprocessor semantics with spec (#80)
- Enforce total budgets and harden limits (#81)
- Align d2t grammar with the lexer (#83)
- Docs drift, --strict mode and error codes (#84)

## 1.4.0
### Added
- Expand placeholders in comments inside loops and templates (#72)

## 1.3.0
### Added
- Support D2 0.11.0 (#73)

## 1.2.0
### Added
- Sub-props in loops, templates, if and calc (#63)
- Load JSON data into vars (#64)
- Resolve vars and calc in d2css sheets (#67)

### Fixed
- Keep release notes listing under the output buffer (#68)

## 1.1.0
### Added
- Settings to turn CodeLens down without a reload (#56)
- Name template parameters in the signature (#58)
- Repeat a block with [[for item in steps]] (#60)
- [[if]] branches and numeric calc arithmetic (#61)

### Fixed
- Emit id: { ... } and merge only consecutive shape blocks (#54)
- Evaluate calc on any field after arguments and vars (#55)
- Keep an unquoted ${var} as a D2 substitution (#57)

## 1.0.2

- Maintenance release.

## 1.0.1
### Fixed
- Substitute template parameters inside calc expressions (#50)

## 1.0.0
### Added
- Open the preview board you click (#40)

### Fixed
- Accept D2 block strings, continued arrows, and UTF-16 (#43)
- Nested boards, preview errors, and font names, and a TALA fallback (#44, #45)
- Pin minimatch 11.0.12 and drop the Marketplace preview flag (#46, #47)

## 0.3.10
### Added
- Compile d2t in VS Code for the Web and render SVG with the bundled worker (#36, #37)

### Fixed
- End block-string highlighting on the matching fence (#35)

## 0.3.9
### Changed
- Highlight and format .d2css, and add file icons (#32)

## 0.3.8
### Added
- Render SVG with bundled D2 when the d2 binary cannot start (#29)

### Fixed
- Scope repeated shape names and create missing endpoints (#25)

### Changed
- Show a board tree in the d2t preview (#24)
- Keep sequence-diagram edges on the diagram's actors (#28)
- Fix D2 corpus passthrough and board-tree mismatches (#30)

## 0.3.7
### Added
- Style layers, scenarios, and steps from stylesheet imports (#21)

## 0.3.6
### Changed
- Style connections by class, and group stylesheet output (#19)

## 0.3.5
### Fixed
- Stop the style pass hanging on a stray } (#17)

## 0.3.4
### Added
- Stylesheet rules on compiled D2, including calc hooks (#12, #13)

## 0.3.3

- Maintenance release.

## 0.3.2
### Changed
- `color-legend` and `icon-legend` snippets in `.d2t` and `.d2`.

## 0.3.1
### Changed
- No behavior change. Public source, a security policy, and SHA256SUMS.

## 0.3.0

First Marketplace publish: a preview listing and an odd-minor pre-release.

### Changed
- Live preview, snippets, and compileOn off until you compile.
- An invalid d2 path offers Install d2. Releases include SHA256SUMS.

## 0.1.19
### Changed
- Snippets for colors, icons, and classes in `.d2t` and `.d2`, plus template snippets in `.d2t`.

## 0.1.18
### Changed
- Live preview, and compileOn stays off unless you compile on save or change.
