import { describe, expect, it } from "vitest";
import { sprigDefaults } from "../sprig/defaults/index.js";
import { sprigLists } from "../sprig/lists/index.js";
import { defaultBuiltins } from "./builtins.js";
import { createEngine, type FuncMap, type TemplateFunc } from "./evaluator.js";
import { bindTruth, isTruthy } from "./truthy.js";

interface RichText {
  readonly text: string;
}

const isRichText = (value: unknown): value is RichText =>
  typeof value === "object" && value !== null && "text" in value;

const call = (fn: TemplateFunc, ...args: unknown[]): unknown =>
  (fn.fn as (...values: unknown[]) => unknown)(...args);

const registration = (funcs: FuncMap, name: string): TemplateFunc => {
  const fn = funcs[name];
  if (!fn) throw new Error(`missing registration: ${name}`);
  return fn;
};

describe("truth-sensitive registrations", () => {
  const emptyRichText = { text: "" };
  const visibleRichText: RichText = { text: "label" };
  const richTruth: typeof isTruthy = (value) =>
    isRichText(value) ? value.text.length > 0 : isTruthy(value);

  it("lets not/and/or use the engine predicate while retaining lazy evaluation", () => {
    const funcs = defaultBuiltins(
      String,
      (value): value is string => typeof value === "string",
      richTruth,
    );
    const not = registration(funcs, "not").fn as (value: unknown) => boolean;
    const and = registration(funcs, "and").fn as (...thunks: (() => unknown)[]) => unknown;
    const or = registration(funcs, "or").fn as (...thunks: (() => unknown)[]) => unknown;
    const boom = (): never => {
      throw new Error("the lazy builtin evaluated a skipped operand");
    };

    expect(not(emptyRichText)).toBe(true);
    expect(and(() => emptyRichText, boom)).toBe(emptyRichText);
    expect(or(() => visibleRichText, boom)).toBe(visibleRichText);
  });

  it("binds Sprig defaults and list truth operations to the same predicate", () => {
    const funcs = bindTruth({ ...sprigDefaults(), ...sprigLists() }, richTruth);

    expect(call(registration(funcs, "empty"), emptyRichText)).toBe(true);
    expect(call(registration(funcs, "default"), "fallback", emptyRichText)).toBe("fallback");
    expect(call(registration(funcs, "coalesce"), emptyRichText, "next")).toBe("next");
    expect(call(registration(funcs, "ternary"), "yes", "no", emptyRichText)).toBe("no");
    expect(call(registration(funcs, "all"), visibleRichText, emptyRichText)).toBe(false);
    expect(call(registration(funcs, "any"), emptyRichText, visibleRichText)).toBe(true);
    expect(call(registration(funcs, "compact"), [emptyRichText, visibleRichText])).toEqual([
      visibleRichText,
    ]);
  });

  it("uses rich output text consistently in control actions, builtins, and Sprig", () => {
    const engine = createEngine<RichText>({
      fromString: (text) => ({ text }),
      toString: (value) => value.text,
      isT: isRichText,
      concat: (parts) => ({ text: parts.map(({ text }) => text).join("") }),
      funcs: { ...sprigDefaults(), ...sprigLists() },
    });
    const output = engine
      .parse(
        "{{ if .blank }}bad{{ else }}if-empty{{ end }}|" +
          "{{ if not .blank }}not-empty{{ else }}bad{{ end }}|" +
          "{{ if and .blank .missing }}bad{{ else }}and-empty{{ end }}|" +
          "{{ if or .blank .visible }}or-visible{{ else }}bad{{ end }}|" +
          '{{ empty .blank }}|{{ .blank | default "default" }}|' +
          '{{ coalesce .blank "coalesced" }}|{{ ternary "yes" "no" .blank }}|' +
          "{{ all .visible .blank }}|{{ any .blank .visible }}|{{ compact .items }}",
      )
      .evaluate({
        blank: emptyRichText,
        visible: visibleRichText,
        items: [emptyRichText, visibleRichText],
      });

    expect(output.map(({ text }) => text).join("")).toBe(
      "if-empty|not-empty|and-empty|or-visible|true|default|coalesced|no|false|true|[label]",
    );
  });

  it("binds aliases and spec spreads but leaves a consumer's fn override intact", () => {
    const defaults = sprigDefaults();
    const source = registration(defaults, "empty");
    const alias = { ...source };
    const override = { ...source, fn: (_value: unknown) => "override" };
    const bound = bindTruth({ alias, override }, richTruth);

    expect(call(registration(bound, "alias"), emptyRichText)).toBe(true);
    expect(call(registration(bound, "override"), emptyRichText)).toBe("override");
  });
});
