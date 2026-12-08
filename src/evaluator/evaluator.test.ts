import { describe, expect, it } from "vitest";
import { FuncNotFoundError, MissingFieldError, TypeMismatchError } from "../errors.js";
import { EvalError } from "./errors.js";
import {
  createEngine,
  type Delims,
  type Engine,
  type FuncMap,
  type MissingKeyOption,
} from "./evaluator.js";

const stringEngine = (missingKey?: MissingKeyOption): Engine<string> =>
  createEngine<string>({ fromString: (s) => s, ...(missingKey ? { missingKey } : {}) });

const renderString = (src: string, scope: unknown, missingKey?: MissingKeyOption): string =>
  stringEngine(missingKey).parse(src).evaluate(scope).join("");

describe("evaluator — text and dot", () => {
  it("emits text literals through fromString", () => {
    const eng = createEngine<{ kind: "txt"; v: string }>({
      fromString: (s) => ({ kind: "txt", v: s }),
      isT: (v): v is { kind: "txt"; v: string } =>
        typeof v === "object" && v !== null && "kind" in v,
    });
    expect(eng.parse("hello").evaluate(null)).toEqual([{ kind: "txt", v: "hello" }]);
  });

  it("renders {{ . }} as the scope value via fromString", () => {
    expect(renderString("{{ . }}", "world")).toBe("world");
  });

  it("converts numeric dot values to text via fromString", () => {
    expect(renderString("n={{ . }}", 42)).toBe("n=42");
  });

  it("emits <no value> for nil/undefined pipe (matches Go text/template)", () => {
    // [LAW:dataflow-not-control-flow] Same emit path runs regardless
    // of pipe value; null/undefined produces the "<no value>" sentinel
    // instead of being silently dropped.
    expect(renderString("[{{ . }}]", null)).toBe("[<no value>]");
    expect(renderString("[{{ . }}]", undefined)).toBe("[<no value>]");
  });
});

