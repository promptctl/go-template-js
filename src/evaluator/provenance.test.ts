import { describe, expect, it } from "vitest";
import { include, marked, markedStrings, unmarked } from "../index.js";
import { sprigConversions } from "../sprig/conversions/index.js";
import { sprigDefaults } from "../sprig/defaults/index.js";
import { sprigDicts } from "../sprig/dicts/index.js";
import { sprigLists } from "../sprig/lists/index.js";
import { sprigMath } from "../sprig/math/index.js";
import { createEngine, type FuncMap } from "./evaluator.js";

// The shape rich-js has: animated funcs whose values change with time,
// evaluated at frame time 0.25 s, and a T that can carry what it depends on.
interface Frag {
  readonly text: string;
  readonly fg?: string;
  readonly marks?: readonly unknown[];
}

const T = 0.25;
const TWEEN = Symbol("tween");
const LOOP = Symbol("loop");
const STEPPED = Symbol("stepped");

// Each returns the value it has at T; `mark` says whether it marks its call.
function animated(mark: boolean): FuncMap {
  const carry = (value: unknown, token: symbol) => (mark ? marked(value, token) : value);
  const memory: { v?: unknown } = {};
  const tweenAt = () => carry(0.125, TWEEN);
  return {
    // tween duration ease delay from to
    tween: {
      fn: (d: number, _e: string, delay: number, from: number, to: number) =>
        carry(from + (to - from) * Math.min(1, Math.max(0, (T - delay) / d)), TWEEN),
      argTypes: ["float", "string", "float", "float", "float"],
      arity: { kind: "exact" },
    },
    // loop period phase
    loop: {
      fn: (period: number, phase: number) => carry(((T + phase) % period) / period, LOOP),
      argTypes: ["float", "float"],
      arity: { kind: "exact" },
    },
    // stepped hold colour hold colour …
    stepped: {
      fn: (hold: number, colour: string) => carry(T < hold ? colour : "#000000", STEPPED),
      argTypes: ["float", "string", "float", "string"],
      arity: { kind: "variadic" },
    },
    fg: {
      fn: (colour: string, text: string): Frag => ({ text, fg: colour }),
      argTypes: ["string", "string"],
      arity: { kind: "exact" },
    },
    // Keeps what it is handed in a closure: a store, so it declares a write.
    remember: {
      fn: (v: unknown) => {
        memory.v = v;
        return "";
      },
      argTypes: ["value"],
      arity: { kind: "exact" },
      writes: true,
    },
    recall: { fn: () => memory.v, argTypes: [], arity: { kind: "exact" } },
    // Runs a function it was handed, so it declares a write as `call` does.
    apply: {
      fn: (f: (...a: unknown[]) => unknown, ...a: unknown[]) => f(...a),
      argTypes: ["callable", "value"],
      arity: { kind: "variadic" },
      writes: true,
    },
    // Hides a carrier inside its return, which the engine refuses.
    box: {
      fn: () => ({ c: carry("#ff0000", STEPPED) }),
      argTypes: [],
      arity: { kind: "exact" },
    },
    // Fails only at frames whose keyframe is bad, and says so.
    strictStep: {
      fn: (_h: number, a: string, _h2: number, b: string) => {
        const c = T < 1 ? a : b;
        if (!c.startsWith("#")) throw carry(new Error(`bad colour ${c}`), STEPPED);
        return carry(c, STEPPED);
      },
      argTypes: ["float", "string", "float", "string"],
      arity: { kind: "exact" },
    },
    // Builds on another marking func outside the template.
    clamp: {
      fn: () => {
        const { value, marks } = unmarked(tweenAt());
        return marked(Math.min(0.1, value as number), ...marks);
      },
      argTypes: [],
      arity: { kind: "exact" },
    },
    // Writes into nested structure of its argument: d.a.k = v.
    poke: {
      fn: (d: Record<string, Record<string, unknown>>, v: unknown) => {
        (d.a as Record<string, unknown>).k = v;
        return "";
      },
      argTypes: ["dict", "value"],
      arity: { kind: "exact" },
      writes: true,
    },
  };
}

// Every engine in this file runs this func set, plus what a block adds.
function funcs(mark: boolean): FuncMap {
  return {
    ...sprigMath(),
    ...sprigConversions(),
    ...sprigDefaults(),
    ...sprigDicts(),
    ...sprigLists(),
    ...animated(mark),
    include,
  };
}

