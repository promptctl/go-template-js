import { describe, expect, it } from "vitest";
import { ArgCountError, createEngine, include, TypeMismatchError } from "../index.js";

const engine = createEngine<string>({
  fromString: (s) => s,
  funcs: {
    include,
    label: {
      contextual: true,
      fn: (context: unknown, text: string) => `${String(context)}:${text}`,
      argTypes: ["string"],
      arity: { kind: "exact" },
    },
    plain: {
      fn: (...args: unknown[]) => args.join(","),
      argTypes: ["string"],
      arity: { kind: "variadic" },
    },
  },
});

describe("evaluation context", () => {
  it("keeps the same compiled program independent across nested calls and exceptions", () => {
    const run = engine.compile(
      "{{ label .name }}{{ if .inner }}|{{ call .inner }}|{{ label $.name }}{{ end }}",
    );
    const inner = () => {
      expect(() => run({ name: 1 }, "bad")).toThrow(TypeMismatchError);
      return run({ name: "B" }, 2).join("");
    };
    expect(run({ name: "A", inner }, 1).join("")).toBe("1:A|2:B|1:A");
    expect(run({ name: "C" }).join("")).toBe("undefined:C");
  });

  it("carries context through inherited defines, direct entry and include with a new dot", () => {
    const defs = engine.parse('{{ define "item" }}{{ . | label }}{{ end }}').defines();
    const page = engine.parse('{{ template "item" .x }}|{{ include "item" .y }}', defs);
    expect(engine.evaluate(page, { x: "X", y: "Y" }, 0).join("")).toBe("0:X|0:Y");
    expect(page.evaluateDefine("item", "Z", false)).toEqual(["false:Z"]);
  });

  it("checks only template arguments and leaves ordinary variadic functions alone", () => {
    expect(engine.compile('{{ plain "a" "b" }}')({}, 9)).toEqual(["a,b"]);
    expect(() => engine.compile("{{ label }}")({}, 9)).toThrow(ArgCountError);
  });
});
