import { describe, expect, it } from "vitest";
import {
  createEngine,
  EvalError,
  FailError,
  FuncNotFoundError,
  include,
  marked,
  sprigDicts,
  sprigFlow,
  sprigLists,
  sprigMath,
  sprigStrings,
  TypeMismatchError,
} from "../index.js";

const stringEngine = (funcs = {}) =>
  createEngine<string>({ fromString: (s) => s, funcs: { ...sprigStrings(), include, ...funcs } });

function thrown(f: () => unknown): unknown {
  try {
    f();
  } catch (e) {
    return e;
  }
  throw new Error("expected a throw");
}

describe("include", () => {
  it("is opt-in: an engine that did not register it has no such func", () => {
    const engine = createEngine<string>({ fromString: (s) => s });
    const e = thrown(() =>
      engine.parse('{{ define "x" }}x{{ end }}{{ include "x" . }}').evaluate({}),
    );
    expect(e).toBeInstanceOf(FuncNotFoundError);
  });

  it("works under any registered name, because the evaluator knows the func, not the name", () => {
    const engine = createEngine<string>({ fromString: (s) => s, funcs: { partial: include } });
    const out = engine.parse('{{ define "x" }}<{{ . }}>{{ end }}{{ partial "x" 1 }}').evaluate({});
    expect(out.join("")).toBe("<1>");
  });

  it("prints a plain object as Go's %v on a string engine, as template does", () => {
    const body = '{{ define "x" }}{{ . }}{{ end }}';
    const scope = { m: { a: 1 } };
    const engine = stringEngine();
    expect(engine.parse(`${body}{{ include "x" .m }}`).evaluate(scope).join("")).toBe("map[a:1]");
    expect(engine.parse(`${body}{{ template "x" .m }}`).evaluate(scope).join("")).toBe("map[a:1]");
  });

  it("returns one string, so the action emits once", () => {
    const out = stringEngine()
      .parse('{{ define "x" }}a{{ . }}b{{ end }}{{ include "x" 1 }}')
      .evaluate({});
    expect(out).toEqual(["a1b"]);
  });

  it("renders a define inherited from another parse", () => {
    const engine = stringEngine();
    const helpers = engine.parse('{{ define "shout" }}{{ upper . }}!{{ end }}').defines();
    const out = engine
      .parse('{{ include "shout" .name | lower }}', helpers)
      .evaluate({ name: "hi" });
    expect(out.join("")).toBe("hi!");
  });

  it("does not let the body see the caller's variables", () => {
    const e = thrown(() =>
      stringEngine()
        .parse('{{ define "x" }}{{ $v }}{{ end }}{{ $v := 1 }}{{ include "x" . }}')
        .evaluate({}),
    );
    expect((e as EvalError).message).toContain("undefined variable: $v");
  });

  it("matches a copy of the registration, not only the exported object", () => {
    const engine = createEngine<string>({ fromString: (s) => s, funcs: { inc: { ...include } } });
    const out = engine.parse('{{ define "x" }}<{{ . }}>{{ end }}{{ inc "x" 1 }}').evaluate({});
    expect(out.join("")).toBe("<1>");
  });

  it("turns unbounded recursion into one error naming the define", () => {
    const e = thrown(() =>
      stringEngine()
        .parse('{{ define "r" }}{{ include "r" . }}{{ end }}{{ include "r" . }}')
        .evaluate({}),
    ) as EvalError;
    expect(e).toBeInstanceOf(EvalError);
    expect(e.message).toMatch(
      /^error calling include "r": template "r": nesting depth \d+ exceeds the host's stack$/,
    );
  });

  it("leaves a fail whose text mentions the call stack as the fail it is", () => {
    const e = thrown(() =>
      stringEngine({ ...sprigFlow() })
        .parse('{{ define "a" }}{{ fail "call stack broken" }}{{ end }}{{ template "a" . }}')
        .evaluate({}),
    ) as FailError;
    expect(e).toBeInstanceOf(FailError);
    expect(e.message).toBe("call stack broken");
  });

  it("names the func as it was registered in a body error", () => {
    const e = thrown(() =>
      createEngine<string>({ fromString: (s) => s, funcs: { ...sprigFlow(), partial: include } })
        .parse('{{ define "a" }}{{ fail "x" }}{{ end }}{{ partial "a" . }}')
        .evaluate({}),
    ) as FailError;
    expect(e.message).toBe('error calling partial "a": x');
  });

  it("turns unbounded {{ template }} recursion into the same error", () => {
    const e = thrown(() =>
      stringEngine()
        .parse('{{ define "r" }}{{ template "r" . }}{{ end }}{{ template "r" . }}')
        .evaluate({}),
    ) as EvalError;
    expect(e.message).toMatch(/^template "r": nesting depth \d+ exceeds the host's stack$/);
  });

  it("recurses as deep as the data does, with no cap of its own", () => {
    const src =
      '{{ define "n" }}{{ if . }}{{ range $i := until 1 }}{{ with $ }}x{{ include "n" (sub . 1) }}{{ end }}{{ end }}{{ end }}{{ end }}{{ include "n" 150 | len }}';
    const engine = createEngine<string>({
      fromString: (s) => s,
      funcs: {
        ...sprigStrings(),
        ...sprigLists(),
        ...sprigMath(),
        include,
        len: {
          fn: (s: string) => String(s.length),
          argTypes: ["string"],
          arity: { kind: "exact" },
        },
      },
    });
    expect(engine.parse(src).evaluate({}).join("")).toBe("150");
  });

  it("fails on an undefined name with an error at the call that names it", () => {
    const src = 'ok {{ include "nope" . }}';
    const e = thrown(() => stringEngine().parse(src).evaluate({}));
    expect(e).toBeInstanceOf(EvalError);
    expect((e as EvalError).message).toContain('template "nope" is not defined');
    expect((e as EvalError).pos.offset).toBe(src.indexOf("include"));
  });

  it("reports a body error at the call, with the body's own error as the cause", () => {
    const engine = stringEngine();
    const preamble = '{{ define "boom" }}{{ nosuchfn . }}{{ end }}';
    const helpers = engine.parse(preamble).defines();
    const src = 'top {{ include "boom" . }}';
    const e = thrown(() => engine.parse(src, helpers).evaluate({})) as EvalError;
    expect(e.message).toBe('error calling include "boom": function "nosuchfn" is not registered');
    expect(e.pos.offset).toBe(src.indexOf("include"));
    expect(e.source).toBe(src);
    expect(e.cause).toBeInstanceOf(FuncNotFoundError);
    expect((e.cause as FuncNotFoundError).source).toBe(preamble);
  });

  it("keeps the location of a fail inside an inherited body", () => {
    const engine = stringEngine({ ...sprigFlow() });
    const preamble = '{{ define "f" }}xx{{ fail "boom" }}{{ end }}';
    const helpers = engine.parse(preamble).defines();
    const e = thrown(() =>
      engine.parse('top {{ include "f" . }}', helpers).evaluate({}),
    ) as EvalError;
    // The template's own refusal stays a FailError through the include.
    expect(e).toBeInstanceOf(FailError);
    expect(e.message).toBe('error calling include "f": boom');
    const cause = e.cause as FailError;
    expect(cause).toBeInstanceOf(FailError);
    expect(cause.pos.offset).toBe(preamble.indexOf("fail"));
    expect(cause.source).toBe(preamble);
  });

  it("keeps the location of a type mismatch inside the body", () => {
    const src = '{{ define "t" }}yy{{ upper 1 }}{{ end }}top {{ include "t" . }}';
    const e = thrown(() => stringEngine().parse(src).evaluate({})) as EvalError;
    expect(e.cause).toBeInstanceOf(TypeMismatchError);
    expect((e.cause as TypeMismatchError).pos.offset).toBe(src.indexOf("upper"));
  });

  describe("provenance", () => {
    const PULSE = Symbol("pulse");
    const pulse = { fn: () => marked("p", PULSE), argTypes: [], arity: { kind: "exact" } as const };

    function emissions(src: string): ReadonlySet<unknown>[] {
      const seen: ReadonlySet<unknown>[] = [];
      createEngine<string>({
        fromString: (s) => s,
        funcs: { include, pulse },
        emitted: (value, marks) => {
          seen.push(marks);
          return value;
        },
      })
        .parse(src)
        .evaluate({});
      return seen;
    }

    it("a mark read inside the body reaches the include's emission", () => {
      const seen = emissions('{{ define "x" }}a{{ pulse }}{{ end }}{{ include "x" . }}');
      // The body's fragments are captured, not emitted: only the include's
      // own action reaches `emitted`.
      expect(seen).toHaveLength(1);
      expect(seen[0]?.has(PULSE)).toBe(true);
    });

    it("a mark on the data argument reaches the include's emission", () => {
      const seen = emissions('{{ define "x" }}{{ . }}{{ end }}{{ include "x" pulse }}');
      expect(seen[0]?.has(PULSE)).toBe(true);
    });

    it("a decision in the body reaches the result even when its arm emits nothing", () => {
      const seen = emissions(
        '{{ define "b" }}{{ if pulse }}x{{ end }}{{ end }}{{ include "b" . }}',
      );
      expect(seen[0]?.has(PULSE)).toBe(true);
    });

    it("a mark the body reads does not leak into the body's dot", () => {
      const decided: ReadonlySet<unknown>[] = [];
      createEngine<string>({
        fromString: (s) => s,
        funcs: { include, pulse },
        decided: (marks) => decided.push(marks),
      })
        .parse('{{ define "x" }}{{ pulse }}{{ if . }}y{{ end }}{{ end }}{{ include "x" true }}')
        .evaluate({});
      expect(decided.some((m) => m.has(PULSE))).toBe(false);
    });

    it("an include that reads nothing marked carries no mark", () => {
      const seen = emissions('{{ define "x" }}plain{{ end }}{{ include "x" . }}');
      expect(seen[0]?.size).toBe(0);
    });
  });

  describe("with a non-string T", () => {
    interface Range {
      readonly text: string;
      readonly style?: string;
      readonly href?: string;
    }
    interface RichText {
      readonly text: string;
      readonly ranges: readonly {
        readonly start: number;
        readonly end: number;
        readonly value: Range;
      }[];
    }
    const isRichText = (v: unknown): v is RichText =>
      typeof v === "object" && v !== null && "ranges" in v && "text" in v;
    const rich = (...values: Range[]): RichText => {
      let offset = 0;
      const ranges = values.map((value) => {
        const range = { start: offset, end: offset + value.text.length, value };
        offset = range.end;
        return range;
      });
      return { text: values.map((value) => value.text).join(""), ranges };
    };
    const concat = (parts: readonly RichText[]): RichText => {
      const ranges: { start: number; end: number; value: Range }[] = [];
      let offset = 0;
      for (const part of parts) {
        for (const range of part.ranges) {
          ranges.push({ start: offset + range.start, end: offset + range.end, value: range.value });
        }
        offset += part.text.length;
      }
      return { text: parts.map((part) => part.text).join(""), ranges };
    };

    it("returns the empty string when the define emits no fragments", () => {
      const template = stringEngine().parse('{{ define "x" }}{{ end }}{{ include "x" . }}');
      expect(template.evaluate({})).toEqual([""]);
    });

    it("uses the same string conversion for raw inputs with or without a composer", () => {
      for (const config of [{}, { concat: (parts: readonly string[]) => parts.join("") }]) {
        const engine = createEngine<string>({
          ...config,
          fromString: (text) => `[${text}]`,
          funcs: {
            include,
            inspect: {
              fn: (text: string) => text === "[raw]",
              argTypes: ["liftable"],
              arity: { kind: "exact" },
            },
            captured: {
              fn: (text: string) => text === "[raw]",
              argTypes: ["T"],
              arity: { kind: "exact" },
            },
          },
        });
        const template = engine.parse(
          '{{ define "item" }}{{ . }}{{ end }}{{ . }}{{ inspect . }}{{ include "item" . | captured }}',
        );
        expect(template.evaluate("raw")).toEqual(["[raw]", "[true]", "[true]"]);
      }
    });

    it("round-trips normalized primitive output through nested captures and liftable slots", () => {
      const engine = createEngine<string>({
        fromString: (text) => text.toUpperCase(),
        concat: (parts) => parts.join(""),
        funcs: {
          include,
          identity: { fn: (value) => value, argTypes: ["liftable"], arity: { kind: "exact" } },
        },
      });
      const template = engine.parse(
        '{{ define "item" }}a{{ end }}{{ define "nested" }}{{ include "item" . | identity }}{{ end }}' +
          '{{ $value := include "nested" . }}{{ $value }}',
      );
      expect(template.evaluate({})).toEqual(["A"]);
    });

    it("tests a native string by its own length with an explicit composer", () => {
      const engine = createEngine<string>({
        fromString: (text) => text,
        concat: (parts) => parts.join(""),
        toString: (text) => JSON.stringify(text),
        funcs: { include },
      });
      const template = engine.parse(
        '{{ define "x" }}{{ . }}{{ end }}{{ with include "x" . }}{{ . }}{{ else }}empty{{ end }}',
      );
      expect(template.evaluate("")).toEqual(["empty"]);
      expect(template.evaluate("x")).toEqual(["x"]);
    });

    it.each([
      ["empty", "", ""],
      ["astral code point", "🚀", ""],
      ["surrogate pair split across parts", "\uD83D", "\uDE80"],
      ["lone high surrogate", "\uD83D", "x"],
      ["lone low surrogate", "\uDE80", "x"],
      ["combining sequence", "e", "\u0301"],
      ["formatting escapes", "\u001b[1m", "Bash\u001b[0m\n"],
    ])("the default string concat preserves %s exactly", (_name, left, right) => {
      const engine = createEngine<string>({ fromString: (text) => text, funcs: { include } });
      const out = engine
        .parse('{{ define "x" }}{{ .left }}{{ .right }}{{ end }}{{ include "x" . }}')
        .evaluate({ left, right });
      expect(out).toEqual([left + right]);
    });

    it("captures typed output with concat without flattening through toString", () => {
      let flattened = 0;
      const engine = createEngine<RichText>({
        fromString: (text) => rich({ text }),
        concat,
        toString: (value) => {
          flattened++;
          return value.text;
        },
        isT: isRichText,
        funcs: { include },
      });
      const out = engine
        .parse(
          '{{ define "x" }}before {{ . }} after{{ end }}{{ $capture := include "x" "text" }}{{ $capture }}',
        )
        .evaluate({});
      expect(out).toEqual([rich({ text: "before " }, { text: "text" }, { text: " after" })]);
      expect(flattened).toBe(0);
    });

    it("concatenates link and style ranges, preserving host metadata through binding and replay", () => {
      const actions = new WeakMap<Range, { readonly action: string }>();
      const strong: Range = { text: "Docs", style: "bold" };
      const link: Range = { text: "Docs", style: "underline", href: "https://example.org/docs" };
      const action = { action: "open-docs" };
      actions.set(link, action);
      const engine = createEngine<RichText>({
        fromString: (text) => rich({ text }),
        concat,
        toString: (value) => value.text,
        isT: isRichText,
        funcs: {
          ...sprigStrings(),
          include,
          strong: {
            fn: () => rich(strong),
            argTypes: [],
            arity: { kind: "exact" },
            returnType: "T",
          },
          linked: { fn: () => rich(link), argTypes: [], arity: { kind: "exact" }, returnType: "T" },
          stylize: {
            fn: (value: RichText) => {
              const ranges = value.ranges.map((range) => {
                const styled = { ...range.value, style: "italic" };
                const metadata = actions.get(range.value);
                if (metadata) actions.set(styled, metadata);
                return { ...range, value: styled };
              });
              return { text: value.text, ranges };
            },
            argTypes: ["T"],
            arity: { kind: "exact" },
            returnType: "T",
          },
          identityString: {
            fn: (value: string) => value,
            argTypes: ["string"],
            arity: { kind: "exact" },
            returnType: "string",
          },
        },
      });
      const defs =
        '{{ define "link" }}{{ linked }}{{ end }}' +
        '{{ define "item" }}before {{ strong }} and {{ template "link" . }} after{{ end }}';
      const direct = concat(engine.parse(`${defs}{{ template "item" . }}`).evaluate({}));
      const replay = engine
        .parse(`${defs}{{ $item := include "item" . }}{{ with $item }}{{ . }}{{ end }}`)
        .evaluate({});
      expect(replay).toEqual([direct]);
      expect(replay[0]?.text).toBe("before Docs and Docs after");
      expect(replay[0]?.ranges).toEqual([
        { start: 0, end: 7, value: { text: "before " } },
        { start: 7, end: 11, value: { text: "Docs", style: "bold" } },
        { start: 11, end: 16, value: { text: " and " } },
        {
          start: 16,
          end: 20,
          value: { text: "Docs", style: "underline", href: "https://example.org/docs" },
        },
        { start: 20, end: 26, value: { text: " after" } },
      ]);
      const linkedRange = replay[0]?.ranges.find((range) => range.value === link);
      expect(linkedRange && actions.get(linkedRange.value)).toBe(action);

      const transformed = engine.parse(`${defs}{{ include "item" . | stylize }}`).evaluate({})[0];
      expect(transformed?.ranges.map(({ value }) => value.style)).toEqual([
        "italic",
        "italic",
        "italic",
        "italic",
        "italic",
      ]);
      const transformedLink = transformed?.ranges.find((range) => range.value.href);
      expect(transformedLink?.value.href).toBe("https://example.org/docs");
      expect(transformedLink && actions.get(transformedLink.value)).toBe(action);

      const projected = engine
        .parse(`${defs}{{ include "item" . | toString | upper }}`)
        .evaluate({});
      expect(concat(projected).text).toBe("BEFORE DOCS AND DOCS AFTER");
      const sameText = engine
        .parse(`${defs}{{ include "item" . | toString | identityString }}`)
        .evaluate({});
      expect(concat(sameText)).toEqual(rich({ text: "before Docs and Docs after" }));
      expect(() => engine.parse(`${defs}{{ include "item" . | upper }}`).evaluate({})).toThrow(
        TypeMismatchError,
      );
    });

    it("keeps primitive strings available to strict and unknown host arguments", () => {
      const engine = createEngine<RichText>({
        fromString: (text) => rich({ text }),
        concat,
        toString: (value) => value.text,
        isT: isRichText,
        funcs: {
          include,
          strict: {
            fn: (value: string) => `strict:${value}`,
            argTypes: ["string"],
            arity: { kind: "exact" },
            returnType: "string",
          },
          inspect: {
            fn: (value: unknown) => `unknown:${typeof value}:${String(value)}`,
            argTypes: ["value"],
            arity: { kind: "exact" },
            returnType: "string",
          },
        },
      });
      const out = engine
        .parse('{{ define "x" }}{{ . | strict }};{{ . | inspect }}{{ end }}{{ include "x" . }}')
        .evaluate("alpha");
      expect(concat(out).text).toBe("strict:alpha;unknown:string:alpha");
    });

    it("uses toString only to decide whether bound captures are empty", () => {
      const blank: RichText = rich({ text: "", style: "italic" });
      const engine = createEngine<RichText>({
        fromString: (text) => rich({ text }),
        concat,
        toString: (value) => value.text,
        isT: isRichText,
        funcs: {
          include,
          blank: { fn: () => blank, argTypes: [], arity: { kind: "exact" }, returnType: "T" },
        },
      });
      const out = engine
        .parse(
          '{{ define "empty" }}{{ end }}{{ define "blank" }}{{ blank }}{{ end }}{{ define "present" }}{{ blank }}x{{ end }}' +
            '{{ $empty := include "empty" . }}{{ $blank := include "blank" . }}{{ $present := include "present" . }}' +
            "{{ if $empty }}bad{{ else }}empty-if{{ end }}|" +
            "{{ with $empty }}bad{{ else }}empty-with{{ end }}|" +
            "{{ if $blank }}bad{{ else }}blank-if{{ end }}|" +
            "{{ with $blank }}bad{{ else }}blank-with{{ end }}|" +
            "{{ if $present }}present-if{{ else }}bad{{ end }}|" +
            "{{ with $present }}{{ . }}{{ else }}bad{{ end }}",
        )
        .evaluate({});
      expect(concat(out).text).toBe("empty-if|empty-with|blank-if|blank-with|present-if|x");
    });

    it("carries body decision provenance through each bound replay", () => {
      const decisions: ReadonlySet<unknown>[] = [];
      const emissions: ReadonlySet<unknown>[] = [];
      const PULSE = Symbol("rich include decision");
      const pulse = {
        fn: () => marked(true, PULSE),
        argTypes: [],
        arity: { kind: "exact" } as const,
      };
      createEngine<RichText>({
        fromString: (text) => rich({ text }),
        concat,
        toString: (value) => value.text,
        isT: isRichText,
        funcs: { include, pulse },
        decided: (marks) => decisions.push(marks),
        emitted: (value, marks) => {
          emissions.push(marks);
          return value;
        },
      })
        .parse(
          '{{ define "body" }}{{ if pulse }}{{ end }}text{{ end }}{{ $saved := include "body" . }}{{ if $saved }}{{ $saved }}{{ end }}{{ with $saved }}{{ . }}{{ end }}',
        )
        .evaluate({});
      expect(decisions.some((marks) => marks.has(PULSE))).toBe(true);
      expect(emissions).toHaveLength(2);
      expect(emissions.every((marks) => marks.has(PULSE))).toBe(true);
    });

    it("supports nested named calls, range-local captures, and persistence via set", () => {
      const engine = createEngine<RichText>({
        fromString: (text) => rich({ text }),
        concat,
        toString: (value) => value.text,
        isT: isRichText,
        funcs: { ...sprigDicts(), include },
      });
      const src =
        '{{ define "leaf" }}<{{ . }}>{{ end }}{{ define "card" }}[{{ include "leaf" . }}]{{ end }}' +
        '{{ $saved := dict }}{{ range .items }}{{ $_ := set $saved . (include "card" .) }}{{ end }}' +
        '{{ get $saved "A" }}|{{ get $saved "B" }}';
      const out = engine.parse(src).evaluate({ items: ["A", "B"] });
      expect(concat(out)).toEqual({
        text: "[<A>]|[<B>]",
        ranges: [
          { start: 0, end: 1, value: { text: "[" } },
          { start: 1, end: 2, value: { text: "<" } },
          { start: 2, end: 3, value: { text: "A" } },
          { start: 3, end: 4, value: { text: ">" } },
          { start: 4, end: 5, value: { text: "]" } },
          { start: 5, end: 6, value: { text: "|" } },
          { start: 6, end: 7, value: { text: "[" } },
          { start: 7, end: 8, value: { text: "<" } },
          { start: 8, end: 9, value: { text: "B" } },
          { start: 9, end: 10, value: { text: ">" } },
          { start: 10, end: 11, value: { text: "]" } },
        ],
      });
      expect(concat(out).text).toBe("[<A>]|[<B>]");
    });

    it("requires concat for a non-string engine even when the define emits no fragments", () => {
      const engine = createEngine<RichText>({
        fromString: (text) => rich({ text }),
        isT: isRichText,
        funcs: { include },
      });
      expect(() =>
        engine.parse('{{ define "empty" }}{{ end }}{{ include "empty" . }}').evaluate({}),
      ).toThrow("include with non-string output requires EngineConfig.concat");
    });
  });
});
