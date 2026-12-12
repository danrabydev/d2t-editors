# d2t

![A plain column of shapes, then a template, one style rule, a calculation, and the stylesheet commented out.](../../docs/d2t-demo.gif)

d2t adds templates, calculated values, and stylesheets to [D2](https://d2lang.com) diagrams. It also gives each shape a stable name, so you can change a label, or move a shape under a new parent, without breaking the connections that use that name. The `.d2t` file stays valid D2.

The extension previews the diagram as you edit, and writes an ordinary `.d2` file when you ask it to.

The examples below use d2t's id syntax. `api,app: API` declares a shape with the id `api` inside `app`; [Stable ids](#stable-ids) explains it.

## Get started

1. Install **d2t** from the Extensions view. You can also install a VSIX from the [releases](https://github.com/danrabydev/d2t-editors/releases).
2. Install [d2](https://d2lang.com/tour/install) for format, validate, and PNG or PDF export. Put it on your `PATH`, or set `d2t.d2Path` to the program (the file must be named `d2` or `d2.exe`). The SVG preview uses that program when it is available, and the bundled renderer when it is missing or fails to start. Compiling a `.d2t` does not need `d2`.
3. Open a file that ends in `.d2t`.
4. Open the preview: the preview button in the editor title, or **d2t: Open Preview to the Side**.
5. Write the `.d2` when you want it: **d2t: Compile File**. With the default setting, saving the `.d2t` does not write a `.d2`.

The extension also runs in VS Code for the Web, including vscode.dev and github.dev. Highlighting, completion, rename, hover, snippets, compiler diagnostics, and `.d2css` format work there. **d2t: Compile File** writes the sibling `.d2` through the workspace file system. The preview renders SVG with the bundled D2 renderer, including boards, and **Save SVG** writes that picture. Click a board in the list, or a board link in the picture, to render that board. If the diagram asks for `layout-engine: tala`, the web preview renders it with TALA. Validate and format use the same renderer when the `d2` program is not there. PNG and PDF export need the `d2` binary, so they stay on the desktop. A local icon in the workspace is inlined. An `https` icon is not downloaded in the browser; the desktop `d2` program fetches those when it renders.

The [cheatsheet](CHEATSHEET.md) is one page of syntax, selectors, calc, commands, and settings. [Download the PDF](https://github.com/danrabydev/d2t-editors/raw/main/docs/d2t-cheatsheet.pdf).

## Templates

A template is a piece of D2 you write once in `vars.templates` and reuse. `[[service]]` inserts the body of `vars.templates.service`.

![One service template is called on Web, API, and Database, and each shape renders as a filled hexagon.](../../docs/images/templates.png)

![The same three shapes before the template, as plain boxes, and after the service template, as filled hexagons.](../../docs/images/templates-before-after.png)

<!-- example: templates contains=shape: hexagon -->
```d2t
vars: {
  templates: {
    service: {
      shape: hexagon
    }
    link: {
      [[1]] -> [[2]]: "[[3]]"
    }
  }
}
app,: Application {
  api,app: API {
    [[service]]
  }
  db,app: Database
}
[[link,api,db,reads]]
```

`[[link,api,db,reads]]` passes arguments in order, and the body reads them as `[[1]]`, `[[2]]`, and so on. A quoted argument keeps its quotes unless the hole is already inside a string, so an edge label is written `"[[3]]"`. A substituted value that is a dotted path of identifiers (`c1.app1`, `c1.app-1.api_2`) is written unquoted, so D2 reads a container path. A number such as `1.5` stays a number. `a..b`, `.a`, `a.`, `a.b c`, `My App`, and `a.1` stay quoted, and a value that is already quoted keeps its quotes. A `|calc` expression is filled in before it runs. Other block strings are left as written. `[[for item in steps]]` repeats until `[[end]]`, once per array value. `[[for from -> to in nodes]]` repeats once per adjacent pair (`n` values run `n - 1` times; fewer than two run nothing). `[[from]]` and `[[to]]` are those values, and `[[from.name]]` reads a field. A `#>` comment inside the template, or inside a `[[for]]` body, expands `[[...]]` and keeps the value on that line. A plain `#` comment stays as written, and so does a `#>` comment outside those bodies. `\[[` writes a literal `[[`. A `"""` block comment expands holes in a loop or template body. To nest fields under a template id, write `[[1]]: { ... }`. Nothing is nested implicitly. `[[name]]` is legal D2. `{{name}}` is not, because `{` opens a map. A template may declare names, `step-slot(from, to, col, row=0)`, and the body reads `[[from]]` or `[[1]]`. A call then passes values in order or as `from:a`. Without `(...)`, `[[t, from:a]]` still passes the text `from:a`.

Each call has a CodeLens that jumps to its template. A missing template shows a warning lens instead. If the template was imported, the link opens that file. Hover the call to see the expanded body. `d2t.codeLens.enabled` hides every lens, `d2t.codeLens.edit` and `d2t.codeLens.missing` hide one kind, and `d2t.codeLens.level` set to `minimal` keeps only the jump lens on calls outside a template. `off` shows none. The change applies immediately. Argument indexes show up as inlay hints (`1:api`, `2:db`) and follow **Editor: Inlay Hints**. The file text stays as you typed it.

## Imports

`...@templates.d2t` spreads another `.d2t` into this one. Its templates are offered after `[[`, and editing that file recompiles this one.

![app.d2t spreads shapes.d2t, calls its templates, and renders a hexagon API and a stacked Database.](../../docs/images/imports.png)

<!-- example: imports -->
<!-- files: templates.d2t app.d2t -->
<!-- contains: shape: hexagon -->
```d2t
vars: {
  templates: {
    service: {
      shape: hexagon
    }
  }
}
```

```d2t
...@templates.d2t
app,: Application {
  api,app: API {
    [[service]]
  }
}
```

A template in this file hides an imported one of the same name. D2 imports (`...@colors.d2`, `box: @box.d2`) are left for `d2`. A file that is only templates writes no `.d2`.

Imports may read any open workspace folder, so a multi-root workspace can share a template file across folders. An absolute or UNC path is allowed only inside `d2t.sharedRoots`. A host that cannot read files reports that on the import line.

## Variables and calculations

A `|calc ...|` block becomes a literal when the file compiles, in `vars` or on a field. Arguments are filled first, then vars, then the expression. `${name}` works inside that block. Outside it, `${name}` is left for D2, so `style.fill: ${fill}` reads the var d2 already knows. A missing name is empty. Use `||calc ...||` when the expression itself contains `|`. `round(x)`, `floor(x)`, and `ceil(x)` take an optional step; a half snaps away from zero.

![darken, contrast, and lighten set the fills and the stroke. A missing name defaults the API width to 200.](../../docs/images/calcs.png)

<!-- example: calc contains=style.fill: ${fill} -->
```d2t
vars: {
  ink: "#17324d"
  fill: |calc darken(${ink}, 8)|
  w: |calc 4 / 2|
  pace: |calc 200ms + 1s|
}
box,: Box {
  style.fill: ${fill}
  style.stroke-width: ${w}
}
```

`+ - * / %` are numeric (`"230" + 1` is `231`; `"a" + 1` is an error). `==` follows JavaScript (`1 == "1"` is true) and `===` does not coerce. `darken` and `lighten` move lightness by a number of points. `rgb`, `hsl`, and `contrast` produce a quoted `"#rrggbb"`. `rgba` with alpha below 1 is an error, so use `style.opacity` for transparency. Durations are `ms` and `s`, and `2/s` is a rate.

Quote a hex color (`"#336699"`). A `#` with a space after it is a comment, not part of the color.

A bad expression doesn't hang the preview. You get one error in the Problems panel, and the preview shows that message. The [cheatsheet](CHEATSHEET.md) lists the operators, and [examples/calc.d2t](examples/calc.d2t) is a working diagram.

## Styles

Rules fill in `style` and other fields after the file compiles, so you can keep colors and strokes out of the diagram itself. A value you wrote on that shape or connection beats a rule. A rule beats a value that came from a class. A glob you wrote beats a rule. The last matching rule wins. A rule cannot set `shape` or `class`.

![theme.d2css fills the hexagon and the cylinder and paints the queries edge.](../../docs/images/styles-stylesheet.png)

![A $cylinder rule and a stylesheet block fill the shapes and color the queries edge.](../../docs/images/styles-inline.png)

Put rules in any of these places. `index.d2t` and `index.d2` both read `index.d2css` in the same directory.

1. A `stylesheet:` block in the `.d2t`.
2. A `$selector` block. `$circle` matches the shape. `$#app.api` is the id selector `#app.api`. The `#` sits against the `$`.
3. The sibling `.d2css`.
4. `stylesheet: @path/to/file.d2css`, at the root or inside a layer, scenario, or step. The path is relative to this file. A `#` at the start of the line comments it out. The same file twice in one scope is read once.

Here is the sibling `.d2css` form:

<!-- example: sibling -->
<!-- files: app.d2t app.d2css -->
<!-- contains: fill: "#ffcc00"|stroke: red -->
```d2t
app,: App {
  api,app: API { shape: circle }
}
```

```d2css
circle {
  style.fill: "#ffcc00"
}
#app.api {
  style.stroke: red
}
```

In `.d2css`, `#` plus a space, or `#` at the end of a line, is a comment. `#id` is a selector. Quote a selector in a `stylesheet` block when it contains `#`, spaces, or an arrow.

A sheet value may be `${name}` or `|calc ...|`. The name is a var from the importing diagram, including a dotted field such as `${team.lead.name}`. A top-level `vars` block in the sheet is only a default. This is the reverse of a style property: the diagram's var replaces the sheet, and a later sheet's default replaces an earlier one. A name nobody defined is an error that names the var and the sheet file and line.

### Selectors

A shape word matches `shape:`. `sql_table` and `sql-table` are the same shape.

<!-- example: shape contains=fill: "#ffcc00" -->
```d2t
$circle {
  style.fill: "#ffcc00"
}
app,: App {
  api,app: API { shape: circle }
}
```

`.class` matches `class:` on a shape. `.flow` and `.flow.hot` also match every connection that has all of those classes, including a connection written inside a container. Names are compared without regard to case. A selector with a combinator, a `#path`, a shape word, or `*` does not match connections. `#a -> #b` is unchanged: it is the connection between those shapes, not a connection of that class.

On a connection, a class rule writes `style`, `label`, `tooltip`, `link`, and `icon`. It does not write shape fields: `width`, `height`, `grid-*`, `top`, `left`, `near`, `direction`, or `constraint`.

<!-- example: class-edge contains=(app.api -> app.db)[0]|stroke: "#c4552a"|stroke-width: 2 -->
```d2t
app,: Application {
  api,app: API { class: flow }
  db,app: Database
  api -> db: { class: [flow; hot] }
}
box,: Cache { class: flow }
stylesheet: {
  ".flow": {
    style.stroke: "#c4552a"
  }
  ".flow.hot": {
    style.stroke-width: 2
  }
}
```

`#app.api` at the start of a selector is the path from the root. After `>` or a space, `#b` is the element whose own key is `b`, not a root shape named `b`. A space is a descendant. `>` is a child.

<!-- example: combinators contains=stroke: red|opacity: 0.8|fill: "#ffcc00" -->
```d2t
app,: Application {
  api,app: API { shape: circle; class: muted }
  log,app: Log { class: muted }
}
db,: Database {
  cache,db: Cache { shape: circle; class: muted }
}
stylesheet: {
  "#app.api": { style.stroke: red }
  "#app > .muted": { style.opacity: 0.8 }
  "#db circle": { style.fill: "#ffcc00" }
}
```

An edge selector uses the same paths: `#app.api -> #app.db`. `<-`, `<->`, and `--` work the same way. `[0]` picks one connection. With no index, every matching connection is styled.

<!-- example: arrow contains=(app.api -> app.db)[1]|absent:(app.api -> app.db)[0]: -->
```d2t
app,: Application {
  api,app: API
  db,app: Database
  api -> db: reads
  api -> db: writes
}
stylesheet: {
  "#app.api -> #app.db[1]": { style.stroke: "#2266aa" }
}
```

`*` styles every shape and leaves connections alone.

<!-- example: star contains=fill: "#f4f4f4"|absent:(a -> b)[0] -->
```d2t
a,: A { class: flow }
b,: B
a -> b: { class: flow }
stylesheet: {
  "*": { style.fill: "#f4f4f4" }
}
```

### Precedence

The same class can style a shape and a connection. A value written on the connection wins, and so does a glob.

<!-- example: precedence contains=fill: yellow|stroke: black|absent:    opacity: -->
```d2t
classes: {
  paint: {
    style.fill: blue
    style.stroke: green
  }
}
*.style.opacity: 0.4
a,: A { class: paint }
b,: B {
  class: paint
  style.fill: red
}
stylesheet: {
  rectangle: {
    style.fill: yellow
    style.stroke: black
    style.opacity: 1
  }
}
```

`a` takes the rule's fill and stroke. `b` keeps the fill you wrote. The glob keeps opacity. The class's blue and green do not come back.

### What gets written

The compiled diagram gets one block per shape or connection, marked `# d2t:styles`. Each shape or connection is one target. `style` is nested. A label, tooltip, or link sits directly on that target. The block uses the full path, so it does not nest `app` around `api` (that would create a new shape). Targets follow the first write. A later rule replaces an earlier value.

<!-- example: grouped -->
```d2
direction: right
app: Application {
  api: API
  db: Database
  api -> db: reads
}
# d2t:styles
app.api: {
  style: {
    stroke: "#c4552a"
    stroke-width: 2
  }
}
(app.api -> app.db)[0]: {
  style: {
    stroke: "#2266aa"
  }
}
```

### Layers, scenarios, and steps

Stylesheets follow D2 inheritance: they flow wherever D2 classes and vars flow. Imported diagrams contribute their sibling `.d2css` first, then `@` imports, then this file's sibling, then rules in the file. A layer starts with no shapes and applies the parent's rules, plus its own, only to shapes it declares. A scenario inherits the parent board and adds its own rules. A step continues the previous step. A rule in a layer does not style the root.

![The circle rule paints the root and the night layer. Quiet fades API. Step 2 keeps the orange fill and adds a blue Log.](../../docs/images/styles-boards.png)

[examples/style/app.d2t](examples/style/app.d2t) is a short diagram with a sibling [app.d2css](examples/style/app.d2css). [examples/style/boards.d2t](examples/style/boards.d2t) imports [theme.d2css](examples/style/theme.d2css) and styles a layer.

<!-- example: import-layer contains=fill: "#336699"|absent:stylesheet: -->
<!-- files: boards.d2t theme.d2css -->
```d2t
stylesheet: @theme.d2css
api,: API { shape: circle }
layers: {
  night: {
    cache: Cache { shape: circle }
  }
}
```

```d2css
circle {
  style.fill: "#336699"
}
```

Shapes declared before the first board are written just above that board. A shape declared after a board gets its own `# d2t:styles` block later, before the next board that should see it, or at the bottom when no later board should. With no boards, the one block is at the bottom. Inside a board, each block sits after that board's own shapes and before a nested board. The root and each layer list every match. A scenario or step lists only what changed. `null` clears a value that a rule had set and that no class still supplies. A deleted shape or connection is left alone. If two live connections share an index, that write is skipped and a warning is reported.

## Stable ids

Here is the id syntax the examples above rely on:

<!-- example: ids -->
```d2t
app,: Application {
  api,app: API
  db,app: Database
}
api -> db: reads
```

`api` and `db` are the stable names. `app` is the parent. `Application` is the label. That connection compiles to `app.api -> app.db`. Move `db` by changing its parent. The connection still says `api -> db`.

| Piece | Meaning |
| --- | --- |
| First name | Stable id. Connections use this. |
| Second name | Parent id. `id,:` is a root. |
| Nested key, no comma | The parent is the shape it is written inside. |
| Label | Display text. Change it freely. The id stays. |

Quote the whole key when an id needs a space. The comma still separates the id and the parent, inside the quotes. A root id has an empty parent, so the comma sits before the closing quote.

<!-- example: quoted-root contains="my api": API -->
```d2t
"my api,": API
```

A child names its parent after that comma. Declare the parent first.

<!-- example: quoted-child contains="my app"."my api" -->
```d2t
"my app,": Application
"my api,my app": API
```

## Preview

The preview compiles the open `.d2t` in memory and renders it. Nothing is written. It uses the installed `d2` when that program can be started, and otherwise the bundled SVG renderer (D2 v0.11.0). It refreshes as you type, when an imported `.d2t` or `.d2` changes, and when a sibling or imported `.d2css` changes. Saving that `.d2css` refreshes the preview. You do not have to edit the `.d2t` first.

![The VS Code preview shows Fit, zoom, Refresh, and Save SVG beside the source and the rendered diagram.](../../docs/images/editor-preview.png)

The preview needs a trusted workspace. In Restricted Mode, d2t still compiles, never runs `d2`, and does not load the bundled renderer, so the preview, validate, and `.d2t` format are off. Formatting a `.d2css` file does not run `d2`, so it stays available. **d2t: Check d2 Installation** shows which `d2` was found. **d2t: Refresh Preview** renders again and looks for `d2` again, which helps right after you install it. PNG and PDF export need the `d2` binary.

Zoom from the toolbar, with Ctrl/Cmd and the wheel (at the pointer), or with Ctrl/Cmd `+`, `-`, and `0`. `F` fits the diagram. **Fit** and **100%** are on the toolbar and in the command palette. Drag to pan, or use the scrollbars or the arrow keys. A board list sits beside the diagram. Click a board there, or a board link in the picture, to render that board. **Back** returns to the board you left. Clicking the picture itself, away from a board link, toggles Fit and 100%. Zoom and pan stay put when the preview refreshes.

**d2t: Save Preview as SVG...** writes the SVG the preview rendered. The dialog starts at `<name>.svg` next to the `.d2t`. The command stays disabled until a render succeeds.

`vars: { d2-config: { ... } }` in the file, or in a `...@file.d2t` import, chooses the theme, layout, padding, sketch, and center. The preview does not override those with its own settings. When `dark-theme-id` is set, a dark VS Code theme (including high contrast) uses the dark theme, and the preview follows a theme change. A saved SVG keeps d2's own light and dark behavior. An installed D2 0.11.0 `d2` includes TALA, and so does the bundled preview, including VS Code for the Web, so `layout-engine: tala` is rendered with TALA. Newer `d2` prefers `theme` and `dark-theme` over the `-id` names.

<!-- example: preview -->
```d2t
vars: {
  d2-config: {
    layout-engine: elk
    theme-id: 0
    pad: 20
  }
}
app,: Application {
  api,app: API
}
```

`d2` downloads `icon:` URLs while it renders.

## Errors

Errors reach you in a few places.

![The editor underlines a missing parent, a parent mismatch, and an extra key component, and lists them as problems.](../../docs/images/editor-diagnostics.png)

An error in the preview leaves the last diagram on screen, dimmed, and adds a Problems entry. A file that is still being typed reports the error and returns. The preview does not freeze. A bad `calc` expression gives one error in the Problems panel, and the preview shows that message.

On compile, `d2t.validate` (default on) runs `d2 validate` before writing and keeps the last good `.d2` when d2 reports an error.

## Editing

Completion offers D2 keywords and the stable ids already declared, including after `->` and `near:`. Inside `[[` it offers template names.

Format Document on a `.d2t` file runs `d2 fmt` and puts `[[...]]` back unchanged, so `"#c4552a"` inside a call stays a color. Turn this off with `d2t.format.enable` if another formatter should handle `.d2t`.

Format Document on a `.d2css` file is built in. It does not run `d2`, so it works in Restricted Mode and in a virtual workspace. It indents rules and nested blocks, keeps comments, and leaves the compiled styles unchanged. A file it cannot parse, or one over 1,000,000 bytes, is left as it is.

`.d2t` and `.d2css` files show their own icons in the explorer and on the tab. A `.d2css` file highlights selectors, properties, strings, quoted colors such as `"#336699"`, numbers, and comments.

![A .d2css file in the dark editor: selectors, properties, quoted colors, numbers, and comments.](../../docs/images/editor-d2css.png)

![Explorer icons for .d2t and .d2css files, in the dark theme and the light theme.](../../docs/images/editor-file-icons.png)

Rename (`F2`) follows the parsed id. Renaming `api` updates `api,app`, `auth,api`, `api -> users`, and `near: api`. It does not change `api2` or the word `api` inside a label.

![Renaming api to gateway updates the declaration, the parent, near, and the connection. The labels stay API and Authentication.](../../docs/images/editor-rename.png)

d2t does not claim the `d2` language. Install a D2 extension such as `d2lang.d2lang` for `.d2` files. `d2t.snippetsForD2Files` (default on) offers the color, icon, and class snippets there. `d2t.enableForD2Files` (default off) also gives `.d2` files d2t's rename, completion, and format.

## Snippets

Type the prefix, then Tab. Snippets work in `.d2t`. The color, icon, and class snippets are also offered in `.d2` files when a D2 extension provides the language. Template snippets are `.d2t` only.

![Typing [[ offers the service and store templates. Typing pattern offers the pattern-service and pattern-link snippets.](../../docs/images/editor-snippets.png)

| Prefix | Inserts |
| --- | --- |
| `colorvar-blue`, `colorvar-darkblue`, `colorvar-lightblue`, `colorvar-paleblue` | A var: `blue: "#0000ff"`. Same pattern for every color. |
| `palettevar-blue` | `blue`, `darkblue`, `lightblue`, and `paleblue`. |
| `color-blue` | Only the hex. Type it inside quotes. A bare `#` starts a comment. |
| `all-color-vars` | Every color in all four shades. |
| `color-legend` | A preview page of the palette. |
| `icon-aws-compute-aws-lambda` | One icon URL. The prefix is the icon path in kebab case. |
| `iconclass-aws-compute-aws-lambda` | A `classes` entry for that icon. |
| `all-icon-classes` | One class per icon. `all-icon-classes-aws` (and the other catalogs) inserts one catalog. |
| `icon-legend` | A preview page of the icons. |
| `classes`, `class`, `nodeclass` | A `classes` block, `class: name`, and a node class. |
| `templates`, `template` | A `vars.templates` block, and one template. |
| `[[`, `param`, `edgeparam` | `[[name]]`, `[[1]]`, and a quoted edge-label hole `"[[3]]"`. |
| `import` | `...@templates.d2t`. |
| `linkclass` | Stroke, width, and an animated icon, with tab stops. |
| `pattern-service`, `pattern-link` | The service and link templates from the examples. |

The base colors are the CSS keywords red, orange, yellow, lime, green, teal, cyan, blue, indigo, purple, magenta, pink, brown, and gray. Dark is 40% toward black, light is 40% toward white, and pale is 80% toward white. The var lines quote the hex.

The icon snippets cover the icons on [icons.d2lang.com](https://icons.d2lang.com). `d2` downloads an icon when it renders. Put `color-legend` and `icon-legend` in one file to preview the palette and the icons together.

## Compile

**d2t: Compile File** writes a sibling `.d2` next to the `.d2t`. **d2t: Compile All .d2t Files in Workspace** writes every one.

`d2t.compileOn` chooses when that happens without a command:

| Value | When the `.d2` is written |
| --- | --- |
| `off` | Only when you run a compile command. This is the default. |
| `save` | When you save the `.d2t`. |
| `change` | As you type. |

`d2t.watch` (default on) compiles the whole workspace at startup and when a file changes on disk, including files that import the one that changed. It applies when `compileOn` is `save` or `change`. Turn it off to compile only files you have open.

`d2t.banner` (default on) puts a generated-file comment at the top of the `.d2`.

## Commands

| Command | Does |
| --- | --- |
| **d2t: Open Preview to the Side** | Preview the open `.d2t`. |
| **d2t: Refresh Preview** | Render again. |
| **d2t: Save Preview as SVG...** | Write the SVG. |
| **d2t: Preview: Zoom In** | Zoom in. **Zoom Out**, **Actual Size (100%)**, and **Fit to Window** are the other three. |
| **d2t: Compile File** | Write this file's `.d2`. |
| **d2t: Compile All .d2t Files in Workspace** | Write every `.d2t`. |
| **d2t: Check d2 Installation** | Show which `d2` was found. |
| **d2t: Show Output** | Open the d2t log. |

## Settings

| Setting | Default | Does |
| --- | --- | --- |
| `d2t.compileOn` | `off` | `off`, `save`, or `change`. |
| `d2t.watch` | `true` | Compile the workspace when `compileOn` is `save` or `change`. |
| `d2t.banner` | `true` | Header comment on the generated `.d2`. |
| `d2t.validate` | `true` | Run `d2 validate` before writing. |
| `d2t.format.enable` | `true` | Offer Format Document on `.d2t`. It runs `d2 fmt`. `.d2css` format does not use it. |
| `d2t.d2Path` | `d2` | Absolute path to `d2`, or `d2` on `PATH`. The preview uses it first. Validate, format, and PNG or PDF need it. Set per machine. |
| `d2t.sharedRoots` | none | Extra absolute, UNC, or URI folders imports may read. User, machine, or policy settings only. Ignored in an untrusted workspace. |
| `d2t.snippetsForD2Files` | `true` | Color, icon, and class snippets in `.d2` files. |
| `d2t.enableForD2Files` | `false` | Rename, completion, and format on `.d2` files. |
| `d2t.codeLens.enabled` | `true` | CodeLens on template calls. |
| `d2t.codeLens.level` | `all` | `all`, `minimal`, or `off`. `minimal` is the jump lens on diagram calls only. |
| `d2t.codeLens.edit` | `true` | The jump-to-template lens. |
| `d2t.codeLens.missing` | `true` | The warning lens for a missing template. |

## Examples

These files ship with the extension:

| File | What it shows |
| --- | --- |
| [examples/paper.d2t](examples/paper.d2t) | Nested shapes, connections by stable id |
| [examples/flat.d2t](examples/flat.d2t) | Declarations kept in source order |
| [examples/relocate.d2t](examples/relocate.d2t) | Moving a shape is a parent-id edit |
| [examples/styles.d2t](examples/styles.d2t) | `vars`, shapes, and edge styles |
| [examples/template.d2t](examples/template.d2t) | `[[service]]` and `[[query]]` |
| [examples/compose.d2t](examples/compose.d2t) | A template that contains another template |
| [examples/params.d2t](examples/params.d2t) | `[[link,api,db,"reads",1,"#c4552a"]]` |
| [examples/classes.d2t](examples/classes.d2t) | A template used as a class |
| [examples/templates.d2t](examples/templates.d2t) | Templates with no diagram of their own |
| [examples/import.d2t](examples/import.d2t) | `...@templates.d2t` |
| [examples/calc.d2t](examples/calc.d2t) | Colors, width, and connection timing |
| [examples/style/app.d2t](examples/style/app.d2t) | A sibling `.d2css` |
| [examples/style/boards.d2t](examples/style/boards.d2t) | A `stylesheet: @` import and a layer |

## License

d2t is proprietary, copyright Dan Raby, all rights reserved. See [LICENSE](LICENSE). You may install and use the extension free of charge, as is and with no warranty. The license claims nothing in the diagrams you make. You may not copy, modify, or redistribute the extension. The owner of the open-source D2 project may incorporate the extension's code into D2 under D2's license. Third-party material is listed in [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md). D2 is a trademark of Terrastruct, Inc. This extension is not made or endorsed by the D2 project.

Questions and bugs: [d2t-editors issues](https://github.com/danrabydev/d2t-editors/issues).
