import { truthSensitive } from "../../evaluator/truthy.js";

/**
 * `any v1 v2 …` — true iff `empty(x)` is false for at least one
 * argument. An empty argument list returns false.
 *
 */
export const any = truthSensitive(
  (truth) =>
    (...values: readonly unknown[]): boolean =>
      values.some(truth),
);
