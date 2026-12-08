/**
 * Template.bodies(): each body's calls and field references, as the
 * evaluator would see them. Imports go through ./index.js only.
 *
 * Three kinds of check:
 * - golden: the facts a consumer acts on, spelled out per template;
 * - differential: the same templates run, with a `probe` func recording what
 *   each body was really invoked with and what each probed field chain really
 *   read, which must be what the static paths pick out of the input;
 * - spans and purity.
 */

import { describe, expect, it } from "vitest";
import {
  createEngine,
  type Defines,
  type FieldReference,
  include,
  type StaticValue,
  type Template,
  type TemplateBody,
  type TemplateFunc,
} from "./index.js";

const log: [string, unknown][] = [];
let spyCalls = 0;
const funcs: Record<string, TemplateFunc> = {
  include,
  partial: include,
  probe: {
    fn: (tag: string, value: unknown) => {
      log.push([tag, value]);
      return "";
    },
    argTypes: ["string", "value"],
    arity: { kind: "exact" },
  },
  str: { fn: (value: unknown) => String(value), argTypes: ["value"], arity: { kind: "exact" } },
  spy: {
    fn: () => {
      spyCalls += 1;
      return "";
    },
    argTypes: ["value"],
    arity: { kind: "variadic" },
  },
};
const engine = createEngine<string>({ fromString: (s) => s, funcs });
const parse = (source: string, inherit?: Defines) => engine.parse(source, inherit);

const data = (...path: string[]): StaticValue => ({ kind: "data", path });
const literal = (value: string | number | boolean | null): StaticValue => ({
  kind: "literal",
  value,
});
const UNKNOWN: StaticValue = { kind: "unknown" };

function body(template: Template<string>, name: string | null): TemplateBody {
  const found = template.bodies().find((b) => b.name === name);
  if (found === undefined) throw new Error(`no body ${String(name)}`);
  return found;
}

const callData = (template: Template<string>, name: string | null = null) =>
  body(template, name).calls.map((c) => c.data);

// ---------------------------------------------------------------------------
// Golden facts.
// ---------------------------------------------------------------------------

describe("Template.bodies — what reaches an include", () => {
  const PART = '{{define "part"}}{{ .clock }}{{end}}';

  it.each([
    '{{include "part" .}}',
    '{{(.) | include "part"}}',
    '{{include "part" ( ( . ) )}}',
    '{{$r := .}}{{include "part" $r}}',
    '{{. | include "part" -}}',
    '{{include "part" (.)}}',
    '{{include "part" .|str}}',
  ])("%s hands part the root data", (entry) => {
    const template = parse(PART + entry);
    const [call, ...rest] = body(template, null).calls;
    expect(rest).toEqual([]);
    expect(call?.form).toBe("include");
    expect(call?.data).toEqual(data());
    expect(call?.callee).toMatchObject({ kind: "literal", name: "part" });
  });

  it("reads an escaped or raw name as the name it decodes to, spanning what was written", () => {
    const source = `${PART}{{include "p\\x61rt" .}}{{include \`part\` .}}`;
    const template = parse(source);
    const written = body(template, null).calls.map((c) =>
      c.callee.kind === "literal"
        ? [c.callee.name, source.slice(c.callee.span.start, c.callee.span.end)]
        : c.callee,
    );
    expect(written).toEqual([
      ["part", '"p\\x61rt"'],
      ["part", "`part`"],
    ]);
  });

  it("tells a field-expression argument from a quoted string with the same text", () => {
    const template = parse(
      '{{define "piece"}}{{end}}{{include "piece" .self}}{{include "piece" ".self"}}',
    );
    expect(callData(template)).toEqual([data("self"), literal(".self")]);
  });

  it("reports a computed name as computed, never as a literal", () => {
    const template = parse(
      `${PART}{{include .name .}}{{include (print "part") .}}{{$n := "part"}}{{include $n .}}{{"part" | include .}}`,
    );
    expect(body(template, null).calls.map((c) => c.callee)).toEqual([
      { kind: "computed", value: data("name") },
      { kind: "computed", value: UNKNOWN },
      { kind: "computed", value: literal("part") },
      { kind: "computed", value: data() },
    ]);
  });

  it("follows include under whatever name it is registered", () => {
    const template = parse(`${PART}{{partial "part" .a}}`);
    expect(callData(template)).toEqual([data("a")]);
  });

  it("reports no call the engine refuses before evaluating its operands, nor any inside them", () => {
    const unregistered = createEngine<string>({ fromString: (s) => s });
    expect(unregistered.parse('{{include "part" .}}').bodies()[0]?.calls).toEqual([]);
    const template = parse(
      `${PART}{{include "part"}}{{include "part" . .}}{{. | include "part" .}}` +
        '{{include "part" (include "part" .) .}}{{(.x) (include "part" .y)}}' +
        '{{template "missing" (include "part" .)}}',
    );
    expect(body(template, null).calls).toEqual([]);
  });

  it("refuses to register include with any count but its two operands", () => {
    expect(() =>
      createEngine<string>({
        fromString: (s) => s,
        funcs: { inc: { ...include, arity: { kind: "variadic" } } },
      }),
    ).toThrow(/inc: include takes exactly two arguments/);
    expect(() =>
      createEngine<string>({
        fromString: (s) => s,
        funcs: { inc: { ...include, argTypes: ["string"] } },
      }),
    ).toThrow(/inc: include takes exactly two arguments/);
  });
});

