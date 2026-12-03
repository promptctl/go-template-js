import { truthSensitive } from "../../evaluator/truthy.js";

/**
 * `default defaultVal val` — returns `val` if non-empty (per `empty`),
 * else `defaultVal`.
 *
 * Argument order matches Go sprig: the *default* comes first, the
 * value comes second. Pipelines feed the trailing arg, so
 * `{{ .name | default "anonymous" }}` evaluates default("anonymous", .name).
 */
export const defaultFn = truthSensitive(
  (truth) =>
    (fallback: unknown, value: unknown): unknown =>
      truth(value) ? value : fallback,
);