const isFrag = (v: unknown): v is Frag => typeof v === "object" && v !== null && "text" in v;

function engine(opts: { mark?: boolean; hooks?: boolean; decided?: unknown[][] } = {}) {
  const { mark = true, hooks = true, decided = [] } = opts;
  return createEngine<Frag>({
    fromString: (s) => ({ text: s }),
    toString: (f) => f.text,
    isT: isFrag,
    concat: (parts) => ({ text: parts.map((p) => p.text).join("") }),
    funcs: funcs(mark),
    ...(hooks
      ? {
          emitted: (value: Frag, marks: ReadonlySet<unknown>) => ({ ...value, marks: [...marks] }),
          decided: (marks: ReadonlySet<unknown>) => {
            decided.push([...marks]);
          },
        }
      : {}),
  });
}

function run(src: string, scope: unknown = {}) {
  const decided: unknown[][] = [];
  const out = engine({ decided }).parse(src).evaluate(scope);
  return { out, decided };
}

const STEP = 'stepped 1 "#ff0000" 1 "#0000ff"';
const TWEEN_CALL = 'tween 2 "linear" 0 0 1';

describe("provenance: a mark bound and never read is reported nowhere", () => {
  it.each([
    `{{ $c := ${STEP} }}{{ if false }}{{ fg $c "x" }}{{ end }}still`,
    `{{ $t := ${TWEEN_CALL} }}still`,
    "{{ $l := loop 2 0 }}still",
  ])("%s", (src) => {
    const { out, decided } = run(src);
    expect(out.map((f) => f.text).join("")).toBe("still");
    for (const f of out) expect(f.marks).toEqual([]);
    for (const d of decided) expect(d).toEqual([]);
  });
});

describe("provenance: every emission that depends on a marked value carries the mark", () => {
  it.each([
    [`{{ fg (${STEP}) "x" }}`, "x", STEPPED],
    [`{{ $c := ${STEP} }}{{ fg $c "x" }}`, "x", STEPPED],
    [`{{ $c := ${STEP} }}{{ printf "%s" $c }}`, "#ff0000", STEPPED],
    [`{{ $c := ${STEP} }}{{ $c }}`, "#ff0000", STEPPED],
    [`{{ $c := "a" }}{{ with "z" }}{{ $c = ${STEP} }}{{ end }}{{ $c }}`, "#ff0000", STEPPED],
    [`{{ $c := "a" }}{{ range $c = list (${STEP}) }}{{ end }}{{ $c }}`, "#ff0000", STEPPED],
    [`{{ define "t" }}{{ $ }}{{ end }}{{ template "t" (${STEP}) }}`, "#ff0000", STEPPED],
    // An arm that could have assigned `$x` but did not: `$x` still hangs on the decision.
    [`{{ $x := 0 }}{{ if eq (${STEP}) "no" }}{{ $x = 1 }}{{ end }}{{ $x }}`, "0", STEPPED],
    [`{{ $x := 0 }}{{ with eq (${STEP}) "no" }}{{ $x = 1 }}{{ end }}{{ $x }}`, "0", STEPPED],
    [
      `{{ $x := 0 }}{{ range without (list (${STEP})) (${STEP}) }}{{ $x = 1 }}{{ end }}{{ $x }}`,
      "0",
      STEPPED,
    ],
    [`{{ $c := ${STEP} }}{{ eq $c "#ff0000" }}`, "true", STEPPED],
    [`{{ printf "%.0f" (add 1 (${TWEEN_CALL})) }}`, undefined, TWEEN],
    [
      `{{ define "paint" }}{{ fg . "x" }}{{ end }}{{ $c := ${STEP} }}{{ template "paint" $c }}`,
      "x",
      STEPPED,
    ],
    [`{{ block "paint" (${STEP}) }}{{ fg . "x" }}{{ end }}`, "x", STEPPED],
    [`{{ $c := ${STEP} }}{{ $c | default "none" }}`, "#ff0000", STEPPED],
    [`{{ and true (${STEP}) }}`, "#ff0000", STEPPED],
  ])("%s", (src, text, mark) => {
    const { out } = run(src);
    const last = out.at(-1);
    if (text !== undefined) expect(last?.text).toBe(text);
    expect(last?.marks).toEqual([mark]);
  });

  it("the marks of an arm reach every emission inside it, Text included", () => {
    const { out } = run("{{ if gt (loop 2 0) 0.0 }}x{{ else }}y{{ end }}still");
    expect(out.map((f) => [f.text, f.marks])).toEqual([
      ["x", [LOOP]],
      ["still", []],
    ]);
  });

  it("a `with` dot carries the pipe's marks", () => {
    const { out } = run(`{{ with ${STEP} }}{{ fg . "x" }}{{ end }}`);
    expect(out[0]?.marks).toEqual([STEPPED]);
  });

  it("a variable assigned inside an arm depends on the branch", () => {
    const { out } = run("{{ $x := 0 }}{{ if gt (loop 2 0) 0.0 }}{{ $x = 1 }}{{ end }}{{ $x }}");
    expect(out.at(-1)).toEqual({ text: "1", marks: [LOOP] });
  });

  it("a range item carries the range pipe's marks", () => {
    const { out } = run(`{{ range $i, $c := list (${STEP}) }}{{ fg $c "x" }}{{ end }}`);
    expect(out[0]?.marks).toEqual([STEPPED]);
  });

  it("an unevaluated call reports nothing", () => {
    const { out } = run(`{{ or "x" (${STEP}) }}`);
    expect(out[0]).toEqual({ text: "x", marks: [] });
  });
});