describe("Template.bodies — one inline definition, two callers", () => {
  it.each([
    ["direct", '{{define "piece"}}{{.self.label}}{{end}}'],
    ["saved", '{{define "piece"}}{{$me := .}}{{$me.self.label}}{{end}}'],
  ])("%s: each call's data is distinct and the body reads self.label from it", (_form, define) => {
    const source = `${define}{{include "piece" .}}/{{include "piece" .self.data}}`;
    const template = parse(source);
    expect(callData(template)).toEqual([data(), data("self", "data")]);
    const piece = body(template, "piece");
    expect(piece.references.map((r) => [r.receiver, r.fields])).toEqual([
      [data(), ["self", "label"]],
    ]);
    const [ref] = piece.references;
    expect(ref && source.slice(ref.span.start, ref.span.end)).toBe(".self.label");
  });
});

describe("Template.bodies — values only evaluation determines are unknown", () => {
  it.each([
    ["a variable reassigned in an if", '{{$r := .}}{{if .c}}{{$r = .x}}{{end}}{{include "p" $r}}'],
    ["a range element", '{{range .items}}{{include "p" .}}{{end}}'],
    ["a range variable", '{{range $e := .items}}{{include "p" $e}}{{end}}'],
    [
      "a variable a range body assigns",
      '{{$r := .a}}{{range .items}}{{$r = .}}{{end}}{{include "p" $r}}',
    ],
    [
      "a variable whose assignment a break skips",
      '{{$r := .y}}{{range .items}}{{if .c}}{{$r = .x}}{{break}}{{end}}{{$r = .y}}{{end}}{{include "p" $r}}',
    ],
    [
      "an assignment in a short-circuit argument",
      '{{$r := .a}}{{if and .c ($r = .b)}}{{end}}{{include "p" $r}}',
    ],
    [
      "an assignment a later short-circuit may undo",
      '{{$r := .a}}{{if and .c ($r = .x) .d ($r = .a)}}{{end}}{{include "p" $r}}',
    ],
    ["a function's result", '{{include "p" (print .)}}'],
    ["a field of a function's result", '{{include "p" (print .).x}}'],
    ["zero or negative zero", '{{$v := 0}}{{if .c}}{{$v = -0.0}}{{end}}{{include "p" $v}}'],
  ])("%s", (_case, source) => {
    expect(callData(parse(`{{define "p"}}{{end}}${source}`)).at(-1)).toEqual(UNKNOWN);
  });

  it("hands out values no consumer can change for the next inspection", () => {
    const template = parse('{{define "p"}}{{end}}{{include "p" .}}{{template "p"}}');
    const [root, nil] = callData(template) as [StaticValue, StaticValue];
    expect(() => (root as unknown as { path: string[] }).path.push("x")).toThrow(TypeError);
    expect(() => Object.assign(nil, { value: 1 })).toThrow(TypeError);
    expect(callData(template)).toEqual([data(), literal(null)]);
  });

  it("keeps a reference's fields when its receiver is unknown", () => {
    const refs = body(parse("{{range .items}}{{.name}}{{end}}"), null).references;
    expect(refs.map((r) => [r.receiver, r.fields])).toEqual([
      [data(), ["items"]],
      [UNKNOWN, ["name"]],
    ]);
  });
});

