/**
 * The lexical scope chain a template body resolves names through.
 *
 * [LAW:dataflow-not-control-flow] A `Scope` is a `dot`, a parent
 * pointer and the variables declared in it. Entering a construct or an
 * iteration *constructs* a frame and leaving it drops the frame, so
 * nothing is ever undone: iterations of `{{range}}` cannot see each
 * other's `:=` declarations — the data shape itself prevents the bug.
 *
 * Only a frame's variables change. A lookup walks the parent chain.
 * Assignment via `=` searches the chain and overwrites the binding in
 * the frame that declared it; declaration via `:=` always creates the
 * binding in the current leaf frame.
 *
 * `$` is an ordinary variable declared in a chain's root frame, as in
 * Go, where it is `vars[0]`: so `$ = v` assigns it, and a `template` /
 * `block` invocation starts a fresh chain whose only variable is `$`.
 *
 * [LAW:one-source-of-truth] The chain is generic over what a frame binds:
 * the evaluator (src/evaluator) binds runtime values with their
 * provenance, and static introspection (src/analysis) binds what the parse
 * alone determines, so both resolve every name by the same rules. It
 * lives below both, and imports neither.
 */

export interface Scope<B> {
  /** Current dot value — what `.` resolves to. */
  readonly dot: B;
  /** Parent scope, or undefined for a chain's root frame. */
  readonly parent: Scope<B> | undefined;
  /** Variables declared in *this* frame. */
  readonly vars: Map<string, B>;
}

/** The frame a template body starts in: `.` and `$` are both `dot`. */
export function rootScope<B>(dot: B): Scope<B> {
  return { dot, parent: undefined, vars: new Map([["$", dot]]) };
}

export function pushScope<B>(parent: Scope<B>, dot: B): Scope<B> {
  return { dot, parent, vars: new Map() };
}

// [LAW:single-enforcer] The frame every `if`, `with` and `range` opens,
// spanning its pipe, its body and its else, so a `:=` anywhere in the
// construct ends with it, as Go marks and pops its variable stack.
export function constructFrame<B>(scope: Scope<B>): Scope<B> {
  return pushScope(scope, scope.dot);
}

// [LAW:single-enforcer] The one walk that decides which frame a name
// resolves to, so a read and an assignment can never disagree.
function findFrame<B>(scope: Scope<B>, name: string): Scope<B> | undefined {
  let cur: Scope<B> | undefined = scope;
  while (cur !== undefined && !cur.vars.has(name)) cur = cur.parent;
  return cur;
}

/**
 * Look up a `$var` binding, walking the parent chain: the binding on a hit,
 * `undefined` when no frame declared the name.
 */
export function lookupVar<B>(scope: Scope<B>, name: string): B | undefined {
  return findFrame(scope, name)?.vars.get(name);
}

/** Declare a new variable in the leaf scope (for `:=`). */
export function declareVar<B>(scope: Scope<B>, name: string, binding: B): void {
  scope.vars.set(name, binding);
}

/**
 * Overwrite the nearest frame's binding of `name` (for `=`), as Go's
 * text/template exec.go walks its variable stack. Returns whether any
 * frame declared it; the caller owns the "undefined variable" refusal.
 */
export function assignVar<B>(scope: Scope<B>, name: string, binding: B): boolean {
  const frame = findFrame(scope, name);
  frame?.vars.set(name, binding);
  return frame !== undefined;
}
