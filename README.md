# realapi

![realapi: The API you installed, not the one the AI remembers](docs/cover.svg)

**Your AI assistant remembers a library as it was in its training data. Your project has another version.**

[Русская версия](README.ru.md)

Should it be `z.string().email()` or `z.email()`? That depends on what is in `node_modules`:

```console
$ realapi show zod ZodString.email
zod 4.6.7 (npm), read from its own types
folder: node_modules/zod

DEPRECATED
email(params?: string | core.$ZodCheckEmailParams): this
    v4/classic/schemas.d.cts:114

@deprecated Use `z.email()` instead.
```

And in a project that still has zod 3, with code an assistant could have written:

```console
$ realapi check app.ts
app.ts:1:17  axios does not export "isAxiosErorr" (installed: axios 1.21.1). Similar: isAxiosError, AxiosError, Axios
app.ts:4:33  "z" from zod has no "email" (installed: zod 3.25.76)
app.ts:5:33  "axios" from axios has no "fetch" (installed: axios 1.21.1). Similar: axios.patch
3 problems in 1 file; 6 names looked up.
```

realapi reads the installed files of npm and Python packages: type declarations, stubs, or the source when there are no types. It never imports or runs a package, needs no network and has no dependencies.

## Use it from your assistant (MCP)

```bash
claude mcp add realapi -- npx -y github:cacawaca/realapi mcp
```

Other clients: command `npx`, arguments `-y github:cacawaca/realapi mcp`, started in the project folder (or add `--dir <folder>`). Three tools, about 460 tokens of context in total (estimate: bytes / 4):

| Tool | What the assistant gets |
| :- | :- |
| `show_api` | exact signature, overloads, docs, deprecation, members, file and line; or NOT FOUND with similar names |
| `find_api` | exports and class members that match some words, or all exports |
| `check_imports` | names in a file, or in code not saved yet, that the installed packages do not have |

## Use it from the command line

```bash
npx github:cacawaca/realapi list zod                      # all exports
npx github:cacawaca/realapi show axios default.get        # also Class.member and namespace.name
npx github:cacawaca/realapi search discord.js "slash command name"
npx github:cacawaca/realapi check src                     # exit code 1 when something is invented
npx github:cacawaca/realapi show py:requests Session.get  # Python; py: is needed only if npm has the name too
```

| Option | Effect |
| :- | :- |
| `--dir <folder>` | look for packages from this folder |
| `--lang js`, `--lang py` | only npm or only Python |
| `--python <exe>` | use this Python and its packages (default: `.venv`, `venv`, `VIRTUAL_ENV`, then the Python on PATH) |
| `--all` | `list`: signatures for everything |
| `--verbose` | `check`: also what could not be decided |
| `--json` | machine-readable output |

Exit codes: 0 ok, 1 not found or problems found, 2 bad usage. A comment `realapi: ignore` skips a line in `check`. From JavaScript: `import { list, show, search, checkSource } from 'realapi'`.

Needs Node.js 20 or newer, and Python 3.9 or newer for Python packages.

## It says when it does not know

A wrong signature is worse than none. Signatures are copied from the file, not rebuilt. When something cannot be followed (a package that is not installed, `Pick<...>`, exports computed at run time, a compiled Python module), the answer is UNKNOWN with the reason and the file, not NOT FOUND. `check` and `show` use the same lookup, and every name `check` counts is found, reported or listed by `--verbose` as uncertain.

## Limits

- `check` looks at imports and at `name.member` directly on an import. It does not infer types, so `z.string().emial()` or a wrong argument passes. **If your project uses TypeScript, `tsc --noEmit` finds more; for Python, pyright or mypy do.** `check` is for plain JavaScript, untyped Python, snippets and quick answers.
- If the name of an import is declared again anywhere in the file, its members are not checked.
- Type operators (`Pick`, `Omit`, mapped and conditional types) are shown as written, not evaluated.
- Python code behind `if sys.platform` or `if sys.version_info` is judged for this computer and the project's Python. A name behind any other condition, such as `if hasattr(os, "fork")`, is UNKNOWN, but its signature is shown.
- A package is not checked when the project has Python code of the same name; `--verbose` lists such names.
- JavaScript without types gives parameter names only. Python attributes created with `setattr` are not seen.
- Not supported: Yarn Plug'n'Play, code inside `.vue` and `.svelte` files, zipped Python packages.