describe("Template.bodies — a path ends where evaluation stops on it", () => {
  const P_ = '{{define "p"}}{{end}}';

  it.each([
    ["a count the func refuses", "{{len}}"],
    ["an unknown func", "{{nosuchfn}}"],
    ["an unknown func as an operand", "{{print nosuchfn}}"],
    ["arguments to a primary", "{{(.x) .y}}"],
    ["reading an undeclared variable", "{{print $nope}}"],
    ["assigning an undeclared variable", "{{$nope = .a}}"],
    ["a template naming no define", '{{template "missing" .}}'],
    ["an include naming no define", '{{include "missing" .}}'],
    ["a short-circuit call whose first operand refuses", "{{and (len) .c}}"],
  ])("%s: nothing after it on its path is reported", (_case, stop) => {
    const template = parse(`${P_}${stop}{{include "p" .}}{{.after}}`);
    const fromStop = body(template, null);
    expect(fromStop.calls).toEqual([]);
    expect(fromStop.references.map((r) => r.fields)).not.toContainEqual(["after"]);
  });

  it.each(["break", "continue"])("a %s ends its iteration's path, not the range", (stop) => {
    const template = parse(
      `${P_}{{range .items}}{{${stop}}}{{include "p" .x}}{{end}}{{include "p" .}}`,
    );
    expect(callData(template)).toEqual([data()]);
    expect(body(template, null).references.map((r) => r.fields)).not.toContainEqual(["x"]);
  });

  it("joins only the paths that get past a construct", () => {
    const template = parse(
      `${P_}{{$r := .a}}{{if .c}}{{$r = .b}}{{len}}{{end}}{{include "p" $r}}` +
        '{{if and .c (len)}}{{end}}{{include "p" .d}}',
    );
    expect(callData(template)).toEqual([data("a"), data("d")]);
  });

  it("ends the body where every arm refuses", () => {
    const template = parse(`${P_}{{if .c}}{{len}}{{else}}{{len}}{{end}}{{include "p" .}}`);
    expect(callData(template)).toEqual([]);
  });

  it("reports what a path reached before it stopped", () => {
    expect(callData(parse(`${P_}{{include "p" .a}}{{len}}`))).toEqual([data("a")]);
  });
});

describe("Template.bodies — bodies", () => {
  it("lists the entry, then own defines in source order, then inherited ones", () => {
    const preamble = parse('{{define "h2"}}{{end}}{{define "h1"}}{{end}}');
    const template = parse(
      '{{define "outer"}}{{block "inner" .}}{{end}}{{end}}{{define "last"}}{{end}}',
      preamble.defines(),
    );
    expect(template.bodies().map((b) => b.name)).toEqual([
      null,
      "outer",
      "inner",
      "last",
      "h2",
      "h1",
    ]);
  });

  it("indexes an inherited body's spans into the source that declared it", () => {
    const preambleSource = 'é🎉{{define "h"}}日本{{.self.label}}{{end}}';
    const preamble = parse(preambleSource);
    const h = body(parse('{{include "h" .}}', preamble.defines()), "h");
    expect(h.source).toBe(preambleSource);
    const [ref] = h.references;
    expect(ref && h.source.slice(ref.span.start, ref.span.end)).toBe(".self.label");
  });

  it("reports a block's call and body once, and a shadowed block's body nowhere", () => {
    const template = parse(
      '{{define "p"}}{{end}}{{block "b" .a}}{{include "p" .x}}{{end}}{{define "s"}}{{end}}{{block "s" .}}{{print .dead}}{{end}}',
    );
    expect(body(template, null).calls.map((c) => [c.form, c.callee, c.data])).toEqual([
      ["block", expect.objectContaining({ name: "b" }), data("a")],
      ["block", expect.objectContaining({ name: "s" }), data()],
    ]);
    expect(callData(template, "b")).toEqual([data("x")]);
    expect(template.bodies().flatMap((b) => b.references.map((r) => r.fields))).not.toContainEqual([
      "dead",
    ]);
    expect(template.referencedCalls().filter((c) => c.name === "include")).toHaveLength(1);
    expect(template.referencedFunctions().has("print")).toBe(false);
  });

  it("passes nil to a template invoked without data", () => {
    const template = parse('{{define "p"}}{{end}}{{template "p"}}{{template "p" 5}}');
    expect(callData(template)).toEqual([literal(null), literal(5)]);
  });
});

