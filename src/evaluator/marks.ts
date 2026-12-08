/**
 * Evaluation provenance: which marked calls a value depends on.
 *
 * A registered func marks the call it is in by returning
 * `marked(value, ...tokens)`. The engine unwraps the carrier at its one
 * dispatch site and the tokens travel beside the value — through every
 * variable and dot it is bound into, onto every action that reads it —
 * until a hook reports them (`EngineConfig.emitted` / `decided`).
 * Each mark also carries how it reached the value (see `Provenance`).
 *
 * [LAW:types-are-the-program] Provenance rides beside values, never on
 * them: a number or a string cannot carry a fact, and a wrapper that
 * reached a template value would change what every slot matcher sees.
 * So the carrier exists only between a func body's return and `invoke`;
 * nothing downstream of `invoke` can be handed one.
 */

/** The set of marks a value or an emission depends on. */
export type Marks = ReadonlySet<unknown>;

export const NO_MARKS: Marks = new Set();

// Declared before the class: its static block assigns them as the class
// is defined, and a `let` read or written before its line is in the TDZ.
let createMarked: (value: unknown, marks: readonly unknown[]) => Marked;
let openMarked: (result: unknown) => {
  readonly value: unknown;
  readonly marks: readonly unknown[];
};

// [LAW:single-enforcer] The one reader of a carrier, called only by the
// engine's dispatch site: the marks join the reading pipe's set and the
// plain value continues as the call's result.
export let readCarrier: (result: unknown, into: Set<unknown>) => unknown;

/**
 * A func's return value together with the marks of the call that
 * produced it. Opaque: build one with {@link marked}; only the engine
 * reads it.
 */
export class Marked {
  readonly #value: unknown;
  readonly #marks: readonly unknown[];

  private constructor(value: unknown, marks: readonly unknown[]) {
    this.#value = value;
    this.#marks = marks;
  }

  static {
    createMarked = (value, marks) =>
      // `marked(marked(v, a), b)` is one carrier with both marks, so a
      // func that wraps another func's result never hides the inner mark.
      value instanceof Marked
        ? new Marked(value.#value, [...value.#marks, ...marks])
        : new Marked(value, marks);
    openMarked = (result) =>
      result instanceof Marked
        ? { value: result.#value, marks: result.#marks }
        : { value: result, marks: [] };
    readCarrier = (result, into) => {
      if (!(result instanceof Marked)) return result;
      for (const mark of result.#marks) into.add(mark);
      return result.#value;
    };
  }
}

/**
 * Return this from a registered func to mark the call: every emission
 * and control decision that depends on the call's result reports
 * `marks`. The template sees `value`, exactly as if it had been returned
 * directly.
 */
export function marked(value: unknown, ...marks: unknown[]): Marked {
  return createMarked(value, marks);
}

const palettes = new WeakMap<Marked, readonly string[]>();
/** Across changes to these marks the producer must always succeed and return a
 * string in alternatives. Use marked() when those changes can make it throw. */
export function markedStrings(
  value: string,
  alternatives: readonly string[],
  ...marks: unknown[]
): Marked {
  const strings = [...new Set(alternatives)];
  if (!strings.includes(value) || !strings.every((s) => typeof s === "string")) {
    throw new TypeError("markedStrings requires a string domain containing the current value");
  }
  const carrier = marked(value, ...marks);
  palettes.set(carrier, strings);
  return carrier;
}

export function stringDomain(result: unknown): readonly string[] | undefined {
  return result instanceof Marked ? palettes.get(result) : undefined;
}

/**
 * A func's return read apart: its value and the marks it carries (none
 * for a plain value). For JS code that builds on a marking func outside a
 * template — `const { value, marks } = unmarked(tween.fn(...))`, then
 * `return marked(Math.min(1, value as number), ...marks)`.
 */
export function unmarked(result: unknown): {
  readonly value: unknown;
  readonly marks: readonly unknown[];
} {
  return openMarked(result);
}

/** `a ∪ b`, sharing an operand when the other is empty. */
export function unionMarks(a: Marks, b: Marks): Marks {
  if (b.size === 0) return a;
  if (a.size === 0) return b;
  return new Set([...a, ...b]);
}

/**
 * The marks a value depends on, split by the way each reached it.
 *
 * `text`: marks that may have changed the value's text. `style`: marks
 * that reached it only through a func's `"style"` arguments, passed on
 * by `"content"` ones (see `ArgRole`), so its text cannot have changed
 * with them. A mark in both is a text mark: one path that may change the
 * text is enough.
 *
 * [LAW:types-are-the-program] Erring toward `text` is safe and erring
 * toward `style` is the bug, so every path that does not provably keep
 * the text collapses into `text`; only a value passed along whole, or
 * through a declared role, keeps its `style` half.
 */
export interface Provenance {
  readonly strings?: readonly string[] | undefined;
  readonly text: Marks;
  readonly style: Marks;
}

export const NO_PROVENANCE: Provenance = { text: NO_MARKS, style: NO_MARKS };

/**
 * Where a computation collects its provenance as it reads. An argument
 * reads into a view whose two halves alias one set of the call's own
 * `Reads` — both into `text` for a `"computed"` argument, both into
 * `style` for a `"style"` one — so the role is applied as the marks
 * arrive, a lazily evaluated argument included, with no merge step.
 */
export interface Reads extends Provenance {
  strings?: readonly string[] | undefined;
  readonly text: Set<unknown>;
  readonly style: Set<unknown>;
}

export function newReads(): Reads {
  return { text: new Set(), style: new Set() };
}

/** A view of `reads` that records every mark as one that may change the text. */
export function asText(reads: Reads): Reads {
  return { text: reads.text, style: reads.text };
}

/** A view of `reads` that records every mark as one that cannot change the text. */
export function asStyle(reads: Reads): Reads {
  return { text: reads.style, style: reads.style };
}

export function addProvenance(into: Reads, from: Provenance): void {
  for (const mark of from.text) into.text.add(mark);
  for (const mark of from.style) into.style.add(mark);
}

/** Every mark `p` depends on, however it arrived. */
export function allMarks(p: Provenance): Marks {
  return unionMarks(p.text, p.style);
}

/** Marks that may change the text, and no others: what a decision's marks are to what it chose. */
export function textOnly(marks: Marks): Provenance {
  return { text: marks, style: NO_MARKS };
}

/**
 * Every mark in `p` and `arm`, as a set of its own: for a report or a
 * binding taken while `p` is still collecting.
 */
export function snapshotMarks(p: Provenance, arm: Marks): Set<unknown> {
  return new Set([...p.text, ...p.style, ...arm]);
}

/** `p` inside arms whose decisions read `arm`: those marks chose the value, so they are text. */
export function withArm(p: Provenance, arm: Marks): Provenance {
  return {
    text: unionMarks(p.text, arm),
    style: p.style,
    strings: arm.size ? undefined : p.strings,
  };
}

/**
 * The marks in `p` that cannot have changed its text: `style \ text`.
 * Emissions with no style mark, which is every emission of an engine
 * whose funcs declare no roles, share one empty set.
 */
export function styleOnlyOf(p: Provenance): Marks {
  if (p.style.size === 0) return NO_MARKS;
  return new Set([...p.style].filter((mark) => !p.text.has(mark)));
}
