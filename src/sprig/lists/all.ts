import { truthSensitive } from "../../evaluator/truthy.js";

/**
 * `all v1 v2 …` — true iff `empty(x)` is false for every argument.
 * An empty argument list returns true (Go sprig: vacuous truth).
 *
 */
export const all = truthSensitive(
  (truth) =>
    (...values: readonly unknown[]): boolean =>
      values.every(truth),
);