## How it is tested

Development runs compared realapi with the TypeScript compiler on 541 entry points of installed packages (zod, hono, discord.js, lodash, React, Azure and OpenTelemetry SDKs and others). Of 26,251 exported names it listed 26,013; the other 238 were all in lists that realapi itself marked as incomplete. It listed none that the compiler does not know. Of 8,639 classes and interfaces, 8,161 had exactly the same members, 460 were marked as incomplete, and 18 differed without a warning, mostly because their keys are enum values.

`check` was also run on published code, which should be free of invented names. In about 5,500 JavaScript files (22,500 names) it reports nothing and calls 159 names uncertain. In 12 Python packages (43,000 names) it calls 3,416 uncertain, mostly from compiled modules, and reports 10, and each name is really absent; for example, reportlab still has a `from string import letters`, which Python 3 removed.

Python signatures are compared with `inspect` for the standard library only, because checking other packages that way would mean running them.

```bash
npm test
```

## Related

Full type checking: `tsc`, pyright. Moving around your own code: a language-server MCP such as [Serena](https://github.com/oraios/serena). Guides and examples rather than signatures: documentation servers such as [Context7](https://github.com/upstash/context7). Packages that are not installed yet: [pkg-api-mcp](https://github.com/Anicodeth/pkg-api-mcp) reads types from a CDN. Python calls checked by importing the package: [ghostcall](https://github.com/linosorice/ghostcall). .NET: HandMirror.

<!-- family -->
## More tools

Small, no dependencies, one job each.

| | |
| :- | :- |
| **Saving tokens** | [bigreads](https://github.com/cacawaca/bigreads) · [cachebreak](https://github.com/cacawaca/cachebreak) · [codeskim](https://github.com/cacawaca/codeskim) · [ctxbill](https://github.com/cacawaca/ctxbill) · [jsonslim](https://github.com/cacawaca/jsonslim) · [schemabrief](https://github.com/cacawaca/schemabrief) · [abbench](https://github.com/cacawaca/abbench) |
| **Design** | [a11ypeek](https://github.com/cacawaca/a11ypeek) · [contrastfix](https://github.com/cacawaca/contrastfix) · [darkgap](https://github.com/cacawaca/darkgap) · [design-direction](https://github.com/cacawaca/design-direction) · [huekit](https://github.com/cacawaca/huekit) · [offgrid](https://github.com/cacawaca/offgrid) · [sloplook](https://github.com/cacawaca/sloplook) · [spriteproof](https://github.com/cacawaca/spriteproof) |
| **Safety** | [hiddenink](https://github.com/cacawaca/hiddenink) · [redactpipe](https://github.com/cacawaca/redactpipe) · [skillguard](https://github.com/cacawaca/skillguard) · [staylane](https://github.com/cacawaca/staylane) |
| **Code and agents** | [shiftbook](https://github.com/cacawaca/shiftbook) · [agentsync](https://github.com/cacawaca/agentsync) · [diffdesk](https://github.com/cacawaca/diffdesk) · [envgap](https://github.com/cacawaca/envgap) · [ghostimport](https://github.com/cacawaca/ghostimport) · [handoff](https://github.com/cacawaca/handoff) · [lazyscan](https://github.com/cacawaca/lazyscan) · [truexit](https://github.com/cacawaca/truexit) · [winwise](https://github.com/cacawaca/winwise) |
| **Building AI apps** | [anytoken](https://github.com/cacawaca/anytoken) · [fakellm](https://github.com/cacawaca/fakellm) · [jsonmend](https://github.com/cacawaca/jsonmend) · [mcpcheck](https://github.com/cacawaca/mcpcheck) · [mdchunk](https://github.com/cacawaca/mdchunk) · [minieval](https://github.com/cacawaca/minieval) · [sturdyfetch](https://github.com/cacawaca/sturdyfetch) |
| **Text and data** | [csvpeek](https://github.com/cacawaca/csvpeek) · [deslop](https://github.com/cacawaca/deslop) · [i18ngap](https://github.com/cacawaca/i18ngap) · [keepaccents](https://github.com/cacawaca/keepaccents) · [readmeproof](https://github.com/cacawaca/readmeproof) · [texttraps](https://github.com/cacawaca/texttraps) · [srtcheck](https://github.com/cacawaca/srtcheck) |
<!-- /family -->

## License

MIT
