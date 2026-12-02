import { describe, expect, it, vi } from "vitest";
import {
  createEngine,
  EvalError,
  FailError,
  FuncNotFoundError,
  include,
  includeFragments,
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
    interface Frag {
      readonly text: string;
    }
    const isFrag = (v: unknown): v is Frag => typeof v === "object" && v !== null && "text" in v;
    const src = '{{ define "x" }}a{{ . }}{{ end }}{{ include "x" 1 }}';

    it("flattens the body's fragments with the engine's toString", () => {
      const engine = createEngine<Frag>({
        fromString: (text) => ({ text }),
        toString: (f) => f.text,
        isT: isFrag,
        funcs: { include },
      });
      expect(engine.parse(src).evaluate({})).toEqual([{ text: "a1" }]);
    });

    it("fails loudly when the engine has no toString to flatten them", () => {
      const engine = createEngine<Frag>({
        fromString: (text) => ({ text }),
        isT: isFrag,
        funcs: { include },
      });
      const e = thrown(() => engine.parse(src).evaluate({})) as EvalError;
      expect(e.cause).toBeInstanceOf(TypeMismatchError);
    });
  });

  describe("includeFragments", () => {
    interface Frag {
      readonly text: string;
      readonly style?: string;
    }
    const isFrag = (v: unknown): v is Frag => typeof v === "object" && v !== null && "text" in v;
    const config = {
      fromString: (text: string): Frag => ({ text }),
      toString: (frag: Frag) => frag.text,
      isT: isFrag,
    };
    const PULSE = Symbol("pulse");

    it("replays mixed literal, styled, and linked fragments by identity and order", () => {
      const actions = new WeakMap<object, { readonly href: string }>();
      const bold: Frag = { text: "Bash", style: "bold" };
      const linked: Frag = { text: "Docs", style: "underline" };
      actions.set(linked, { href: "https://example.org/docs" });
      const engine = createEngine<Frag>({
        ...config,
        funcs: { include: includeFragments },
      });
      const scope = { bold, linked };
      const body = '{{ define "item" }}before {{ .bold }} mid {{ .linked }} after{{ end }}';
      const direct = engine.parse(`${body}{{ template "item" . }}`).evaluate(scope);
      const captured = engine
        .parse(`${body}{{ $item := include "item" . }}{{ with $item }}{{ . }}{{ end }}`)
        .evaluate(scope);

      expect(captured).toEqual(direct);
      expect(captured).toHaveLength(5);
      expect(captured[0]).toEqual({ text: "before " });
      expect(captured[1]).toBe(bold);
      expect(captured[2]).toEqual({ text: " mid " });
      expect(captured[3]).toBe(linked);
      expect(actions.get(captured[3] as object)).toEqual({ href: "https://example.org/docs" });
      expect(captured[4]).toEqual({ text: " after" });
    });

    it("uses visible text for empty and present if/with decisions, including empty-label objects", () => {
      const emptyLabel: Frag = { text: "", style: "italic" };
      const engine = createEngine<Frag>({
        ...config,
        funcs: {
          emptyLabel: {
            fn: () => emptyLabel,
            argTypes: [],
            arity: { kind: "exact" },
            returnType: "T",
          },
          include: includeFragments,
        },
      });
      const src =
        '{{ define "empty" }}{{ end }}{{ define "blank" }}{{ emptyLabel }}{{ end }}{{ define "present" }}{{ emptyLabel }}x{{ end }}' +
        '{{ $empty := include "empty" . }}{{ $blank := include "blank" . }}{{ $present := include "present" . }}' +
        "{{ if $empty }}bad{{ else }}empty-if{{ end }}|" +
        "{{ with $empty }}bad{{ else }}empty-with{{ end }}|" +
        "{{ if $blank }}bad{{ else }}blank-if{{ end }}|" +
        "{{ with $blank }}bad{{ else }}blank-with{{ end }}|" +
        "{{ if $present }}present-if{{ else }}bad{{ end }}|" +
        "{{ with $present }}{{ . }}{{ else }}bad{{ end }}";
      const out = engine.parse(src).evaluate({});
      expect(out.map((frag) => frag.text).join("")).toBe(
        "empty-if|empty-with|blank-if|blank-with|present-if|x",
      );
    });

    it("carries aggregate body provenance to decisions and every replay emission", () => {
      const decisions: ReadonlySet<unknown>[] = [];
      const emissions: { value: Frag; marks: ReadonlySet<unknown> }[] = [];
      const pulse = {
        fn: () => marked(true, PULSE),
        argTypes: [],
        arity: { kind: "exact" } as const,
      };
      createEngine<Frag>({
        ...config,
        funcs: {
          pulse,
          include: includeFragments,
        },
        decided: (marks) => decisions.push(marks),
        emitted: (value, marks) => {
          emissions.push({ value, marks });
          return value;
        },
      })
        .parse(
          '{{ define "body" }}{{ if pulse }}{{ end }}a{{ end }}{{ $x := include "body" . }}{{ if $x }}{{ $x }}{{ end }}{{ with $x }}{{ . }}{{ end }}',
        )
        .evaluate({});

      expect(decisions).toHaveLength(3);
      expect(decisions.every((marks) => marks.has(PULSE))).toBe(true);
      expect(emissions).toHaveLength(2);
      expect(emissions.every(({ marks }) => marks.has(PULSE))).toBe(true);
    });

    it("replays nested and repeated captures in order and invokes each body once", () => {
      let calls = 0;
      const engine = createEngine<Frag>({
        ...config,
        funcs: {
          bump: {
            fn: () => {
              calls++;
              return { text: "!" };
            },
            argTypes: [],
            arity: { kind: "exact" },
            returnType: "T",
          },
          include: includeFragments,
        },
      });
      const src =
        '{{ define "inner" }}i{{ bump }}{{ end }}{{ define "outer" }}o{{ include "inner" . }}z{{ end }}' +
        '{{ $saved := include "outer" . }}{{ $saved }}|{{ $saved }}';
      const out = engine.parse(src).evaluate({});
      expect(out.map((frag) => frag.text).join("")).toBe("oi!z|oi!z");
      expect(calls).toBe(1);
    });

    it("requires explicit string conversion, while strict upper rejects rich T", () => {
      const original: Frag = { text: "bash", style: "bold" };
      const engine = createEngine<Frag>({
        ...config,
        funcs: { ...sprigStrings(), include: includeFragments },
      });
      const body = '{{ define "item" }}{{ . }}{{ end }}';
      expect(
        engine
          .parse(`${body}{{ include "item" . | toString | upper }}`)
          .evaluate(original)
          .map((frag) => frag.text)
          .join(""),
      ).toBe("BASH");
      expect(() =>
        engine.parse(`${body}{{ include "item" . | upper }}`).evaluate(original),
      ).toThrow(TypeMismatchError);
    });

    it("recognizes a stored capture across package copies and replays it only in its producing engine", async () => {
      const producer = createEngine<Frag>({
        ...config,
        funcs: { ...sprigDicts(), include: includeFragments },
      });
      const data = {};
      producer
        .parse('{{ define "x" }}label{{ end }}{{ $_ := set . "saved" (include "x" .) }}')
        .evaluate(data);
      expect(producer.parse("{{ .saved }}").evaluate(data)).toEqual([{ text: "label" }]);
      vi.resetModules();
      const secondCopy = await import("../index.js");
      expect(secondCopy.Engine).not.toBe(producer.constructor);
      const other = secondCopy.createEngine<string>({ fromString: (s) => s });
      expect(other.parse("{{ if .saved }}present{{ end }}").evaluate(data)).toEqual(["present"]);
      expect(() => other.parse("{{ .saved }}").evaluate(data)).toThrow("different engine");
      expect(other.parse("{{ .saved | toString }}").evaluate(data)).toEqual(["label"]);
    });

    it("does not run the emission hook while binding the captured output", () => {
      let emitted = 0;
      const engine = createEngine<Frag>({
        ...config,
        funcs: { include: includeFragments },
        emitted: (value) => {
          emitted++;
          return value;
        },
      });
      const out = engine
        .parse('{{ define "x" }}captured{{ end }}{{ $x := include "x" . }}{{ $x }}')
        .evaluate({});
      expect(out.map((frag) => frag.text).join("")).toBe("captured");
      expect(emitted).toBe(1);
    });
  });
});
