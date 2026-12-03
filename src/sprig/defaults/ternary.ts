import { truthSensitive } from "../../evaluator/truthy.js";

/**
 * `ternary trueVal falseVal cond` — returns `trueVal` if `cond` is
 * truthy, else `falseVal`.
 *
 * Note: argument order matches Go sprig and surprises newcomers.
 * Pipelines feed cond as the trailing arg, e.g.
 *   `{{ .ok | ternary "YES" "NO" }}` → ternary("YES", "NO", .ok)
 */
export const ternary = truthSensitive(
  (truth) =>
    (yes: unknown, no: unknown, condition: unknown): unknown =>
      truth(condition) ? yes : no,
);