describe("provenance: a declared write reports what it stored through `decided`", () => {
  it.each([
    [`{{ $d := dict }}{{ $_ := set $d "k" (${STEP}) }}{{ fg $d.k "x" }}`, {}, STEPPED],
    [`{{ $_ := set . "k" (${TWEEN_CALL}) }}{{ .k }}`, {}, TWEEN],
    [`{{ $_ := set .a "k" (${STEP}) }}{{ . }}`, { a: {} }, STEPPED],
    [
      `{{ $d := dict "a" (dict) }}{{ $a := $d.a }}{{ $_ := poke $d (${STEP}) }}{{ $a.k }}`,
      {},
      STEPPED,
    ],
    // Nothing reads the write in this evaluation; a later one may.
    [`{{ $d := dict }}{{ $_ := set $d "k" (${TWEEN_CALL}) }}still`, {}, TWEEN],
    // A function from the data, run by `call`, has no registration of its own.
    [
      `{{ $d := dict }}{{ $_ := call .put $d "k" (${STEP}) }}{{ $d.k }}`,
      {
        put: (d: Record<string, unknown>, k: string, v: unknown) => {
          d[k] = v;
          return "";
        },
      },
      STEPPED,
    ],
    // A marked target counts too: it chose which object was written.
    [`{{ $d := dict "t" (${STEP}) }}{{ $_ := set $d "n" 1 }}still`, {}, STEPPED],
    // The write changes a fragment already in the output.
    [`{{ $x := dict "text" "a" }}{{ $x }}{{ $_ := set $x "text" (${STEP}) }}`, {}, STEPPED],
  ])("%s", (src, scope, mark) => {
    expect(run(src, scope).decided).toEqual([[mark]]);
  });

  it("a write inside an arm carries the branch's marks", () => {
    const { decided } = run(
      `{{ $d := dict }}{{ if eq (${STEP}) "#ff0000" }}{{ $_ := set $d "k" "red" }}{{ end }}{{ $d.k }}`,
    );
    expect(decided).toEqual([[STEPPED], [STEPPED]]);
  });

  it("a write into the host's data reports on every evaluation that makes it", () => {
    const data = {};
    const src = `{{ .k }}{{ $_ := set . "k" (${STEP}) }}`;
    for (let i = 0; i < 2; i++) {
      const decided: unknown[][] = [];
      engine({ decided }).parse(src).evaluate(data);
      expect(decided).toEqual([[STEPPED]]);
    }
  });

  it("a write marks no emission: emissions carry only what they read", () => {
    const { out } = run(`{{ $d := dict }}{{ $_ := set $d "k" (${STEP}) }}{{ .name }}`, {
      name: "still",
    });
    expect(out).toEqual([{ text: "still", marks: [] }]);
  });
});

