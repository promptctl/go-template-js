/**
 * The flat static facts: which functions a parse references, and each call
 * with its arguments projected (`Template.referencedFunctions` /
 * `Template.referencedCalls`).
 */

import type { Node } from "../parser/ast.js";
import type { ParseResult } from "../parser/parser.js";
import { walk } from "../parser/walk.js";
import { literalValue, type ReferencedLiteral } from "./value.js";

export type { ReferencedLiteral };

// [LAW:types-are-the-program] One command-head call site projected to the facts
// a static consumer can act on: the callee name and its positional arguments,
// with each LITERAL string argument decoded and every non-literal argument
// (field, pipeline, bool, number, …) reported as `null` so positions are
// preserved. This is the argument-aware companion to `referencedFunctions`:
// where that answers "is X called?", this answers "with what literal strings?".
export interface ReferencedCall {
  /** The function name at the head of the command. */
  readonly name: string;
  /**
   * The positional arguments after the head. A literal string argument is its
   * decoded value; any non-string-literal argument is `null` (its value is only
   * known at evaluation time). Indices match the call site, so `args[0]` is the
   * first argument regardless of the kinds in between.
   *
   * [LAW:one-source-of-truth] A derived view of {@link argExprs} — the
   * string-literal projection kept for consumers that only read literal
   * string slots. `args[i]` is `argExprs[i].value` when that is a literal
   * string, `null` otherwise.
   */
  readonly args: readonly (string | null)[];
  /**
   * The positional arguments after the head, each statically projected to a
   * {@link ReferencedArg}. Indices match the call site (`argExprs[0]` is the
   * first argument), and `argExprs.length === args.length`.
   */
  readonly argExprs: readonly ReferencedArg[];
}

// [LAW:types-are-the-program] The total static projection of one call
// argument. Three shapes cover the whole grammar: a literal scalar whose
// value is known at parse time; a nested call `(f a b …)` projected
// recursively so a consumer can read e.g. `(dict "k" "v")` option args
// without evaluating; and `dynamic` for everything whose value only exists
// at eval time (fields, variables, pipelines, function-valued idents, …).
// A value is never guessed: anything not provably literal is `dynamic`
// [LAW:no-silent-failure].
export type ReferencedArg =
  | { readonly kind: "literal"; readonly value: ReferencedLiteral }
  | { readonly kind: "call"; readonly name: string; readonly args: readonly ReferencedArg[] }
  | { readonly kind: "dynamic" };

// [LAW:single-enforcer] The one place "which functions does this AST reference"
// is computed — a single preorder walk (the shared traversal helper) over the
// root body and every `{{ define }}` body. In go-template's grammar every
// IdentifierNode names a function (bare `true`/`nil`/numbers parse to their own
// node kinds), whether it is a command head (`{{ f x }}`) or a function-valued
// argument (`{{ call .x f }}`), so collecting every Identifier is exactly the
// set of referenced functions — no positional special-casing.
export function collectReferencedFunctions(parsed: ParseResult): ReadonlySet<string> {
  const names = new Set<string>();
  walkOwnBodies(parsed, (node) => {
    if (node.type === "Identifier") names.add(node.ident);
  });
  return names;
}

const DYNAMIC_ARG: ReferencedArg = { kind: "dynamic" };

// [LAW:single-enforcer] The one place an argument node becomes a
// ReferencedArg. Literal leaves decode through `literalValue`, as
// evaluation decodes them; a complex number stays `dynamic`. A parenthesised argument parses as a
// PipeNode; only the trivial pipe — no declarations, exactly one command,
// an Identifier head — is a statically readable nested call `(f a b …)`,
// projected recursively. Every other shape is an eval-time value: `dynamic`.
function projectArg(node: Node): ReferencedArg {
  switch (node.type) {
    case "String":
    case "Bool":
    case "Nil":
    case "Number": {
      const value = literalValue(node);
      return value.kind === "literal" ? value : DYNAMIC_ARG;
    }
    case "Pipe": {
      if (node.decls.length !== 0 || node.cmds.length !== 1) return DYNAMIC_ARG;
      const cmd = node.cmds[0];
      if (cmd === undefined) return DYNAMIC_ARG;
      const head = cmd.args[0];
      if (head === undefined || head.type !== "Identifier") return DYNAMIC_ARG;
      return { kind: "call", name: head.ident, args: cmd.args.slice(1).map(projectArg) };
    }
    default:
      return DYNAMIC_ARG;
  }
}

// [LAW:single-enforcer] The one place "which command-head calls, with what
// literal args" is computed — the same preorder walk as
// `collectReferencedFunctions`, over the root body and every `{{ define }}`. A
// CommandNode whose first arg is an Identifier is a call of that function; the
// remaining args are projected via `projectArg`, preserving positions, and the
// legacy string-only `args` view is derived from that projection
// [LAW:one-source-of-truth]. Pipeline stages (`{{ x | f }}`) parse as Commands
// too, so `f` is reported with the args written at its own stage (the piped
// value is appended at eval and is not an AST argument) — consistent with how
// the head/args split is defined here.
export function collectReferencedCalls(parsed: ParseResult): readonly ReferencedCall[] {
  const calls: ReferencedCall[] = [];
  walkOwnBodies(parsed, (node) => {
    if (node.type !== "Command") return;
    const head = node.args[0];
    if (head === undefined || head.type !== "Identifier") return;
    const argExprs = node.args.slice(1).map(projectArg);
    calls.push({
      name: head.ident,
      args: argExprs.map((arg) =>
        arg.kind === "literal" && typeof arg.value === "string" ? arg.value : null,
      ),
      argExprs,
    });
  });
  return calls;
}

// [LAW:single-enforcer] The one walk over what this parse declared: the entry
// body and each of its own `{{ define }}` bodies, in preorder. A `{{block}}`
// is visited with its pipe but not its body — a registered block body is
// walked as its own define, and one a define shadows never runs — so no body
// is described twice.
function walkOwnBodies(parsed: ParseResult, visit: (node: Node) => void): void {
  const step = (node: Node): boolean => {
    visit(node);
    if (node.type !== "Block") return true;
    walk(node.pipe, step);
    return false;
  };
  walk(parsed.root, step);
  for (const entry of parsed.ownDefines.values()) walk(entry.list, step);
}
