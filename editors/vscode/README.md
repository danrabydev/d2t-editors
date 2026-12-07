# d2t

Stable identity for [D2](https://d2lang.com) diagrams.

**Dan Raby** · [github.com/danrabydev/d2t-editors](https://github.com/danrabydev/d2t-editors)

Once this version is on the Visual Studio Marketplace, install it as a pre-release (**Install Pre-Release Version** in the Extensions view). Packaged VSIX files are also attached to [releases in d2t-editors](https://github.com/danrabydev/d2t-editors/releases). File issues in [d2t-editors](https://github.com/danrabydev/d2t-editors/issues).

The `.d2t` file stays valid D2, so `d2 fmt` and the D2 parser still accept it. This extension previews it live, and compiles it to ordinary nested D2 when you ask (or on save or as you type, if you set `d2t.compileOn`).

**Preview.** Open a `.d2t` and click the preview button in the editor title, or run **d2t: Open Preview to the Side**. The file is compiled in memory and rendered by `d2` into a panel. It refreshes as you type, when any `.d2t` or `.d2` it imports changes (an unsaved `.d2t` import counts; a `.d2` import refreshes when it is saved), and when its sibling `.d2css` changes. An error keeps the last diagram, dimmed, with the message and a Problems entry. No `.d2` file is written. The preview needs `d2`, uses `d2t.d2Path`, and is off in Restricted Mode. A malformed file reports one diagnostic and returns; it does not freeze the preview.

- **Zoom and pan.** Toolbar buttons for zoom out, zoom in, **Fit** and **100%**. Ctrl/Cmd with the mouse wheel zooms at the pointer. Ctrl/Cmd with `+`, `-` and `0` zoom in, out and reset to 100%, and `F` fits. Drag to pan, or use the scrollbars or the arrow keys (Shift for bigger steps). Clicking the diagram toggles Fit and 100%. Your zoom and position are kept when the preview refreshes, and when the panel is hidden and shown again. The same actions are commands: **d2t: Preview: Zoom In**, **Zoom Out**, **Actual Size (100%)** and **Fit to Window**.
- **Refresh.** The **Refresh** button or **d2t: Refresh Preview** renders again now. It also looks for `d2` again (useful right after installing it) and re-reads imported `.d2` files from disk.
- **Save SVG.** The **Save SVG** button or **d2t: Save Preview as SVG...** opens a save dialog that starts at `<name>.svg` next to the `.d2t`, and writes exactly the SVG `d2` produced. The extension does the writing, not the preview page. It is disabled until there is a successful render.
- **d2-config.** The preview honors `vars: { d2-config: { ... } }` in the `.d2t` or in a `...@file.d2t` import: `theme-id`, `dark-theme-id`, `layout-engine`, `pad`, `sketch`, `center` and the other keys your `d2` supports (newer `d2` prefers `theme` and `dark-theme` and warns about the `-id` names). d2t keeps the `vars` block when it compiles, and removes only `templates`. The preview runs `d2 - -` with no flags and without any `D2_THEME`, `D2_LAYOUT`, `D2_PAD`, `D2_SKETCH` or other `D2_*` environment variable, so the file's `d2-config` always decides. There are no preview settings that could conflict with it. As in D2, when the same key appears twice, the later one wins, and an import lands where it is spread. If `dark-theme-id` is set, the preview shows the dark theme when VS Code uses a dark color theme (including high contrast dark) and the light one otherwise, and follows a change of color theme. Saved SVG files keep d2's own light/dark behavior. `layout-engine: tala` needs the separate TALA plugin on your machine, which `d2` itself runs.
- `d2` downloads `icon:` URLs over the network while it renders.

`d2` is optional for compiling `.d2t`. The preview, Validate and Format Document need it: put it on `PATH`, or set `d2t.d2Path` to its absolute path (the file must be named `d2` or `d2.exe`). [Install d2](https://d2lang.com/tour/install). Run **d2t: Check d2 Installation** to see what the extension found. In Restricted Mode, d2t compiles but never runs d2. The CLI next to this extension needs Node.js 22.18 or newer.

Settings:

| Setting | Default | Does |
| --- | --- | --- |
| `d2t.compileOn` | `off` | `off` writes no `.d2` automatically (use the preview, or **d2t: Compile File**). `save` writes the sibling `.d2` on save. `change` writes it as you type. |
| `d2t.watch` | `true` | Compile all `.d2t` files at startup and on disk changes, including importers. Off: open files only. |
| `d2t.banner` | `true` | The generated-file header comment. |
| `d2t.validate` | `true` | Run `d2 validate` before writing the `.d2`. |
| `d2t.format.enable` | `true` | Offer d2t's Format Document. |
| `d2t.d2Path` | `d2` | Absolute path to `d2` (machine scope). |
| `d2t.snippetsForD2Files` | `true` | Offer the color, icon and class snippets in `.d2` files. |
| `d2t.enableForD2Files` | `false` | Also give `.d2` files d2t's rename, completion and format. |

Commands: **d2t: Open Preview to the Side**, **d2t: Refresh Preview**, **d2t: Save Preview as SVG...**, the four preview zoom commands, **d2t: Compile File**, **d2t: Compile All .d2t Files in Workspace**, **d2t: Check d2 Installation**, **d2t: Show Output**. The output channel is a log channel: use **Developer: Set Log Level** to change its detail.

## What the editor does

- Shows a live preview of the diagram. With `d2t.compileOn` set to `save` or `change` it also writes the sibling `.d2`; errors show in the Problems panel and do not overwrite the last good `.d2`.
- A `[[template]]` call has a code lens, `$(edit) name`, that jumps to that template. If the template was imported, the lens opens that file. Hover the call to see the expanded body. The template name is bold. Arguments show their index in front, so `[[link,api,db,"reads"]]` reads as `[[link,1:api,2:db,3:"reads"]]`. Those indexes are inlay hints and follow **Editor: Inlay Hints**. The file text stays `[[link,api,db,"reads"]]`.
- `...@templates.d2t` spreads another `.d2t` file. Its templates are offered after `[[`, and editing that file recompiles this one. A template in this file hides an imported one. D2 imports (`...@colors.d2`, `box: @box.d2`, `...@colors`) are left for `d2`. A file that is only templates writes no `.d2`.
- Completion offers D2 keywords and values (`shape`, `direction`, `style.*`) and the stable ids already declared, including after `->` and `near:`. Inside `[[` it offers template names.
- Format Document runs `d2 fmt` for `.d2t` (and for `.d2` when `d2t.enableForD2Files` is on). A `[[...]]` call is put back unchanged, so `"#c4552a"` inside a call stays a color.
- Rename (F2) follows parsed tokens. In `.d2t`, renaming `api` updates `api,app`, `auth,api`, `api -> users`, and `near: api`. It does not touch `api2` or the word `api` inside a label.

## Convention

```d2
app,: Application {
  api,app: API
  auth,api: Authentication
  users,api: Users
  db,app: Database
}

auth -> users
users -> db
```

| Piece | Meaning |
| --- | --- |
| First component | Stable id. Connections use this, not the path or the label. |
| Second component | Parent id. Empty (`id,:`) is a root. |
| Nested key, no comma | Parent is the shape it is written inside. |
| Label | Display text. Change it freely; the id stays. |

That compiles to `app.api.auth -> app.api.users` and `app.api.users -> app.db`. Move `db` by changing one parent. The connections stay. Declarations are emitted in source order, because order changes globs and the Tala layout.

Quote a whole key when the id needs spaces: `"my api,my app": API`.

## Templates

```d2
vars: {
  templates: {
    service: {
      shape: hexagon
    }
    link: {
      [[1]] -> [[2]]: "[[3]]" {
        style.opacity: [[4]]
        style.stroke: "[[5]]"
      }
    }
  }
}

app,: Application {
  api,app: API {
    [[service]]
  }
  db,app: Database {
    shape: cylinder
  }
}

[[link,api,db,"reads",1,"#c4552a"]]
```

`[[service]]` inserts the body of `templates.service`. `[[link,api,db,"reads",1,"#c4552a"]]` passes arguments in order. The body reads them as `[[1]]`, `[[2]]`, and so on. A quoted argument keeps its quotes unless the hole is already inside a string, so an edge label is written `"[[3]]"`. Placeholders are not expanded inside comments or block strings. `[[name]]` is legal D2. `{{name}}` is not, because `{` opens a map.

## Styles

Rules fill in `style` and other fields after the file compiles. A value you wrote on the shape beats a rule. A shape word in a selector matches that shape's `shape:` value (`circle`, and `sql_table` is the same shape as `sql-table`).

Put rules in any of these places. `index.d2t` and `index.d2` both read `index.d2css` in the same directory.

1. A root `stylesheet:` block in the `.d2t`.
2. A root `$selector` block. `$#a.b { ... }` is the id selector `#a.b`. The `#` sits against the `$`.
3. The sibling `.d2css`.

Saving the `.d2css` recompiles that diagram and refreshes an open preview. You do not edit the `.d2t` first.

```d2
stylesheet: {
  circle: { style.fill: "#ffcc00" }
  "#a.b": { style.stroke: red }
}
$#a.b {
  style.stroke-width: 2
}
```

`"$#a.b": { }` and the stylesheet entry `"#a.b": { }` are the same selector. Both already worked in 0.3.4.

```d2css
# a comment
circle { style.fill: ${accent} }
.node > #b > .node { style.fill: "#eeeeee" }
#a -> #b { style.stroke: red }
```

In `.d2css`, `#` plus a space, or `#` at the end of a line, is a comment. `#id` is a selector.

- A shape word matches `shape:`.
- `.class` matches `class:`.
- `#a.b` at the start of a selector is the path from the root.
- After `>` or a space, `#b` is the element whose own key is `b`, not the root shape `b`.
- A space is a descendant. `>` is a child.
- An edge is `#a -> #b`. `<-`, `<->`, and `--` work the same way. `[0]` picks one edge. With no index, every edge matches.

A value on the shape beats a rule. A rule beats a value that came from a class. A glob you wrote beats a rule. A rule cannot set `shape` or `class`. `examples/style/` is a short diagram with a sibling `.d2css`.

## Calculations

In `vars`, a `|calc ...|` block becomes a literal when the file compiles. `${name}` works inside that block, and again in an ordinary value such as `style.fill`.

```d2
vars: {
  base: "#336699"
  unit: 4
  accent: |calc darken(${base}, 10)|
  w: |calc ${unit} * 4|
}
box: {
  style.fill: ${accent}
  style.stroke-width: ${w}
}
```

Use `||calc ...||` when the expression itself contains `|`. A missing name is empty. Operators, `darken`, `contrast`, and `ms` / `s` / `/s` are in the repository README. `examples/calc.d2t` is a working diagram.

A bad expression does not hang the preview. You get one error in the Problems panel, and the preview shows the same text. Messages you will see: `unterminated variable`, `unterminated string`, `invalid hex color`, `Unterminated block`, and `unexpected "}"`. Quote a hex color (`"#336699"`). A `#` with a space after it is a D2 comment, not part of the expression.

## Snippets

Type the prefix, then Tab. Snippets work in `.d2t`. The color, icon and class snippets are also offered in `.d2` files, as suggestions, when a D2 extension such as `d2lang.d2lang` provides the `d2` language; set `d2t.snippetsForD2Files` to `false` to turn that off. The template snippets, which use `[[...]]`, are `.d2t` only. d2t still does not claim the `d2` language, and does nothing else to `.d2` unless `d2t.enableForD2Files` is on.

| Prefix | Inserts | Files |
| --- | --- | --- |
| `colorvar-blue`, `colorvar-darkblue`, `colorvar-lightblue`, `colorvar-paleblue` | A var line: `blue: "#0000ff"`. Pattern: `colorvar-[{dark,light,pale}]{color}`. | `.d2t`, `.d2` |
| `palettevar-blue` | The four vars for one color: `blue`, `darkblue`, `lightblue`, `paleblue`. | `.d2t`, `.d2` |
| `color-blue`, `color-darkblue`, ... | Only the hex, `#0000ff`. Type it inside quotes: a bare `#` starts a D2 comment. | `.d2t`, `.d2` |
| `all-color-vars` | Every color in all four shades as vars (56 lines). | `.d2t`, `.d2` |
| `color-legend` | A preview page. `vars.colors` holds every shade, and one container per base color holds its four swatches. The plain shade is a child named `base`, so the container and the swatch do not share a key. | `.d2t`, `.d2` |
| `icon-aws-compute-aws-lambda` | The icon URL, `https://icons.terrastruct.com/aws%2FCompute%2FAWS-Lambda.svg`. The prefix is the icon path in kebab case. | `.d2t`, `.d2` |
| `iconclass-aws-compute-aws-lambda` | A class entry, `awsComputeAwsLambda: { icon: <url> }`, for inside `classes: { }`. | `.d2t`, `.d2` |
| `all-icon-classes` and `all-icon-classes-{aws,azure,dev,gcp,essentials,arrows,social,emotions,tech,infra}` | One class entry per icon: all 1523, or one catalog. | `.d2t`, `.d2` |
| `icon-legend` | A preview page. One grid per icon catalog, each icon labeled with its file name. | `.d2t`, `.d2` |
| `classes`, `class`, `nodeclass` | A `classes` block, `class: name`, and a node class with shape, fill and stroke tab stops. | `.d2t`, `.d2` |
| `templates`, `template` | A `vars.templates` block, and one template entry. | `.d2t` |
| `[[`, `param`, `edgeparam` | `[[name]]`, a positional hole `[[1]]`, and a quoted edge-label hole `"[[3]]"`. | `.d2t` |
| `import` | `...@templates.d2t`. | `.d2t` |
| `linkclass` | A link class or template: `style.stroke`, `style.stroke-width`, `icon.shape` and `icon.style.animated`, with `[[1]]` to `[[4]]` as the tab-stop defaults. Keep a hole, or type a value. | `.d2t` |
| `pattern-service`, `pattern-link` | The `service` and `link` templates from the examples, for inside `vars.templates`. | `.d2t` |

Colors. The base colors are the CSS color keywords: red `#ff0000`, orange `#ffa500`, yellow `#ffff00`, lime `#00ff00`, green `#008000`, teal `#008080`, cyan `#00ffff`, blue `#0000ff`, indigo `#4b0082`, purple `#800080`, magenta `#ff00ff`, pink `#ffc0cb`, brown `#a52a2a`, gray `#808080`. Each channel of the shades is computed from the base the same way for every color and rounded: `dark` is 40% toward black (`c * 0.6`), `light` is 40% toward white (`c + (255 - c) * 0.4`), `pale` is 80% toward white (`c + (255 - c) * 0.8`). Blue gives `#0000ff`, `#000099`, `#6666ff`, `#ccccff`. The var lines quote the hex, because an unquoted `#` starts a comment.

Icons. The icon snippets cover every icon on [icons.d2lang.com](https://icons.d2lang.com). They are generated from a committed copy of the site's index, so builds and tests need no network. To refresh them, run `node --experimental-strip-types editors/vscode/scripts/gen-snippets.ts --fetch`, review the diff, and commit. `d2` fetches the icons itself when it renders; use `--bundle=false` to render offline without them. Put `color-legend` and `icon-legend` in one file to preview every color and every icon together.

## Examples

These files ship inside the extension, under `examples/`:

| File | What it shows |
| --- | --- |
| `examples/paper.d2t` | Nested shapes, connections by stable id |
| `examples/flat.d2t` | Declarations kept in source order |
| `examples/relocate.d2t` | Moving a shape is a parent-id edit |
| `examples/styles.d2t` | `vars`, shapes, and edge styles copied through |
| `examples/template.d2t` | `[[service]]` and `[[query]]` |
| `examples/compose.d2t` | A template that contains another template |
| `examples/params.d2t` | `[[link,api,db,"reads",1,"#c4552a"]]` |
| `examples/classes.d2t` | A template used as a class, and inside `style` |
| `examples/templates.d2t` | Templates with no diagram of their own |
| `examples/import.d2t` | `...@templates.d2t` spread |
| `examples/calc.d2t` | Colors, width, and connection timing from `vars` `calc` blocks |
| `examples/style/app.d2t` | A sibling `app.d2css`: shapes, `#path`, and an edge |

## CLI

The CLI is in this repository, next to the extension. From a checkout of [danrabydev/d2t-editors](https://github.com/danrabydev/d2t-editors):

```bash
node bin/d2t.mjs compile examples --no-banner
node bin/d2t.mjs watch .
```

`--layout` accepts only `dagre` or `elk`.

## License

Proprietary, copyright Dan Raby, all rights reserved. See `LICENSE` in this extension. You may install and use the extension free of charge, as is and with no warranty, and the license claims nothing in the diagrams you make with it. You may not copy, modify, redistribute or make derivative works of the extension. The one exception is the owner of the open-source D2 project (the organization, not its individual maintainers), which may incorporate the extension's code into D2 under D2's license. Third-party material, such as D2 and the D2 icons, is not covered; `THIRD_PARTY_NOTICES.md` in this extension lists it. D2 is a trademark of Terrastruct, Inc., and this extension is not made or endorsed by the D2 project.