describe("provenance: a call's writes depend only on what that call consumed", () => {
  it("handing the data to an unmarked call in a marked action marks nothing in it", () => {
    const { out } = run(`{{ $c := ${STEP} }}{{ fg $c (get . "label") }}{{ .other }}`, {
      label: "x",
      other: "y",
    });
    expect(out.map((f) => [f.text, f.marks])).toEqual([
      ["x", [STEPPED]],
      ["y", []],
    ]);
  });

  it.each([
    `{{ $p := dict "c" (${STEP}) "row" . }}{{ .name }}`,
    `{{ $l := list (${TWEEN_CALL}) . }}{{ .name }}`,
    `{{ $c := ${STEP} }}{{ $s := printf "%v %v" $c . }}{{ .name }}`,
    `{{ define "row" }}{{ .row.name }}{{ end }}{{ $c := ${STEP} }}{{ template "row" (dict "c" $c "row" .) }}{{ .name }}`,
  ])("a call that declares no writes changes nothing a later read sees: %s", (src) => {
    const { out } = run(src, { name: "still" });
    expect(out.at(-1)).toEqual({ text: "still", marks: [] });
  });
});

describe("provenance: the obligations a func author can meet", () => {
  it("a func that stores what it is handed declares the write, and the store is reported", () => {
    const { out, decided } = run(`{{ $_ := remember (${STEP}) }}{{ recall }}`);
    expect(decided).toEqual([[STEPPED]]);
    expect(out.at(-1)?.text).toBe("#ff0000");
  });

  it("a carrier hidden inside a func's return is named where an operand reaches it", () => {
    expect(() => run("{{ (box).c }}")).toThrow(/marked\(\) value reached the template/);
  });

  it.each([
    "{{ box }}",
    "{{ $b := box }}{{ $b }}",
    '{{ printf "%v" (box) }}',
    "{{ (box).c.d }}",
    "{{ eq (box) (box) }}",
  ])("a nested carrier stays opaque: its value never reaches output: %s", (src) => {
    const text = run(src)
      .out.map((f) => f.text)
      .join("");
    expect(text).not.toContain("#ff0000");
    expect(
      run(src)
        .out.map((f) => f.text)
        .join(""),
    ).toBe(text);
  });

  it("a func that returns a nested carrier on its own reads it with its marks", () => {
    expect(run('{{ get (box) "c" }}').out).toEqual([{ text: "#ff0000", marks: [STEPPED] }]);
  });

  it("unmarked lets a func build on another marking func's result", () => {
    expect(run("{{ clamp }}").out).toEqual([{ text: "0.1", marks: [TWEEN] }]);
  });
});

describe("provenance: every report to `decided` carries the arms it sits in", () => {
  it("a decision inside a marked arm reports that arm's marks", () => {
    const { decided } = run(`{{ if ${STEP} }}{{ if true }}x{{ end }}{{ end }}`);
    expect(decided).toEqual([[STEPPED], [STEPPED]]);
  });
});

describe("provenance: a pipe that throws reports what it read through `decided`", () => {
  it("a func whose failure depends on a mark throws it marked", () => {
    const decided: unknown[][] = [];
    const tpl = engine({ decided }).parse('{{ strictStep 1 "nope" 1 "#0000ff" }}');
    expect(() => tpl.evaluate({})).toThrow(/bad colour nope/);
    expect(decided).toEqual([[STEPPED]]);
  });

  it("a throw while lifting the value reports too", () => {
    const decided: unknown[][] = [];
    const strict = createEngine<Frag>({
      isT: (v): v is Frag => typeof v === "object" && v !== null && "text" in v,
      fromString: (text) => {
        if (text === "BAD") throw new Error("bad markup");
        return { text };
      },
      funcs: animated(true),
      decided: (marks) => {
        decided.push([...marks]);
      },
    });
    expect(() => strict.parse(`{{ ${STEP.replace('"#ff0000"', '"BAD"')} }}`).evaluate({})).toThrow(
      /bad markup/,
    );
    expect(decided).toEqual([[STEPPED]]);
  });

  it("a func that runs code it was handed declares the write", () => {
    const { decided } = run(`{{ $d := dict }}{{ $_ := apply .put $d "k" (${STEP}) }}{{ $d.k }}`, {
      put: (d: Record<string, unknown>, k: string, v: unknown) => {
        d[k] = v;
        return "";
      },
    });
    expect(decided).toEqual([[STEPPED]]);
  });

  it("the error may clear when the mark changes", () => {
    const decided: unknown[][] = [];
    const tpl = engine({ decided }).parse(`{{ index (list 1 2) (int (stepped 1 "5" 1 "0")) }}`);
    expect(() => tpl.evaluate({})).toThrow(/index out of range/);
    expect(decided).toEqual([[STEPPED]]);
  });
});

