/**
 * Go-template truthiness, used by `if`, `with`, and `range`-empty.
 *
 * Per https://pkg.go.dev/text/template#hdr-Actions, "the empty values
 * are false, 0, any nil pointer or interface value, and any array,
 * slice, map, or string of length zero." Strings of length zero are
 * also empty.
 */

import type { FuncMap, TemplateFunc } from "./evaluator.js";

/** The truth rule shared by control actions and truth-sensitive functions. */
export type TruthPredicate = (value: unknown) => boolean;

export function isTruthy(value: unknown): boolean {
  if (value === null || value === undefined) return false;
  if (value === false) return false;
  if (typeof value === "number") return value !== 0 && !Number.isNaN(value);
  if (typeof value === "bigint") return value !== 0n;
  if (typeof value === "string") return value.length > 0;
  if (Array.isArray(value)) return value.length > 0;
  if (value instanceof Map) return value.size > 0;
  if (value instanceof Set) return value.size > 0;
  // Plain object — empty iff it has no own enumerable string keys.
  if (typeof value === "object") {
    return Object.keys(value).length > 0;
  }
  return Boolean(value);
}

type FuncBody = TemplateFunc["fn"];
const truthFactories = new WeakMap<FuncBody, (truth: TruthPredicate) => FuncBody>();

/** The standalone helper uses Go truth. Engines bind that same helper to their own rule. */
export function truthSensitive<F extends FuncBody>(factory: (truth: TruthPredicate) => F): F {
  const fn = factory(isTruthy);
  truthFactories.set(fn, factory);
  return fn;
}

/** Function identity follows aliases and spec copies, including consumer overrides. */
export function bindTruth(funcs: FuncMap, truth: TruthPredicate): FuncMap {
  if (truth === isTruthy) return funcs;
  return Object.fromEntries(
    Object.entries(funcs).map(([name, spec]) => {
      const factory = truthFactories.get(spec.fn);
      return [name, factory ? { ...spec, fn: factory(truth) } : spec];
    }),
  );
}
