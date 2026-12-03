import { truthSensitive } from "../../evaluator/truthy.js";

/** `compact list` — drop empty values per sprig's `empty` rules. */
// [LAW:single-enforcer] The "list" gate validates array-ness.
export const compact = truthSensitive(
  (truth) =>
    (list: unknown[]): unknown[] =>
      list.filter(truth),
);