describe("provenance: a control pipe reports its marks through `decided`", () => {
  it("whichever arm is taken — here the empty one", () => {
    const { out, decided } = run("{{ if gt (loop 2 0) 0.5 }}x{{ end }}still");
    expect(decided).toEqual([[LOOP]]);
    expect(out).toEqual([{ text: "still", marks: [] }]);
  });

  it("a range that runs no iteration", () => {
    const { out, decided } = run(`{{ range $i := until (int (${TWEEN_CALL})) }}x{{ end }}`);
    expect(decided).toEqual([[TWEEN]]);
    expect(out).toEqual([]);
  });

  it("a `with` whose value is empty", () => {
    const { decided } = run("{{ with eq (loop 2 0) 9.0 }}x{{ end }}");
    expect(decided).toEqual([[LOOP]]);
  });
});

describe("provenance changes nothing it does not report", () => {
  const sources = [
    `{{ $c := ${STEP} }}{{ fg $c "x" }} {{ printf "%d" (add 1 (${TWEEN_CALL})) }}`,
    `{{ range $i := until 3 }}{{ $i }}{{ end }}{{ if gt (loop 2 0) 0.5 }}x{{ end }}still`,
    `{{ define "paint" }}{{ fg . "x" }}{{ end }}{{ template "paint" (${STEP}) }}`,
  ];

  it.each(sources)("marking without hooks renders what not marking renders: %s", (src) => {
    const marking = engine({ hooks: false }).parse(src).evaluate({});
    const plain = engine({ mark: false, hooks: false }).parse(src).evaluate({});
    expect(marking).toEqual(plain);
    expect(marking.every((f) => !("marks" in f))).toBe(true);
  });

  it.each(sources)("static facts do not see marks: %s", (src) => {
    const a = engine().parse(src);
    const b = engine({ mark: false, hooks: false }).parse(src);
    expect(a.referencedCalls()).toEqual(b.referencedCalls());
    expect(a.referencedFunctions()).toEqual(b.referencedFunctions());
  });

  it("nested carriers flatten into one call's marks", () => {
    const e = createEngine<string>({
      fromString: (s) => s,
      emitted: (v, marks) => `${v}:${[...marks].join(",")}`,
      funcs: {
        twice: { fn: () => marked(marked("v", "a"), "b"), argTypes: [], arity: { kind: "exact" } },
      },
    });
    expect(e.parse("{{ twice }}").evaluate({})).toEqual(["v:a,b"]);
  });
});

// rich-js's styling funcs: the colour styles the result and the child is
// its content, so a mark on the colour cannot change the emitted text.
interface Styled extends Frag {
  readonly bold?: boolean;
  readonly styleOnly?: readonly unknown[];
}
const textOf = (child: unknown): string =>
  typeof child === "string" ? child : (child as Frag).text;

function styling(): FuncMap {
  return {
    fg: {
      fn: (colour: string, child: unknown): Styled => ({ text: textOf(child), fg: colour }),
      argTypes: [
        { type: "string", role: "style" },
        { type: "value", role: "content" },
      ],
      arity: { kind: "exact" },
    },
    bold: {
      fn: (child: unknown): Styled => ({ text: textOf(child), bold: true }),
      argTypes: [{ type: "value", role: "content" }],
      arity: { kind: "exact" },
    },
    uppercase: {
      fn: (child: unknown): Styled => ({ text: textOf(child).toUpperCase() }),
      argTypes: [{ type: "value", role: "content" }],
      arity: { kind: "exact" },
    },
    // child, then any number of colours: the repeating slot is "style".
    tint: {
      fn: (child: unknown, ...colours: string[]): Styled => ({
        text: textOf(child),
        fg: colours.join(" "),
      }),
      argTypes: [
        { type: "value", role: "content" },
        { type: "string", role: "style" },
      ],
      arity: { kind: "variadic" },
    },
    // A black run is the bare text, whose fields live on its prototype: the
    // same text with no own keys, so a range over it runs no iteration.
    faint: {
      fn: (colour: string, child: unknown): Styled =>
        colour === "#000000"
          ? (Object.create({ text: textOf(child) }) as Styled)
          : { text: textOf(child), fg: colour },
      argTypes: [
        { type: "string", role: "style" },
        { type: "value", role: "content" },
      ],
      arity: { kind: "exact" },
    },
    // colour, text, colour, text …: the cycle alternates "style", "content".
    runs: {
      fn: (...pairs: unknown[]): Styled => ({
        text: pairs
          .filter((_, i) => i % 2 === 1)
          .map(textOf)
          .join(""),
      }),
      argTypes: [
        { type: "string", role: "style" },
        { type: "value", role: "content" },
      ],
      arity: { kind: "alternating", minimum: 2 },
    },
  };
}

