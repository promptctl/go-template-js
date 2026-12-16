# @promptctl/go-template-js

Go template syntax + Sprig subset, generic over output type, in TypeScript.

[![npm](https://img.shields.io/npm/v/@promptctl/go-template-js.svg)](https://www.npmjs.com/package/@promptctl/go-template-js)
[![CI](https://github.com/promptctl/go-template-js/actions/workflows/ci.yml/badge.svg?branch=master)](https://github.com/promptctl/go-template-js/actions/workflows/ci.yml)
[![Node](https://img.shields.io/node/v/@promptctl/go-template-js.svg)](https://nodejs.org)
[![License: MIT](https://img.shields.io/npm/l/@promptctl/go-template-js.svg)](./LICENSE)

## Highlights

- **Same syntax as Go's `text/template`.** Templates that parse there parse here.
- **Generic over the output type `T`.** Render to strings, structured fragments, or anything else; the engine emits `T[]`.
- **No silent flattening.** Typed values never become strings without an explicit conversion — slots that should accept text declare so, and mismatches throw `TypeMismatchError`.
- **Pure ESM, side-effect-free, single runtime dep.** Tree-shakes cleanly; only [`@noble/hashes`](https://github.com/paulmillr/noble-hashes) at runtime (for `sprigHash()`).

## Table of contents

- [Highlights](#highlights)
- [Install](#install)
- [Quick start](#quick-start)
- [Custom output types](#custom-output-types)
- [`ArgType` reference](#argtype-reference)
- [Syntax and built-ins](#syntax-and-built-ins)
- [Sprig subset](#sprig-subset)
- [Composing funcs from multiple sources](#composing-funcs-from-multiple-sources)
- [Rendering a define as a value: `include`](#rendering-a-define-as-a-value-include)
- [Divergences from Go](#divergences-from-go)
- [Errors](#errors)
- [Versioning policy](#versioning-policy)
- [Development](#development)
- [License](#license)

## Install

```bash
pnpm add @promptctl/go-template-js
# or: npm install @promptctl/go-template-js
# or: yarn add @promptctl/go-template-js
```

Requires Node **≥ 20.19.0** (per `engines.node`). The package is ESM-only.

### If the `@promptctl` scope is unreachable

Some internal npm proxies don't serve the `@promptctl` scope, and an ordinary install can't resolve the package. Every GitHub release from v0.9.0 on carries the packed tarball as an asset, byte-identical to the one npm serves for that version — depend on it directly:

```json
{
  "dependencies": {
    "@promptctl/go-template-js": "https://github.com/promptctl/go-template-js/releases/download/vX.Y.Z/promptctl-go-template-js-X.Y.Z.tgz"
  }
}
```

Substitute a released version for `X.Y.Z` in both places; the [releases page](https://github.com/promptctl/go-template-js/releases) lists them, each with its asset. `@promptctl/rich-js` needs the same treatment if you depend on it — it sits in the same scope, so it won't resolve either: point it at its own release asset, and redirect the transitive `@promptctl/go-template-js` it pulls in to the URL above. The redirect field is `pnpm.overrides` for pnpm, `overrides` for npm, `resolutions` for yarn; pnpm ignores a top-level `overrides` without warning. Don't substitute `github:promptctl/go-template-js#semver:^X.Y.Z` — a git dependency installs the source tree, which carries no `dist/`, so the install exits 0 and the package fails later at import.

## Quick start

```ts
import { createEngine } from "@promptctl/go-template-js";

const engine = createEngine<string>({ fromString: (s) => s });
const tpl = engine.parse("Hello, {{ .name }}!");
console.log(tpl.evaluate({ name: "world" }).join("")); // "Hello, world!"
```

`fromString` is the engine's bridge from text literals to its output type `T`. With `T = string` it's the identity function — that recovers Go template's default behaviour.

`engine.compile(src)` is the parse-and-evaluate sugar:

```ts
const greet = engine.compile("hi {{ .name }}");
greet({ name: "ada" }).join(""); // "hi ada"
```

## Custom output types

The engine is parameterised over its output fragment type `T`. Consumers pick a fragment shape (e.g. styled text, AST nodes, layout primitives) and the engine emits a `T[]` that integrates into their downstream pipeline:

```ts
import { createEngine, type TemplateFunc } from "@promptctl/go-template-js";

interface Frag { color: string; text: string }

const engine = createEngine<Frag>({
  fromString: (s) => ({ color: "default", text: s }),
  isT: (v): v is Frag => typeof v === "object" && v !== null && "color" in v,
  funcs: {
    red: {
      fn: (s: unknown) => ({ color: "red", text: String(s) }),
      argTypes: ["string"],
      arity: { kind: "exact" },
      returnType: "T",
    },
  },
});

const tpl = engine.parse('{{ .label }}: {{ red .value }}');
tpl.evaluate({ label: "warn", value: "ALERT" });
// → [
//   { color: "default", text: "warn" },
//   { color: "default", text: ": " },
//   { color: "red", text: "ALERT" },
// ]
```

`isT` tells the engine which values are fragments: an action that yields a T emits it as itself, and an action that yields anything else emits it as Go's `%v` prints it (`map[k:v]`, `[a b]`). It defaults to "is a string", so an engine whose `T` is not a string must declare it, and the `EngineConfig` type requires it.

Functions declare `argTypes` and `arity`, both required. The engine uses `argTypes` to enforce one architectural commitment: **a non-string `T` value will never silently flatten into a `string` parameter**. If you try to pipe a styled fragment into a function declared with `argTypes: ["string"]`, you get a `TypeMismatchError` naming the function, the argument index, and a suggestion to call your `unstyled` (or equivalent) flatten helper.

### Lifting and stringification: the boundary bridges

`fromString` and `toString` are the engine's two boundary bridges between text and `T`. Each one has an `ArgType` that uses it:

| Direction | Bridge | ArgType | Where it runs |
| --- | --- | --- | --- |
| `string` → `T` | `fromString` (required) | `"liftable"` | a string at a `"liftable"` slot is replaced with `fromString(s)` before the body sees it |
| `T` → `string` | `toString` (optional) | `"stringifiable"` | a T at a `"stringifiable"` slot, at any depth, is flattened via `toString` (e.g. `print`, `printf "%s"`); any other value prints as Go's `%v` |

```ts
const engine = createEngine<Frag>({
  fromString: (s) => ({ color: "default", text: s }),
  isT: (v): v is Frag => typeof v === "object" && v !== null && "color" in v,
  toString: (frag) => frag.text,
});
```

`fromString` is mandatory in `EngineConfig`: every engine knows how to lift, so `"liftable"` is always servable. `toString` is optional: without it, typed-`T` values reaching a `"stringifiable"` slot throw `TypeMismatchError` directing you to configure it. The default `toString` passes strings through unchanged and flattens numeric/boolean/nil primitives, so `T = string` engines work out of the box.

Use `"liftable"` for any consumer-defined function whose slot should accept either a `T` value or a string literal. The body, by contract, only ever receives `T` — the gate owns the lift, so the body has no string-vs-`T` discrimination to do.

### Per-evaluation context

Pass a second argument when evaluating a template to supply host data such as a frame time. Functions with `contextual: true` receive it before their template arguments. The host chooses the context type, so check it where the function receives it.

```ts
const engine = createEngine<string>({
  fromString: s => s,
  funcs: {
    at: {
      contextual: true,
      fn: (time: unknown, label: string) => {
        if (typeof time !== "number") throw new TypeError("at requires a frame time")
        return `${label} at ${time}s`
      },
      argTypes: ["string"],
      arity: { kind: "exact" },
    },
  },
})
const draw = engine.compile("{{ .name | at }}")
draw({ name: "start" }, 0) // ["start at 0s"]
draw({ name: "end" }, 3)   // ["end at 3s"]
```

The same optional argument follows scope in `template.evaluate`, `template.evaluateDefine`, and `engine.evaluate`. Omitting it supplies `undefined`. Named templates and includes inherit the calling evaluation’s context. A nested call from JavaScript starts its own evaluation. The context stays outside dot and root, and only template arguments participate in arity and type checks.

### Provenance: `marked`, `emitted` and `decided`

Some funcs return values that change on their own, such as an animation's `tween` or a clock. The host then needs to know which output depends on them. A number or a string cannot carry that fact, so the engine carries it beside the value. A func marks its call by returning `marked(value, ...tokens)`. The template sees `value` exactly as if it had been returned directly, and the arity is unchanged. Two optional `EngineConfig` hooks then report each token wherever the output depends on it:

```ts
import { createEngine, marked } from "@promptctl/go-template-js";

const engine = createEngine<Frag>({
  fromString: (s) => ({ color: "default", text: s }),
  isT: (v): v is Frag => typeof v === "object" && v !== null && "color" in v,
  funcs: {
    pulse: {
      fn: () => marked(frame.t < 0.5 ? "red" : "blue", { changesAt: 0.5 }),
      argTypes: [],
      arity: { kind: "exact" },
    },
  },
  // Every emitted T, with the marks it depends on; the return is what is output.
  emitted: (frag, marks) => (marks.size === 0 ? frag : { ...frag, holds: [...marks] }),
  // Every if/with/range pipe, with the marks it read, whichever arm runs.
  decided: (marks) => marks.forEach((m) => host.redrawAt(m)),
});
```

A mark follows the value into every scope it is bound into: a variable, the dot that `with` and `range` push, the dot a `template` or `block` invocation pushes, and the dot `include` hands its body. Every mark the body reads reaches the result of the `include` call. It then reaches every action that reads any of these. `eq`, `printf`, `default`, sprig maths and every other func pass it through simply by being called on the value. A func that stores anything it was handed, whether in place in an argument (sprig `set` and `unset`) or in a closure or module variable that a later call returns, says so with `writes: true` on its registration. So does a func that runs code it was handed, since that code may store. Where such a write lands is beyond what the engine can follow: an object read later, a fragment already emitted, or your data for the next evaluation. So each call of such a func reports the marks of all its inputs (target and key included, since a marked value can choose where the write goes) through `decided` as it runs. The builtin `call` declares it too, because the function it runs comes from your data and has no registration to say whether it writes. An `if`/`with`/`range` pipe's marks also go to `decided`, including when the arm taken is empty. They also reach every emission inside the arm, and every variable an arm could assign with `=`, whichever arm runs, because that variable's value afterwards depends on the decision. Every report to `decided` also carries the marks of the arms it sits in. The rule is that a mark may be reported early but never late. Tracking is per action, so an emission can carry a mark it did not strictly need. A mark bound somewhere nobody reads, as in `{{ $t := pulse }}still`, is reported nowhere.

The engine sees only what flows through arguments and returns, so a store the func does not declare is reported late. Code in your data that runs on a read must not write state the output later reads: getters, Proxy traps, `toJSON` and `toString`. As in Go, a read is a read. Among the builtins, only `call` runs data code as a call; a registered func that does so declares `writes`, as above. An action or control pipe that throws, whether in its pipe, in `fromString`, or in `emitted`, reports what it had read through `decided` before the error propagates, because the error may clear when a mark changes. A call with the wrong number of arguments is refused before any of them is evaluated, as Go refuses it. That refusal, a call of an unknown func, and a value piped into something that is not a func are static errors that no mark can clear, so the marks of the arguments and piped value they refused reach neither hook. `marked(...)` must be the func's return value itself. One nested inside a returned object or list is not read where it is returned: there it is opaque, an object with no fields that prints and compares the same at every frame, so the output never varies with it. A func that later returns it on its own, as `index` or `get` does, reads it with its marks, so its value never reaches the output without them. A template operand that is one (`(box).c`) raises an error naming the likely mistake. To build on a marking func from JS, `unmarked(result)` gives back `{ value, marks }` to compute with. Re-mark what you derive from it with `marked(f(value), ...marks)`; a result that drops them reports late. A func whose failure depends on a value that changes throws `marked(error, ...tokens)`, and the throw reports those tokens through `decided`. With neither hook configured, output is unchanged, and so are `referencedCalls()` and the other static facts.

#### Marks that cannot change the text: argument roles and `styleOnly`

A host that lays out text can treat a change of colour more cheaply than a change of text: a colour change repaints cells where they are, while a text change can move every row after it. `marks` alone cannot say which kind a mark is, since `{{ fg (pulse) "x" }}` and `{{ eq (pulse) "red" }}` both depend on `pulse`. So an `argTypes` slot may also declare how its argument reaches the result's text, and `emitted` receives a third parameter:

```ts
const fg = {
  fn: (color: string, child: Frag): Frag => ({ ...child, color }),
  // The color never changes the text; the child's text is the result's text.
  argTypes: [
    { type: "string", role: "style" },
    { type: "T", role: "content" },
  ],
  arity: { kind: "exact" },
} satisfies TemplateFunc;

createEngine<Frag>({
  // ...
  funcs: { pulse, fg },
  emitted: (frag, marks, styleOnly) => {
    // styleOnly ⊆ marks: these changed only how frag looks, never its text.
    for (const m of marks) (styleOnly.has(m) ? host.repaintAt : host.relayoutAt)(m);
    return frag;
  },
});
```

A bare `ArgType` slot is one the result's text may be computed from. A slot with `role: "style"` is one the result's text never depends on: a colour, an attribute, a link's URL. A slot with `role: "content"` is one whose styling cannot affect the result text, even when the function transforms the argument’s text. An argument takes its slot's role exactly as it takes its slot's type, so a `"variadic"` func's repeating slot and an `"alternating"` func's cycle declare a role once for every argument they cover. `include` declares no roles, and `createEngine` refuses one there or an unknown role.

For a partial string style slot, declare `{ type: "string", role: "style", accepts }`.
Supply a pure, total predicate that returns true only for strings the sink always accepts.
A producer can return `markedStrings(current, alternatives, ...marks)` when the alternatives
cover all its values and the producer always succeeds as those marks change. A producer
that can throw as they change uses ordinary `marked`. Whole bindings and template dot preserve this
domain. The builtin `printf` also preserves it for one string substituted into a literal
format containing exactly one percent sign and a plain `%s`. Other computations discard
the proof. If the domain is unknown or any alternative might fail, the evaluation reports
the argument marks to `decided` immediately, including when the current call succeeds.
The sink still validates its actual input normally.

A mark lands in `styleOnly` only if every path it took to the emitted value keeps the text: it entered through a `"style"` argument, and from there the value went on whole, through `"content"` arguments, a variable or dot read whole, a parenthesized pipe, or the dot a `template` or `block` pushes. So `{{ fg (pulse) "x" }}`, `{{ bold (fg (pulse) "x") }}`, `{{ "x" | fg (pulse) }}` and `{{ $s := fg (pulse) "x" }}{{ $s }}` report `pulse` in `styleOnly`. Any other path may change the text, and reports the mark outside it: an argument of any func in a slot with no role (`eq`, `printf`, `len`, `default`), a field of the value (`(fg (pulse) "x").color` prints the colour), an `if`/`with`/`range` decision and everything inside its arms, and a variable bound from the mark itself (`{{ $c := pulse }}{{ $c }}`). A mark that reaches the value both ways is a text mark. `marks` is the same set whatever is declared, and `decided` always receives every mark, so a hook that ignores `styleOnly` misses nothing; with no roles declared, `styleOnly` is always empty. As with `writes`, the declaration is the func's promise: a `"style"` argument the result's text does depend on reports a text change as a style change.

### Arity

Every registration declares an `arity`, which says how many arguments the func takes and how `argTypes` covers them:

| `arity` | Meaning |
| --- | --- |
| `{ kind: "exact" }` | Exactly `argTypes.length` arguments; each slot is declared once. |
| `{ kind: "variadic" }` | At least `argTypes.length - 1` arguments. One slot per Go parameter, the repeating one last, so every excess argument is validated against it. |
| `{ kind: "alternating", minimum: n }` | At least `n` arguments, with `argTypes` read as a *cycle*: the slot for argument `i` is `argTypes[i % argTypes.length]`. |

The gate enforces those counts before any argument is evaluated, as Go does, and rejects a call it does not accept with an `ArgCountError` carrying the position and a source caret. The message mirrors Go's: `wrong number of args for upper: want 1 got 2` for a fixed-arity signature, `want at least 1 got 0` for a variadic one. The counts themselves are pinned against Go's real signatures by `go-arity.test.ts`, so the gate rejects exactly what Go rejects — note that `add` is `func(i ...interface{})` in sprig, so `{{ add 1 }}` and even `{{ add }}` are legal calls there and here.

A func body therefore never sees a wrong argument count, and never needs to check for one.

Neither `"exact"` nor `"variadic"` carries a count — it *is* `argTypes.length` and `argTypes.length - 1` respectively, and a second copy could only disagree. `minimum` survives on `"alternating"` alone, where `argTypes` is a cycle length rather than a parameter count: `merge` declares `["dict", "dict"]` and requires one, while `dict` declares a two-slot cycle and requires nothing.

Alternation is what lets `dict "k1" v1 "k2" v2 …` be checked at the gate: `dict` declares `argTypes: ["string", "value"]` with `{ kind: "alternating", minimum: 0 }`, and the gate enforces "string at even index, anything at odd index" without per-key revalidation in the body.

A declared minimum mirrors Go's *arity gate*, which is not always the same as the function body's own requirement. Go's `eq` is `eq(arg1, arg2 ...)`, so its gate wants at least one argument; the familiar "missing argument for comparison" comes from Go's `eq` body and is a different error.

## Syntax and built-ins

Template syntax is Go template syntax. Read the canonical spec:
https://pkg.go.dev/text/template

Supported:

- All actions: `{{ pipeline }}`, `{{- ... -}}` trim markers, `{{/* comments */}}`.
- All control flow: `if/else if/else/end`, `range/else/end` (with index/value forms `range $i, $v := …`), `with/else/end`.
- Range-body control: `{{break}}` exits the innermost `{{range}}`; `{{continue}}` skips to its next iteration. Both are parse errors outside a lexically-enclosing `{{range}}` (including inside a `{{define}}` or `{{block}}` body, even if those are nested in a range — sub-template bodies are independent parse contexts, matching Go's `text/template`).
- All sub-template forms: `define`, `template`, `block`.
- Variable assignment: `$x := pipe` and `$x = pipe`.
- All literals: strings (interpreted + raw backtick), runes, integers (decimal/hex/octal/binary), floats (with exponents and hex-float `p` exponents), booleans, `nil`.
- Field access on JS objects (own + prototype properties), `Map` (via `.get`), arrays (numeric `index` builtin).
- Pipelines with last-arg piping: `x | f a b` ≡ `f a b x`.

### Built-in functions

All of Go template's runtime built-ins:

`and` `or` `not` · `eq` `ne` `lt` `le` `gt` `ge` · `len` `index` `slice` · `print` `println` `printf` · `call` · `html` · `js` · `urlquery`

Always registered beside them, though not Go's: `toString` and `toStrings` (sprig's `strval`/`strslice`) — Go's `%v` with one argument, printed through the engine's `toString`/`isT` like `printf` is.

`and`/`or` short-circuit (the engine passes thunks for those). `printf` supports `%s`, `%d`, `%v`, `%q`, `%f` (precision-aware), `%t`, `%x`, plus width and `-` left-align flags. `html` flattens its arguments like `print` (via the engine's `toString`) and then escapes the six HTML-significant characters (`\0` → `�`, `"` → `&#34;`, `'` → `&#39;`, `&` → `&amp;`, `<` → `&lt;`, `>` → `&gt;`) — matching Go's `text/template.HTMLEscaper` byte-for-byte. `js` shares the same flatten pipeline and emits JavaScript-literal-safe output: `\` → `\\`, `'` → `\'`, `"` → `\"`, `<` → `\u003C`, `>` → `\u003E`, `&` → `\u0026`, `=` → `\u003D`, ASCII control chars (< 0x20) and non-printable runes (incl. U+2028/U+2029) → `\u%04X` uppercase — matching Go's `text/template.JSEscaper`. `urlquery` shares the same flatten pipeline and percent-encodes the UTF-8 byte stream per Go's `net/url.QueryEscape`: the unreserved set `[A-Za-z0-9-._~]` passes through, space becomes `+`, every other byte becomes `%XX` uppercase hex (so a literal `+` round-trips as `%2B`, and `α` encodes to `%CE%B1`).

## Sprig subset

Imported from `@promptctl/go-template-js` as category-scoped `FuncMap` factories:

| Category | Helper | Functions |
| --- | --- | --- |
| Defaults | `sprigDefaults()` | default, empty, coalesce, ternary, fromJson, toJson, toPrettyJson |
| Strings | `sprigStrings()` | trim, trimAll, trimPrefix, trimSuffix, upper, lower, title, untitle, repeat, substr, trunc, contains, hasPrefix, hasSuffix, replace, split, splitList, splitn, join, quote, squote, cat, indent, nindent, wrap, wrapWith, abbrev, abbrevboth, initials, nospace, snakecase, camelcase, kebabcase, swapcase, plural, regexQuoteMeta |
| Math | `sprigMath()` | add, sub, mul, div, mod, min, max, floor, ceil, round, addf, subf, mulf, divf, add1, add1f, maxf, minf, biggest, seq, until, untilStep |
| Lists | `sprigLists()` | list, first, last, rest, initial, len, reverse, uniq, without, has, compact, slice, concat, chunk, prepend, append, sortAlpha, push, tuple, dig, all, any |
| Dicts | `sprigDicts()` | dict, get, set, unset, keys, values, pluck, pick, omit, hasKey, merge, mergeOverwrite |
| Regex | `sprigRegex()` | regexMatch, regexFind, regexFindAll, regexReplaceAll, regexReplaceAllLiteral, regexSplit |
| Types | `sprigTypes()` | kindOf, kindIs, typeOf, typeIs, typeIsLike, deepEqual, deepCopy |
| Conversions | `sprigConversions()` | atoi, int, int64, float64, toDecimal, toRawJson (`toString`/`toStrings` are Go's `%v` and live with the built-ins) |
| Semver | `sprigSemver()` | semver, semverCompare |
| Flow | `sprigFlow()` | fail |
| Random | `sprigRandom(random?)` | randInt, randAlpha, randAlphaNum, randNumeric, randAscii, shuffle |
| Hash / Encoding | `sprigHash()` | b64enc, b64dec, b32enc, b32dec, sha1sum, sha256sum, sha512sum, adler32sum, uuidv4 |
| Date / Time | `sprigDatetime(clock?)` | now, date, dateInZone, dateModify, htmlDate, htmlDateInZone, duration, durationRound, toDate, ago, unixEpoch |

**Runtime floor for `sprigHash()`:** This package requires Node ≥ 20.19.0 (per `engines.node`). `uuidv4` requires `globalThis.crypto.randomUUID`, guaranteed in that environment. SHA-* use [`@noble/hashes`](https://github.com/paulmillr/noble-hashes) — audited, zero-dep, sync, pure JS.

**`sprigDatetime(clock?)`:** All date/time functions accept Go's reference-time format strings (`Mon Jan 2 15:04:05 MST 2006`). Pass `clock: () => Date` to freeze "now" for deterministic templates. The `date` and `dateInZone` functions accept `Date`, number (Unix seconds), or string as the time value. Go template integer literals hit sprig's type-switch default branch (returning `"0s"` from `duration`) — prefer string literals or scope-injected values for portable templates.

For a recorded session or a host with its own timezone data, use `sprigDatetimeIn(sources)`. Both factories provide the same template functions and argument checks.

```ts
import { sprigDatetimeIn, type SprigDateSources } from "@promptctl/go-template-js";

function replayDates(session: SprigDateSources, wakeAt: (epochMs: number) => void) {
  return sprigDatetimeIn({
    clock: () => session.clock(),
    timeZone: () => session.timeZone(),
    parts: (date, zone) => session.parts(date, zone),
    parseString: (text) => session.parseString(text),
    onAgoValidity: (_from, until) => wakeAt(until),
  });
}
```

Supply `clock()`, `timeZone()`, `parts(date, zone)` and `parseString(text)`. The host chooses how to handle unknown zones and implicit date strings. Returning an invalid date from the parser raises a template error. Explicit `toDate` layouts still use the Go layout parser. Each `ago` reports its own interval `[from, until)` in epoch milliseconds. A host scheduling a whole template can take the earliest deadline.

Use `formatGoLayout(layout, parts, onToken?)` to format a `SprigZoneParts` value directly. The optional callback sees each matched reference token in scan order, including repeated tokens and fractions that print nothing. The formatter uses the same layout subset as Sprig date functions, including dot fractions of 3, 6 or 9 digits.

## Composing funcs from multiple sources

The `funcs` registry merges from any number of sources, with later entries overriding earlier on name collision:

```ts
const engine = createEngine<string>({
  fromString: (s) => s,
  funcs: {
    ...sprigDefaults(),
    ...sprigStrings(),
    ...projectFuncs,    // your own, can override sprig if needed
  },
});
```

Go template's runtime built-ins (the names listed under "Built-in functions" above) are always merged in by `createEngine` itself; you do not register them. A consumer-supplied entry with the same name overrides the built-in.

## Rendering a define as a value: `include`

`{{ template "name" . }}` writes a define's output straight into the result. `{{ include "name" . }}` returns that output as one value you can pipe, test, or store. A string engine returns a string, as in Helm. A rich engine composes the rendered fragments into one value of its own output type.

```gotemplate
{{ define "user" }}{{ .first }} {{ .last }}{{ end }}
{{ define "badge" }}{{ if .admin }}admin{{ end }}{{ end }}
{{ define "list" }}{{ range . }}- {{ . }}
{{ end }}{{ end }}

{{ include "user" .owner | upper }}
{{ include "list" .items | indent 4 }}
{{ if include "badge" .owner }}<span>{{ include "badge" .owner }}</span>{{ end }}
{{ include "badge" .owner | default "guest" }}
{{ $name := include "user" .owner }}
```

Go's `text/template` has no `include`, so it is not a built-in. Register it like a sprig category, under whatever name you like:

```ts
import { createEngine, include, sprigDefaults, sprigStrings } from "@promptctl/go-template-js";

const engine = createEngine<string>({
  fromString: (s) => s,
  funcs: { ...sprigStrings(), ...sprigDefaults(), include },   // or { partial: include }
});
```

On string engines it behaves as Helm's `include` does, and the conformance corpus checks it against that implementation in Go (`conformance/fixtures/include-helm-uses`). The one exception is recursion depth: Helm stops a define recursing past 1000 levels, and here the JS host's stack runs out first (see [Divergences from Go](#divergences-from-go)).

- The body sees its data argument as both `.` and `$`, never the caller's variables, the same as with `{{ template }}`. With no data to pass, pass `.` or `nil` explicitly.
- It renders any define it can see, inherited ones included (`engine.parse(src, helpers.defines())`).
- An undefined name fails at the call with `template "name" is not defined`. An error inside the body fails at the call as `error calling include "name": <what went wrong>`. Its `cause` is the body's own error, with its class and its position in the source that declared the define. A `fail` in the body stays a `FailError`.
- A string engine joins the emitted strings in order. Every UTF-16 code unit is preserved, including whitespace, escapes, and unpaired surrogates.
- The standard string engine uses `fromString: s => s`. If you supply a custom text conversion, the engine calls it when emitting any primitive or passing a string to a `"liftable"` argument. For nested captures to render identically, this conversion must pass its own composed output through unchanged. A conversion that adds brackets on every call will add brackets on every emission. Structured output such as `RichText` travels through those boundaries as the original object.
- A rich engine supplies `concat(parts: readonly T[]): T`. The result of `include` is an ordinary `T`: it can be bound, emitted, or passed to a function that accepts `"T"`. Use `toString` explicitly before a string-only transformation. With a rich composer, `if` and `with` use the visible text from the engine’s `toString` to test presence; `with` binds the original value.
- A composer must accept empty input, preserve the order and metadata of the content, and produce equivalent output for nested and flat composition. Treat the parts as read-only so a captured value can be reused. The [standalone RichText demo](https://github.com/promptctl/go-template-js/blob/v0.14.0/demo/rich-text/include.ts) shows link-preserving composition and a text edit with `RichText.slice`.
- **Migrating from 0.13.0:** Register `include` in place of `includeFragments` and supply the rich type’s `concat` adapter.
- Provenance carries through: every mark the body read, including those of a decision whose arm emitted nothing, and every mark on the data argument, reach the emission that uses the result.

### Rendering a define by name

`template.evaluateDefine(name, scope)` renders one define from a parsed template, as Go's `ExecuteTemplate` does. `scope` is the define's `.` and `$`. Inherited defines can be rendered too. The result is the same `T[]` that `evaluate` returns, and it goes through the same `emitted` and `decided` hooks:

```ts
const tpl = engine.parse('{{ define "card" }}[{{ .title }}]{{ end }}');
tpl.evaluateDefine("card", { title: "hi" }).join(""); // "[hi]"
```

An undefined name is the host's mistake, not the template's: it throws a plain `Error` (not a `TemplateError`) reading `template "name" is not defined`, where Go returns `no template "name" associated with template "..."`. `template.defines().names()` lists, sorted, every name the template can render, inherited ones included. Errors inside the define, a stack overflow included, point into the source that declared it.

## Divergences from Go

The engine matches Go's `text/template` semantics aggressively. The remaining divergences are host-imposed — JavaScript cannot represent the relevant Go type, or the standard libraries differ:

- **Numeric typing.** Go has `int`, `float64`, and friends as distinct runtime types; JavaScript has one `number`. The numeric-verb type label reflects JS's view: integer JS numbers report as `int`, fractional as `float64`, `bigint` as `int64`. Non-numeric values into `%d`/`%f`/`%x` produce a Go-style `%!<verb>(<type>=<value>)` diagnostic — e.g. `printf "%d" "foo"` → `%!d(string=foo)`.
- **Recursion depth.** Go stops a recursive define at 100000 nested levels. Here the JS host's stack runs out first, a few hundred levels down on Node, depending on the body. The overflow surfaces as one `EvalError` naming the define, `template "name": nesting depth N exceeds the host's stack`, not as a raw stack error.
- **Regex semantics.** `sprigRegex()` uses ECMAScript regex, not Go's RE2. Lookbehind syntax, Unicode property escapes, and certain catastrophic-backtracking patterns differ.
- **String length.** Go strings are UTF-8 byte sequences; `len("é")` is `2` in Go. JS strings are UTF-16 code units; `len("é")` is `1` here. Choose grapheme libraries on the JS side if you need byte/grapheme counts.
- **Byte escapes that are not UTF-8.** A Go string is bytes, so `"\xff"`, or a lead byte such as `"\303"` with no continuation byte, is a legal literal that renders the raw byte. A JavaScript string holds UTF-16 text and cannot carry that byte, so the engine refuses such a literal at parse time rather than render something else. Byte escapes that spell valid UTF-8 decode as in Go: `"\xc3\xbf"` and `"\303\277"` are both `ÿ`.
- **String slicing.** `trunc`, `substr`, `abbrev`, and `abbrevboth` count code points where Go counts bytes, so the same `n` keeps a different amount of text in each engine: `substr 0 2 "éx"` → `é` in Go, `éx` here. The divergence starts at any two-byte character, not only astral ones, and Go's answer is frequently not valid UTF-8 at all: `trunc 1 "éx"` → the single byte `0xC3` in Go, `é` here; `trunc 1 "𐍈x"` → the single byte `0xF0` in Go, `𐍈` here. Each of those Go results is the first fragment of the character's UTF-8 encoding, and is not a well-formed string on its own. Counting code points is deliberate: it keeps them from splitting a character and returning a lone surrogate.
- **Width counting.** `wrap` and `wrapWith` measure width in UTF-16 code units where Go measures bytes: `wrap 5 "éé éé"` → `éé\néé` in Go, unwrapped `éé éé` here. `printf`'s width flags diverge on a different axis — Go pads to a rune count and this engine to a UTF-16 unit count, so the two agree on BMP text and differ only on astral: `printf "%-5s|" "𐍈𐍈"` → `𐍈𐍈   |` in Go, `𐍈𐍈 |` here. Neither is converted to code points: they never cut inside a character, so they cannot emit a lone surrogate, and counting runes in `wrap` would move it further from Go's bytes rather than closer.
- **Field access.** Walks JS objects, Maps, and arrays using JS property semantics, not Go reflection. Named-field access on an array is a missing field — silently `<no value>` under the default `missingKey: "default"` policy, or a `MissingFieldError` under `missingKey: "error"`. There is no `length` / `[N]` magic; use the `index` and `len` built-ins.
- **`missingkey=zero`.** Accepted as a config value (`missingKey: "zero"`) for API parity with Go's `Option("missingkey=zero")`, but JavaScript erases value-types at runtime — there is no `reflect.New(elemType).Elem()` analogue, so `"zero"` produces the same observable behavior as `"default"` (silent `<no value>`). To force a typed-zero substitute at the use site, use sprig: `{{ .missing | default "" }}`.
- **Type mismatches at function boundaries are runtime errors, not compile errors.** By design: the engine does not know your `T` shape statically, so it surfaces the architectural commitment when the bad flow happens. See `TypeMismatchError`.
- **printf verbs** beyond `%s %d %v %q %f %t %x` are rendered as `%!<verb>(<type>=<value>)`. If you need more, register your own formatter via the `funcs` registry.

### Notable parity statements

Places where users sometimes expect divergence and there isn't one:

- A nil/undefined pipeline emits the literal `<no value>` string, matching Go's `text/template`.
- **Missing field/map-key access** follows Go's `Option("missingkey=...")`. Defaults to `"default"` (silent `<no value>`); set `missingKey: "error"` in `EngineConfig` to throw `MissingFieldError` instead. The `"zero"` value is accepted; see the divergence note above.
- **Custom delimiters** are supported via `EngineConfig.delims`, mirroring Go's `Template.Delims(left, right)`. Pass `{ left: "<%", right: "%>" }` to make the engine recognise `<% ... %>` actions instead of `{{ ... }}`. Trim markers follow Go: with `<%`/`%>` they become `<%-` and `-%>`. Both sides are required if you set the field — neither may be empty. Default `{{` / `}}` are used when the field is omitted.
- Range over a Map / plain object iterates in **sorted-by-key order** in both engines (Go's `internal/fmtsort`; ours mirrors it).
- Sprig `set` and `unset` mutate the receiver and return it — same as Go sprig.
- `{{ "key" | get .dict }}` composes correctly: last-arg piping puts the key in the trailing slot, which is `get(d, key)`'s second parameter. The form `{{ .dict | get "key" }}` does *not* work in either engine — the dict ends up in the key slot.
- `eq` / `ne` compare arrays, Maps, Sets, and plain objects by **structural deep-equal**, matching Go's `text/template` semantics. Reference-identity comparison is not a divergence — it was a bug fixed in epic `template-laws-3gt`.
- Sprig dict ops (`get`, `keys`, `values`, `pluck`, `hasKey`, …) accept **plain objects only**, not `Map`. Pass `Object.fromEntries(map)` if you have a `Map` to feed in. Maps remain valid for field-access (`.get(key)`) and for `range`.
- **Splitting by character** matches Go. `split ""`, `splitList ""`, and `trimAll`'s cutset all work in whole characters on both sides, astral input included — pinned by the conformance fixtures `sprig-split-astral-empty-sep`, `sprig-splitlist-astral-empty-sep`, and `sprig-trimall-astral-cutset`. It is the slicing and width-counting functions, noted above, that do diverge.
- `empty` on a non-empty object returns **false**, even when every value is the zero value of its type (e.g. `{tag: "", text: ""}`). Matches Go sprig: `text/template.isTrue` treats structs as always truthy, and sprig's `empty` follows by returning `false` for any non-empty map or struct. `reflect.IsZero` is *not* what Go sprig consults here. The conformance fixture `sprig-empty-object-parity` pins this behavior byte-for-byte.

## Errors

All errors extend `TemplateError`:

```
TemplateError
├── ParseError
└── EvalError
    ├── FuncNotFoundError    (with did-you-mean suggestions)
    ├── ArgCountError        (wrong number of args, Go's own message)
    ├── TypeMismatchError    (no-silent-flatten violation)
    └── MissingFieldError    (named field path failure)
```

Every error carries `pos`, `source`, and a `kind` discriminator. `.toString()` produces a multi-line message with a 3-line source snippet and a caret pointing at the failing column.

## Versioning policy

- Semver.
- **Syntax stability is a hard guarantee** — Go template syntax is the source of truth; deviations are bugs.
- **Output type guarantee** — `engine.evaluate(scope)` returning `T[]` for the engine's `T` parameter is part of the contract.
- **Sprig surface may grow but never shrinks** — once a sprig function is registered in a release, subsequent releases keep it.
- **Built-in semantics may be tightened** — the no-silent-flatten guard may catch additional edge cases over time. Tests against an Engine with strict argTypes are the safe bet.

### Stable public API surface

The package exports exactly the following from `"@promptctl/go-template-js"` — anything else is internal and may change at any time:

- Engine: `createEngine`, `Engine`, `Template`, `EngineConfig`, `OutputComposition`, `FuncMap`, `TemplateFunc`, `ArgType`, `Arity`, `MissingKeyOption`, `Delims`.
- Provenance: `marked`, `unmarked`, `Marked`.
- Sub-templates: `include`.
- Errors: `TemplateError`, `ParseError`, `EvalError`, `FuncNotFoundError`, `ArgCountError`, `ArgCount`, `TypeMismatchError`, `MissingFieldError`, `FailError`, `ErrorKind`.
- Sprig categories: `sprigDefaults`, `sprigStrings`, `sprigMath`, `sprigLists`, `sprigDicts`, `sprigRegex`, `sprigTypes`, `sprigConversions`, `sprigSemver`, `sprigFlow`, `sprigRandom`, `sprigHash`, `sprigDatetime`.
- Host-driven dates use `sprigDatetimeIn`, `SprigDateSources`, `SprigZoneParts` and `formatGoLayout`.

Reaching into `dist/` subpaths or `src/` deep imports is unsupported.

## Development

The toolchain needs Node 22.12+ (vitest 5's range), above the package's 20.19 runtime floor.

```bash
pnpm install
pnpm build       # tsdown → dist/
pnpm test        # vitest
pnpm lint        # biome check
pnpm typecheck   # tsc --noEmit
```

Bug reports and feature requests go to [GitHub Issues](https://github.com/promptctl/go-template-js/issues). The roadmap and active work live in the project's `lit` issue tracker (run `lit ready` to see the queue).

## License

[MIT](./LICENSE) © Brandon Fryslie
