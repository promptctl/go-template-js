/**
 * The evaluator's scope chain: the shared chain (src/scope.ts) binding
 * runtime values with what they depend on.
 */

import { assignVar, type Scope as Chain, lookupVar } from "../scope.js";
import { type Marks, type Provenance, withArm } from "./marks.js";

/**
 * A bound value and the marks it depends on, with how each reached it.
 *
 * [LAW:types-are-the-program] One record, so no binding can be made
 * without saying what it depends on: a variable or a dot that forgot
 * its marks would report them late, which is the one failure
 * provenance exists to rule out.
 */
export interface Binding {
  readonly value: unknown;
  readonly provenance: Provenance;
}

export type Scope = Chain<Binding>;

/**
 * Add a decision's `marks` to what `name`'s binding depends on, if any
 * frame declared it. They chose the value, so they may change its text.
 */
export function markVar(scope: Scope, name: string, marks: Marks): void {
  const binding = lookupVar(scope, name);
  if (binding === undefined) return;
  assignVar(scope, name, { value: binding.value, provenance: withArm(binding.provenance, marks) });
}