function runStyled(src: string, scope: unknown = {}) {
  const decided: unknown[][] = [];
  const out = createEngine<Styled>({
    fromString: (s) => ({ text: s }),
    toString: (f) => f.text,
    isT: isFrag,
    concat: (parts) => ({ text: parts.map((p) => p.text).join("") }),
    funcs: { ...funcs(true), ...styling() },
    emitted: (value, marks, styleOnly) => ({
      ...value,
      marks: [...marks],
      styleOnly: [...styleOnly],
    }),
    decided: (marks) => {
      decided.push([...marks]);
    },
  })
    .parse(src)
    .evaluate(scope);
  return { out, decided };
}

// The emission's marks split into those that may change its text and those that cannot.
function sides(f: Styled | undefined) {
  const style = new Set(f?.styleOnly);
  return {
    text: new Set((f?.marks ?? []).filter((m) => !style.has(m))),
    style,
  };
}

describe("provenance: a mark that reaches an emission only through a style argument cannot change its text", () => {
  it.each([
    `{{ fg (${STEP}) "x" }}`,
    `{{ "x" | fg (${STEP}) }}`,
    `{{ bold (fg (${STEP}) "x") }}`,
    `{{ fg (${STEP}) "x" | bold }}`,
    `{{ $c := ${STEP} }}{{ fg $c "x" }}`,
    // The colour's own text changes with the mark; the result's does not.
    `{{ fg (printf "%s" (${STEP})) "x" }}`,
    // A variable holding the styled value is the value itself.
    `{{ $s := fg (${STEP}) "x" }}{{ $s }}`,
    `{{ define "t" }}{{ . }}{{ end }}{{ template "t" (fg (${STEP}) "x") }}`,
    `{{ define "t" }}{{ fg (${STEP}) "x" }}{{ end }}{{ include "t" . }}`,
    `{{ tint "x" "#fff" (${STEP}) }}`,
    `{{ runs "#fff" "a" (${STEP}) "b" }}`,
  ])("%s", (src) => {
    const { out } = runStyled(src);
    expect(out.at(-1)?.text).toMatch(/^(x|ab)$/);
    expect(sides(out.at(-1))).toEqual({ text: new Set(), style: new Set([STEPPED]) });
  });

  it("content can transform the text independently of its style", () => {
    const { out } = runStyled(`{{ uppercase (fg (${STEP}) "x") }}`);
    expect(out[0]?.text).toBe("X");
    expect(sides(out[0])).toEqual({ text: new Set(), style: new Set([STEPPED]) });
  });

  it("each mark keeps its own side when both reach one emission", () => {
    const { out } = runStyled(`{{ runs (${STEP}) "a" "#fff" (printf "%.1f" (loop 2 0)) }}`);
    expect(sides(out[0])).toEqual({ text: new Set([LOOP]), style: new Set([STEPPED]) });
  });

  it("nested style arguments are all style", () => {
    const { out } = runStyled(`{{ fg (${STEP}) (fg (printf "%v" (loop 2 0)) "x") }}`);
    expect(sides(out[0])).toEqual({ text: new Set(), style: new Set([STEPPED, LOOP]) });
  });

  it("a decision still reports every mark its pipe read", () => {
    const { decided } = runStyled(`{{ if fg (${STEP}) "x" }}y{{ end }}`);
    expect(decided).toEqual([[STEPPED]]);
  });

  it("a write reports a styled value's marks", () => {
    const { decided } = runStyled(`{{ $d := dict }}{{ $_ := set $d "k" (fg (${STEP}) "x") }}`);
    expect(decided).toEqual([[STEPPED]]);
  });
});

