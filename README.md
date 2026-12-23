# d2t

![A plain column of shapes, then a template, one style rule, a calculation, and the stylesheet commented out.](https://raw.githubusercontent.com/danrabydev/d2t-editors/main/docs/d2t-demo.gif)

d2t is a preprocessor for [D2](https://d2lang.com) diagrams. It adds templates, calculated values, and stylesheets, and it gives every shape an id that survives renames and moves. What comes out is ordinary `.d2`, which the stock `d2` compiles and renders. There is no grammar change and no fork of `d2`.

This repository is also the home of the d2t editor extensions: VS Code today, with Obsidian and JetBrains planned. Source, issues, and packaged releases live here.

Dan Raby · [danrabydev/d2t-editors](https://github.com/danrabydev/d2t-editors)

## Trying it

You need Node.js 22.18 or newer (type stripping). There is no install step. Save an example below as a `.d2t` file, then compile it from the repository root. The commands are in [Command line](#command-line).

`d2` is optional for compiling. When it's on `PATH` (or `D2_BIN` points at it), d2t runs `d2 validate` before it writes a `.d2` and skips the write if d2 reports an error. The VS Code extension has its own `d2t.d2Path` setting for this. `--render` needs `d2` either way.

The one-page reference is [editors/vscode/CHEATSHEET.md](editors/vscode/CHEATSHEET.md), and the [PDF](https://github.com/danrabydev/d2t-editors/raw/main/docs/d2t-cheatsheet.pdf) is the same page. The language is specified in [docs/SPEC.md](docs/SPEC.md).

## Templates

A template is a piece of D2 you define once under `vars.templates` and reuse with `[[name]]`.

![One service template is called on Web, API, and Database, and each shape renders as a filled hexagon.](https://raw.githubusercontent.com/danrabydev/d2t-editors/main/docs/images/templates.png)

![The same three shapes before the template, as plain boxes, and after the service template, as filled hexagons.](https://raw.githubusercontent.com/danrabydev/d2t-editors/main/docs/images/templates-before-after.png)

```d2
vars: {
  templates: {
    me: {
      shape: circle
      style.fill: red
    }
  }
}

box: {
  [[me]]
}
```

`[[me]]` is replaced with the body of `templates.me` before the stable-id compile, and the `templates` block is not copied into the `.d2`. A template may contain `[[other]]`. To nest fields under a template id, write `[[1]]: { ... }`. Nothing is nested implicitly.

Arguments follow the name. `[[link,api,db,"reads"]]` passes three positional arguments, which the template body uses as `[[1]]`, `[[2]]`, and `[[3]]`. `[[1.name]]` reads argument 1, then `.name`. A quoted argument keeps its quotes unless the hole itself is inside a string, so an edge label is written `"[[3]]"`. A substituted value that is a dotted path of identifiers (`c1.app1`, `c1.app-1.api_2`) is written unquoted, so D2 reads a container path. A number such as `1.5` stays a number. `a..b`, `.a`, `a.`, `a.b c`, `My App`, and `a.1` stay quoted, and a value that is already quoted keeps its quotes. `\[[` writes a literal `[[`. Placeholders are not expanded inside block strings, except a `|calc` expression, which is filled in before it runs. A `#>` comment (the first non-space after `#` is `>`) inside a template body expands `[[...]]`, and the value is written on that same line. A plain `#` comment, including one inside a template or a loop, is copied. A `#>` comment outside a template or a loop is copied too.

A template can name those parameters: `step-slot(from, to, col, row=0): { ... [[from]] ... }`. The body accepts the name or the number (`[[1]]` is `from`). A call passes them in order, or as `from:a` when the template declares names. `row` is `0` when the call omits it. A parameter may be a map or an array, passed as `[[t.lead]]`, and the body reads `[[lead.name]]` or loops over it. `Unknown parameter [[x]] in "step-slot"` means that name is not declared. `Missing parameter [[from]]` means a declared name has no argument and no default. A template without `(...)` is unchanged, so `[[t, from:a]]` still passes the text `from:a`.

`[[for item, i in steps]]` repeats the block up to `[[end]]` once per value of an array in `vars` (`steps: [a; b; c]`). The index name is optional (`[[for item in steps]]`). `[[for from -> to in nodes]]` repeats once per adjacent pair, so `n` values run `n - 1` times and fewer than two values run nothing. `[[from]]` and `[[to]]` are those two values, including `[[from.name]]` when the array holds maps. Spaces and tabs around `->` are optional. The pair does not add an index. `[[item]]` and `[[i]]` are those bindings; a loop name shadows a template parameter, and an inner loop shadows an outer one. `i` starts at 0. The array can be written in the header (`[[for item in [a; b; c]]]`). The array may hold maps. `[[item.name]]` reads a field, `[[for m in t.members]]` loops over a nested array, and an inner loop still sees the outer binding (`[[t.name]]` inside the `m` loop). `[[row.0]]` reads the first element of an array. A path is at most 32 names deep. Writing a map or an array itself, as `[[t.lead]]`, is an error on that line. `Unknown key [[item.nope]]` means that field is not there. Inside `|md` or any other block string, `[[item]]` and `[[end]]` stay as text, the same way a template parameter stays text there. A `#>` comment in the loop body fills in `[[item]]` and `[[item.id]]` on that one line, so a value with a line break cannot escape the comment. A plain `#` comment stays as written. A `"""` block comment expands holes the same way when it sits in the loop or template, and a substituted `"""` is escaped so it cannot close the comment. An unterminated `"""` is an error. `|calc` is the exception: the item and the index are filled in before the expression runs, including `[[m.age]]`. A loop can sit at the top of the file, inside a shape, or inside a template, and a template call can sit inside the loop. `left: |calc ${slotWidth} * [[i]]|` uses the index in a calc. A loop stops at 1000 iterations (1000 values, or 1000 pairs), nesting stops at 8, and the file stops at 10000 expansions or 1000000 bytes. `Unknown loop variable [[steps]]` means that name is not an array in `vars`. An unclosed `[[for]]` and a stray `[[end]]` name the line in the `.d2t` file.

<!-- example: pairwise contains=a -> b|b -> c|absent:kept -->
```d2t
vars: {
  nodes: [{name: a}; {name: b}; {name: c}]
}
[[for from -> to in nodes]]
[[from.name]] -> [[to.name]]
[[end]]
[[for from -> to in [{name: only}]]]
kept [[from.name]]
[[end]]
```

<!-- example: nested-teams contains=Ann|Bo|go -->
```d2t
vars: {
  teams: [{name: Core; lead: {name: Ann}; members: [{name: Bo; skills: [go; ts]}]}]
  templates: {
    who(lead): {
      label: [[lead.name]]
    }
  }
}
[[for t in teams]]
[[t.name]]: {
  [[who, [[t.lead]]]]
  [[for m in t.members]]
  [[for s in m.skills]]
  [[m.name]] -> skill: [[s]]
  [[end]]
  [[end]]
}
[[end]]
```

`[[if cond]]` keeps one branch, with optional `[[elsif cond]]` and `[[else]]`, closed by `[[end]]`. It works anywhere a loop works, including inside a loop and inside a template. A loop binding shadows a template parameter, which shadows a var. `cond` is a calc expression (`[[if i == 0]]`, `[[if t.lead.name == "Ann"]]`, `[[if "230" + 1 > 200]]`), so a bare name is that binding or var and not a color. A missing name, and a missing field on a map that does exist, are both falsy. A map or an array used alone, including an empty one, is truthy. Comparing or calculating with that map or array (`[[if t.members == 1]]`) is an error; compare a field or use the value alone. Reading a field of a scalar, such as `t.name.foo` when `name` is text, is an error on that line. Inside `|md` or any other block string, and inside a quoted string, `[[if]]`, `[[elsif]]`, `[[else]]`, `[[end]]`, and `[[for]]` stay as text. A template hole in that quoted string is still filled. An unclosed `[[if]]`, a stray `[[elsif]]` or `[[else]]`, an `[[elsif]]` after `[[else]]`, a second `[[else]]`, and a bad expression name the line in the `.d2t` file. An `[[if]]` counts toward the same depth, expansion, and byte caps as a template or a loop. The loop-only cap of 8 does not count `[[if]]`.

`[[me]]` is legal D2, so `d2 fmt` leaves it alone. `{{me}}` is not, because `{` opens a map.

## Calc

A `|calc ...|` block becomes a literal when the file compiles. It may be any field value: a shape field, `style.*`, a label, a tooltip, `near`, a grid field, an edge label, or a glob. It cannot be a key or an id, an import path, or text inside another block string such as `|md`. Those cases are errors. The order is fixed: template arguments (`[[1]]`, `[[name,1:value]]`) are filled first, including a parameter whose text is `${varname}`; then every var is resolved, in any order, including a var that reads another var and a var that is itself a calc; then the expression runs. Use `||calc ...||` when the expression itself contains `|`. The same block is evaluated on a shape field, a style, or a label, not only inside `vars`. Other block-string tags are left as written.

![darken, contrast, and lighten set the fills and the stroke. A missing name defaults the API width to 200.](https://raw.githubusercontent.com/danrabydev/d2t-editors/main/docs/images/calcs.png)

```d2
vars: {
  steps: 2
  gap: |calc ${steps} * 40 + 20|
  ink: "#17324d"
  fill: |calc darken(${ink}, 6)|
  pace: |calc 200ms + 1s|
  spin: |calc 2/s|
}
```

`${name}` is resolved only inside `calc`. Everywhere else, `${...}` is left for D2. The name comes from the nearest `vars` block up the container chain, then the root. A missing name is empty, not an error, so `${x} | 10` is a default. A cycle is an error (`Calc cycle: a → b → a`).

The arithmetic operators are `+ - * / %`, with the usual precedence, and parentheses group. Arithmetic is numeric: `"230" + 1` is `231`, `"230" * 2` is `460`, and `true + 1` is `2`. A value that is not a number, such as `"a" + 1`, is an error on that line. Comparisons (`== !=`) follow JavaScript for ordinary values, so `1 == "1"`, `0 == false`, and `"" == 0` are true. They also treat a CSS color name and a `#hex` string as the same color. `===` and `!==` do not coerce, so `1 === "1"` is false and `"red" === "#ff0000"` is false. `< > <= >=` compare two strings as text and anything else as numbers (`"a" < 1` is false, not an error). `!` is boolean not. `&`, `&&`, `|`, and `||` return an operand, and `c ? a : b` is conditional. `0`, `""`, a missing name, and `false` are falsy. `"0"` is truthy.

Colors can be hex, a CSS color name, `rgb()`, `rgba()`, `hsl()`, `lighten(c, pct)`, `darken(c, pct)`, or `contrast(bg, fg, large)`. Every color is written as a quoted `"#rrggbb"`, because a bare `#` would start a comment. `rgba` with alpha below 1 is an error; use `style.opacity`.

`round(x)`, `floor(x)`, and `ceil(x)` take a number and an optional step. `round(x, step)` snaps to the nearest multiple of `step` (and the same for `floor` and `ceil`). A half snaps away from zero, so `round(-1.5)` is `-2` and `round(1.5)` is `2`. `step` must be finite and greater than 0. Durations and rates are rejected. A nested call is an ordinary argument, as in `round(ceil(${w} / 3) * 3 + 10, 25)` or `lighten(darken(${ink}, 20), 20)`. Calls nest at most 32 deep.

`left`, `top`, `width`, `height`, and the grid fields must be integers. A calc that leaves a decimal there is an error and names `round()`. Nothing rounds those fields on its own.

Durations are `ms` and `s`, and the result keeps the left operand's unit (`1s + 200ms` is `1.2s`). `/s` is a rate (`2/s`), and a rate and a duration cannot be mixed.

An expression can be at most 1000 characters and 32 levels deep. Division by zero is an error. A whole number is written as an integer (`4 / 2` is `2`, not `2.0`). [examples/calc.d2t](examples/calc.d2t) compiles to a diagram D2 0.12.0 accepts, including `icon.style.animated` values `2/s` and `1200ms`.

## JSON vars

A `vars` value can be a JSON file. `team: @team.json` makes `team` the parsed value, and a top-level array is fine (`people: @people.json`, then `[[for p in people]]`). `vars: @data.json` copies the top-level object's keys into that block. A spread of an array or any other non-object is an error. `null` is an error and names the JSON path, such as `team.members[0]`. A key that is not a D2 name is quoted. Strings stay strings: quotes, newlines, `[[`, and `${` are escaped so they cannot become D2 or d2t syntax. `@team.json` is only replaced inside `vars`. D2 would otherwise look for `team.d2`. The path is resolved like a `.d2t` import, relative to the importing file, and cannot leave the workspace. A file over 1 MB, or a value nested more than 32 levels, is an error. The `.d2t` line and the JSON position are both named when the file is not valid JSON.

```d2t
vars: {
  team: @team.json
}
[[for m in team.members]]
[[m.name]]
[[end]]
```

```json
{
  "name": "Core",
  "members": [{ "name": "Ann" }, { "name": "Bo" }]
}
```

## Imports

D2 imports are copied into the generated file unchanged, and `d2` resolves them.

![app.d2t spreads shapes.d2t, calls its templates, and renders a hexagon API and a stacked Database.](https://raw.githubusercontent.com/danrabydev/d2t-editors/main/docs/images/imports.png)

```d2
...@colors.d2
box: @box.d2
...@colors
```

A `.d2t` file is a separate kind of import, and it is always a full spread. The `.d2t` suffix is required, and an extensionless `@x` stays a d2 import.

```d2
...@templates.d2t
...@../lib/templates.d2t
```

`...@templates.d2t` does two things. Templates in that file become available to `[[name]]` here. Every other statement in that file is inserted where the spread is written, the same way `...@file.d2` spreads a diagram.

Paths are relative to the file that writes the import. Imports can include imports. A cycle is an error (`Import cycle: app.d2t -> lib.d2t -> app.d2t`). A missing file is an error on that line. So is a file outside the project folder, even through a symbolic link.

Which folder counts as the project folder depends on where you run d2t. In VS Code every open workspace folder is a root, including on the web, so an import may name a file in another folder of a multi-root workspace. An absolute or UNC path is allowed only inside a folder listed in `d2t.sharedRoots`. That setting is read from user, machine, and policy settings, never from a workspace, and it is ignored when the workspace is untrusted. For the CLI, the root is the current directory when the input is inside it, otherwise the input's own folder, and `--import-root <dir>` sets it explicitly.

Template names cannot be renamed, and the rename command says so when the template comes from an imported file. `box: @file.d2t` is an error; use the spread form.

A template defined in the importing file hides an imported template of the same name. That is a warning, and the local template is the one that expands. When two imports define the same name, the earlier import wins and the later one warns.

A `.d2t` file that contains only templates, comments, and spreads of such files does not write a `.d2` and is not an error. `d2t watch` and the VS Code extension compile it only so they can notice edits, and they recompile every diagram that imports it, including through another template file.

## Styles

After compile, d2t can append explicit D2 for rules you wrote. The pass reads finished plain D2. It doesn't create classes or globs, and it isn't CSS: there is no specificity and no `!important`. The last matching rule wins.

![theme.d2css fills the hexagon and the cylinder and paints the queries edge.](https://raw.githubusercontent.com/danrabydev/d2t-editors/main/docs/images/styles-stylesheet.png)

![A $cylinder rule and a stylesheet block fill the shapes and color the queries edge.](https://raw.githubusercontent.com/danrabydev/d2t-editors/main/docs/images/styles-inline.png)

Rules can live in four places. A `.d2t` file may use a `stylesheet` block, a `$selector` block, a sibling `.d2css` (`index.d2t` and `index.d2` both use `index.d2css` in that file's own directory), or `stylesheet: @path/to/file.d2css`. A plain `.d2` file uses the sibling `.d2css` and `@` imports. Several `@` imports are allowed, and a line that starts with `#` comments one out.

```d2
stylesheet: {
  circle: {
    style.fill: "#ffcc00"
  }
  "#app > .muted": {
    style.stroke: red
  }
  "#api -> #db[0]": {
    style.stroke: "#2266aa"
  }
}
```

```d2css
circle {
  style.fill: ${brand}
}
#app.db {
  style.stroke-width: 2
}
```

Paths are relative to the file that writes them, and they stay inside the project folder. The same file twice in one scope is applied once, at the first position. A missing file is a warning. A `.d2css` file cannot import another file.

Rules apply in this order: imported `.d2t` files contribute their sibling `.d2css` first, then explicit `@` imports in source order, then this file's sibling, then rules written in the file. `--no-sibling-d2css` skips only the sibling. `stylesheet` lines, `$` blocks, and `@` imports are removed from the generated `.d2`.

### Selectors

A selector is a shape (`circle`, `sql_table`, and the same name with hyphens or underscores; it matches the `shape:` value), a `.class`, or a `#path`.

At the start of a selector, `#a.b` is that path from the root. After a combinator, `#b` matches the element whose own key is `b` (the key under the previous step, not a root shape named `b`). A space is a descendant and `>` is a child, so `.node > #b > .node` styles the inner `node` under a child named `b`.

An edge is `src -> dest`, `src <- dest`, `src <-> dest`, or `src -- dest`, with an optional `[n]` or `[*]`. The default is every edge.

A selector that is only classes (`.flow`, `.flow.hot`, compared without regard to case) also matches every connection whose classes include all of those names. That includes a connection inside a container and a connection with several classes. A combinator, a `#path`, a shape word, or `*` does not match connections. An arrow selector is unchanged: it still matches the connection between those shapes, not a connection that merely has the class.

`$circle { ... }` is the short form for a shape. `$#a.b { ... }` is the short form for the id selector `#a.b`, and the `#` has to sit against the `$`, with no space. `"$#a.b": { }` and a stylesheet entry `"#a.b": { }` are the same selector. In a `.d2css` file, `#` followed by a space or the end of the line is a comment, and `#id` is a selector. Quote a selector in a `stylesheet` block when it contains `#`, spaces, or an arrow.

### What a rule can write

Declarations are D2 property paths and D2 values (`style.fill: "#ffcc00"`). A value may use `${name}` or `|calc ...|`. Those are resolved while the sheet is applied, not left for D2. The name is a var from the importing diagram, or a dotted field of one (`${team.lead.name}`), with the same rules as a template hole: a missing field is an error, and a map or array has to be read through a field. A `.d2css` file may declare defaults in a top-level `vars` block. This is the one reverse cascade: a style property from a later sheet overrides an earlier sheet, but a var does the opposite. The diagram's var replaces the sheet's default, and a later sheet's default replaces an earlier sheet's. A name that neither the diagram nor a sheet defines is an error, and the message names the var and the sheet file and line. A rule cannot set `shape` or `class`, because those are what selectors match on.

An author value beats a rule. A rule beats a class value. An author glob beats a rule, so a field a glob sets is left alone.

On a connection, a class rule writes `style`, `label` (including `label.*`), `tooltip`, `link`, and `icon`. It skips shape fields: `width`, `height`, `grid-*`, `top`, `left`, `near`, `direction`, and `constraint`.

### Where the output goes

Each target is the full path, so containers are not nested (`app.api` stays one key; nesting `app` around `api` would create a shape). `style` is nested. Other fields, such as `label` or `tooltip`, sit on the target. Targets follow the first write. Properties follow write order, and a later win moves that property later. The shapes and the connection are already in the diagram. This is the block that is appended when the diagram has no boards:

```d2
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

A path that is not in the diagram is skipped, so declaration order stays as you wrote it. No writes means the generated text is unchanged.

### Layers, scenarios, and steps

Stylesheets follow D2 inheritance: they flow wherever D2 classes and vars flow. A layer starts with no shapes, then receives the parent board's rules plus its own, and those rules apply only to the layer's own shapes. A scenario inherits the parent board's shapes and rules, then adds its own. A step continues the previous step in source order. Sibling scenarios do not see each other. A rule written in a layer does not style the root.

![The circle rule paints the root and the night layer. Quiet fades API. Step 2 keeps the orange fill and adds a blue Log.](https://raw.githubusercontent.com/danrabydev/d2t-editors/main/docs/images/styles-boards.png)

Shapes declared before the first board are written at `# d2t:styles` just above that board. A shape declared after a board gets its own `# d2t:styles` block later, before the next board that should see it, or at the bottom when no later board should. With no boards, the one block is at the bottom. Inside a board, each block sits after that board's own shapes and before a nested board.

The root and each layer get every matching write. A scenario or step gets only the values that differ from the board it inherits. A value that a rule used to set, and that nothing else supplies, is cleared with `null`. A value that came from a D2 class is left for D2. A shape or connection deleted in that board is not written again. If two live connections share an index, that write is skipped and a warning is reported, because D2 would style both. Content you write after the first board is not visible to boards that appear before it, and d2t warns about that.

[examples/style/](examples/style/) has a sibling `.d2css` and [examples/style/boards.d2t](examples/style/boards.d2t), which imports a stylesheet and styles a layer. In VS Code, `.d2css` files also get syntax highlighting, a built-in formatter, and their own file icon.

![A .d2css file in the dark editor: selectors, properties, quoted colors, numbers, and comments.](https://raw.githubusercontent.com/danrabydev/d2t-editors/main/docs/images/editor-d2css.png)

![Explorer icons for .d2t and .d2css files, in the dark theme and the light theme.](https://raw.githubusercontent.com/danrabydev/d2t-editors/main/docs/images/editor-file-icons.png)

## Stable ids

The templates and styles above all rest on one convention. D2 identifies an object by its key path (`app.api.auth`). Rename the key, or move the shape under another container, and every connection to it breaks. d2t keeps a stable id and a parent id in a key D2 already accepts, one that contains a comma, then emits ordinary nested D2.

```d2
id,parent: Label
id,: Label
child -> other
```

| Piece | Meaning |
| --- | --- |
| First component | Stable id. Connections use this, not the path or the label. |
| Second component | Parent id. Empty means a root. |
| Nested key, no comma | Parent is the stable shape it is written inside. An explicit `id,:` is still a root. |
| Anything after a second comma | Ignored, with a warning. |
| Label | Display text. Change it freely; the id stays. |

D2 treats node ids as case-insensitive, including quoted ids: `MyApp-api` and `MyApp-Api` are the same node. d2t matches the same way for a bare id, a parent after the comma, and each segment of a dotted path, and it writes the casing from the declaration (`Apps.MyApp.MyApp-api`). `foo` and `Foo` in two different containers stay two shapes, and a bare `foo` is ambiguous. A `vars` name, a template name, a loop variable, and a parameter name stay case-sensitive.

`scenarios`, `steps`, and `layers` use the same ids. A scenario sees its parent board. A step sees the previous step, and the first step sees the parent. A layer sees only what it declares. That applies to a block (`scenarios: { down: { ... } }`) and to a dotted board (`scenarios.down:`, `scenarios.down.steps.1:`), including a board nested inside another board. The same words inside a shape are shapes, not boards. A quoted name and a glob such as `scenarios.*` are not boards.

Here is a small diagram:

```d2
app,: Application
api,app: API
auth,api: Authentication
users,api: Users
db,app: Database

auth -> users
users -> db
```

It becomes:

```d2
app: Application
app.api: API
app.api.auth: Authentication
app.api.users: Users
app.db: Database
app.api.auth -> app.api.users
app.api.users -> app.db
```

The same kind of key, rendered. Authentication stays inside API, and the reads connection still reaches Database:

![Comma keys nest Authentication under API, and the reads connection still reaches Database.](https://raw.githubusercontent.com/danrabydev/d2t-editors/main/docs/images/stable-ids.png)

Move `db` under `api` by editing one parent (`db,api`). The connections don't change.

![Database sits beside API when its parent is app, and inside API when its parent is api. Both connections say api to db.](https://raw.githubusercontent.com/danrabydev/d2t-editors/main/docs/images/relocate.png)

Children may be declared before their parents. Each declaration is written where it appeared, with the path filled in. They are not folded into a single nested block, because declaration order changes globs and layout.

Quote the whole key when an id needs spaces or punctuation. The comma still separates the id and the parent inside the quotes. A root id with a space has an empty parent. A child names that parent after the comma, and the parent is declared first. A quote that ends before the comma (`"my app",api`) is not valid D2.

<!-- example: quoted-root contains="my api": API -->
```d2t
"my api,": API
```

<!-- example: quoted-child contains="my app"."my api" -->
```d2t
"my app,": Application
"my api,my app": API
```

Files that never use a comma key are copied through unchanged.

### Diagnostics

What the compiler does with the awkward cases:

![The editor underlines a missing parent, a parent mismatch, and an extra key component, and lists them as problems.](https://raw.githubusercontent.com/danrabydev/d2t-editors/main/docs/images/editor-diagnostics.png)

| Condition | Result |
| --- | --- |
| Same id declared again | Merged when it is the same shape: a second block in that container, or a root key whose id already exists. A later label replaces the earlier one. A different explicit parent is an error. |
| Same leaf in another container | A new shape. The first leaf keeps the short id. A later one is addressed by its path (`inner.red`, or `red.red` when the child repeats its parent). A path that is already an id is an error. |
| Missing parent | Error. |
| Parent cycle | Error. |
| Connection endpoint that is not an id yet | Created where the connection is written. |
| Root connection matching several shapes | Uses the first shape and warns. |
| Extra comma components | Warning. |
| `vars` and `classes` | Copied through and not scanned. |
| `scenarios` | Each scenario inherits the parent board's ids, including ids written after the scenario. A shape declared in one scenario is not added to a sibling scenario or to the parent. |
| `steps` | The first step inherits the parent board. Each later step inherits the previous step, in the order the steps are written. Two blocks with the same step name are one step. |
| `layers` | A layer starts with no ids. Ids declared in that layer resolve there, and they are not added to the parent board. |

`near: <stable id>` inside an object is rewritten to a path. dagre and elk will not *render* a `near` that points at another object, though the text is still emitted.

The CLI does not write the `.d2` when there are errors, so a bad save can't clobber the last good diagram. `--force` writes the best-effort output anyway.

## Command line

The CLI compiles files, and it can also watch a folder and recompile when something changes. Run these from the repository root, where `bin/d2t.mjs` lives:

```bash
node bin/d2t.mjs compile diagram.d2t
node bin/d2t.mjs compile ./diagrams --map
node bin/d2t.mjs watch ./diagrams
node bin/d2t.mjs watch ./diagrams --render --layout elk
```

| Command | Effect |
| --- | --- |
| `compile` | Write each `.d2t` to a sibling `.d2` (or `--out`, or `-o`). |
| `watch` | Poll for `.d2t` changes and recompile. Also recompiles when an imported `.d2t`, a sibling `.d2css`, or a `stylesheet: @file.d2css` changes. Default interval 250ms. |
| `--render` | Run `d2` on the generated file to produce an SVG. |
| `--map` | Write `<name>.d2t.map.json` in the output file's directory (ids, paths, source lines). An in-place compile still puts it beside the `.d2t`. |
| `--stdout` | Print one file's D2 to stdout. |
| `--no-banner` | Omit the generated-file comment. |
| `--no-sibling-d2css` | Skip the same-name `.d2css` beside the diagram (`index.d2` and `index.d2t` both use `index.d2css`). |
| `--strict` | Exit non-zero when the compile reports a warning. Errors already do. Without this flag, warnings are printed and the exit stays 0. |
| `--force` | Write the `.d2` even when the compile has errors. The exit is still non-zero. |

Diagnostics carry a stable code (`D2T001` and on). The table is [docs/DIAGNOSTICS.md](docs/DIAGNOSTICS.md).

`d2` must be on `PATH` for `--render`, or set `D2_BIN` to an absolute path of an executable named `d2`. `--layout` accepts `dagre`, `elk`, or `tala`. See [SECURITY.md](SECURITY.md).

A piped compile reads stdin and writes stdout:

```bash
node bin/d2t.mjs compile < diagram.d2t > diagram.d2
```

From the repository root, with Node 22.18 or newer and no install step:

```bash
node bin/d2t.mjs watch .
```

## VS Code extension

The extension lives in `editors/vscode`. The [extension README](editors/vscode/README.md) is the full guide, and it is also the Marketplace page. The short version follows.

Install **d2t** from the Extensions view on the [Visual Studio Marketplace](https://marketplace.visualstudio.com/items?itemName=danrabydev.d2t). You can also download the VSIX from [Releases](https://github.com/danrabydev/d2t-editors/releases) and use **Extensions: Install from VSIX…**.

### Preview

**d2t: Open Preview to the Side** (or the button in the editor title) compiles the open `.d2t` in memory and renders it. Nothing is written. It renders with the installed `d2`, or with the bundled SVG renderer when that program is missing or fails to start. It refreshes as you type, when an imported `.d2t` or `.d2` changes, or when a sibling or imported `.d2css` changes. Saving that `.d2css` also recompiles the diagram.

![The VS Code preview shows Fit, zoom, Refresh, and Save SVG beside the source and the rendered diagram.](https://raw.githubusercontent.com/danrabydev/d2t-editors/main/docs/images/editor-preview.png)

The preview has zoom (toolbar, Ctrl/Cmd with the wheel or `+` `-` `0`, Fit, 100%), pan (drag, scrollbars, arrow keys), a Refresh button and command (**d2t: Refresh Preview**), and **Save SVG**. A board list sits beside the diagram. Click a board, or a board link in the picture, to render that board. **Back** returns to the previous board. Clicking the picture itself, away from a board link, toggles Fit and 100%. Zoom and pan stay put across refreshes. It honors `vars: { d2-config: { ... } }` (theme, dark theme, layout engine, pad, sketch, center) from the file or its imports, and picks the light or dark theme to match VS Code. An installed D2 0.12.0 `d2` includes TALA, and so does the bundled preview, so `layout-engine: tala` is rendered with TALA. The preview needs a trusted workspace.

### Compile and `d2`

By default the extension writes no `.d2`. Set `d2t.compileOn` to `save` or `change` to write the sibling `.d2` automatically, or run **d2t: Compile File**.

`d2` is optional for compile and for the SVG preview. Without it, compile still works, the preview uses the bundled renderer, and validate and `.d2t` format are skipped (a one-time message links to the install page, and **d2t: Check d2 Installation** shows what was found). `.d2css` format never runs `d2` and stays available, including in Restricted Mode. PNG and PDF export need the `d2` binary. In Restricted Mode the extension compiles but never runs `d2` and does not load the bundled renderer.

Settings: `d2t.compileOn` (`off`, `save`, `change`; default `off`), `d2t.watch`, `d2t.banner`, `d2t.validate`, `d2t.format.enable`, `d2t.d2Path`, `d2t.snippetsForD2Files`, `d2t.enableForD2Files`, `d2t.codeLens.enabled` (default on), `d2t.codeLens.level` (`all`, `minimal`, `off`; default `all`), `d2t.codeLens.edit`, `d2t.codeLens.missing`. The extension README describes each one.

### Rename

The extension highlights `.d2t`, and rename (`F2`) follows parsed tokens. Parent ids are part of the symbol: renaming `api` updates `api,app`, `auth,api`, `api -> users`, and `near: api`. It does not touch `api2` or the word `api` inside a label.

![Renaming api to gateway updates the declaration, the parent, near, and the connection. The labels stay API and Authentication.](https://raw.githubusercontent.com/danrabydev/d2t-editors/main/docs/images/editor-rename.png)

The extension doesn't claim the `d2` language. Install a D2 extension such as `d2lang.d2lang` for `.d2` files, and set `d2t.enableForD2Files` to also get d2t's rename, completion, and format there.

### Snippets

The extension ships snippets for colors (`colorvar-blue`, `palettevar-blue`, `color-darkblue`, `all-color-vars`, `color-legend`), every icon at icons.d2lang.com (`icon-...`, `iconclass-...`, `all-icon-classes`, `all-icon-classes-aws`, `icon-legend`), classes (`classes`, `class`, `nodeclass`), and templates (`templates`, `template`, `[[`, `param`, `edgeparam`, `import`, `linkclass`, `pattern-service`, `pattern-link`).

![Typing [[ offers the service and store templates. Typing pattern offers the pattern-service and pattern-link snippets.](https://raw.githubusercontent.com/danrabydev/d2t-editors/main/docs/images/editor-snippets.png)

The template snippets are `.d2t` only. The rest are also offered in `.d2` (setting `d2t.snippetsForD2Files`, default on). The color scheme and the full list are in [editors/vscode/README.md](editors/vscode/README.md#snippets).

`node --experimental-strip-types editors/vscode/scripts/gen-snippets.ts` regenerates the color and icon snippets from `editors/vscode/scripts/icons-index.json`. `--fetch` refreshes that index from the network.

### Building and filing issues

The extension homepage, shipped inside the VSIX, has the convention and the examples. The header mark is `icon` in the extension manifest. Build and packaging are in [CONTRIBUTING.md](CONTRIBUTING.md). From the repo root:

```bash
node editors/vscode/pack.mjs
```

File bugs and feature requests in [Issues](https://github.com/danrabydev/d2t-editors/issues). Use the bug or feature template, and add the `vscode`, `obsidian`, or `jetbrains` label for the editor it concerns.

## Examples

[examples/](examples/) has the nested paper sample, a flat declaration list, a relocation, styles, templates, nested templates, `[[name, arg, ...]]` arguments, a template used as a class, [examples/import.d2t](examples/import.d2t) spreading [examples/templates.d2t](examples/templates.d2t), [examples/calc.d2t](examples/calc.d2t) computing colors, width, and connection timing, and [examples/style/](examples/style/) for the stylesheet pass. From the repository root:

```bash
node bin/d2t.mjs compile examples --no-banner
```

## Tests

```bash
npm test
```

The compiler tests shell out to `d2 validate` and `d2 --layout elk` when `D2_BIN`, `.tools/d2` or a `d2` on `PATH` is present. Extension tests are described in [CONTRIBUTING.md](CONTRIBUTING.md).

## License

d2t is proprietary software, copyright Dan Raby, all rights reserved (see [LICENSE](LICENSE)). You may install and use the published extension and CLI free of charge, as is and with no warranty, and the license claims nothing in the diagrams you make with them. You may not copy, modify, redistribute or make derivative works of d2t itself.

There is one exception: the owner of the open-source D2 project (the "D2 Licensor" in the license; the organization, not its individual maintainers). The license lets it incorporate d2t's code and documentation into D2 and distribute them under D2's license (MPL-2.0 for the d2 program). Nobody else gets that right.

Third-party material that d2t uses or refers to, such as D2 itself and the D2 icons, is not covered by d2t's license. [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md) lists it with its owners and licenses. D2 is a trademark of Terrastruct, Inc., and d2t is not made or endorsed by the D2 project.