describe("Template.bodies — spans", () => {
  it("picks out exactly each field chain, past text outside the BMP", () => {
    const source =
      'é🎉日本é{{.a.b}}{{$x := .}}{{$x.c}}{{(.).d.e}}{{define "p"}}🎉{{.f}}{{end}}{{template "p" .}}';
    const template = parse(source);
    const chains = template
      .bodies()
      .flatMap((b) => b.references.map((r) => b.source.slice(r.span.start, r.span.end)));
    expect(chains).toEqual([".a.b", ".c", ".d.e", ".f"]);
    for (const b of template.bodies()) {
      for (const r of b.references) {
        expect(b.source.slice(r.span.start, r.span.end)).toBe(`.${r.fields.join(".")}`);
      }
    }
  });
});

describe("Template.bodies — inspection is read-only", () => {
  it("calls no func and leaves what the template renders unchanged", () => {
    const template = parse('{{define "p"}}{{spy .}}{{.x}}{{end}}{{spy .}}{{include "p" .}}');
    const input = { x: "x" };
    const before = template.evaluate(input).join("");
    spyCalls = 0;
    const first = template.bodies();
    expect(spyCalls).toBe(0);
    expect(template.bodies()).toEqual(first);
    expect(template.evaluate(input).join("")).toBe(before);
  });
});

// ---------------------------------------------------------------------------
// Differential: the static paths against what evaluation actually does.
// ---------------------------------------------------------------------------

// Every body begins by probing its `$`; `p` also probes a field and passes
// one on, so paths compose across two invocations.
const P = '{{define "p"}}{{probe "enter:p" $}}{{probe "r:p" .x}}{{include "q" .y}}{{end}}';
const Q = '{{define "q"}}{{probe "enter:q" $}}{{end}}';