describe("provenance: a mark that may change the text is reported as reaching it", () => {
  it.each([
    `{{ eq (${STEP}) "#ff0000" }}`,
    `{{ printf "%s" (${STEP}) }}`,
    `{{ $c := ${STEP} }}{{ $c }}`,
    `{{ if eq (${STEP}) "#ff0000" }}{{ fg "#fff" "x" }}{{ end }}`,
    `{{ if fg (${STEP}) "x" }}y{{ end }}`,
    `{{ with fg (${STEP}) "x" }}{{ . }}{{ end }}`,
    `{{ len (fg (${STEP}) "x") }}`,
    `{{ printf "%v" (fg (${STEP}) "x") }}`,
    `{{ default "y" (fg (${STEP}) "x") }}`,
    // A field of the styled value can be what styled it.
    `{{ (fg (${STEP}) "x").fg }}`,
    `{{ $s := fg (${STEP}) "x" }}{{ $s.fg }}`,
    `{{ define "t" }}{{ .fg }}{{ end }}{{ template "t" (fg (${STEP}) "x") }}`,
    // One path that may change the text is enough.
    `{{ fg (${STEP}) (${STEP}) }}`,
    // A variable declared inside a style argument is the colour itself.
    `{{ fg ($c := ${STEP}) "x" }}{{ $c }}`,
    // Whether $x ends as the whole value or its last field hangs on the value's shape.
    `{{ $x := "" }}{{ range $x = fg (${STEP}) "" }}{{ end }}{{ $x }}`,
    // Here the range runs no iteration, so $x is the whole value; at a red
    // step it would be the colour.
    `{{ $x := "" }}{{ range $x = faint (stepped 0.1 "#ff0000" 1 "#0000ff") "x" }}{{ end }}{{ $x }}`,
  ])("%s", (src) => {
    const { out } = runStyled(src, {});
    expect(sides(out.at(-1))).toEqual({ text: new Set([STEPPED]), style: new Set() });
  });
});

describe("provenance: registrations that declare no roles report as before", () => {
  // The existing cases above pin `marks` for funcs with no roles; this pins
  // that the new side stays empty for them, the styling shape included.
  it.each([
    `{{ fg (${STEP}) "x" }}`,
    `{{ $c := ${STEP} }}{{ $c }}`,
    `{{ define "t" }}{{ fg . "x" }}{{ end }}{{ include "t" (${STEP}) }}`,
    `{{ if gt (loop 2 0) 0.0 }}{{ fg "#fff" "x" }}{{ end }}`,
  ])("every mark is on the text side: %s", (src) => {
    const seen: { marks: unknown[]; styleOnly: unknown[] }[] = [];
    createEngine<Frag>({
      fromString: (s) => ({ text: s }),
      toString: (f) => f.text,
      isT: isFrag,
      concat: (parts) => ({ text: parts.map((p) => p.text).join("") }),
      funcs: funcs(true),
      emitted: (value, marks, styleOnly) => {
        seen.push({ marks: [...marks], styleOnly: [...styleOnly] });
        return value;
      },
    })
      .parse(src)
      .evaluate({});
    expect(seen.at(-1)?.marks.length).toBe(1);
    expect(seen.every((s) => s.styleOnly.length === 0)).toBe(true);
  });
});

describe("a primary takes no piped argument, as in Go", () => {
  it.each(['{{ "a" | . }}', '{{ "a" | .X }}', '{{ $y := 1 }}{{ "a" | $y }}'])("%s", (src) => {
    expect(() => run(src, { X: "x" })).toThrow(/only functions take arguments/);
  });
});

describe("argument roles are checked when the engine is built", () => {
  const build = (fn: Partial<FuncMap[string]>) => () =>
    createEngine<string>({
      fromString: (s) => s,
      funcs: {
        f: { fn: () => "", argTypes: ["string", "value"], arity: { kind: "exact" }, ...fn },
      },
    });

  it("only the declared roles", () => {
    expect(build({ argTypes: ["string", { type: "value", role: "colour" as never }] })).toThrow(
      'EngineConfig.funcs.f: argTypes[1].role is "colour", which is not an ArgRole; declare one of style, content',
    );
  });

  it("a slot's type is checked inside a role", () => {
    expect(build({ argTypes: [{ type: "number" as never, role: "style" }, "value"] })).toThrow(
      /argTypes\[0\]\.type is "number", which is not an ArgType/,
    );
  });

  it("a slot that is neither a type nor a typed role is refused by name", () => {
    expect(build({ argTypes: [null as never, "value"] })).toThrow(
      /^EngineConfig\.funcs\.f: argTypes\[0\] is null, which is not an ArgType/,
    );
  });

  it("a slot with no role is written as its bare type", () => {
    expect(build({ argTypes: [{ type: "string", role: "computed" as never }, "value"] })).toThrow(
      /argTypes\[0\]\.role is "computed", which is not an ArgRole/,
    );
  });

  it("a hole in the slots is refused", () => {
    const holed = new Array(2) as FuncMap[string]["argTypes"][number][];
    holed[1] = "value";
    expect(build({ argTypes: holed })).toThrow(
      /argTypes\[0\] is undefined, which is not an ArgType/,
    );
  });

  it("include takes none: its name argument chooses the text", () => {
    expect(build({ ...include, argTypes: [{ type: "string", role: "style" }, "value"] })).toThrow(
      /include declares no argument roles/,
    );
  });
});

