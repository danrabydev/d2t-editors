# d2t cheatsheet

Stable names for [D2](https://d2lang.com) diagrams. Edit a `.d2t` file, preview it in VS Code, and compile to ordinary `.d2` when you want a file.

[Open the guide](README.md) · [Download this page as a PDF](https://github.com/danrabydev/d2t-editors/raw/main/docs/d2t-cheatsheet.pdf)

## Keys

| Write | Meaning |
| --- | --- |
| `id,: Label` | Root shape. `id` is the stable name. |
| `child,parent: Label` | `child` lives inside `parent`. |
| `parent: { child: Label }` | Nested key. The parent is the block it sits in. |
| `"my api,": API` | Root id with a space. The comma still separates the id and the parent. A root parent is empty, so the comma sits before the closing quote. |
| `"my api,my app": API` | Child of `my app`. Declare `"my app,": Application` first. The comma inside the quotes is still that split. |

A root id:

<!-- example: quoted-root contains="my api": API -->
```d2t
"my api,": API
```

A child, after its parent is declared:

<!-- example: quoted-child contains="my app"."my api" -->
```d2t
"my app,": Application
"my api,my app": API
```

Connections use the stable name: `api -> db`. Change a parent to move a shape. The connection stays. Rename (`F2`) updates ids, parents, and connections, and leaves labels alone.

## Templates and imports

| Write | Meaning |
| --- | --- |
| `[[name]]` | Insert the body of `vars.templates.name`. |
| `[[name,a,b]]` | Arguments. The body reads them as `[[1]]`, `[[2]]`. |
| `"[[3]]"` | A hole already inside quotes, for an edge label. |
| `...@file.d2t` | Spread that file. Its templates become available here. |
| `...@file.d2` | Left for `d2`. So is `box: @box.d2`. |

A template in this file wins over an imported one. A file that is only templates writes no `.d2`. Placeholders are not expanded in block strings, except a `|calc` expression, which is filled in before it runs. A `#>` comment inside a loop or template expands `[[...]]` onto that one line. A plain `#` comment stays as written, and so does a `#>` comment outside a loop or template. `\[[` writes a literal `[[`. A `"""` block comment expands holes in a loop or template body. To nest fields under a template id, write `[[1]]: { ... }`. Nothing is nested implicitly.

## Loops

| Write | Meaning |
| --- | --- |
| `[[for item in steps]]` | Repeat until `[[end]]`, once per array value. `[[item]]` is that value. |
| `[[for item, i in steps]]` | Also bind `i`, starting at 0. |
| `[[for from -> to in nodes]]` | Once per adjacent pair. `n` values run `n - 1` times. Fewer than 2 run nothing. |

`[[from.name]]` reads a field when the array holds maps. Spaces around `->` are optional. A loop stops at 1000 iterations and at 8 levels deep.

<!-- example: pairwise contains=a -> b -->
```d2t
vars: {
  nodes: [{name: a}; {name: b}]
}
[[for from -> to in nodes]]
[[from.name]] -> [[to.name]]
[[end]]
```

## Variables and calc

`|calc ...|` becomes a literal when the file compiles, on a field or in `vars`. Arguments fill first, then vars (in any order, including a calc var), then the expression runs. Use `||calc ...||` when the expression contains `|`. `${name}` reads a var inside `calc`. Elsewhere `${name}` is left for D2. A missing name is empty.

| Write | Result |
| --- | --- |
| `+ - * / %` and `( )` | Numbers. `"230" + 1` is `231`. `"a" + 1` is an error. |
| `== !=` | JavaScript, and a CSS color name equals its `#hex`. `1 == "1"` is true. |
| `=== !==` | No coercion. `1 === "1"` is false. |
| `< > <= >=` | Two strings as text, otherwise numbers. |
| `!` `&` `&&` `\|` `\|\|` `? :` | Not, and, or, if. |
| `round(x)` `floor(x)` `ceil(x)` | Number. Optional step. Half away from zero: `round(-1.5)` is `-2`. |
| `darken(c, n)` `lighten(c, n)` | Move lightness by `n` points. A nested call is an argument. |
| `rgb(r, g, b)` `hsl(h, s, l)` | A color, written `"#rrggbb"`. |
| `rgba(r, g, b, 1)` | Alpha must be 1. Use `style.opacity`. |
| `contrast(bg, fg)` | A color that passes WCAG. A third argument `true` is for large text. |
| `200ms` `1s` `2/s` | Duration and rate. `1s + 200ms` is `1.2s`. |

Quote a hex color (`"#336699"`). A `#` with a space after it is a comment. An expression is at most 1000 characters and 32 levels deep.

## Styles

Put rules in a `stylesheet:` block, a `$selector` block (`$circle`, `$#app.api`), a sibling `.d2css` (`index.d2t` and `index.d2` both use `index.d2css`), or `stylesheet: @file.d2css`. The last matching rule wins. There is no specificity. A value you wrote on the shape or connection wins. A glob you wrote wins. A rule cannot set `shape` or `class`.

Stylesheets follow D2 inheritance: they flow wherever D2 classes and vars flow. A layer starts empty and applies those rules to its own shapes. A scenario inherits its parent. A step continues the previous step. `# d2t:styles` marks each generated block. Shapes declared before the first board are written just above it. A shape declared after a board gets another block later, before the next board that should see it, or at the bottom. With no boards, the one block is at the bottom. If two live connections share an index, that write is skipped and a warning is reported.

| Selector | Matches |
| --- | --- |
| `circle`, `sql_table` | That shape. `sql_table` and `sql-table` are the same. |
| `.flow` | Shapes and connections with class `flow`. |
| `.flow.hot` | Every listed class, on a shape or a connection. |
| `#app.api` | That path from the root. |
| `#app > .muted` | A child. |
| `#app circle` | A descendant. A space is a descendant. `>` is a child. |
| `#a -> #b` | That connection. `<-`, `<->`, and `--` work the same way. |
| `#a -> #b[0]` | One connection. No index means every match. |
| `*` | Every shape. Not connections. |

`.flow` matches connections only when the selector is classes and nothing else. A combinator, a `#path`, a shape word, or `*` does not match connections. `#a -> #b` still means the connection between those shapes.

On a connection, a class rule writes `style`, `label`, `tooltip`, `link`, and `icon`. It does not write `width`, `height`, `grid-*`, `top`, `left`, `near`, `direction`, or `constraint`.

Compiled output is one block per shape or connection. `style` is nested. Other fields sit on the target. The full path is one key, so `app.api` is not nested as `app` around `api`. A scenario writes `null` when a rule no longer applies and no class supplies that value.

## Commands

| Command | Does |
| --- | --- |
| **d2t: Open Preview to the Side** | Preview the open `.d2t`. Same as the editor title button. |
| **d2t: Refresh Preview** | Render again, and look for `d2` again. |
| **d2t: Save Preview as SVG...** | Write the SVG next to the file. |
| **d2t: Preview: Zoom In** | Zoom in. Also **Zoom Out**, **Actual Size (100%)**, **Fit to Window**. |
| **d2t: Compile File** | Write this file's sibling `.d2`. |
| **d2t: Compile All .d2t Files in Workspace** | Write every `.d2t` in the workspace. |
| **d2t: Check d2 Installation** | Show which `d2` was found. |
| **d2t: Show Output** | Open the d2t log. |

In the preview, Ctrl/Cmd with the wheel zooms at the pointer. Ctrl/Cmd `+`, `-`, and `0` zoom. `F` fits. Drag, the scrollbars, or the arrow keys pan.

## Settings

| Setting | Default | Does |
| --- | --- | --- |
| `d2t.compileOn` | `off` | `off` writes no `.d2` until you compile. `save` writes on save. `change` writes as you type. |
| `d2t.watch` | `true` | With `save` or `change`, compile the workspace at startup and when a file changes. |
| `d2t.banner` | `true` | Header comment on the generated `.d2`. |
| `d2t.validate` | `true` | Run `d2 validate` before writing. Keep the last good `.d2` on error. |
| `d2t.format.enable` | `true` | Format Document on `.d2t`. It runs `d2 fmt` and leaves `[[...]]` unchanged. |
| `d2t.d2Path` | `d2` | Absolute path to a file named `d2` or `d2.exe`, or `d2` on `PATH`. |
| `d2t.snippetsForD2Files` | `true` | Color, icon, and class snippets in `.d2` files. |
| `d2t.enableForD2Files` | `false` | Also rename, completion, and format on `.d2` files. |

The SVG preview uses the installed `d2` when it can be started, and the bundled renderer otherwise. Both render `layout-engine: tala` with TALA. It needs a trusted workspace. Compiling a `.d2t` does not need `d2`. Validate, `.d2t` format, and PNG or PDF export do. Formatting a `.d2css` file does not run `d2`, including in Restricted Mode. In Restricted Mode, d2t still compiles, never runs `d2`, and does not load the bundled renderer. [Install d2](https://d2lang.com/tour/install).
