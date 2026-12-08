/**
 * What static introspection can know about a value without evaluating it.
 */

import type { BoolNode, NilNode, NumberNode, StringNode } from "../parser/ast.js";
import { numberValue } from "../parser/literal.js";

/**
 * A scalar value statically decodable from a literal. Numbers carry the same
 * JS value evaluation would produce (safe ints as `number`, larger ints as
 * `bigint`); `null` is the projection of the `nil` literal.
 */
export type ReferencedLiteral = string | number | bigint | boolean | null;

/**
 * A value as the parse alone determines it.
 *
 * - `data`: the data the body was invoked with — Go's "data", what `.` and
 *   `$` are when the body starts — followed by the fields in `path`
 *   (`[]` is the data itself).
 * - `literal`: a constant written in the template.
 * - `unknown`: only evaluation determines it — a function's result, a
 *   `range` element, or a variable that differs between the paths reaching it.
 */
// [LAW:types-are-the-program] Three shapes and no fourth: a value is never
// guessed, so anything not provably data or literal is `unknown`
// [LAW:no-silent-failure].
export type StaticValue =
  | { readonly kind: "data"; readonly path: readonly string[] }
  | { readonly kind: "literal"; readonly value: ReferencedLiteral }
  | { readonly kind: "unknown" };

export const UNKNOWN: StaticValue = Object.freeze({ kind: "unknown" });

export type LiteralNode = StringNode | BoolNode | NilNode | NumberNode;

// [LAW:single-enforcer] The one place a literal node becomes a static value,
// decoding to the SAME JS value evaluation produces (`numberValue` is the
// evaluator's own). A complex number has no scalar carrier, so it is unknown
// rather than invented.
export function literalValue(node: LiteralNode): StaticValue {
  switch (node.type) {
    case "String":
    case "Bool":
      return { kind: "literal", value: node.value };
    case "Nil":
      return { kind: "literal", value: null };
    case "Number": {
      const value = numberValue(node);
      return typeof value === "object" ? UNKNOWN : { kind: "literal", value };
    }
  }
}