// Each case with the data its entry body's calls pass: the differential
// checks these are sound, and pinning them checks the tracer resolves as
// much as the parse determines, since `unknown` passes the differential.
const CORPUS: readonly (readonly [string, string, readonly StaticValue[]])[] = [
  ["direct", '{{include "p" .}}', [data()]],
  ["piped", '{{(.) | include "p"}}', [data()]],
  ["grouped", '{{include "p" ( ( . ) )}}', [data()]],
  ["aliased", '{{$r := .}}{{include "p" $r}}{{probe "r:alias" $r.a}}', [data()]],
  ["piped onward", '{{include "p" .a|str}}', [data("a")]],
  ["two sites", '{{include "p" .a}}{{include "p" .b}}', [data("a"), data("b")]],
  ["reassigned in if", '{{$r := .a}}{{if .c}}{{$r = .b}}{{end}}{{include "p" $r}}', [UNKNOWN]],
  [
    "with and else",
    '{{with .a}}{{include "p" .}}{{else}}{{include "p" .b}}{{end}}',
    [data("a"), data("b")],
  ],
  [
    "with a variable",
    '{{with $x := .a}}{{include "p" $x.b}}{{probe "r:with" $x.x}}{{end}}',
    [data("a", "b")],
  ],
  [
    "else if",
    '{{with .c}}{{include "q" .}}{{else if .c}}{{include "p" .a}}{{else}}{{include "p" .b}}{{end}}',
    [data("c"), data("a"), data("b")],
  ],
  ["range body", '{{range .items}}{{include "p" .}}{{end}}', [UNKNOWN]],
  [
    "range else sees the whole value",
    '{{range $i, $e := .items}}{{else}}{{include "q" $e}}{{end}}',
    [data("items")],
  ],
  ["range assigns", '{{$r := .a}}{{range .items}}{{$r = .}}{{end}}{{include "p" $r}}', [UNKNOWN]],
  ["range assigns a decl", '{{$r := .a}}{{range $r = .items}}{{end}}{{include "q" $r}}', [UNKNOWN]],
  [
    "shadowed in if",
    '{{$r := .a}}{{if .c}}{{$r := .b}}{{include "p" $r}}{{end}}{{include "p" $r}}',
    [data("b"), data("a")],
  ],
  ["assigned in an if pipe", '{{$r := .a}}{{if $r = .b}}{{end}}{{include "p" $r}}', [data("b")]],
  ["$ reassigned", '{{$ = .a}}{{include "p" $}}{{probe "r:root" $.b}}', [data("a")]],
  ["$ inside with", '{{with .a}}{{include "p" $}}{{end}}', [data()]],
  ["declared in a group", '{{print ($x := .a)}}{{include "p" $x}}', [data("a")]],
  [
    "a group's declaration pops with its if",
    '{{$x := .b}}{{if .c}}{{print ($x := .a)}}{{include "p" $x}}{{end}}{{include "p" $x}}',
    [data("a"), data("b")],
  ],
  ["short-circuit", '{{$r := .a}}{{if and .c ($r = .b)}}{{end}}{{include "p" $r}}', [UNKNOWN]],
  [
    "a short-circuit's first operand always runs",
    '{{$r := .a}}{{if and ($r = .b) .c}}{{end}}{{include "p" $r}}',
    [data("b")],
  ],
  [
    "a short-circuit that may stop between assignments",
    '{{$r := .a}}{{if and .c ($r = .x) .items ($r = .a)}}{{end}}{{include "q" $r}}',
    [UNKNOWN],
  ],
  [
    "break",
    '{{$r := .y}}{{range .items}}{{if .c}}{{$r = .x}}{{break}}{{end}}{{$r = .y}}{{end}}{{include "q" $r}}',
    [UNKNOWN],
  ],
  [
    "a break in a range's else ends that range",
    '{{range .items}}{{$r := $.a}}{{range .items}}{{else}}{{if true}}{{$r = $.b}}{{break}}{{end}}{{$r = $.a}}{{end}}{{include "q" $r}}{{end}}',
    [UNKNOWN],
  ],
  [
    "a break in an arm leaves the rest of the body traced",
    '{{range .items}}{{if .c}}{{break}}{{end}}{{include "p" $.a}}{{end}}',
    [data("a")],
  ],
  [
    "a break in one arm leaves the other traced",
    '{{range .items}}{{if .c}}{{break}}{{else}}{{include "p" $.y}}{{probe "r:arm" $.x}}{{end}}{{end}}',
    [data("y")],
  ],
  [
    "a continue in a with leaves its else traced",
    '{{range .items}}{{with .c}}{{continue}}{{else}}{{template "p" $.y}}{{end}}{{end}}',
    [data("y")],
  ],
  [
    "a break in each arm of a range's else",
    '{{range .items}}{{$r := $.a}}{{range .items}}{{else}}{{if $.c}}{{$r = $.a}}{{break}}{{else}}{{$r = $.b}}{{break}}{{end}}{{end}}{{include "q" $r}}{{end}}',
    [UNKNOWN],
  ],
  ["template without data", '{{template "q"}}{{template "p" .a}}', [literal(null), data("a")]],
  ["block", '{{block "b" .a}}{{probe "enter:b" $}}{{include "p" .}}{{end}}', [data("a")]],
  ["chain", '{{include "p" (.a).b}}{{probe "r:chain" (.a).x}}', [data("a", "b")]],
  [
    "literal data",
    '{{include "q" 5}}{{include "q" "s"}}{{include "q" true}}{{include "q" nil}}',
    [literal(5), literal("s"), literal(true), literal(null)],
  ],
  ["computed name", "{{include .name .a}}", [data("a")]],
];

