# Conformance corpus

Tests that the TypeScript engine matches Go's `text/template` (with
Masterminds/sprig) output byte-for-byte on a curated corpus of templates.

## Layout

```
conformance/
├── README.md                    (this file)
├── gen/                         Go reference generator
│   ├── go.mod
│   └── main.go
└── fixtures/
    └── <name>/
        ├── template.tmpl            Source template
        ├── scope.json               JSON-encoded scope value (optional; defaults to null)
        ├── config.json              Per-fixture engine config (optional; e.g. delims override)
        ├── expected.txt             Reference output (regenerated, do not edit by hand)
        └── expected-go-error.txt    Reference refusal message, for a template Go
                                     declines to parse or execute (regenerated; create it
                                     empty to declare the fixture, never fill it in)
```

A fixture carries exactly one expected-outcome file. See
`fixtures/README.md` for the full set, including the two JS-only
variants.

## Adding a fixture

1. Create `fixtures/<descriptive-name>/template.tmpl` with the template source.
2. If the template needs a scope, add `fixtures/<name>/scope.json` containing
   the scope value as JSON.
3. If the template needs non-default configuration, add
   `fixtures/<name>/config.json`. The schema is
   `{ "delims": ["<left>", "<right>"], "execute": "<define>" }`, both
   optional: `delims` sets custom action delimiters, and `execute` renders
   that define by name (Go's `ExecuteTemplate`, the engine's
   `evaluateDefine`) instead of the whole template. Both engines read the
   same file so neither can drift from the other.
4. If the point of the fixture is that Go *refuses* the template, create an
   empty `fixtures/<name>/expected-go-error.txt` to declare that.
5. Run `pnpm conformance:regen` to populate the expected-outcome file from
   Go's reference implementation.
6. Nothing else. The harnesses under `test/conformance/` pick fixtures up by
   which expected-outcome file they carry — no test code change required.

## Regenerating reference outputs

```bash
pnpm conformance:regen
```

This shells to `cd conformance/gen && go run .`. Requires Go ≥ 1.21
installed. The generator is idempotent — regenerating with no fixture
changes produces no diffs.

## Notes on divergences

A few categories of templates *will not* match Go's reference output
even when correct:

- **Regex patterns** that use lookbehind or Unicode property escapes
  differently between RE2 and ECMAScript regex. Use only patterns
  that work the same in both.
- **Floating-point formatting** at extreme precision may differ
  between Go's `strconv.FormatFloat` and JavaScript's `toString`.
  Stick to common cases.

Range over maps is fine — both engines sort entries by key (Go via
`internal/fmtsort`, JS via `enumerateForRange`), so the same input
scope produces the same output bytes.
