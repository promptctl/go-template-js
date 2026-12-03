import { truthSensitive } from "../../evaluator/truthy.js";

/**
 * `empty val` — true if `val` is "empty" per Go sprig's rules:
 *   nil, false, 0, 0.0, "", empty array/Map/object.
 *
 * Note: `empty 0` is true (this surprises newcomers — Go sprig matches
 * Go's reflect-IsZero semantics).
 */
export const empty = truthSensitive(
  (truth) =>
    (value: unknown): boolean =>
      !truth(value),
);