describe("evaluator — field access", () => {
  it("walks .a.b.c on plain objects", () => {
    expect(renderString("{{ .a.b.c }}", { a: { b: { c: "deep" } } })).toBe("deep");
  });

  it("reads from a Map via .get", () => {
    const m = new Map<string, unknown>([["x", "from-map"]]);
    expect(renderString("{{ .x }}", m)).toBe("from-map");
  });

  it("reaches into nested objects + Maps", () => {
    const data = { wrap: new Map([["k", { v: "nested" }]]) };
    expect(renderString("{{ .wrap.k.v }}", data)).toBe("nested");
  });

  it("errors clearly on missing field under missingKey: 'error'", () => {
    let err: unknown;
    try {
      renderString("{{ .missing }}", { x: 1 }, "error");
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(EvalError);
    if (err instanceof EvalError) {
      expect(err.message).toMatch(/field "missing" not found/);
    }
  });

  it("errors clearly on field access through nil under missingKey: 'error'", () => {
    let err: unknown;
    try {
      renderString("{{ .missing.deeper }}", { x: 1 }, "error");
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(EvalError);
  });

  it("named-field access on an array is a missing-field error under 'error' mode", () => {
    expect(() => renderString("{{ .length }}", [1, 2, 3], "error")).toThrow(EvalError);
  });
});

// [LAW:dataflow-not-control-flow] One gate, three productions. The
// policy enum is the data; the gate body is fixed. These tests pin
// the visible behavior for each value of the enum so the gate stays
// honest about what each policy means.
describe("evaluator — missingKey policy", () => {
  it("default ('default'): missing field emits <no value> (Go text/template parity)", () => {
    // Policy not set — default is "default".
    expect(renderString("[{{ .missing }}]", { x: 1 })).toBe("[<no value>]");
  });

  it("default ('default'): chained access through a missing link emits <no value>", () => {
    expect(renderString("[{{ .a.b.c }}]", { x: 1 })).toBe("[<no value>]");
  });

  it("default ('default'): missing key on a Map emits <no value>", () => {
    const m = new Map<string, unknown>([["k", "present"]]);
    expect(renderString("[{{ .absent }}]", m)).toBe("[<no value>]");
  });

  it("'zero' is API-equivalent to 'default' (JS lacks static value-type info)", () => {
    expect(renderString("[{{ .missing }}]", { x: 1 }, "zero")).toBe("[<no value>]");
    expect(renderString("[{{ .a.b.c }}]", { x: 1 }, "zero")).toBe("[<no value>]");
  });

  it("'error': missing field throws MissingFieldError carrying the failed path", () => {
    let err: unknown;
    try {
      renderString("{{ .a.b.c }}", { a: { x: 1 } }, "error");
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(MissingFieldError);
    if (err instanceof MissingFieldError) {
      expect(err.path).toEqual(["a", "b", "c"]);
    }
  });

  it("'default': named-field access on an array silently emits <no value>", () => {
    // The current (and Go's default) behavior: `len(arr)` is the only
    // way to read an array's length; `.length` as a named field is
    // simply missing. Under "default" mode the access is silent.
    expect(renderString("[{{ .length }}]", [1, 2, 3])).toBe("[<no value>]");
  });

  it("'default' does not change pipe-fed value semantics", () => {
    // The `<no value>` emit for an explicit nil pipeline is unchanged
    // — it lives in `emitFromValue`, not in the missing-key gate.
    expect(renderString("[{{ . }}]", null)).toBe("[<no value>]");
  });

  it("rejects an invalid missingKey value at construct time (boundary check)", () => {
    // [LAW:types-are-the-program] TS forbids this at compile time; the
    // boundary check enforces the same theorem at runtime so JS callers
    // and `as`-cast TS callers fail loud instead of silently degrading.
    expect(() =>
      createEngine<string>({
        fromString: (s) => s,
        missingKey: "erro" as unknown as MissingKeyOption,
      }),
    ).toThrow(/missingKey: expected/);
  });

  it("boundary-check diagnostic survives non-serializable bad values", () => {
    // The diagnostic itself must not throw — a bigint or cyclic value
    // would crash `JSON.stringify` and swap the intended error for a
    // serialization TypeError.
    expect(() =>
      createEngine<string>({
        fromString: (s) => s,
        missingKey: 42n as unknown as MissingKeyOption,
      }),
    ).toThrow(/missingKey: expected.*got 42n/);
    const cyclic: Record<string, unknown> = {};
    cyclic.self = cyclic;
    expect(() =>
      createEngine<string>({
        fromString: (s) => s,
        missingKey: cyclic as unknown as MissingKeyOption,
      }),
    ).toThrow(/missingKey: expected.*got \[object\]/);
  });
});

describe("evaluator — delims config", () => {
  const customEngine = (delims: Delims): Engine<string> =>
    createEngine<string>({ fromString: (s) => s, delims });

  it("defaults to {{ }} when delims is unset", () => {
    expect(renderString("hi {{ .name }}", { name: "ada" })).toBe("hi ada");
  });

  it("threads custom delims into the lexer", () => {
    const eng = customEngine({ left: "<%", right: "%>" });
    expect(eng.parse("hi <% .name %>").evaluate({ name: "ada" }).join("")).toBe("hi ada");
  });

  it("treats default {{ }} as plain text when custom delims are configured", () => {
    const eng = customEngine({ left: "<%", right: "%>" });
    // [LAW:dataflow-not-control-flow] The lexer's search for the left
    // delim is the only gate that recognises action boundaries — with
    // custom delims, `{{` and `}}` are just characters in the text run.
    expect(eng.parse("a {{ b }} c <% .x %>").evaluate({ x: "X" }).join("")).toBe("a {{ b }} c X");
  });

  it("derives trim markers from configured delims (<%- and -%>)", () => {
    const eng = customEngine({ left: "<%", right: "%>" });
    expect(eng.parse("foo  \n  <%-  .x  -%>\n  bar").evaluate({ x: "X" }).join("")).toBe("fooXbar");
  });

  it("supports comments under custom delims", () => {
    const eng = customEngine({ left: "<%", right: "%>" });
    expect(eng.parse("a <%/* hi */%> b").evaluate(null).join("")).toBe("a  b");
  });

  it("rejects a non-object delims value at construct time", () => {
    expect(() =>
      createEngine<string>({
        fromString: (s) => s,
        delims: "{{}}" as unknown as Delims,
      }),
    ).toThrow(/delims: expected.*got "{{}}"/);
  });

  it("rejects an empty-string left delim at construct time", () => {
    expect(() =>
      createEngine<string>({
        fromString: (s) => s,
        delims: { left: "", right: "}}" } as Delims,
      }),
    ).toThrow(/delims\.left: expected non-empty/);
  });

  it("rejects an empty-string right delim at construct time", () => {
    expect(() =>
      createEngine<string>({
        fromString: (s) => s,
        delims: { left: "{{", right: "" } as Delims,
      }),
    ).toThrow(/delims\.right: expected non-empty/);
  });

  it("rejects a non-string delim side at construct time", () => {
    expect(() =>
      createEngine<string>({
        fromString: (s) => s,
        delims: { left: 1 as unknown as string, right: "}}" } as Delims,
      }),
    ).toThrow(/delims\.left: expected non-empty string, got 1/);
  });

  it("boundary diagnostic survives non-serializable bad values", () => {
    expect(() =>
      createEngine<string>({
        fromString: (s) => s,
        delims: 42n as unknown as Delims,
      }),
    ).toThrow(/delims: expected.*got 42n/);
  });
});

describe("evaluator — $ and $vars", () => {
  it("$ refers to the original top-level scope", () => {
    expect(renderString("{{ $.x }}", { x: "root" })).toBe("root");
  });

  it("declared variables resolve via $name", () => {
    // {{ $x := .name }}{{ $x }}
    expect(renderString("{{ $x := .name }}{{ $x }}", { name: "ada" })).toBe("ada");
  });

  it("undefined $var fails clearly", () => {
    let err: unknown;
    try {
      renderString("{{ $absent }}", {});
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(EvalError);
    if (err instanceof EvalError) {
      expect(err.message).toMatch(/undefined variable: \$absent/);
    }
  });

  // Go's parser refuses these (a name is declared only to the end of its
  // construct or define), so the corpus cannot pin them; the engine refuses at execution.
  it("an if/with pipe decl ends with its construct", () => {
    for (const kw of ["if", "with"]) {
      expect(() => renderString(`{{ ${kw} $x := 1 }}{{ end }}{{ $x }}`, {})).toThrow(
        /undefined variable: \$x/,
      );
    }
  });

  it("a template body neither reads nor assigns the caller's variables", () => {
    expect(() =>
      renderString('{{ define "t" }}{{ $x }}{{ end }}{{ $x := 1 }}{{ template "t" }}', {}),
    ).toThrow(/undefined variable: \$x/);
    expect(() =>
      renderString('{{ define "t" }}{{ $x = 2 }}{{ end }}{{ $x := 1 }}{{ template "t" }}', {}),
    ).toThrow(/undefined variable: \$x/);
  });

  it("supports $var.field chains", () => {
    expect(renderString("{{ $x := .obj }}{{ $x.k }}", { obj: { k: "val" } })).toBe("val");
  });
});

describe("evaluator — generic over T", () => {
  type Frag = { color: string; text: string };

  it("returns T[] without flattening to string", () => {
    const eng = createEngine<Frag>({
      fromString: (s) => ({ color: "default", text: s }),
      isT: (v): v is Frag => typeof v === "object" && v !== null && "color" in v,
    });
    const frags = eng.parse("hi {{ . }}!").evaluate("world");
    expect(frags).toEqual([
      { color: "default", text: "hi " },
      { color: "default", text: "world" },
      { color: "default", text: "!" },
    ]);
  });

  it("treats T-shaped scope values as T (passes through emitFromValue)", () => {
    const eng = createEngine<Frag>({
      fromString: (s) => ({ color: "default", text: s }),
      isT: (v): v is Frag => typeof v === "object" && v !== null && "color" in v,
    });
    const tagged: Frag = { color: "red", text: "ALERT" };
    const out = eng.parse("{{ . }}").evaluate(tagged);
    expect(out).toEqual([tagged]);
  });
});

describe("evaluator — function dispatch failures", () => {
  it("throws FuncNotFoundError for an unregistered function", () => {
    expect(() => renderString("{{ totallymadeup }}", null)).toThrow(/is not registered/);
  });

  it.each([
    "constructor",
    "hasOwnProperty",
    "__proto__",
  ])("a name only Object.prototype has is not registered: %s", (name) => {
    expect(() => renderString(`{{ ${name} }}`, null)).toThrow(FuncNotFoundError);
    expect(() => renderString(`{{ "x" | ${name} }}`, null)).toThrow(FuncNotFoundError);
  });
});

describe("evaluator — isT: a T passes through, a plain object prints as Go prints a map", () => {
  class Rich {
    constructor(readonly s: string) {}
  }
  const rich = createEngine<Rich>({
    fromString: (s) => new Rich(s),
    isT: (v): v is Rich => v instanceof Rich,
  });
  const text = (src: string, scope: unknown): string =>
    rich
      .parse(src)
      .evaluate(scope)
      .map((f) => f.s)
      .join("");

  it("a T reached through the scope is pushed as itself", () => {
    const t = new Rich("styled");
    expect(rich.parse("{{ .t }}").evaluate({ t })[0]).toBe(t);
  });

  it("a plain object is not a T: map[k:v …] with sorted keys, nested, null-prototype alike", () => {
    const doc = Object.assign(Object.create(null), { b: 2, a: { z: [1, "x"], y: null } });
    expect(text("{{ . }}", doc)).toBe("map[a:map[y:<nil> z:[1 x]] b:2]");
    expect(text("{{ .a }}", doc)).toBe("map[y:<nil> z:[1 x]]");
  });

  it("arrays and Maps format Go-style with or without isT", () => {
    expect(text("{{ . }}", [1, 2])).toBe("[1 2]");
    expect(renderString("{{ . }}", new Map([["k", 1]]))).toBe("map[k:1]");
  });

  it("a Map prints in the same key order as a plain object, whatever its insertion order", () => {
    const outOfOrder = new Map<unknown, unknown>([
      ["b", 1],
      ["a", 2],
    ]);
    expect(renderString("{{ . }}", outOfOrder)).toBe("map[a:2 b:1]");
    expect(text("{{ . }}", { b: 1, a: 2 })).toBe("map[a:2 b:1]");
    // numeric keys order numerically and before text keys, as fmt orders them
    const mixed = new Map<unknown, unknown>([
      ["x", 0],
      [10, "ten"],
      [9n, "nine"],
    ]);
    expect(renderString("{{ . }}", mixed)).toBe("map[9:nine 10:ten x:0]");
  });

  it("a non-T that is not a plain object prints its own String, never map[]", () => {
    const when = new Date(Date.UTC(2026, 0, 2, 3, 4, 5));
    expect(text("{{ . }}", when)).toBe(String(when));
    expect(text("{{ . }}", { at: when })).toBe(`map[at:${String(when)}]`);
    class Named {
      toString() {
        return "named";
      }
    }
    expect(text("{{ toString . }}", new Named())).toBe("named");
  });

  it("a class instance prints as Go prints a struct: its field values in order", () => {
    class User {
      constructor(
        readonly name: string,
        readonly age: number,
      ) {}
    }
    expect(text("{{ . }}", new User("alice", 30))).toBe("{alice 30}");
    expect(text("{{ print . }}", [new User("bo", 1)])).toBe("[{bo 1}]");
    expect(text("{{ toString . }}", new User("cy", 2))).toBe("{cy 2}");
  });

  it.each([
    ["a Set", new Set([1])],
    ["a function", () => 1],
    ["a symbol", Symbol("s")],
  ])("refuses to print %s rather than flatten it to [object …]", (_label, value) => {
    let caught: unknown;
    try {
      text("x\n{{ . }}", value);
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(EvalError);
    expect((caught as EvalError).message).toMatch(/cannot print a/);
    expect((caught as EvalError).pos.line).toBe(2);
    expect(() => text("{{ . }}", [value])).toThrow(/cannot print a/);
    expect(() => text("{{ print . }}", value)).toThrow(TypeMismatchError);
    expect(() => text('{{ printf "%d" . }}', [value])).toThrow(TypeMismatchError);
  });

  it("without isT a plain object at any depth prints as Go's %v", () => {
    expect(renderString("{{ . }}", [{}])).toBe("[map[]]");
    expect(renderString("{{ toString . }}", { a: 1 })).toBe("map[a:1]");
  });

  it("toString and toStrings are the builtin %v: primitives, nil, arrays, and a T through the engine's toString", () => {
    expect(renderString("{{ toString . }}", 42)).toBe("42");
    expect(renderString("{{ toString . }}", 3.14)).toBe("3.14");
    expect(renderString("{{ toString . }}", true)).toBe("true");
    expect(renderString("{{ toString . }}", 42n)).toBe("42");
    expect(renderString("{{ toString . }}", null)).toBe("<nil>");
    expect(renderString("{{ toString . }}", "hello")).toBe("hello");
    expect(renderString("{{ toStrings . }}", [1, "a", null])).toBe("[1 a <nil>]");
    const printing = createEngine<Rich>({
      fromString: (s) => new Rich(s),
      toString: (v) => (v instanceof Rich ? v.s : JSON.stringify(v)),
      isT: (v): v is Rich => v instanceof Rich,
    });
    const out = printing
      .parse('{{ .t | toString }}|{{ printf "%v" .t }}|{{ toString . }}')
      .evaluate({ t: new Rich("styled") })
      .map((f) => f.s)
      .join("");
    expect(out).toBe("styled|styled|map[t:styled]");
  });

  it("isT is the one gate: an array-shaped T passes through when isT says so", () => {
    class Row extends Array<string> {}
    const rows = createEngine<Row>({
      fromString: (s) => Row.from([s]) as Row,
      isT: (v): v is Row => v instanceof Row,
    });
    const row = Row.from(["a", "b"]) as Row;
    expect(rows.parse("{{ . }}").evaluate(row)[0]).toBe(row);
    expect(rows.parse("{{ . }}").evaluate([1, 2])[0]).toEqual(Row.from(["[1 2]"]));
  });

  it("printf's %v and the output stream are one formatter", () => {
    const printing = createEngine<Rich>({
      fromString: (s) => new Rich(s),
      toString: (v) => (v instanceof Rich ? v.s : JSON.stringify(v)),
      isT: (v): v is Rich => v instanceof Rich,
    });
    const doc = { b: 2, a: [1] };
    const out = printing
      .parse('{{ . }}|{{ printf "%v" . }}')
      .evaluate(doc)
      .map((f) => f.s)
      .join("");
    expect(out).toBe("map[a:[1] b:2]|map[a:[1] b:2]");
  });

  it("printf's %v flattens a T through the engine's toString, like %s and the output stream", () => {
    const printing = createEngine<Rich>({
      fromString: (s) => new Rich(s),
      toString: (v) => (v instanceof Rich ? v.s : JSON.stringify(v)),
      isT: (v): v is Rich => v instanceof Rich,
    });
    const out = printing
      .parse('{{ printf "%v" .t }}|{{ printf "%s" .t }}|{{ printf "%v" . }}')
      .evaluate({ t: new Rich("styled") })
      .map((f) => f.s)
      .join("");
    expect(out).toBe("styled|styled|map[t:styled]");
  });

  it('a "T" ArgType slot accepts exactly what isT says', () => {
    const funcs: FuncMap = {
      id: { fn: (v: unknown) => v, argTypes: ["T"], arity: { kind: "exact" }, returnType: "T" },
    };
    const withFuncs = createEngine<Rich>({
      fromString: (s) => new Rich(s),
      isT: (v): v is Rich => v instanceof Rich,
      funcs,
    });
    const t = new Rich("x");
    expect(withFuncs.parse("{{ id . }}").evaluate(t)[0]).toBe(t);
    expect(() => withFuncs.parse("{{ id . }}").evaluate({ a: 1 })).toThrow(TypeMismatchError);
  });

  it('a "liftable" slot reads the same isT: a T or a string, never a non-T object', () => {
    const funcs: FuncMap = {
      id: {
        fn: (v: unknown) => v,
        argTypes: ["liftable"],
        arity: { kind: "exact" },
        returnType: "T",
      },
    };
    const withFuncs = createEngine<Rich>({
      fromString: (s) => new Rich(s),
      isT: (v): v is Rich => v instanceof Rich,
      funcs,
    });
    const t = new Rich("x");
    expect(withFuncs.parse("{{ id . }}").evaluate(t)[0]).toBe(t);
    expect(withFuncs.parse('{{ id "lifted" }}').evaluate(null)[0]).toEqual(new Rich("lifted"));
    expect(() => withFuncs.parse("{{ id . }}").evaluate({ a: 1 })).toThrow(TypeMismatchError);
    expect(() => withFuncs.parse("{{ id . }}").evaluate([1])).toThrow(TypeMismatchError);
  });

  it("without isT only a string is a T: a plain object prints as Go's %v, never as a fragment", () => {
    expect(stringEngine().parse("{{ . }}").evaluate({ a: 1 })).toEqual(["map[a:1]"]);
  });

  it("an engine whose T is not a string must declare isT: the type requires it", () => {
    // @ts-expect-error a T of `string | Frag` — fragments from funcs — needs isT too
    createEngine<string | { c: string }>({ fromString: (s) => s });
  });

  it("a T nested in a walked value, with no toString configured, is refused loudly", () => {
    class Rich {
      constructor(readonly s: string) {}
    }
    const rich = createEngine<Rich>({
      fromString: (s) => new Rich(s),
      isT: (v): v is Rich => v instanceof Rich,
    });
    expect(() => rich.parse("{{ . }}").evaluate([new Rich("x")])).toThrow(
      /cannot print a value of type array holding Rich: expected .*consumer-supplied toString/,
    );
  });
});
