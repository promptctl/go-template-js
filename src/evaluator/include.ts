/**
 * `include` — Helm's function for rendering a `{{ define }}` by name and
 * returning its text, so a sub-template's output can be piped, tested,
 * defaulted or bound like any other value. `{{ template }}` renders the same
 * define but writes straight to the output, where none of that can reach it.
 *
 * Opt-in: Go's `text/template` has no `include`, so it is not a builtin.
 * Register it like a sprig group — `funcs: { ...sprigStrings(), include }` —
 * under any name.
 *
 * [LAW:single-enforcer] Rendering a define needs the evaluator's context,
 * which no `TemplateFunc` body receives. The evaluator recognizes `include`
 * by its module-private `fn` and runs the render in its place. A consumer
 * cannot forge that function, and it follows the registration through any
 * name and any copy (`{ ...include }`).
 *
 * Leaf module so `evaluator.ts` and `index.ts` import it without a cycle.
 */

import type { TemplateFunc } from "./evaluator.js";

// Never called: the evaluator dispatches on this reference to its own
// render. Reaching this body means that dispatch was bypassed.
const render = (): never => {
  throw new Error("include was called outside the evaluator's dispatch");
};

/** Helm's `include(name string, data interface{}) (string, error)`. */
export const include: TemplateFunc = {
  fn: render,
  argTypes: ["string", "value"],
  arity: { kind: "exact" },
  returnType: "string",
};

const renderFragments = (): never => {
  throw new Error("includeFragments was called outside the evaluator's dispatch");
};

/** Capture a define for replay as its original output fragments. */
export const includeFragments: TemplateFunc = {
  ...include,
  fn: renderFragments,
  returnType: "value",
};

export function includeKind(fn: TemplateFunc): "text" | "fragments" | undefined {
  if (fn.fn === render) return "text";
  if (fn.fn === renderFragments) return "fragments";
  return undefined;
}

// [LAW:single-enforcer] A host may load two copies of this package. Both
// must recognize a capture before asking their own fragment predicate.
const captureText = Symbol.for("@promptctl/go-template-js/captureText");

export function isCapturedText(value: unknown): value is CapturedText {
  if (typeof value !== "object" || value === null) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype !== null && Object.hasOwn(prototype, captureText);
}

/** A capture's visible label is its Stringer view and determines its truth. */
export class CapturedText {
  readonly #text: string;

  constructor(text: string) {
    this.#text = text;
  }

  get [captureText](): string {
    return this.#text;
  }

  toString(): string {
    return this[captureText];
  }
}