describe("a call's argument count is refused before any argument runs", () => {
  it("a marked piped value into a call with too many arguments is a count error", () => {
    const decided: unknown[][] = [];
    expect(() => engine({ decided }).parse(`{{ ${STEP} | fg "#fff" "x" }}`).evaluate({})).toThrow(
      /wrong number of args for fg: want 2 got 3/,
    );
    // A count error is static: no mark can clear it.
    expect(decided).toEqual([[]]);
  });

  it("as Go does: the surplus write never happens", () => {
    const { decided } = { decided: [] as unknown[][] };
    const e = engine({ decided });
    const data: Record<string, unknown> = {};
    expect(() => e.parse(`{{ fg "#fff" "x" (set . "k" (${STEP})) }}`).evaluate(data)).toThrow(
      /wrong number of args for fg/,
    );
    expect(data).toEqual({});
    expect(decided).toEqual([[]]);
  });
});

describe("partial style sinks", () => {
  function host() {
    let number = 250;
    let calls = 0;
    const wakes: unknown[] = [];
    const painted: unknown[] = [];
    const accepts = (s: string, unary = true) =>
      unary === true && /^(bold )?(red|blue|color\(250\))$/.test(s);
    const engine = createEngine<string>({
      fromString: (s) => s,
      funcs: {
        palette: {
          fn: () => markedStrings("red", ["red", "blue"], STEPPED),
          argTypes: [],
          arity: { kind: "exact" },
        },
        number: { fn: () => marked(number, TWEEN), argTypes: [], arity: { kind: "exact" } },
        opaque: {
          fn: (s: string) => {
            calls++;
            return s;
          },
          argTypes: ["string"],
          arity: { kind: "exact" },
        },
        paint: {
          fn: (s: string) => {
            if (!accepts(s)) throw new Error("invalid paint");
            return "x";
          },
          argTypes: [{ type: "string", role: "style", accepts }],
          arity: { kind: "exact" },
        },
      },
      emitted: (s, marks, styleOnly) => {
        for (const m of marks) if (styleOnly.has(m)) painted.push(m);
        return s;
      },
      decided: (marks) => wakes.push(...marks),
    });
    return {
      run: (src: string) => engine.parse(src).evaluate({}),
      wakes,
      painted,
      advance: () => {
        number = 256;
      },
      calls: () => calls,
    };
  }
  it.each([
    "{{ paint (palette) }}",
    '{{ $c := palette }}{{ paint (printf "bold %s" $c) }}',
    '{{ define "show" }}{{ . | paint }}{{ end }}{{ template "show" (palette) }}',
  ])("keeps the accepted domain on the cells: %s", (src) => {
    const h = host();
    expect(h.run(src)).toEqual(["x"]);
    expect(h.wakes).toEqual([]);
    expect(h.painted).toEqual([STEPPED]);
  });
  it("reports a numeric dependency on the successful frame before parse failure", () => {
    const h = host();
    const src = '{{ $unused := paint (printf "color(%.0f)" (number)) }}';
    expect(h.run(src)).toEqual([]);
    expect(h.wakes).toContain(TWEEN);
    h.advance();
    expect(() => h.run(src)).toThrow("invalid paint");
  });
  it("discards a proof after an unknown transformation without replaying it", () => {
    const h = host();
    expect(h.run("{{ paint (opaque (palette)) }}")).toEqual(["x"]);
    expect(h.calls()).toBe(1);
    expect(h.wakes).toContain(STEPPED);
  });
});
