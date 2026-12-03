import { truthSensitive } from "../../evaluator/truthy.js";

/**
 * `coalesce a b c …` — returns the first non-empty argument, or
 * undefined if none are non-empty.
 */
export const coalesce = truthSensitive(
  (truth) =>
    (...values: readonly unknown[]): unknown =>
      values.find(truth),
);