// An input whose every object is distinct, so a match by identity names the path.
function tree(depth: number, c: boolean, items: boolean, path: string): unknown {
  if (depth === 0) return `leaf:${path}`;
  const child = (key: string) => tree(depth - 1, c, false, `${path}.${key}`);
  return {
    a: child("a"),
    b: child("b"),
    x: child("x"),
    y: child("y"),
    c,
    name: "q",
    items: items ? [child("0"), child("1")] : [],
  };
}

const INPUTS = [true, false].flatMap((c) => [true, false].map((items) => tree(4, c, items, "")));

function resolve(input: unknown, path: readonly string[]): unknown {
  return path.reduce<unknown>((v, key) => (v as Record<string, unknown>)[key], input);
}

function compose(at: StaticValue, value: StaticValue): StaticValue {
  if (value.kind !== "data") return value;
  return at.kind === "data" ? data(...at.path, ...value.path) : UNKNOWN;
}

// What each body may be invoked with, relative to the input: the entry's is
// the input itself, and each call adds its data, composed with what its own
// body was invoked with. A computed name may invoke any named body.
function invocations(template: Template<string>): Map<string | null, StaticValue[]> {
  const bodies = template.bodies();
  const named = bodies.flatMap((b) => (b.name === null ? [] : [b.name]));
  const reached = new Map<string | null, StaticValue[]>([[null, [data()]]]);
  const key = (v: StaticValue) => JSON.stringify(v);
  let grew = true;
  while (grew) {
    grew = false;
    for (const b of bodies) {
      for (const at of reached.get(b.name) ?? []) {
        for (const call of b.calls) {
          const targets = call.callee.kind === "literal" ? [call.callee.name] : named;
          for (const target of targets) {
            const seen = reached.get(target) ?? [];
            const value = compose(at, call.data);
            if (seen.some((v) => key(v) === key(value))) continue;
            reached.set(target, [...seen, value]);
            grew = true;
          }
        }
      }
    }
  }
  return reached;
}

function admits(candidates: readonly StaticValue[], input: unknown, actual: unknown): boolean {
  const expected = (v: StaticValue): unknown =>
    v.kind === "literal" ? v.value : v.kind === "data" ? resolve(input, v.path) : actual;
  return candidates.some((v) => Object.is(expected(v), actual));
}

describe("Template.bodies — agrees with evaluation", () => {
  it.each(CORPUS)("%s", (_case, entry) => {
    const template = parse(P + Q + entry);
    const reached = invocations(template);
    let probed = 0;
    for (const input of INPUTS) {
      log.length = 0;
      template.evaluate(input);
      probed += log.length;
      for (const [tag, actual] of log) {
        if (tag.startsWith("enter:")) {
          const name = tag.slice("enter:".length);
          expect(
            admits(reached.get(name) ?? [], input, actual),
            `${tag} got ${String(actual)}`,
          ).toBe(true);
          continue;
        }
        // `{{probe "r:…" CHAIN}}`: the reference that ends where the action
        // does, in whichever body holds it (bodies of one parse share a source).
        const at = template.source.indexOf(`"${tag}" `);
        const end = template.source.indexOf("}}", at);
        const owner = template
          .bodies()
          .find((b) => b.references.some((r) => r.span.end === end)) as TemplateBody;
        const ref = owner.references.find((r) => r.span.end === end) as FieldReference;
        const candidates = (reached.get(owner.name) ?? []).map((v) =>
          compose(compose(v, ref.receiver), data(...ref.fields)),
        );
        expect(admits(candidates, input, actual), `${tag} got ${String(actual)}`).toBe(true);
      }
    }
    expect(probed).toBeGreaterThan(0);
  });

  it.each(CORPUS)("%s resolves as far as the parse determines", (_case, entry, expected) => {
    expect(callData(parse(P + Q + entry))).toEqual(expected);
  });
});
