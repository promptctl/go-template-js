/**
 * Engine<T> — generic-over-T template evaluator.
 *
 * [LAW:dataflow-not-control-flow] Evaluation is one switch on the AST
 * node's type. Every node kind has exactly one production rule; the
 * shape of work is fixed by the data, not by scattered branching.
 *
 * [LAW:single-enforcer] All `string → T` conversion goes through
 * `fromString`. There is exactly one place text becomes T. Function
 * returns of `string` are routed through the same converter on their
 * way to the output stream — the asymmetry between "string in / T out"
 * is encoded as a single function call, not duplicated at every site.
 *
 * State is threaded as a single `EvalContext` per `evaluate()` call —
 * no instance mutation, so the same Engine handles concurrent evaluate
 * calls (tested through the parse-once-eval-many invariant).
 */

import {
  type ArgCount,
  ArgCountError,
  EvalError,
  FailError,
  FuncNotFoundError,
  isStackOverflow,
  MissingFieldError,
  NotIntegerError,
  TemplateError,
  TypeMismatchError,
} from "../errors.js";
import {
  assertNever,
  type CommandNode,
  type ListNode,
  type Node,
  type PipeNode,
  type VariableNode,
} from "../parser/ast.js";
import type { Delims } from "../parser/lexer.js";
import {
  type DefineEntry,
  type Defines,
  lookupDefine,
  type ParseResult,
  parse as parseSource,
} from "../parser/parser.js";
import type { Pos } from "../parser/pos.js";
import { walk } from "../parser/walk.js";
import { MISSING, walkFieldChain } from "./access.js";
import {
  defaultBuiltins,
  formatV,
  type IsT,
  isPlainObject,
  typeNameOf,
  UnprintableError,
} from "./builtins.js";
import { isInclude } from "./include.js";
import { isLazy } from "./lazy.js";
import {
  addProvenance,
  allMarks,
  asStyle,
  asText,
  Marked,
  type Marks,
  NO_MARKS,
  NO_PROVENANCE,
  newReads,
  type Provenance,
  type Reads,
  readCarrier,
  snapshotMarks,
  stringDomain,
  styleOnlyOf,
  textOnly,
  unionMarks,
  withArm,
} from "./marks.js";
import {
  assignVar,
  type Binding,
  declareVar,
  lookupVar,
  markVar,
  pushScope,
  rootScope,
  type Scope,
} from "./scope.js";
import { bindTruth, isTruthy } from "./truthy.js";

// ---------------------------------------------------------------------------
// Public API.
// ---------------------------------------------------------------------------

/**
 * Every kind a slot may declare.
 *
 * [LAW:one-source-of-truth] The kinds are a *list* first and a type
 * second. `parseRegistrations` must reject a declaration naming a kind
 * that does not exist, and a runtime check needs a runtime list; writing
 * that list out beside a hand-maintained union would be the second
 * clock. So the array is authoritative and `ArgType` is derived from it
 * — one edit adds a kind to the type, to the construct-time check, and
 * to the two exhaustive switches that must then grow an arm.
 *
 * The per-kind semantics live on `ArgType` below, where a consumer
 * hovering the exported name finds them.
 */
const ARG_TYPES = [
  "string",
  // [LAW:types-are-the-program] "int", "truncating-int" and "float" are
  // validate-AND-parse numeric carriers. The matcher's membership
  // predicate IS the body's contract. Go has two integer semantics, and
  // each gets its own kind so a slot declares which one it has:
  //   - "int" is a Go `int` parameter (`repeat`, `substr`, `until`, the
  //     built-in `slice`'s indices …): Go refuses a fractional there
  //     ("expected integer; found 2.7"), so the matcher admits only
  //     safe integers, in either carrier. NaN, Infinity, fractionals,
  //     and integers past 2^53 are rejected at the gate.
  //   - "truncating-int" is the numeric half of sprig's `interface{}`
  //     parameter read through `cast.ToInt64` (`add`, `sub`, `max` …):
  //     Go truncates a fractional toward zero, so the matcher admits any
  //     finite number and the gate truncates it. The cast's string, bool
  //     and nil conversions are refused, as every slot here refuses a
  //     kind it would have to flatten.
  //   - "float" admits any number (NaN/Infinity are legitimate IEEE
  //     754 floats; Go's float64 has them too) and bigints whose
  //     `Number()` is finite. The only rejected bigint is one whose
  //     conversion overflows to Infinity.
  // After membership is proven the gate mutates `values[i]` to a
  // `number` carrier ("int"/"float": `Number(v)`; "truncating-int":
  // `Math.trunc(Number(v))`). Mirrors the "liftable" precedent: the
  // slot is both the membership rule and the parse step.
  "int",
  "truncating-int",
  "float",
  "bool",
  "T",
  "ordered",
  "list",
  "dict",
  "sized",
  "comparable",
  "stringifiable",
  "liftable",
  "callable",
  "collection",
  "index-key",
  "sliceable",
  "truthy",
  "reflective",
  "value",
  "serializable",
] as const;

/**
 * Declared parameter type for a registered template function. Used by
 * the no-silent-flatten guard to detect unsafe T-into-string flows.
 *
 * - "string" — must be a JS string. Non-string values raise
 *   TypeMismatchError. This is the **architectural commitment**: T
 *   never silently flattens into a string parameter.
 * - "int"    — validate-AND-parse integer carrier: a Go `int`
 *   parameter. Accepts any safe-integer `number` and any `bigint`
 *   whose `Number()` is safe-integer-representable; rejects
 *   fractionals, `NaN`, `±Infinity`, and integers past 2^53, as
 *   Go refuses `repeat 2.7 "x"`. The gate normalizes `values[i]` to
 *   `Number(v)` so bodies see `number`. Used by every slot Go declares
 *   `int`: the built-in `slice`'s indices, `repeat`, `substr`, `trunc`,
 *   `until`, `seq`, `chunk`, `splitn`, `round`'s precision ….
 * - "truncating-int" — the numeric half of sprig's `cast.ToInt64` read
 *   of an `interface{}` parameter. Accepts what "int" accepts plus any
 *   finite fractional `number`, which the gate truncates toward zero
 *   (`max 1.5 2.5` is `2` in Go); refuses the strings, bools and nil
 *   the cast would convert. Used by `add`, `add1`, `sub`, `mul`, `div`, `mod`,
 *   `max`, `min`, `biggest`, and sprig's list `slice`.
 * - "float"  — validate-AND-parse float carrier. Accepts any `number`
 *   (including `NaN`/`±Infinity` — legitimate IEEE-754 floats) and any
 *   `bigint` whose `Number()` is finite (overflow-to-Infinity rejected
 *   as a magnitude failure). The gate normalizes to `Number(v)` so
 *   bodies see `number`. Used by `addf`, `subf`, `mulf`, `divf`,
 *   `maxf`, `minf`. Added by epic template-variance-num-carrier-hfv.
 * - "bool"   — must be `typeof "boolean"`.
 * - "T"      — a T: membership is exactly the engine's `isT` (see
 *   `EngineConfig.isT`).
 * - "ordered" — orderable primitive (string, number, bigint, boolean).
 *   When two or more "ordered" slots appear in the same call, all of
 *   them must share a kind, with `number` and `bigint` bridged. Used
 *   by `lt`/`le`/`gt`/`ge` to match Go's `text/template` rule that
 *   ordering operands have the same type.
 *
 * Precise kinds (added template-laws-3gt.1, consumed in .2–.7):
 * - "list"   — array. Excludes string (Go-parity: string is not a list).
 * - "dict"   — plain object (not Map; Maps are handled separately).
 * - "sized"  — has a meaningful `len`: string | array | Map | Set | object.
 * - "comparable" — accepted by `eq`/`ne`: any JSON-shaped value
 *   (ordered primitive, nil, array, plain object, Map, or Set).
 *   Functions and symbols are excluded. When two or more "comparable"
 *   slots appear in the same call, all of them must share a kind, with
 *   `number`↔`bigint` bridged and `nil` acting as a wildcard. Object
 *   equality routes through `deepEqual` in `eq`/`ne` bodies.
 * - "stringifiable" — a value Go's `%v` can print: a string, nil, a
 *   scalar, a T the engine's `toString` flattens, an object with its own
 *   toString, a class instance (Go's struct), or a list/map of those; a
 *   Set, function or symbol has no text form. The matcher *probes* `formatV`;
 *   downstream func bodies call it again to actually print.
 * - "callable" — `typeof v === "function"`.
 * - "collection" — string | array | Map | plain object. The receiver
 *   shape `index` accepts. Sets and primitives are rejected. Nil is
 *   rejected by the gate; the body trusts a non-nil collection.
 *   (Added template-laws-3gt.7 alongside the index migration.)
 * - "index-key" — string | number | bigint. The key shape `index`
 *   accepts. The body decides which collection kind a given key fits
 *   (arrays want integer; objects want string).
 * - "sliceable" — string | array. Receiver shape for `slice`. Folded
 *   into template-laws-3gt.8 alongside the intent-named migration so
 *   .9 could delete `"any"` from the union.
 *
 * Intent-named kinds (added template-laws-3gt.1, consumed in .8) —
 * the labels carry intent for readers; runtime behavior is documented
 * pass-through except where noted:
 * - "truthy"     — anything (truthiness context).
 * - "reflective" — anything (type-inspection context).
 * - "value"      — anything (genuinely heterogeneous: constructors,
 *   structural ops). Documents intent.
 * - "serializable" — anything JSON-encodable. Runtime-validated:
 *   functions, symbols, and circular refs fail the gate.
 *
 * [LAW:types-are-the-program] `"any"` is intentionally absent from this
 * union. Every slot must engage with the type system. If a slot is
 * genuinely heterogeneous, use the kind that documents the reason
 * (`"truthy"`, `"reflective"`, `"serializable"`, `"value"`,
 * `"callable"`). The history for this decision lives in epic
 * template-laws-3gt.
 */
export type ArgType = (typeof ARG_TYPES)[number];

/**
 * How many arguments a func accepts, and how `argTypes` covers them.
 *
 * [LAW:types-are-the-program] Argument *count* used to live only in the
 * JS signature, where the gate could not see it: `enforceArgTypes`
 * iterated the supplied values, so a missing or surplus argument was
 * not a state it could represent, let alone reject. Declaring arity
 * alongside `argTypes` makes the count a fact the gate reads —
 * `acceptedArgCount` projects this union into the counts a declaration
 * admits and rejects the rest before the slot loop.
 *
 * [LAW:one-source-of-truth] No kind carries a count that `argTypes`
 * already holds. `"exact"` means exactly `argTypes.length`, and
 * `"variadic"` means at least `argTypes.length - 1` — which is Go's
 * gate for a variadic signature, always, since its fixed parameters are
 * every one but the last. A `minimum` field on either would be a second
 * copy of a number the array carries, and the copy is what drifts:
 * `minimum` survives here only on `"alternating"`, where `argTypes` is
 * a cycle length rather than a parameter count and the two are
 * genuinely unrelated.
 *
 * [LAW:one-type-per-behavior] The three kinds are exactly the three
 * slot-lookup rules, so `makeSlotIndex` switches on this union and
 * nothing else. Folding the former `argTypePattern` field in here is
 * what makes "exact yet alternating" unrepresentable rather than merely
 * unused.
 *
 * There is deliberately no `between`/optional-trailing kind: Go's own
 * `text/template` and `sprig` have no notion of an optional parameter,
 * so every signature is fixed-arity or variadic. That every declaration
 * here matches the Go function it mirrors is not a claim — it is
 * checked by `go-arity.test.ts` against `go-arity.fixture.json`, which
 * `conformance/gen/arity` extracts from Go. Do not add a fourth kind
 * without a Go signature that demands it.
 */
export type Arity =
  /** Exactly `argTypes.length` arguments; each slot is declared once. */
  | { readonly kind: "exact" }
  /**
   * At least `argTypes.length - 1` arguments — Go's own gate for a
   * variadic signature, whose fixed parameters are every one but the
   * last. The trailing `argTypes` entry is that last, repeating
   * parameter, so every argument past the declared ones validates
   * against `argTypes[argTypes.length - 1]`.
   *
   * Declare one slot per Go parameter, the repeating one last: `eq` is
   * `func(reflect.Value, ...reflect.Value)`, so it declares two
   * `"comparable"` slots and requires one. Collapsing those to a single
   * slot would render the same verdicts today and quietly lose the
   * minimum.
   */
  | { readonly kind: "variadic" }
  /**
   * At least `minimum` arguments — the one kind that needs the number,
   * because `argTypes` below is a cycle length, not a parameter count.
   * With `argTypes` read as a *cycle*:
   * the slot for argument `i` is `argTypes[i % argTypes.length]`. Used
   * by `dict`'s `string, value, string, value, …` kv pairing — without
   * it the gate cannot distinguish even-index keys (must be string)
   * from odd-index values (anything), and the body would re-validate
   * per key, splitting `[LAW:single-enforcer]` across two layers.
   */
  | { readonly kind: "alternating"; readonly minimum: number };

export interface TemplateFunc {
  /**
   * The function body. Parameter types are *contravariant-bottom*
   * (`never[]`) so any concrete signature is assignable here — write
   * `fn: (s: string, n: number) => …` if that's what the func wants,
   * and rely on `argTypes` + `enforceArgTypes` to validate at runtime.
   *
   * [LAW:single-enforcer] Param-type validation lives at the dispatch
   * site (`enforceArgTypes`). The compile-time signature does not
   * duplicate that gate — it stays out of the way so consumer
   * implementations can declare the precise types they expect.
   *
   * The signature is *not* a source of arity: `fn.length` stops at the
   * first rest parameter and lies about several registrations (`min`,
   * `max`, `mul` and friends report 0 while Go requires 1). Arity comes
   * from `arity`, never from here.
   *
   * Return `marked(value, ...tokens)` to mark the call; the template sees
   * `value`, and the tokens reach `EngineConfig.emitted` / `decided`
   * wherever the output depends on it.
   */
  readonly fn: (...args: never[]) => unknown;
  /**
   * Receive the host's evaluation context as the first parameter of `fn`.
   * Its type is unknown to the engine and its value is undefined when
   * omitted. Only template arguments count toward `arity` and `argTypes`.
   */
  readonly contextual?: true;
  /**
   * Declared positional parameter types. Required.
   *
   * How the slots cover the supplied arguments is `arity`'s job: an
   * `"exact"` func declares one entry per parameter, a `"variadic"` one
   * declares the repeating slot last, and an `"alternating"` one
   * declares the cycle.
   *
   * The pipe-fed last argument is appended to the positional list
   * before validation, so it is checked against the slot its final
   * position selects.
   *
   * A slot may also say how its argument reaches the result's text —
   * `{ type: "string", role: "style" }` — and an argument takes its
   * slot's role exactly as it takes its slot's type. A bare `ArgType`
   * is a slot whose argument the result's text may be computed from,
   * which is true of nearly every func. See `ArgRole`.
   */
  readonly argTypes: readonly ArgSlot[];
  readonly returnType?: ArgType;
  /**
   * Argument count. Required — a func whose arity is undeclared is a
   * func the gate cannot check, and defaulting to a permissive value
   * would hide exactly the registrations that most need the
   * declaration.
   *
   * Minimums mirror Go's *arity gate*, which is not always the same as
   * the function body's own requirement; see `eq` and `dig`.
   */
  readonly arity: Arity;
  /**
   * `true` when the body stores anything it was handed — in place in an
   * argument, as sprig `set` and `unset` do, or in a closure or module
   * variable a later call returns — or runs code it was handed, which may
   * store (`call`). Omitted: it does neither, which is true of nearly
   * every func.
   *
   * [LAW:types-are-the-program] Whether a call writes is a fact about the
   * func, so it is declared rather than assumed of every call. Where a
   * write lands is beyond what the engine can follow (an object read
   * later, a fragment already emitted, the host's data for the next
   * evaluation), so each call of a writing func reports its inputs'
   * marks through `EngineConfig.decided` as it runs. A body that writes
   * without declaring it reports late.
   */
  readonly writes?: true;
}

/**
 * How an argument reaches its func's result text, which decides on which
 * side of `EngineConfig.emitted` a mark on the argument is reported. A
 * slot with no role is one the result's text may be computed from (`eq`,
 * `printf`, `len`): its marks may change the text.
 *
 * - `"style"` — the result's text never depends on it: it changes only
 *   how the text looks, as the colour of `fg` or the URL of `link` does.
 *   Its marks, however they reached the argument, reach the result as
 *   marks that cannot change the text.
 * - `"content"` — this argument influences result text only through its text:
 *   the text that `fg` or `bold` styles. Its marks keep the side they
 *   arrived on, so `bold (fg (pulse) "x")` still reports `pulse` as
 *   unable to change the text.
 *
 * [LAW:types-are-the-program] Whether a mark can change what is printed
 * is a fact about the func, so it is declared rather than guessed: the
 * engine follows marks through calls but cannot see inside a body. A body
 * whose text does depend on a `"style"` argument, or derives text from the styling of
 * a `"content"` one, reports a mark that changes the text as one that
 * does not.
 */
export type ArgRole = (typeof ARG_ROLES)[number];

const ARG_ROLES = ["style", "content"] as const;

/** One declared parameter: its type, and its role when it has one. */
export type ArgSlot =
  | ArgType
  | {
      readonly type: ArgType;
      readonly role: ArgRole;
      readonly accepts?: never;
    }
  | {
      readonly type: "string";
      readonly role: "style";
      readonly accepts: (candidate: string) => boolean;
    };

// The role of a slot declared with none.
type SlotRole = ArgRole | "computed" | ((candidate: string) => boolean);

/** The type a slot declares, with or without a role. */
export function slotType(slot: ArgSlot): ArgType {
  return typeof slot === "string" ? slot : slot.type;
}

// A parsed slot: the one record the type gate and the role lookup read.
interface Slot {
  readonly type: ArgType;
  readonly role: SlotRole;
}

export type FuncMap = Record<string, TemplateFunc>;

/**
 * Everything the argument gate reads off a registration.
 *
 * [LAW:types-are-the-program] `argTypes` and `arity` answer one
 * question between them — which arguments are legal — and neither
 * answers it alone: `argTypes` says what each slot holds, `arity` says
 * how many slots there are and how they cover the supplied values.
 * Passing them as one value is what makes "types without their arity"
 * unrepresentable at the gate; when they were two positional
 * parameters, the second one defaulted and the count check could be
 * skipped by omission.
 */
export type ArgSpec = Pick<TemplateFunc, "argTypes" | "arity">;

/**
 * Policy for missing field/map-key access — mirrors Go's
 * `text/template` `Option("missingkey=...")`:
 *
 * - `"default"` (Go's `missingkey=default` / `missingkey=invalid`):
 *   missing access yields `undefined`; emitted output is `<no value>`.
 *   This is the engine default, matching Go's `text/template` default.
 * - `"zero"` (Go's `missingkey=zero`): in Go, returns the zero value of
 *   the map's element type. JavaScript has no static value-type info,
 *   so the runtime cannot synthesize a typed zero — the option is
 *   accepted for API parity and behaves identically to `"default"`.
 *   Use sprig `default` (`{{ .x | default "" }}`) when you want a
 *   typed-zero substitute at the use site.
 * - `"error"` (Go's `missingkey=error`): missing access throws
 *   `MissingFieldError`. Use this in environments where a missing key
 *   indicates a scope-construction bug that should fail loud.
 */
export type MissingKeyOption = "default" | "zero" | "error";

// [LAW:one-source-of-truth] The valid-set lives next to the type it
// validates. The `Engine` constructor's boundary check consumes this;
// no other site decides what counts as a valid policy value.
const VALID_MISSING_KEYS: ReadonlySet<MissingKeyOption> = new Set(["default", "zero", "error"]);

// [LAW:types-are-the-program] The TS union forbids invalid values at
// compile time; this is the JS-boundary mirror of the same theorem so
// a typo from a JS caller (or an `as`-cast TS caller) fails loud at
// construct time instead of silently disabling the policy.
function validateMissingKey(value: MissingKeyOption | undefined): MissingKeyOption {
  if (value === undefined) return "default";
  if (VALID_MISSING_KEYS.has(value)) return value;
  throw new Error(
    `EngineConfig.missingKey: expected "default" | "zero" | "error", got ${describeBoundaryValue(value)}`,
  );
}

// [LAW:one-type-per-behavior] Shared safe formatter for boundary
// diagnostics — every validator that rejects an out-of-shape JS value
// uses this to describe what was actually passed. `JSON.stringify`
// would have thrown on bigint or cyclic inputs, swapping the intended
// diagnostic for an unrelated TypeError; the diagnostic must survive
// any value the caller might mis-pass.
function describeBoundaryValue(value: unknown): string {
  if (typeof value === "string") return JSON.stringify(value);
  if (value === null) return "null";
  if (value === undefined) return "undefined";
  if (typeof value === "bigint") return `${value}n`;
  if (typeof value === "number" || typeof value === "boolean") return String(value);
  if (typeof value === "symbol") return value.toString();
  if (typeof value === "function") return "[Function]";
  return `[${typeof value}]`;
}

// [LAW:one-source-of-truth] `Delims` is canonical in `parser/lexer.ts`
// (the lowest layer that consumes it). Re-exported here so consumers
// reaching `EngineConfig` see the type in the same module without
// needing to import from internal paths.
export type { Delims };

// [LAW:types-are-the-program] The TS interface is the canonical shape;
// this is the JS-boundary mirror — a typo'd or partially-set object
// from a JS caller (or an `as`-cast TS caller) fails loud at construct
// time instead of producing pathological tokenization later. Returns
// `undefined` for "no override" so the parser falls back to its own
// default and we never need a separate "are delims set" boolean.
function validateDelims(value: Delims | undefined): Delims | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "object" || value === null) {
    throw new Error(
      `EngineConfig.delims: expected { left, right } object, got ${describeBoundaryValue(value)}`,
    );
  }
  if (typeof value.left !== "string" || value.left.length === 0) {
    throw new Error(
      `EngineConfig.delims.left: expected non-empty string, got ${describeBoundaryValue(value.left)}`,
    );
  }
  if (typeof value.right !== "string" || value.right.length === 0) {
    throw new Error(
      `EngineConfig.delims.right: expected non-empty string, got ${describeBoundaryValue(value.right)}`,
    );
  }
  return { left: value.left, right: value.right };
}

// [LAW:types-are-the-program] The strongest theorem the gate needs is
// that every registration's declared arity actually covers its declared
// slots. TypeScript carries most of it — `arity` is required, and the
// three kinds are a closed union — but not this last correlation: only
// `"exact"` may declare zero slots. `"variadic"` reads its repeating
// slot off the end of `argTypes`, so with none declared its minimum
// derives to -1 and the gate accepts any count; `"alternating"` indexes
// `i % argTypes.length`, so with none declared every slot lookup is
// NaN. Both silently disable the gate for that func rather than failing
// — [LAW:no-silent-failure] — which is why this is a construct-time
// error and not a permissive fallback.
//
// Expressing it in the type would mean splitting `TemplateFunc` into a
// union discriminated on `arity.kind`, with the variadic arm requiring
// a non-empty `argTypes` tuple. That correlation does not survive the
// `Pick` the gate takes (`ArgSpec`), so it would buy a compile-time
// check for registrations and lose one at the gate. This is the same
// JS-boundary mirror `validateMissingKey` and `validateDelims` are.
//
// The predicate is a returning switch rather than `kind !== "exact"` so
// that adding a fourth `Arity` kind fails to compile until someone says
// which side of this line it falls on.
function readsSlotsFromArgTypes(arity: Arity): boolean {
  switch (arity.kind) {
    case "exact":
      return false;
    case "variadic":
      return true;
    case "alternating":
      return true;
  }
}

// [LAW:parse-dont-validate] The one checkpoint for a declaration. It
// runs at construct time, which is the only moment at which a malformed
// `TemplateFunc` can be reported against the line that wrote it, and it
// fails loudly — so the gate downstream may assume every `ArgSpec` it
// reads is well-formed and never re-checks one.
//
// `argTypes` membership is checked here rather than at the gate for the
// same reason arity well-formedness is (template-arity-n2j.7ve). A
// declaration that casts past `ArgType` (`["number" as ArgType]`, a
// stale registration, a JS caller with no compile-time guard) used to
// construct cleanly and then raw-throw `Error("invalid ArgType: number")`
// out of `matchesArgType` mid-render: outside the TemplateError
// hierarchy, with no position, no caret, and no func name — from inside
// the gate, which is exactly the failure shape this epic exists to
// remove. The kind a slot declares is a fact about the *declaration*,
// knowable before any template is parsed, so this is where it is known.
//
// The `default` arms in `matchesArgType` and `humanArgType` stay: their
// `never` assignment is the compile-time guardrail that forces an arm
// per kind, and their throw is now unreachable by construction rather
// than a live path a consumer can reach.
function parseRegistrations(funcs: FuncMap): ReadonlyMap<string, Callee> {
  const callees = new Map<string, Callee>();
  for (const [name, fn] of Object.entries(funcs)) {
    // An index loop, so a hole in a sparse array is refused too.
    const slots = Array.from({ length: fn.argTypes.length }, (_, slot) =>
      parseSlot(`EngineConfig.funcs.${name}: argTypes[${slot}]`, fn.argTypes[slot], isInclude(fn)),
    );
    if (readsSlotsFromArgTypes(fn.arity) && fn.argTypes.length === 0) {
      throw new Error(
        `EngineConfig.funcs.${name}: arity ${JSON.stringify(fn.arity.kind)} needs at ` +
          `least one declared argType (it reads its repeating slot from the end of ` +
          `argTypes); declare the slots the Go signature has, or use { kind: "exact" }`,
      );
    }
    if (
      fn.arity.kind === "alternating" &&
      (!Number.isSafeInteger(fn.arity.minimum) || fn.arity.minimum < 0)
    ) {
      throw new Error(
        `EngineConfig.funcs.${name}: arity "alternating" needs a non-negative integer ` +
          `minimum, got ${String(fn.arity.minimum)}; the gate rejects every count below ` +
          `it, so a negative or non-finite minimum would disable the lower bound`,
      );
    }
    callees.set(name, toCallee(fn, slots));
  }
  return callees;
}

// One declared slot, parsed: a bare type is a slot with no role.
function parseSlot(where: string, declared: unknown, include: boolean): Slot {
  if (typeof declared !== "object" || declared === null) {
    return { type: parseArgType(where, declared), role: "computed" };
  }
  const { type, role } = declared as { readonly type?: unknown; readonly role?: unknown };
  if (!(ARG_ROLES as readonly unknown[]).includes(role)) {
    throw new Error(
      `${where}.role is ${JSON.stringify(role)}, which is not an ArgRole; declare one of ` +
        `${ARG_ROLES.join(", ")}, or the bare type for a slot with no role`,
    );
  }
  // `include`'s first argument picks the define and its result is a render
  // the engine owns, so no role is true of any of its slots.
  if (include) {
    throw new Error(
      `${where}: include declares no argument roles; its name argument chooses which ` +
        `text it renders`,
    );
  }
  if ("accepts" in declared) {
    if (role !== "style" || type !== "string" || typeof declared.accepts !== "function") {
      throw new Error(`${where}.accepts requires a string style slot and a predicate`);
    }
    return { type, role: declared.accepts as (candidate: string) => boolean };
  }
  return { type: parseArgType(`${where}.type`, type), role: role as ArgRole };
}

function parseArgType(where: string, declared: unknown): ArgType {
  if (!(ARG_TYPES as readonly unknown[]).includes(declared)) {
    throw new Error(
      `${where} is ${JSON.stringify(declared)}, which is not an ArgType; declare one of ` +
        `${ARG_TYPES.join(", ")}`,
    );
  }
  return declared as ArgType;
}

// [LAW:types-are-the-program] `isT` may be left at its string default only
// when T is a string; any other T — an object, or `string | Frag` whose
// funcs return fragments — must name its fragments, or they print as
// `map[…]` text. The compiler is the one enforcer.
export type EngineConfig<T> = EngineConfigFields<T> &
  ([T] extends [string] ? unknown : { readonly isT: (value: unknown) => value is T });

export interface OutputComposition<T> {
  /**
   * Compose a define's ordered output into one T for `include`. Empty input
   * produces empty output. Nested composition must preserve the same content
   * and range metadata as composing all the fragments at once.
   * Strings default to exact concatenation. Supply this for rich output.
   * For primitive output, the engine's ordinary text lift must round-trip
   * a composed value when it is emitted again.
   */
  readonly concat: (parts: readonly T[]) => T;
}

interface EngineConfigFields<T> extends Partial<OutputComposition<T>> {
  /** Convert a text literal (or string-returning function result) into T. */
  readonly fromString: (s: string) => T;
  /**
   * Flatten a T (or other engine-managed value) into a string.
   *
   * [LAW:single-enforcer] Dual of `fromString`: one place owns the
   * string→T direction, this owns the T→string direction. Built-ins
   * registered against the `"stringifiable"` ArgType call this for each
   * T they print, nested ones included; every non-T value prints as Go's
   * `%v` and never reaches it.
   *
   * Default behaviour: passes through any value that is already a
   * `typeof "string"` and throws `TypeMismatchError` for everything
   * else. That makes the `T = string` case (consumer set
   * `fromString: (s) => s`) work out of the box, while a non-string T
   * configured without a `toString` errors loudly the first time a
   * `"stringifiable"` slot encounters a T value — never silently.
   */
  readonly toString?: (value: T) => string;
  /**
   * Is this value a T? At the output stream a T is pushed as itself and
   * anything else is printed as Go prints it (`[a b]`, `map[k:v …]`, a
   * Date's own String); at a call, a `"T"` ArgType slot accepts exactly
   * what this says.
   *
   * [LAW:single-enforcer] The one predicate for what is a T. At the output
   * stream a string, number, boolean or nil is lifted through `fromString`
   * before it is asked, so it decides only for structured values.
   * Default: a string — the T the default `fromString`/`toString` pair
   * supports — so a plain object prints `map[k:v …]` as Go's `%v` does.
   * Required by the type whenever T is not a string, e.g.
   * `isT: (v) => v instanceof RichText`.
   */
  readonly isT?: (value: unknown) => value is T;
  /**
   * PRNG source for `sprigRandom` functions. Defaults to `Math.random`.
   * Supply a seeded generator for reproducible templates.
   *
   * [LAW:single-enforcer] One config field owns the randomness source;
   * pass this to `sprigRandom(config.random)` when composing a full
   * sprig engine so the seam is wired once, not per-function.
   */
  readonly random?: () => number;
  /**
   * Clock source for `sprigDatetime` functions. Defaults to
   * `() => new Date()`. Supply a frozen clock for deterministic test
   * output.
   *
   * [LAW:single-enforcer] One config field owns the time source; pass
   * this to `sprigDatetime(config.clock)` when composing a full sprig
   * engine so the seam is wired once, not per-function.
   */
  readonly clock?: () => Date;
  /**
   * Policy for missing field / map-key access. Defaults to `"default"`
   * (matching Go's `text/template` default — silent `<no value>`). See
   * `MissingKeyOption` for the full enum semantics.
   *
   * [LAW:single-enforcer] One config field owns the policy; the
   * `resolveFieldChain` gate is the only site that consults it.
   * [LAW:dataflow-not-control-flow] The policy is data flowing into a
   * fixed gate, not a branch sprinkled across accessors.
   */
  readonly missingKey?: MissingKeyOption;
  /**
   * Optional override for the template action delimiters. Mirrors
   * Go's `text/template.Template.Delims(left, right)`. Both sides
   * are required if specified — neither may be empty.
   *
   * [LAW:single-enforcer] Validated once at construct time and
   * threaded into the parser as immutable data; no re-validation
   * along the call chain.
   * [LAW:dataflow-not-control-flow] The delim pair is data flowing
   * into the fixed lexer state machine — no new modes, no new
   * branches, just different constant values seeded at construction.
   */
  readonly delims?: Delims;
  /** Optional registry of named functions usable in pipelines. */
  readonly funcs?: FuncMap;
  /**
   * Every `T` the template emits passes through here with the marks it
   * depends on (see `marked`), and the return is what reaches the output.
   * The marks are those of every value the emitting action read and of
   * every `if`/`with`/`range` arm it sits in; a mark is reported early,
   * never late, and a mark bound somewhere nobody reads is not reported.
   * Called for every emission, an empty set included. Default: returns
   * `value` unchanged.
   *
   * `styleOnly` is the part of `marks` that reached `value` only through
   * `"style"` arguments (passed on by `"content"` ones; see `ArgRole`):
   * none of them can have changed the emitted text, only how it looks.
   * Every other mark in `marks` may have changed the text. `marks` is the
   * same set whatever funcs declare, so a hook that reads only `marks`
   * misses nothing; with no roles declared, `styleOnly` is empty.
   */
  readonly emitted?: (value: T, marks: ReadonlySet<unknown>, styleOnly: ReadonlySet<unknown>) => T;
  /**
   * Called once each time an `if`/`with`/`range` pipe is evaluated,
   * before either arm runs — so a decision whose taken arm emits nothing
   * (or which has no arm to take) still says what it depended on. Also
   * called for each call of a func that declares `writes` (the output may
   * show that write later with no cell to say it on), and for each action
   * or control pipe that throws. Every call carries the marks of the
   * values read and of every `if`/`with`/`range` arm it sits in.
   * Default: does nothing.
   */
  readonly decided?: (marks: ReadonlySet<unknown>) => void;
}

// Per-evaluate context. Threaded through every internal method.
// The bodies a control construct chooses among.
interface Arms {
  readonly list: ListNode;
  readonly elseList?: ListNode;
}

interface EvalContext<T> {
  // [LAW:no-ambient-temporal-coupling] Each invocation owns its host state.
  // Sub-templates inherit it even when their dot and root are replaced.
  readonly host: unknown;
  // Where a fragment goes once produced. The root evaluation's sink
  // pushes through `emitted` onto the output; `include`'s sink captures
  // the fragment for composition. A later action can emit the composed T.
  readonly emit: (value: T, provenance: Provenance) => void;
  // Where a decision's marks go. The root's sink is the engine's `decided`;
  // `include`'s also joins them to its result, which hangs on every
  // decision its body made, an arm that emitted nothing included.
  readonly decided: (marks: Marks) => void;
  readonly defines: Defines;
  readonly source: string | undefined;
  // The control-pipe marks of every arm being evaluated: an emission
  // here depends on the branches that led to it.
  readonly marks: Marks;
  // How many define bodies enclose this one, for the error that names a
  // recursion too deep for the host's stack.
  readonly depth: number;
}

// [LAW:types-are-the-program] Internal control-flow sentinels for
// `{{break}}` / `{{continue}}`. They are NOT user-facing errors —
// `TemplateError` deliberately is not their base — and they never
// escape `evalRange`: the parser guarantees (via rangeDepth) that
// every Break/Continue node is lexically inside a Range body, and
// the range body is the only thrower-and-catcher of these. A
// reference-identity check at the catch site is the strongest
// possible discriminator: no string matching, no error-message
// drift, no risk of swallowing user errors. See [LAW:single-enforcer]
// — these constants are the one source of truth for the signal.
const BREAK_SIGNAL = Object.freeze({ kind: "break" as const });
const CONTINUE_SIGNAL = Object.freeze({ kind: "continue" as const });

// [LAW:dataflow-not-control-flow] Pipeline-fed value, structurally
// distinguished from absence. Replaces an earlier `unknown` parameter
// where `undefined` was overloaded to mean both "no pipe" and "pipe of
// undefined" — a sentinel collision that produced arity-mismatched
// calls when a function legitimately returned `undefined`. The
// discriminator now drives the append decision; the value (including
// `undefined`) flows through unchanged.
type Piped =
  | { readonly kind: "none" }
  | { readonly kind: "value"; readonly value: unknown; readonly provenance: Provenance };

const NO_PIPE: Piped = { kind: "none" };

// The one wording for a by-name render whose name nothing defines, whether
// a template or the host asked.
const notDefined = (name: string): string => `template ${JSON.stringify(name)} is not defined`;

/**
 * A parsed template bound to its parent engine.
 *
 * Template instances are immutable — `evaluate(scope)` may be called
 * any number of times with different scopes, matching the
 * "parse-once-eval-many" invariant from the epic spec. The `source`
 * property exposes the original template text for debugging /
 * diagnostics.
 *
 * Construct via `engine.parse(src)`. The constructor is private so
 * the public type surface need not reference internal AST shapes.
 */
// [LAW:one-source-of-truth] `internalCreateTemplate` is the *only*
// callable factory for Template. Captured from the static block below
// so that Engine (and only Engine) can construct Templates without
// exposing the parsed AST shape on the public type surface.
let internalCreateTemplate: <U>(
  source: string,
  evaluate: Template<U>["evaluate"],
  evaluateDefine: Template<U>["evaluateDefine"],
  defines: Defines,
  referencedFunctions: ReadonlySet<string>,
  referencedCalls: readonly ReferencedCall[],
) => Template<U>;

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

/**
 * A scalar value statically decodable from a literal argument node. Numbers
 * carry the same JS value evaluation would produce (safe ints as `number`,
 * larger ints as `bigint`); `null` is the projection of the `nil` literal.
 */
export type ReferencedLiteral = string | number | bigint | boolean | null;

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

export class Template<T> {
  readonly source: string;
  private readonly _evaluate: Template<T>["evaluate"];
  private readonly _evaluateDefine: Template<T>["evaluateDefine"];
  private readonly _defines: Defines;
  // [LAW:types-are-the-program] The set of FuncMap names this template
  // references, computed ONCE from the parsed AST at construction. A name here
  // is a function the template *can* call (it is the head of some command, or
  // appears as a function-valued argument); whether a given evaluation reaches
  // it is a runtime question this static fact does not answer. Frozen so the
  // exposed set cannot be mutated by a caller.
  private readonly _referencedFunctions: ReadonlySet<string>;
  // [LAW:types-are-the-program] Every command-head call with its literal string
  // args, computed ONCE from the same parsed AST. A superset of the information
  // in `_referencedFunctions` (every call's name is also a referenced function),
  // exposed separately so the cheaper name-only query stays a `Set`.
  private readonly _referencedCalls: readonly ReferencedCall[];

  private constructor(
    source: string,
    evaluate: Template<T>["evaluate"],
    evaluateDefine: Template<T>["evaluateDefine"],
    defines: Defines,
    referencedFunctions: ReadonlySet<string>,
    referencedCalls: readonly ReferencedCall[],
  ) {
    this.source = source;
    this._evaluate = evaluate;
    this._evaluateDefine = evaluateDefine;
    this._defines = defines;
    this._referencedFunctions = referencedFunctions;
    this._referencedCalls = referencedCalls;
  }

  static {
    internalCreateTemplate = <U>(
      source: string,
      evaluate: Template<U>["evaluate"],
      evaluateDefine: Template<U>["evaluateDefine"],
      defines: Defines,
      referencedFunctions: ReadonlySet<string>,
      referencedCalls: readonly ReferencedCall[],
    ) =>
      new Template(source, evaluate, evaluateDefine, defines, referencedFunctions, referencedCalls);
  }

  /**
   * The named sub-templates this template can invoke — its own `{{define}}`s
   * chained onto whatever it inherited at parse. Pass it to `engine.parse` as
   * `inherit` to let another template invoke the same set without re-parsing
   * (and re-allocating) it: the idiom for a shared helper preamble is
   * `const helpers = engine.parse(preamble).defines()` once, then
   * `engine.parse(src, helpers)` per template. Opaque: the AST inside is not
   * part of the public surface.
   */
  defines(): Defines {
    return this._defines;
  }

  evaluate(scope: unknown, context?: unknown): T[] {
    return this._evaluate(scope, context);
  }

  /**
   * Render one named sub-template — any `{{ define }}` in {@link defines}, its
   * own or inherited — with `scope` as its dot and `$`, as Go's
   * `ExecuteTemplate` does. The output is the same `T[]` a whole-template
   * {@link evaluate} produces, through the same `emitted` / `decided` hooks.
   */
  evaluateDefine(name: string, scope: unknown, context?: unknown): T[] {
    return this._evaluateDefine(name, scope, context);
  }

  /**
   * The FuncMap function names this template references — every identifier that
   * names a function in this parse: the template body and its own `{{ define }}`
   * blocks. A set inherited at parse (see {@link Template.defines}) is described
   * by the template that parsed it, not here.
   *
   * This is a STATIC fact derived from the parsed AST, not an execution trace:
   * a name in the set is a function the template *can* invoke; a name absent
   * from the set is one it provably never invokes. Use it to ask "does this
   * template use helper X?" without evaluating it (e.g. to discover which
   * templates depend on a feature func) — robust where a source-text scan is
   * not, because it sees through whitespace, pipelines, and field/string
   * lookalikes.
   *
   * Built-in operators registered for every engine (`and`, `eq`, `index`,
   * `printf`, …) are reported the same as consumer funcs — a referenced name is
   * a referenced name regardless of who registered it.
   */
  referencedFunctions(): ReadonlySet<string> {
    return this._referencedFunctions;
  }

  /**
   * Every command-head call in this parse — the template body and its own
   * `{{ define }}` blocks, never an inherited set — in preorder, each paired with its positional arguments projected to literal
   * strings (a non-string-literal argument is reported as `null`, preserving
   * argument positions).
   *
   * Like {@link referencedFunctions} this is a STATIC fact from the parsed AST,
   * not an execution trace. Use it when "is X called?" is not enough and you
   * need the literal arguments a call was written with — e.g. to discover that a
   * template contains `{{ menu "applyTheme" "themePage" }}` and read its first
   * argument without evaluating the template. Each call's `argExprs` carries the
   * full {@link ReferencedArg} projection (scalar literals, nested literal calls
   * like `(dict "k" "v")`, `dynamic` for eval-time values); `args` is its
   * string-literal-only view. Calls whose head is not a bare function
   * identifier (e.g. a field invoked via `call`) are not reported here; their
   * names still appear in {@link referencedFunctions}.
   */
  referencedCalls(): readonly ReferencedCall[] {
    return this._referencedCalls;
  }
}

// [LAW:single-enforcer] The one place "which functions does this AST reference"
// is computed — a single preorder walk (the shared traversal helper) over the
// root body and every `{{ define }}` body. In go-template's grammar every
// IdentifierNode names a function (bare `true`/`nil`/numbers parse to their own
// node kinds), whether it is a command head (`{{ f x }}`) or a function-valued
// argument (`{{ call .x f }}`), so collecting every Identifier is exactly the
// set of referenced functions — no positional special-casing.
function collectReferencedFunctions(parsed: ParseResult): ReadonlySet<string> {
  const names = new Set<string>();
  const collect = (root: Node): void => {
    walk(root, (node) => {
      if (node.type === "Identifier") names.add(node.ident);
    });
  };
  collect(parsed.root);
  for (const entry of parsed.ownDefines.values()) collect(entry.list);
  return names;
}

const DYNAMIC_ARG: ReferencedArg = { kind: "dynamic" };

// [LAW:single-enforcer] The one place an argument node becomes a
// ReferencedArg. Literal leaves decode to the SAME JS value evaluation
// produces — strings/bools directly, numbers via the shared `numberValue`
// (complex literals have no scalar carrier, so they stay `dynamic` rather
// than invent one), `nil` as `null`. A parenthesised argument parses as a
// PipeNode; only the trivial pipe — no declarations, exactly one command,
// an Identifier head — is a statically readable nested call `(f a b …)`,
// projected recursively. Every other shape is an eval-time value: `dynamic`.
function projectArg(node: Node): ReferencedArg {
  switch (node.type) {
    case "String":
      return { kind: "literal", value: node.value };
    case "Bool":
      return { kind: "literal", value: node.value };
    case "Nil":
      return { kind: "literal", value: null };
    case "Number": {
      const value = numberValue(node);
      return typeof value === "number" || typeof value === "bigint"
        ? { kind: "literal", value }
        : DYNAMIC_ARG;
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
// value is prepended at eval and is not an AST argument) — consistent with how
// the head/args split is defined here.
function collectReferencedCalls(parsed: ParseResult): readonly ReferencedCall[] {
  const calls: ReferencedCall[] = [];
  const collect = (root: Node): void => {
    walk(root, (node) => {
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
  };
  collect(parsed.root);
  for (const entry of parsed.ownDefines.values()) collect(entry.list);
  return calls;
}

export class Engine<T> {
  private readonly fromString: (s: string) => T;
  // [LAW:single-enforcer] Stored alongside `fromString` so the engine
  // owns both halves of the text↔T boundary. Threaded into
  // `enforceArgTypes` so `"stringifiable"` slots probe with the same
  // function that downstream func bodies will re-use to flatten.
  private readonly toString: (value: unknown) => string;
  private readonly isT: IsT;
  private readonly concat: (parts: readonly T[]) => T;
  private readonly truthy: (value: unknown) => boolean;
  // [LAW:parse-dont-validate] Built once from the checked registrations;
  // a Map, so a name that is not registered — `constructor` included — is
  // absent rather than an `Object.prototype` member.
  private readonly funcs: ReadonlyMap<string, Callee>;
  // [LAW:single-enforcer] One field, consulted only at `resolveFieldChain`.
  // [LAW:one-source-of-truth] Default is `"default"` so the engine
  // matches Go's `text/template` default ("missingkey=default" /
  // "invalid"). The conformance corpus is generated by Go's reference
  // implementation under that default; aligning the JS default keeps
  // byte-parity for any fixture exercising missing keys.
  private readonly missingKey: MissingKeyOption;
  // [LAW:single-enforcer] One field, threaded into the parser as
  // immutable data. `undefined` means "use parser's defaults" — we
  // never store a synthesized default here, so the engine can't
  // accidentally diverge from whatever the parser considers default.
  private readonly delims: Delims | undefined;
  // [LAW:dataflow-not-control-flow] Always called; an unconfigured hook is
  // the identity / no-op, so provenance is one path whether or not anyone
  // listens.
  private readonly emitted: (value: T, marks: Marks, styleOnly: Marks) => T;
  private readonly decided: (marks: Marks) => void;

  private readonly printf: TemplateFunc | undefined;

  constructor(config: EngineConfig<T>) {
    this.fromString = config.fromString;
    // `toString` collides with `Object.prototype.toString`, so a plain
    // `config.toString ?? default` would silently bind the prototype
    // method when the consumer didn't pass anything. Check for an own
    // property explicitly so the fallback only fires for unconfigured
    // engines.
    const userToString = Object.hasOwn(config, "toString") ? config.toString : undefined;
    this.toString = (userToString ?? defaultToString) as (value: unknown) => string;
    // [LAW:no-defensive-null-guards] exception: trust boundary — the
    // EngineConfig flows in from JS callers (no compile-time guard) and
    // TS callers using `as` casts. A typo like `"erro"` would silently
    // degrade to default semantics and disable the strict policy a
    // caller asked for. Validate at construct time so the bad value
    // fails loud at the only place it can be detected.
    this.missingKey = validateMissingKey(config.missingKey);
    // [LAW:no-defensive-null-guards] exception: trust boundary. Same
    // rationale as `missingKey`: a typo'd or partially-set delims
    // object from a JS caller would otherwise produce baffling
    // tokenization at parse time. Fail loud at the only place the
    // mistake can be detected.
    this.delims = validateDelims(config.delims);
    const isOutput = config.isT ?? ((v: unknown): v is T => DEFAULT_IS_T(v));
    this.isT = isOutput;
    this.concat =
      config.concat ??
      ((parts) => {
        // [LAW:no-silent-failure] Array.join would silently stringify objects.
        // Check even the empty result against the host's declared output type.
        if (parts.every((part) => typeof part === "string")) {
          const text = parts.join("");
          if (isOutput(text)) return text;
        }
        throw new Error("include with non-string output requires EngineConfig.concat");
      });
    this.truthy = config.concat
      ? (value) =>
          typeof value !== "string" && isOutput(value)
            ? this.toString(value).length !== 0
            : isTruthy(value)
      : isTruthy;
    this.emitted = config.emitted ?? ((value) => value);
    this.decided = config.decided ?? (() => {});
    // [LAW:single-enforcer] Built-ins live in one registry; consumer
    // funcs override on a per-name basis (this gives consumers an
    // escape hatch — desired).
    //
    // [LAW:parse-dont-validate] Arity well-formedness is checked once,
    // here, on the merged map — after overrides, so a consumer cannot
    // shadow a built-in with a malformed declaration. The gate then
    // derives counts from these declarations without re-checking them.
    const builtins = defaultBuiltins(this.toString, this.isT, this.truthy);
    this.printf = builtins.printf;
    this.funcs = parseRegistrations(
      bindTruth(
        {
          ...builtins,
          ...(config.funcs ?? {}),
        },
        this.truthy,
      ),
    );
  }

  /**
   * Parse a template source into a reusable Template handle.
   *
   * The returned Template is immutable; calling `evaluate(scope)` on
   * it any number of times with different scopes is safe and avoids
   * re-parsing.
   */
  parse(source: string, inherit?: Defines): Template<T> {
    const parsed = parseSource(source, this.delims, inherit);
    return internalCreateTemplate(
      parsed.source,
      (scope, context) =>
        this.evalParsed(parsed, scope, context, (root, ctx) =>
          this.evalList(parsed.root, root, ctx),
        ),
      (name, scope, context) => {
        // The call is the host's, at no place in any source. A name it
        // cannot find is the host's mistake, as Go's ExecuteTemplate returns
        // a plain error; the define itself runs as if called from its own
        // body, in the source that declared it.
        const entry = lookupDefine(parsed.defines, name);
        if (!entry) throw new Error(notDefined(name));
        return this.evalParsed(parsed, scope, context, (root, ctx) =>
          this.renderDefine(name, entry, root.dot, entry.list.pos, {
            ...ctx,
            source: entry.source,
          }),
        );
      },
      parsed.defines,
      collectReferencedFunctions(parsed),
      collectReferencedCalls(parsed),
    );
  }

  /**
   * Convenience sugar for `parse(src).evaluate.bind(template)`.
   *
   * Returns a closure taking scope and optional host context. Useful when
   * the template is parsed once at module load and called many times.
   */
  compile(source: string): Template<T>["evaluate"] {
    const template = this.parse(source);
    return template.evaluate.bind(template);
  }

  /**
   * Evaluate a parsed template against a scope value, producing T[].
   *
   * Accepts only Templates produced by `engine.parse(src)` so the
   * public type surface stays clear of internal AST shapes.
   */
  evaluate(template: Template<T>, scope: unknown, context?: unknown): T[] {
    return template.evaluate(scope, context);
  }

  // [LAW:single-enforcer] All evaluation flows through here; the
  // Template closure built in `parse()` calls back into this method.
  private evalParsed(
    parsed: ParseResult,
    scope: unknown,
    host: unknown,
    body: (root: Scope, ctx: EvalContext<T>) => void,
  ): T[] {
    const out: T[] = [];
    const root = rootScope({ value: scope, provenance: NO_PROVENANCE });
    const ctx: EvalContext<T> = {
      host,
      emit: (value, provenance) =>
        out.push(this.emitted(value, allMarks(provenance), styleOnlyOf(provenance))),
      decided: this.decided,
      defines: parsed.defines,
      source: parsed.source,
      marks: NO_MARKS,
      depth: 0,
    };
    body(root, ctx);
    return out;
  }

  // -------------------------------------------------------------------
  // Statement-level dispatch (output-producing nodes).
  // -------------------------------------------------------------------

  private evalList(node: ListNode, scope: Scope, ctx: EvalContext<T>): void {
    for (const child of node.nodes) {
      this.evalNode(child, scope, ctx);
    }
  }

  private evalNode(node: Node, scope: Scope, ctx: EvalContext<T>): void {
    switch (node.type) {
      case "Text":
        ctx.emit(this.fromString(node.text), textOnly(ctx.marks));
        return;
      case "Comment":
        return;
      case "Action":
        // The whole action — pipe, lift, `emitted` — is one read, so a throw
        // anywhere in it reports what it had consumed.
        this.read(ctx, (reads) => {
          const value = this.evalPipe(node.pipe, scope, ctx, reads);
          // Per Go's spec, actions whose pipeline declares variables
          // (`{{ $x := pipe }}`) contribute no output — they're pure
          // assignment statements. Only assignment-free actions emit.
          if (node.pipe.decls.length === 0) {
            ctx.emit(this.lift(value, node.pos, ctx.source), withArm(reads, ctx.marks));
          }
        });
        return;
      case "List":
        this.evalList(node, scope, ctx);
        return;
      case "If":
        this.evalIf(node, scope, ctx);
        return;
      case "Range":
        this.evalRange(node, scope, ctx);
        return;
      case "With":
        this.evalWith(node, scope, ctx);
        return;
      case "Break":
        // [LAW:single-enforcer] The signal is the *only* mechanism;
        // the parser already guarantees we're lexically inside a
        // range, and `evalRange` is the only catcher.
        throw BREAK_SIGNAL;
      case "Continue":
        throw CONTINUE_SIGNAL;
      case "Template":
        this.evalTemplateInvoke(node, scope, ctx);
        return;
      case "Block":
        this.evalBlock(node, scope, ctx);
        return;
      case "Pipe":
      case "Command":
      case "Identifier":
      case "Field":
      case "Variable":
      case "Chain":
      case "Dot":
      case "Nil":
      case "Bool":
      case "Number":
      case "String":
        // These are *expression* nodes — they should never appear as
        // statements at list level. If one does, the AST is malformed.
        throw new EvalError(`unexpected ${node.type} at statement position`, node.pos, {
          source: ctx.source,
        });
      default:
        assertNever(node);
    }
  }

  // -------------------------------------------------------------------
  // Control flow.
  // -------------------------------------------------------------------

  private evalIf(
    node: { pipe: PipeNode; list: ListNode; elseList?: ListNode },
    scope: Scope,
    ctx: EvalContext<T>,
  ): void {
    const frame = constructFrame(scope);
    const { value: cond, reads } = this.read(ctx, (r) => this.evalPipe(node.pipe, frame, ctx, r));
    const arm = this.decide(reads, ctx, frame, node);
    if (this.truthy(cond)) {
      this.evalList(node.list, frame, arm);
    } else if (node.elseList) {
      this.evalList(node.elseList, frame, arm);
    }
  }

  private evalWith(
    node: { pipe: PipeNode; list: ListNode; elseList?: ListNode },
    scope: Scope,
    ctx: EvalContext<T>,
  ): void {
    const frame = constructFrame(scope);
    const { value, reads } = this.read(ctx, (r) => this.evalPipe(node.pipe, frame, ctx, r));
    const arm = this.decide(reads, ctx, frame, node);
    if (this.truthy(value)) {
      this.evalList(node.list, pushScope(frame, { value, provenance: textOnly(arm.marks) }), arm);
    } else if (node.elseList) {
      this.evalList(node.elseList, frame, arm);
    }
  }

  private evalRange(
    node: { pipe: PipeNode; list: ListNode; elseList?: ListNode; pos: Pos },
    scope: Scope,
    ctx: EvalContext<T>,
  ): void {
    // The pipe's decls first bind to the ranged value as a whole (`=`
    // assigns the enclosing variables instead); each iteration then
    // rebinds them to its key and element, as Go's exec.go does.
    const rangeScope = constructFrame(scope);
    const { value, reads } = this.read(ctx, (r) => this.evalPipe(node.pipe, rangeScope, ctx, r));
    const arm = this.decide(reads, ctx, rangeScope, node);
    const { decls, isAssign } = node.pipe;
    // Whether a decl ends as the whole ranged value or as its last key or
    // element hangs on the enumeration, which reads the value's shape — a
    // T's style keys included — so the decision's marks mark it too.
    for (const decl of decls) markVar(rangeScope, decl.idents[0], arm.marks);

    const entries = enumerateForRange(value);
    // [LAW:single-enforcer] Two catch boundaries, exactly mirroring
    // Go's text/template `walkRange` (exec.go: two `defer recover`s
    // around the function and around `oneIteration`):
    //
    //   - The *outer* try catches BREAK_SIGNAL only. It scopes both
    //     the body-iteration loop *and* the `else` clause — so a
    //     break inside a range's else (legal only when there is an
    //     outer range, by the parser's `rangeDepth` rule) terminates
    //     this range, not the outer one.
    //
    //   - The *inner* per-iteration try catches CONTINUE_SIGNAL only.
    //     Continue inside the body advances to the next iteration;
    //     continue inside the else propagates up, because the outer
    //     try doesn't catch it (matches Go: walkContinue is not
    //     caught by walkRange's outer recover).
    //
    // Reference-identity catches — no message-string matching, so
    // unrelated user errors with similar shapes are never swallowed.
    try {
      if (entries.length === 0) {
        if (node.elseList) this.evalList(node.elseList, rangeScope, arm);
        return;
      }
      for (const [key, item] of entries) {
        // Every item, key and decl came out of the ranged value, so each
        // depends on what the range pipe read.
        // The last decl takes the element; a first of two takes the key.
        decls.forEach((decl, i) => {
          const binding = {
            value: i === decls.length - 1 ? item : key,
            provenance: textOnly(arm.marks),
          };
          this.bind(rangeScope, decl, isAssign, binding, ctx);
        });
        const child = pushScope(rangeScope, { value: item, provenance: textOnly(arm.marks) });
        try {
          this.evalList(node.list, child, arm);
        } catch (e) {
          if (e === CONTINUE_SIGNAL) continue;
          throw e;
        }
      }
    } catch (e) {
      if (e === BREAK_SIGNAL) return;
      throw e;
    }
  }

  private evalTemplateInvoke(
    node: { name: string; pipe?: PipeNode; pos: Pos },
    scope: Scope,
    ctx: EvalContext<T>,
  ): void {
    const entry = this.definedEntry(node.name, node.pos, ctx);
    const dot = this.invocationDot(node.pipe, scope, ctx);
    this.renderDefine(node.name, entry, dot, node.pos, ctx);
  }

  // [LAW:single-enforcer] The one lookup a by-name render inside a template
  // (`{{ template }}`, `include`) goes through, and so the one "is not
  // defined" error at a place in a source.
  private definedEntry(name: string, pos: Pos, ctx: EvalContext<T>): DefineEntry {
    const entry = lookupDefine(ctx.defines, name);
    if (!entry) {
      throw new EvalError(notDefined(name), pos, {
        source: ctx.source,
      });
    }
    return entry;
  }

  // [LAW:single-enforcer] Every define body runs here: `{{ template }}`,
  // `{{ block }}` and `include`.
  private renderDefine(
    name: string,
    body: { readonly list: ListNode; readonly source: string | undefined },
    dot: Binding,
    pos: Pos,
    ctx: EvalContext<T>,
  ): void {
    // A template body sees only its own `$`, never the caller's variables.
    // Its errors snippet against the source that declared it, which for an
    // inherited define is not this template's source.
    try {
      this.evalList(body.list, rootScope(dot), {
        ...ctx,
        source: body.source,
        depth: ctx.depth + 1,
      });
    } catch (e) {
      // Go caps nesting at 100000, deeper than any JS host's stack. The
      // recursion runs as deep as the host allows; the overflow becomes one
      // error naming the define, at the innermost frame that can build it,
      // and every frame above passes that `TemplateError` through.
      if (!isStackOverflow(e)) throw e;
      throw new EvalError(
        `template ${JSON.stringify(name)}: nesting depth ${ctx.depth + 1} exceeds the host's stack`,
        pos,
        { source: ctx.source, cause: e },
      );
    }
  }

  // Helm's `include`: the define renders into a capture instead of the
  // output, and the composed T is the call's value. What the body's fragments
  // depend on is what that value depends on, so their marks join `reads`,
  // each on its own side: composing keeps every part's text.
  private include(
    registered: string,
    name: string,
    data: unknown,
    pos: Pos,
    ctx: EvalContext<T>,
    reads: Reads,
  ): T {
    const entry = this.definedEntry(name, pos, ctx);
    const parts: T[] = [];
    const emit = (value: T, provenance: Provenance): void => {
      parts.push(value);
      addProvenance(reads, provenance);
    };
    const decided = (marks: Marks): void => {
      ctx.decided(marks);
      for (const mark of marks) reads.text.add(mark);
    };
    // The dot depends on everything the call has read so far, its data
    // argument included: a mark is reported early, never late. A snapshot:
    // `reads` keeps growing as the body emits.
    const dot = { value: data, provenance: textOnly(snapshotMarks(reads, ctx.marks)) };
    try {
      this.renderDefine(name, entry, dot, pos, { ...ctx, emit, decided });
    } catch (e) {
      // `error calling <registered name>` at the call, with the body's own error —
      // its class, position and source — as the cause. The text is the
      // innermost error's, not every level's again: a chain of includes
      // otherwise repeats itself once per level. A `fail` stays a
      // `FailError`, so the template's own refusal is told apart from the
      // engine's however many includes it passed through.
      if (!(e instanceof TemplateError)) throw e;
      const root = innermost(e);
      const Wrap = root instanceof FailError ? FailError : EvalError;
      throw new Wrap(`error calling ${registered} ${JSON.stringify(name)}: ${root.message}`, pos, {
        source: ctx.source,
        cause: e,
      });
    }
    return this.concat(parts);
  }

  private evalBlock(
    node: { name: string; pipe: PipeNode; list: ListNode; pos: Pos },
    scope: Scope,
    ctx: EvalContext<T>,
  ): void {
    // A block invokes the same-named template if one is registered (or
    // that registration came from the block itself at parse time).
    // The dot for the block body is the pipe's value when present.
    const dot = this.invocationDot(node.pipe, scope, ctx);
    const entry = lookupDefine(ctx.defines, node.name) ?? { list: node.list, source: ctx.source };
    this.renderDefine(node.name, entry, dot, node.pos, ctx);
  }

  // [LAW:single-enforcer] The one place a control pipe's marks are
  // reported, and the one place they join what depends on the decision:
  // whichever arm runs — an empty one, or none — the decision has already
  // said what it read, and every variable an arm may `=`-assign carries it,
  // since its value after the construct hangs on which arm ran.
  private decide(reads: Provenance, ctx: EvalContext<T>, frame: Scope, arms: Arms): EvalContext<T> {
    // Truthiness and enumeration may read a T's style keys, so a decision
    // depends on every mark its pipe read, style ones included.
    const marks = unionMarks(ctx.marks, allMarks(reads));
    ctx.decided(marks);
    for (const name of this.assignedIn(arms)) markVar(frame, name, marks);
    return { ...ctx, marks };
  }

  // The names any `=` in a construct's arms assigns, nested constructs
  // included; fixed by the AST, so found once per construct.
  private readonly assigned = new WeakMap<ListNode, readonly string[]>();
  private assignedIn(arms: Arms): readonly string[] {
    const cached = this.assigned.get(arms.list);
    if (cached !== undefined) return cached;
    const names = new Set<string>();
    const collect = (n: Node): void => {
      if (n.type === "Pipe" && n.isAssign) for (const d of n.decls) names.add(d.idents[0]);
    };
    for (const list of [arms.list, arms.elseList]) if (list) walk(list, collect);
    const found = [...names];
    this.assigned.set(arms.list, found);
    return found;
  }

  // The dot a `template`/`block` invocation pushes: the pipe's value with
  // what it depends on, or, with no pipe, Go's nil data.
  private invocationDot(pipe: PipeNode | undefined, scope: Scope, ctx: EvalContext<T>): Binding {
    const { value, reads } = this.read(ctx, (r) =>
      pipe ? this.evalPipe(pipe, scope, ctx, r) : null,
    );
    return { value, provenance: withArm(reads, ctx.marks) };
  }

  // [LAW:single-enforcer] Every action and control pipe's reads start
  // here, and so does the one guarantee for a pipe that throws: the error the host shows
  // instead of output may clear when a mark it read changes, and with no
  // output there is no cell to say so on, so its reads go to `decided`.
  private read(
    ctx: EvalContext<T>,
    evaluate: (reads: Reads) => unknown,
  ): { readonly value: unknown; readonly reads: Provenance } {
    const reads = newReads();
    try {
      return { value: evaluate(reads), reads };
    } catch (e) {
      ctx.decided(unionMarks(allMarks(reads), ctx.marks));
      throw e;
    }
  }

  // -------------------------------------------------------------------
  // Expression-level dispatch (value-producing).
  // -------------------------------------------------------------------

  // `reads` receives the pipe's provenance: the marks its value depends
  // on. The pipe collects its own inputs — each command's arguments, the
  // value piped into it, the carrier its call returns — so a call's writes
  // depend on what its pipe consumed up to that call, not on what an
  // enclosing pipe read beside it.
  private evalPipe(pipe: PipeNode, scope: Scope, ctx: EvalContext<T>, reads: Reads): unknown {
    if (pipe.cmds.length === 0) {
      throw new EvalError("empty pipeline", pipe.pos, { source: ctx.source });
    }
    // Each command collects into its own `Reads`, and takes in the one
    // before it with the piped value, through that argument's role; the
    // last one is what the pipe's value depends on.
    let inputs = newReads();
    let value: unknown;
    // The merge runs on every path, so a pipe that throws still hands
    // `read` what it had consumed when it failed. A piped value joins only
    // once a call admits it, so a static refusal (an unknown func, a
    // primary given a piped value, a wrong count) reports none of the
    // marks it carried: no mark can clear those errors.
    try {
      value = this.evalCommand(pipe.cmds[0] as CommandNode, scope, ctx, NO_PIPE, inputs);
      for (let i = 1; i < pipe.cmds.length; i++) {
        const piped = { kind: "value", value, provenance: inputs } as const;
        inputs = newReads();
        value = this.evalCommand(pipe.cmds[i] as CommandNode, scope, ctx, piped, inputs);
      }
    } finally {
      addProvenance(reads, inputs);
      reads.strings = inputs.strings;
    }

    // Apply variable declarations / assignments after the pipe is
    // fully evaluated; `evalRange` rebinds them per iteration. A binding
    // takes the pipe's own provenance, never the view `reads` may be: a
    // variable declared inside a `"style"` argument is still the value
    // it was bound to.
    for (const decl of pipe.decls) {
      this.bind(scope, decl, pipe.isAssign, { value, provenance: withArm(inputs, ctx.marks) }, ctx);
    }
    return value;
  }

  // [LAW:single-enforcer] The one place a decl binds: `:=` declares in
  // `scope`'s own frame, `=` overwrites the nearest frame that declared
  // the name and refuses a name no frame declared.
  private bind(
    scope: Scope,
    decl: VariableNode,
    isAssign: boolean,
    binding: Binding,
    ctx: EvalContext<T>,
  ): void {
    const name = decl.idents[0];
    if (!isAssign) {
      declareVar(scope, name, binding);
    } else if (!assignVar(scope, name, binding)) {
      throw undefinedVariable(name, decl.pos, ctx);
    }
  }

  private evalCommand(
    cmd: CommandNode,
    scope: Scope,
    ctx: EvalContext<T>,
    piped: Piped,
    reads: Reads,
  ): unknown {
    if (cmd.args.length === 0) {
      throw new EvalError("empty command", cmd.pos, { source: ctx.source });
    }
    const head = cmd.args[0] as Node;
    const callee = head.type === "Identifier" ? this.funcs.get(head.ident) : undefined;
    if (head.type === "Identifier" && callee !== undefined) {
      return this.call(head.ident, callee, cmd.args.slice(1), piped, cmd.pos, scope, ctx, reads);
    }
    if (head.type === "Identifier") throw this.funcNotFound(head.ident, head.pos, ctx);
    // Go's `notAFunction`: a primary takes no argument, piped or written.
    if (cmd.args.length > 1 || piped.kind === "value") {
      throw new EvalError(
        `cannot apply arguments to a ${head.type} primary; only functions take arguments`,
        cmd.pos,
        { source: ctx.source },
      );
    }
    return this.evalPrimary(head, scope, ctx, reads);
  }

  private funcNotFound(name: string, pos: Pos, ctx: EvalContext<T>): FuncNotFoundError {
    return new FuncNotFoundError(name, pos, {
      source: ctx.source,
      available: [...this.funcs.keys()],
    });
  }

  // A call of a registered func: a command head with its arguments and
  // piped value, or a bare identifier operand with neither.
  private call(
    name: string,
    callee: Callee,
    argNodes: readonly Node[],
    piped: Piped,
    pos: Pos,
    scope: Scope,
    ctx: EvalContext<T>,
    reads: Reads,
  ): unknown {
    const { fn } = callee;
    // Go refuses a call's argument count before evaluating any argument, so
    // a refused call runs none of them and reports none of their marks: no
    // mark can clear a count error.
    const role = callee.admit(
      name,
      argNodes.length + (piped.kind === "value" ? 1 : 0),
      pos,
      ctx.source,
    );
    // [LAW:dataflow-not-control-flow] Every argument reads through the
    // view its slot's role selects; `"computed"`'s view is today's single
    // set.
    const views = { computed: asText(reads), style: asStyle(reads), content: reads };
    let substitutions: readonly string[] | undefined;
    const consume = (i: number, input: Provenance) => {
      const slot = role(i);
      if (fn === this.printf && i === 1) substitutions = input.strings;
      if (typeof slot !== "function") {
        addProvenance(views[slot], input);
      } else if (input.strings?.every((candidate) => slot(candidate))) {
        addProvenance(views.style, input);
      } else {
        addProvenance(views.computed, input);
        const marks = allMarks(input);
        if (marks.size) ctx.decided(unionMarks(marks, ctx.marks));
      }
    };
    if (piped.kind === "value") consume(argNodes.length, piped.provenance);
    const lazy = isLazy(fn);
    const args: unknown[] = argNodes.map((n, i) => {
      const slot = role(i);
      if (typeof slot !== "function" && !(fn === this.printf && i === 1)) {
        const target = views[slot];
        return lazy
          ? () => this.evalPrimary(n, scope, ctx, target)
          : this.evalPrimary(n, scope, ctx, target);
      }
      const evaluate = () => {
        const input = newReads();
        try {
          return this.evalPrimary(n, scope, ctx, input);
        } finally {
          consume(i, input);
        }
      };
      return lazy ? evaluate : evaluate();
    });
    // [LAW:dataflow-not-control-flow] The discriminator drives whether
    // the pipe value is appended; `undefined` flows through as a real
    // value when present, instead of colliding with "no pipe".
    if (piped.kind === "value") {
      const v = piped.value;
      args.push(lazy ? () => v : v);
    }
    const result = this.invoke(name, callee, args, pos, ctx, reads);
    if (
      fn === this.printf &&
      substitutions &&
      args.length === 2 &&
      argNodes[0]?.type === "String"
    ) {
      const parts = argNodes[0].value.split("%");
      if (parts.length === 2 && parts[1]?.startsWith("s")) {
        const suffix = parts[1].slice(1);
        reads.strings = substitutions.map((value) => parts[0] + value + suffix);
      }
    }
    return result;
  }

  // [LAW:single-enforcer] Every call of a registered function — a command
  // head or a bare identifier operand — crosses the gate and has its body's
  // error reported at the call site here, and nowhere else.
  private invoke(
    name: string,
    { fn, spec }: Callee,
    args: unknown[],
    pos: Pos,
    ctx: EvalContext<T>,
    reads: Reads,
  ): unknown {
    try {
      checkArgTypes(name, spec, args, pos, ctx.source, this.toString, this.fromString, this.isT);
    } catch (e) {
      // The gate's own errors are positioned already; a failure it meets
      // while probing (a cyclic structure) is reported at the call as Go
      // reports a function's error.
      if (e instanceof TemplateError) throw e;
      throw new EvalError(`error calling ${name}: ${errorText(e)}`, pos, {
        source: ctx.source,
        cause: e,
      });
    }
    // [LAW:single-enforcer] One cast at the dispatch site. `TemplateFunc.fn`
    // declares `(...args: never[]) => unknown` so consumer impls can narrow
    // their parameter types; we erase that here, having already validated
    // the runtime types via `checkArgTypes`.
    let result: unknown;
    try {
      // [LAW:single-enforcer] A `marked` carrier is unwrapped here and only
      // here — returned or thrown — so no template value is ever one.
      // [LAW:dataflow-not-control-flow] The gate and the error path below
      // are the same for every call; `include` differs only in which body
      // runs, because its body is a render the evaluator owns.
      // The call's own marks join its result's text — the text side of
      // whichever view the enclosing argument's role chose, so a call in a
      // `"style"` argument still reaches the outer result as style.
      const inputs = fn.contextual ? [ctx.host, ...args] : args;
      const carrier = isInclude(fn)
        ? this.include(name, args[0] as string, args[1], pos, ctx, reads)
        : (fn.fn as (...a: unknown[]) => unknown)(...inputs);
      reads.strings = reads.text.size || reads.style.size ? undefined : stringDomain(carrier);
      result = readCarrier(carrier, reads.text);
    } catch (thrown) {
      // A func whose failure depends on a marked value throws
      // `marked(error, …)`: the error may clear when the mark changes, and
      // the enclosing `read` reports it.
      const e = readCarrier(thrown, reads.text);
      // [LAW:single-enforcer] The dispatch site is the *one* place that
      // owns call-site context (pos, source). Funcs that validate nested
      // structure (e.g. list elements, alternating variadic positions)
      // throw TypeMismatchError without pos info; we re-emit with the
      // call-site pos so the snippet points at the failing call.
      if (e instanceof TypeMismatchError) {
        throw new TypeMismatchError(e.funcName, e.argIndex, e.expected, e.receivedSummary, pos, {
          source: ctx.source,
        });
      }
      if (e instanceof FailError) {
        throw new FailError(e.message, pos, { source: ctx.source, cause: e.cause });
      }
      if (e instanceof TemplateError) throw e;
      // Go reports a function's own error as `error calling <name>: <err>`
      // at the call site; the body's error rides along as the cause.
      throw new EvalError(`error calling ${name}: ${errorText(e)}`, pos, {
        source: ctx.source,
        cause: e,
      });
    }
    // Where a write lands escapes the engine — into an object read later,
    // into a fragment already emitted, into the host's data for the next
    // evaluation — so the marks it stored are reported now, on the channel
    // that needs no cell.
    // A snapshot: the command's set keeps growing after this call.
    if (fn.writes === true) ctx.decided(snapshotMarks(reads, ctx.marks));
    return result;
  }

  // A carrier is unwrapped only as a func's own return. One nested inside
  // a returned value is not read there; a func that later returns it alone
  // (`index`, `get`) reads it with its marks, so its value never reaches
  // output without them. Where a template operand reaches one directly
  // (`(box).c`) the likely mistake is named rather than printed.
  private evalPrimary(node: Node, scope: Scope, ctx: EvalContext<T>, reads: Reads): unknown {
    const value = this.evalOperand(node, scope, ctx, reads);
    if (value instanceof Marked) {
      throw new EvalError(
        "a marked() value reached the template from inside a func's return; " +
          "return marked(...) itself, not a structure containing one",
        node.pos,
        { source: ctx.source },
      );
    }
    return value;
  }

  // [LAW:single-enforcer] The one place a read decides whether the value
  // keeps its provenance's split: only a value read whole does
  // (`readsWhole`). Every other read — a field of it, which may expose
  // what styled it, as `(fg (pulse) "x").fg` prints the colour — goes
  // through a view that records every mark as text.
  private evalOperand(node: Node, scope: Scope, ctx: EvalContext<T>, reads: Reads): unknown {
    const into = readsWhole(node) ? reads : asText(reads);
    switch (node.type) {
      case "Dot":
        return this.readDot(scope, into);
      case "Nil":
        return null;
      case "Bool":
        return node.value;
      case "Number":
        return numberValue(node);
      case "String":
        return node.value;
      case "Field":
        return this.resolveFieldChain(this.readDot(scope, into), node.idents, node.pos, ctx);
      case "Variable":
        return this.resolveVariable(node.idents, scope, node.pos, ctx, into);
      case "Identifier": {
        const callee = this.funcs.get(node.ident);
        if (callee === undefined) throw this.funcNotFound(node.ident, node.pos, ctx);
        return this.call(node.ident, callee, [], NO_PIPE, node.pos, scope, ctx, into);
      }
      case "Chain":
        return this.resolveFieldChain(
          this.evalPrimary(node.node, scope, ctx, into),
          node.fields,
          node.pos,
          ctx,
        );
      case "Pipe":
        return this.evalPipe(node, scope, ctx, into);
      default:
        throw new EvalError(`cannot evaluate ${node.type} as a value`, node.pos, {
          source: ctx.source,
        });
    }
  }

  // -------------------------------------------------------------------
  // Field chains and variables.
  // -------------------------------------------------------------------

  private resolveFieldChain(
    receiver: unknown,
    idents: readonly string[],
    pos: Pos,
    ctx: EvalContext<T>,
  ): unknown {
    const result = walkFieldChain(receiver, idents);
    if (result !== MISSING) return result;
    // [LAW:dataflow-not-control-flow] Single gate, three productions.
    // The policy value (a discriminator already validated by the
    // EngineConfig type) drives which production runs — no checks
    // scattered across accessors. `"default"` and `"zero"` collapse to
    // the same JS-observable behavior because JS lacks the static
    // value-type info Go's `reflect.New(elemType).Elem()` consumes; the
    // option is accepted for API parity (see MissingKeyOption JSDoc).
    if (this.missingKey === "error") {
      throw new MissingFieldError(idents, pos, { source: ctx.source });
    }
    return undefined;
  }

  private resolveVariable(
    idents: VariableNode["idents"],
    scope: Scope,
    pos: Pos,
    ctx: EvalContext<T>,
    reads: Reads,
  ): unknown {
    const [head, ...tail] = idents;
    const binding = lookupVar(scope, head);
    if (binding === undefined) throw undefinedVariable(head, pos, ctx);
    reads.strings = binding.provenance.strings;
    addProvenance(reads, binding.provenance);
    return tail.length === 0
      ? binding.value
      : this.resolveFieldChain(binding.value, tail, pos, ctx);
  }

  private readDot(scope: Scope, reads: Reads): unknown {
    reads.strings = scope.dot.provenance.strings;
    addProvenance(reads, scope.dot.provenance);
    return scope.dot.value;
  }

  // -------------------------------------------------------------------
  // Output stream.
  // -------------------------------------------------------------------

  // The fragment an action's value becomes on the output stream.
  private lift(value: unknown, pos: Pos, source: string | undefined): T {
    // Matches Go's text/template, which prints `<no value>` for a nil
    // pipeline rather than skipping the emit.
    if (value === null || value === undefined) return this.fromString("<no value>");
    if (typeof value === "string") return this.fromString(value);
    if (typeof value === "number" || typeof value === "boolean" || typeof value === "bigint") {
      return this.fromString(String(value));
    }
    // A T is pushed as itself; anything else prints as Go's
    // `fmt.Sprintf("%v", v)` would (`[a b c]`, `map[k:v]`), which keeps the
    // conformance corpus byte-equal.
    if (this.isT(value)) return value as T;
    try {
      return this.fromString(formatV(value, this.toString, this.isT));
    } catch (err) {
      // Every failure to print — a refusal, a T with no flattener, a
      // cyclic structure — is reported at the action.
      const message =
        err instanceof UnprintableError ? err.message : `cannot print: ${errorText(err)}`;
      throw new EvalError(message, pos, { source, cause: err });
    }
  }
}

// [LAW:one-source-of-truth] The engine's default `isT`, shared by the
// constructor and the standalone `enforceArgTypes`, so the output stream and
// the `"T"` ArgType gate cannot disagree about what a T is by default.
export const DEFAULT_IS_T: IsT = (v) => typeof v === "string";

// ---------------------------------------------------------------------------
// Convenience constructor matching the future public-API shape (.api.1).
// ---------------------------------------------------------------------------

export function createEngine<T>(config: EngineConfig<T>): Engine<T> {
  return new Engine(config);
}

// ---------------------------------------------------------------------------
// No-silent-flatten guard.
//
// [LAW:single-enforcer] This is the *one* place where argument types
// are validated against runtime values. Every function call routes
// through here.
// ---------------------------------------------------------------------------

// Exported for the deep-import universal-property harness (see
// `test/conformance/no-silent-flatten-universal.test.ts`). Not part of
// the public stability surface — `src/index.ts` does not re-export it.
//
// `toString` is optional so the harness (and any other deep-import
// caller) keeps compiling unchanged. When omitted, the default
// stringifier is used; that only affects `"stringifiable"` slots, where
// a T then follows `defaultToString` — a string flattens, any other T is
// refused. The print family and the escapers declare those slots, so a
// deep-import caller passing no `toString` is probing a stricter engine
// than one a consumer configured with its own.
export function enforceArgTypes(
  funcName: string,
  spec: ArgSpec,
  values: unknown[],
  pos: Pos,
  src: string | undefined,
  toString: (value: unknown) => string = defaultToString,
  fromString: (s: string) => unknown = defaultFromString,
  isT: IsT = DEFAULT_IS_T,
): void {
  admitArgCount(funcName, spec, values.length, pos, src);
  checkArgTypes(funcName, spec, values, pos, src, toString, fromString, isT);
}

// [LAW:parse-dont-validate] The count check is the first leg of the
// gate and it fails loudly: a call whose argument count the declared
// arity does not accept never reaches the slot loop, and never reaches
// the body. Everything after it — and every func body downstream of it —
// may assume the count is one the signature admits, so nothing inland
// counts arguments again.
//
// It runs *before* the slot loop deliberately. Too few arguments shifts
// the remaining ones into the wrong slots, so checking types first
// reports a missing argument as a type error: `substr "a"` used to
// complain that a string flowed into an integer slot, which is
// confidently wrong about which mistake the author made. The engine runs
// it before evaluating any argument, as Go's `evalCall` does.
export function admitArgCount(
  funcName: string,
  spec: ArgSpec,
  count: number,
  pos: Pos,
  src: string | undefined,
): void {
  const accepted = acceptedArgCount(spec.argTypes, spec.arity);
  if (count < accepted.minimum || count > accepted.maximum) {
    throw new ArgCountError(funcName, accepted, count, pos, { source: src });
  }
}

// The slot loop: every value against its declared type, on a count
// `admitArgCount` has admitted.
function checkArgTypes(
  funcName: string,
  spec: ArgSpec,
  values: unknown[],
  pos: Pos,
  src: string | undefined,
  toString: (value: unknown) => string,
  fromString: (s: string) => unknown,
  isT: IsT,
): void {
  const { argTypes, arity } = spec;
  // [LAW:dataflow-not-control-flow] No short-circuit. The shape of work
  // is fixed: validate every positional value against its declared
  // type. Variability lives in `argTypes` (use intent-named kinds like
  // `"value"` for genuinely heterogeneous slots), never in whether
  // validation runs.
  //
  // [LAW:single-enforcer] Slot lookup is a single function — the
  // variadic-overflow rule (trailing-repeat, modulo cycle when the
  // arity is `"alternating"`) lives here once, not duplicated at the
  // loop body. See template-laws-3gt.3 for the alternation motivation
  // (`dict`'s string/value kv pairing).
  const lookup = makeSlotLookup(argTypes, arity);
  let firstOrdered = -1;
  let firstComparable = -1;
  for (let i = 0; i < values.length; i++) {
    const declared = lookup(i);
    const value = values[i];
    const refusal = refusalOf(declared, value, toString, isT);
    if (refusal !== undefined) {
      // An integer slot refusing a number is Go's `expected integer`
      // refusal, and says so with the value; every other refusal is a
      // kind mismatch.
      if (
        (declared === "int" || declared === "truncating-int") &&
        (typeof value === "number" || typeof value === "bigint")
      ) {
        throw new NotIntegerError(funcName, i + 1, value, pos, { source: src });
      }
      throw new TypeMismatchError(funcName, i + 1, humanArgType(declared), refusal, pos, {
        source: src,
      });
    }
    // [LAW:single-enforcer] The lift lives at the gate, never in func
    // bodies — bodies of "liftable" slots see T, full stop. Mirrors the
    // T→string direction owned by `engine.toString` (used by
    // `"stringifiable"`); this is the string→T direction owned by
    // `engine.fromString`. Probe-only matchers stay pure; this gate
    // mutation is the one place a typed boundary actually rewrites.
    if (declared === "liftable" && typeof value === "string") {
      values[i] = fromString(value);
    }
    // [LAW:single-enforcer] Numeric carrier normalization lives at the
    // gate so bodies receive `number`, never `number | bigint`. Mirrors
    // the "liftable" lift above: matcher proves membership, gate
    // mutates to the canonical carrier. Bodies of "int"/"float" slots
    // can rely on `typeof value === "number"`. Added by epic
    // template-variance-num-carrier-hfv.1; consumers migrated in .2/.3;
    // the transitional "number" kind was retired in .4 so this gate is
    // the only normalization site.
    if (declared === "truncating-int") {
      values[i] = Math.trunc(Number(value));
    } else if (declared === "int" || declared === "float") {
      values[i] = Number(value);
    }
    // [LAW:single-enforcer] The cross-slot ordering rule lives here,
    // alongside the per-slot type rule, so "what counts as a valid
    // comparison" has a single enforcer. Each "ordered" slot must
    // share a kind with the first "ordered" slot in the same call,
    // with number↔bigint bridged.
    if (declared === "ordered") {
      if (firstOrdered === -1) {
        firstOrdered = i;
      } else if (!sameOrderedKind(values[firstOrdered], value)) {
        throw new TypeMismatchError(
          funcName,
          i + 1,
          `${humanArgType("ordered")} of the same kind as ${typeNameOf(values[firstOrdered])}`,
          typeNameOf(value),
          pos,
          { source: src },
        );
      }
    }
    // [LAW:single-enforcer] Same-kind rule for "comparable" — Go's
    // `text/template` errors on `eq "foo" 1`. number↔bigint bridged;
    // nil acts as a wildcard so `eq .field nil` works regardless of
    // .field's kind.
    if (declared === "comparable") {
      if (firstComparable === -1) {
        firstComparable = i;
      } else if (!sameComparableKind(values[firstComparable], value)) {
        throw new TypeMismatchError(
          funcName,
          i + 1,
          `${humanArgType("comparable")} of the same kind as ${typeNameOf(values[firstComparable])}`,
          typeNameOf(value),
          pos,
          { source: src },
        );
      }
    }
  }
}

// The counts a declaration accepts. Sibling projection to
// `makeSlotLookup` below: both read the same `Arity` union, this one
// for how many arguments are legal, that one for what each is. Neither
// duplicates the other's rule.
//
// [LAW:one-source-of-truth] Every number here is derived. `"exact"`
// accepts exactly as many arguments as it declares slots; `"variadic"`
// requires all but the repeating one, which is Go's own gate for a
// variadic signature; only `"alternating"` supplies a number, because
// there `argTypes` is a cycle length and carries no count. Storing a
// minimum on the other two kinds would be a second copy of
// `argTypes.length`, and the copy is what drifts.
//
// No `Math.max(0, …)` floor is needed for the `"variadic"` subtraction:
// a variadic registration declaring no slots is rejected at construct
// time by `parseRegistrations`, so `argTypes.length` is at least 1 here.
function acceptedArgCount(argTypes: readonly ArgSlot[], arity: Arity): ArgCount {
  switch (arity.kind) {
    case "exact":
      return { minimum: argTypes.length, maximum: argTypes.length };
    case "variadic":
      return { minimum: argTypes.length - 1, maximum: Infinity };
    case "alternating":
      return { minimum: arity.minimum, maximum: Infinity };
  }
}

// [LAW:dataflow-not-control-flow] The overflow rule is picked once per
// call as an index→slot map, so the loop in `enforceArgTypes` has the
// same shape for every func — no per-iteration branch on the kind, and
// none inside an arm either: `"variadic"` clamps to its trailing slot
// rather than testing for the end of the declared ones.
//
// [LAW:one-type-per-behavior] One arm per `Arity` kind, because the
// three kinds *are* the three slot-lookup rules.
//
// Every read is total on an upstream guarantee, which is why none is
// guarded here: `"exact"` is never asked for a slot past the end, since
// the count check in `enforceArgTypes` pinned `values.length ===
// argTypes.length`; `"variadic"` and `"alternating"` always have a slot
// to index, since `parseRegistrations` rejects either kind with none.
function makeSlotLookup(argTypes: readonly ArgSlot[], arity: Arity): (i: number) => ArgType {
  const slotOf = makeSlotIndex(argTypes.length, arity);
  return (i) => slotType(argTypes[slotOf(i)] as ArgSlot);
}

// [LAW:single-enforcer] The one rule for which declared slot covers
// argument `i`, read by the type gate and by a callee's roles alike, so
// an argument's role and its type always come from the same slot.
function makeSlotIndex(slots: number, arity: Arity): (i: number) => number {
  switch (arity.kind) {
    case "exact":
      return (i) => i;
    case "variadic":
      return (i) => Math.min(i, slots - 1);
    case "alternating":
      return (i) => i % slots;
  }
}

/**
 * A registration as the engine calls it: the func, the gate's spec over
 * its parsed slot types, and the admission that yields each argument's
 * role.
 */
interface Callee {
  readonly fn: TemplateFunc;
  readonly spec: ArgSpec;
  // [LAW:parse-dont-validate] Refuses a count the declaration does not
  // accept; the role lookup it returns is total over the count it
  // admitted, which is the only way to get one.
  readonly admit: (name: string, count: number, pos: Pos, src: string | undefined) => RoleOf;
}

type RoleOf = (i: number) => SlotRole;

function toCallee(fn: TemplateFunc, slots: readonly Slot[]): Callee {
  const spec: ArgSpec = { argTypes: slots.map((s) => s.type), arity: fn.arity };
  const roles = slots.map((s) => s.role);
  const slotOf = makeSlotIndex(slots.length, fn.arity);
  // Total for every admitted count: `slotOf` maps each admitted index to a
  // declared slot.
  const roleOf: RoleOf = (i) => roles[slotOf(i)] as SlotRole;
  return {
    fn,
    spec,
    admit: (name, count, pos, src) => {
      admitArgCount(name, spec, count, pos, src);
      return roleOf;
    },
  };
}

// [LAW:single-enforcer] Whether a read keeps the value's split: only a
// value read whole — `.`, `$x`, a call's or a parenthesized pipe's own
// result, whose roles are applied inside it. Anything else may project
// what styled the value, so it is text.
function readsWhole(node: Node): boolean {
  switch (node.type) {
    case "Dot":
    case "Identifier":
    case "Pipe":
      return true;
    case "Variable":
      return node.idents.length === 1;
    default:
      return false;
  }
}

function matchesArgType(
  declared: Exclude<ArgType, "stringifiable">,
  value: unknown,
  isT: IsT,
): boolean {
  switch (declared) {
    case "truthy":
    case "reflective":
    case "value":
      // [LAW:dataflow-not-control-flow] Permissive matcher; the
      // *label* carries reader-facing intent so a future grep can
      // distinguish "we accept anything because we inspect the type"
      // from "we accept anything because we run truthiness"
      // from "any escape-hatch leftover". Migration target for .8.
      return true;
    case "string":
      return typeof value === "string";
    case "int":
      // [LAW:types-are-the-program] Strongest true theorem for an "int"
      // slot: the value is a safe integer, whichever carrier holds it.
      // `Number.isSafeInteger` refuses NaN, Infinity, fractionals, and
      // integers past 2^53 in one predicate — the same bound the bigint
      // arm holds, since past it `Number()` silently corrupts the value.
      return (
        (typeof value === "number" && Number.isSafeInteger(value)) ||
        (typeof value === "bigint" && Number.isSafeInteger(Number(value)))
      );
    case "truncating-int":
      // [LAW:types-are-the-program] sprig's cast admits a fractional and
      // truncates it, so this slot admits every finite number; NaN and
      // Infinity have no integer interpretation (`Math.trunc(NaN)` is
      // NaN) and are refused like "int" refuses them.
      return (
        (typeof value === "number" && Number.isFinite(value)) ||
        (typeof value === "bigint" && Number.isSafeInteger(Number(value)))
      );
    case "float":
      // [LAW:types-are-the-program] "float" mirrors IEEE 754: NaN and
      // ±Infinity are legitimate float values (Go's float64 has them
      // too), so the matcher accepts them — they survive gate
      // normalization unchanged. The only rejected bigint shape is one
      // whose `Number()` conversion overflows to Infinity, because
      // that's a magnitude failure, not a float-precision tradeoff.
      // Bigints in the merely-precision-losing range (e.g. 2n**100n)
      // are accepted; float never promised exact preservation.
      return (
        typeof value === "number" || (typeof value === "bigint" && Number.isFinite(Number(value)))
      );
    case "bool":
      return typeof value === "boolean";
    case "ordered":
      return (
        typeof value === "string" ||
        typeof value === "number" ||
        typeof value === "bigint" ||
        typeof value === "boolean"
      );
    case "T":
      // [LAW:single-enforcer] What the engine's output stream calls a T.
      return isT(value);
    case "list":
      // Go-parity: a string is not a list to sprig, even though it is
      // iterable. Excluding string here forces consumers to spell out
      // string-vs-list intent at the slot.
      return Array.isArray(value);
    case "dict":
      // Plain object only. Maps, arrays, Sets, class instances, and
      // null are not "dicts" — the dict slot expects bag-of-keys
      // semantics with `Object.keys` / `Record<string, unknown>` shape.
      return isPlainObject(value);
    case "sized":
      return (
        typeof value === "string" ||
        Array.isArray(value) ||
        value instanceof Map ||
        value instanceof Set ||
        isPlainObject(value)
      );
    case "comparable":
      // [LAW:one-source-of-truth] Membership is "anything JSON-shaped":
      // ordered primitives, nil, arrays, Maps, Sets, plain objects.
      // Functions and symbols are rejected. The cross-slot same-kind
      // rule (with nil-as-wildcard) is enforced in `enforceArgTypes`
      // alongside the per-slot match.
      return (
        value === null ||
        value === undefined ||
        typeof value === "string" ||
        typeof value === "number" ||
        typeof value === "bigint" ||
        typeof value === "boolean" ||
        Array.isArray(value) ||
        value instanceof Map ||
        value instanceof Set ||
        isPlainObject(value)
      );
    case "callable":
      return typeof value === "function";
    case "collection":
      // Receiver shape for `index`. Sets and class instances are
      // rejected (Sets aren't keyed; class instances aren't sprig
      // dicts). Nil is rejected so the body never has to defend.
      return (
        typeof value === "string" ||
        Array.isArray(value) ||
        value instanceof Map ||
        isPlainObject(value)
      );
    case "index-key":
      // Key shape for `index`. The body decides which collection kind
      // a key actually fits (array wants integer; object wants string;
      // Map's get accepts the key as-is for whatever it stores).
      return typeof value === "string" || typeof value === "number" || typeof value === "bigint";
    case "sliceable":
      // Receiver shape for `slice`: string or array. Maps/dicts/Sets
      // are not sliceable in Go's `text/template`.
      return typeof value === "string" || Array.isArray(value);
    case "liftable":
      // Mirror of "stringifiable" in the opposite direction: a T, or a
      // string `enforceArgTypes` lifts once through `engine.fromString`.
      // [LAW:single-enforcer] The T half is the same predicate the "T" slot reads.
      return typeof value === "string" || isT(value);
    case "serializable":
      // Runtime-validate JSON encodability. `JSON.stringify` returns
      // `undefined` for functions/symbols and throws on circular refs;
      // either result fails the gate.
      return isJsonSerializable(value);
    default: {
      // [LAW:types-are-the-program] Explicit exhaustiveness check.
      // The `never` assignment is what makes adding a future ArgType
      // — or, equivalently, reintroducing the retired `"number"` —
      // a tsc error: a fresh union member is no longer assignable to
      // `never`, so the editor sees the missed case at compile time.
      // The `throw` is unreachable from an engine: a declaration that
      // casts past `ArgType` is rejected at construct time by
      // `parseRegistrations`, so no template can drive an unknown kind
      // here (template-arity-n2j.7ve moved that check off the render
      // path, where it escaped as a raw, positionless `Error`). It
      // stays as the runtime floor for a direct deep-import caller,
      // which is the only remaining way in.
      const _exhaustive: never = declared;
      throw new Error(`invalid ArgType: ${String(_exhaustive)}`);
    }
  }
}

// Default lifter, used only when `enforceArgTypes` is called outside
// the engine's dispatch path (e.g. tests exercising the gate
// directly). Real engine calls always thread `this.fromString` from
// `EngineConfig`, which is mandatory in the public API. Identity
// keeps the gate honest in the synthetic case: a string literally
// flows through unchanged, so `T = string` engines never need to
// know about `"liftable"` for the gate to behave correctly.
function defaultFromString(s: string): unknown {
  return s;
}

// Default flattener for engines that don't supply `toString`. It sees
// only values `isT` claims: a string flows through unchanged (the
// `T = string` happy path), a scalar or nil an `isT` claimed gets its
// natural form, and any other T is the "typed-T without consumer
// flattener" case the README contract is about, and throws a
// TypeMismatchError. `evalCommand` wraps and re-emits with
// the proper call-site pos (see [LAW:single-enforcer] above).
function defaultToString(value: unknown): string {
  if (typeof value === "string") return value;
  if (value === null || value === undefined) return "<nil>";
  if (typeof value === "number" || typeof value === "bigint" || typeof value === "boolean") {
    return String(value);
  }
  throw new TypeMismatchError(
    "<engine.toString>",
    1,
    "string (or a consumer-supplied toString that flattens T)",
    typeNameOf(value),
    { line: 0, column: 0, offset: 0 },
  );
}

function isJsonSerializable(value: unknown): boolean {
  try {
    const encoded = JSON.stringify(value);
    // `JSON.stringify` returns `undefined` for top-level functions /
    // symbols / undefined; treat that as "not serializable".
    return encoded !== undefined;
  } catch {
    // Circular references or BigInt land here.
    return false;
  }
}

// Same-kind check for two values declared `ordered`. Number and bigint
// are bridged because compare() handles them as one numeric kind.
function sameOrderedKind(a: unknown, b: unknown): boolean {
  if (typeof a === typeof b) return true;
  if (typeof a === "number" && typeof b === "bigint") return true;
  if (typeof a === "bigint" && typeof b === "number") return true;
  return false;
}

// Same-kind check for two "comparable" slots. Kinds: nil | string |
// number (number/bigint bridged) | boolean | array | map | set |
// object. nil is a wildcard, matching any kind.
function sameComparableKind(a: unknown, b: unknown): boolean {
  const ka = comparableKind(a);
  const kb = comparableKind(b);
  if (ka === "nil" || kb === "nil") return true;
  return ka === kb;
}

function comparableKind(v: unknown): string {
  if (v === null || v === undefined) return "nil";
  if (typeof v === "string") return "string";
  if (typeof v === "number" || typeof v === "bigint") return "number";
  if (typeof v === "boolean") return "boolean";
  if (Array.isArray(v)) return "array";
  if (v instanceof Map) return "map";
  if (v instanceof Set) return "set";
  return "object";
}

function humanArgType(t: ArgType): string {
  switch (t) {
    case "int":
      return "integer (safe-integer number or bigint)";
    case "truncating-int":
      return "integer (finite number, truncated toward zero, or safe-integer bigint)";
    case "float":
      return "float (number, including NaN/Infinity, or finite-convertible bigint)";
    case "T":
      return "T (a value the engine's isT accepts)";
    case "ordered":
      return "orderable primitive";
    case "list":
      return "list";
    case "dict":
      return "dict (plain object)";
    case "sized":
      return "sized value (string, list, map, set, or dict)";
    case "comparable":
      return "comparable value (orderable primitive, nil, list, dict, Map, or Set)";
    case "stringifiable":
      return "stringifiable value (string, nil, scalar, a T the engine's toString flattens, an object with its own toString, a class instance, or a list/map of those; not a Set, function or symbol)";
    case "liftable":
      return "liftable value (T or string, the latter lifted via the engine's fromString)";
    case "callable":
      return "callable (function value)";
    case "collection":
      return "collection (string, array, Map, or dict)";
    case "index-key":
      return "index key (number, bigint, or string)";
    case "sliceable":
      return "sliceable value (string or array)";
    case "serializable":
      return "JSON-serializable value";
    case "truthy":
    case "reflective":
    case "value":
    case "string":
    case "bool":
      return t;
    default: {
      // [LAW:types-are-the-program] Same explicit exhaustiveness arm
      // as `matchesArgType` — see the rationale there. Mirrors it
      // here so the retirement-of-"number" guardrail is symmetric:
      // both the gate's membership predicate and its human-readable
      // labeller refuse to silently handle an unknown kind.
      const _exhaustive: never = t;
      throw new Error(`invalid ArgType: ${String(_exhaustive)}`);
    }
  }
}

// [LAW:single-enforcer] The frame every `if`, `with` and `range` opens,
// spanning its pipe, its body and its else, so a `:=` anywhere in the
// construct ends with it, as Go marks and pops its variable stack.
function constructFrame(scope: Scope): Scope {
  return pushScope(scope, scope.dot);
}

// [LAW:single-enforcer] Reading and assigning an undeclared variable
// fail alike, with Go's text/template exec.go message.
function undefinedVariable(name: string, pos: Pos, ctx: { source: string | undefined }): EvalError {
  return new EvalError(`undefined variable: ${name}`, pos, { source: ctx.source });
}

// The template error a chain of `cause`s started from: where it went wrong.
function innermost(e: TemplateError): TemplateError {
  return e.cause instanceof TemplateError ? innermost(e.cause) : e;
}

// The host ran out of stack in the template's own frames: V8 and JSC throw
// a RangeError, SpiderMonkey an InternalError, each naming the condition.
// A body may throw anything; Go's `%v` of an error is its message.
function errorText(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

// What a refused argument is, as the gate's TypeMismatchError names it, or
// undefined when the argument is accepted. A "stringifiable" refusal names
// what `formatV` could not print — the argument, or the argument holding
// it — from the one probe that decided it, so `toString` runs once. Every
// other refusal names the argument's type.
function refusalOf(
  declared: ArgType,
  value: unknown,
  toString: (value: unknown) => string,
  isT: IsT,
): string | undefined {
  if (declared === "stringifiable") return printRefusal(value, toString, isT)?.summary;
  return matchesArgType(declared, value, isT) ? undefined : typeNameOf(value);
}

// The flatten the "stringifiable" bodies perform — `formatV`, Go's `%v`,
// which hands every T (nested included) to `engine.toString` — returning its
// refusal. Only a refusal to print is an answer; anything else, a stack
// overflow on a cyclic structure, surfaces as itself.
function printRefusal(
  value: unknown,
  toString: (value: unknown) => string,
  isT: IsT,
): UnprintableError | undefined {
  try {
    formatV(value, toString, isT);
    return undefined;
  } catch (err) {
    if (err instanceof UnprintableError) return err;
    throw err;
  }
}

// ---------------------------------------------------------------------------
// Range support — iteration helpers.
// ---------------------------------------------------------------------------

/**
 * Produce [key, value] entries for a `range` operand.
 *
 * - Arrays / typed arrays / strings: numeric index → element
 * - Maps and plain objects: entries sorted by key. Matches Go's
 *   `text/template`, which sorts map keys via `internal/fmtsort`
 *   before iterating — same input always produces the same byte
 *   output. Strings sort lexically; numbers numerically.
 * - Sets: index → element (Go ranges over channels but we map to Set
 *   for symmetry with arrays/iteration)
 * - null/undefined: empty
 */
function enumerateForRange(value: unknown): readonly (readonly [unknown, unknown])[] {
  if (value === null || value === undefined) return [];
  if (Array.isArray(value)) return value.map((v, i) => [i, v] as const);
  if (typeof value === "string") return [...value].map((c, i) => [i, c] as const);
  if (value instanceof Map) return sortMapEntries([...value.entries()]);
  if (value instanceof Set) return [...value.values()].map((v, i) => [i, v] as const);
  if (typeof value === "object") {
    return sortMapEntries(Object.entries(value as Record<string, unknown>));
  }
  return [];
}

// Sort map / object entries by key to match Go's text/template
// `fmtsort` ordering. Numbers compare numerically, strings lexically,
// mixed kinds fall back to string-ordering of the key. The compare is
// stable enough for byte-equality conformance against Go.
function sortMapEntries(
  entries: readonly (readonly [unknown, unknown])[],
): readonly (readonly [unknown, unknown])[] {
  return [...entries].sort((a, b) => compareMapKeys(a[0], b[0]));
}

function compareMapKeys(a: unknown, b: unknown): number {
  const an = typeof a === "number" || typeof a === "bigint";
  const bn = typeof b === "number" || typeof b === "bigint";
  if (an && bn) {
    const ax = typeof a === "bigint" ? Number(a) : (a as number);
    const bx = typeof b === "bigint" ? Number(b) : (b as number);
    return ax === bx ? 0 : ax < bx ? -1 : 1;
  }
  const as = String(a);
  const bs = String(b);
  return as === bs ? 0 : as < bs ? -1 : 1;
}

// ---------------------------------------------------------------------------
// Numeric-literal helper.
// ---------------------------------------------------------------------------

function numberValue(n: {
  readonly intValue?: bigint;
  readonly floatValue?: number;
  readonly complexValue?: readonly [number, number];
}): unknown {
  if (n.intValue !== undefined) {
    const bi = n.intValue;
    if (bi >= BigInt(Number.MIN_SAFE_INTEGER) && bi <= BigInt(Number.MAX_SAFE_INTEGER)) {
      return Number(bi);
    }
    return bi;
  }
  if (n.floatValue !== undefined) return n.floatValue;
  if (n.complexValue !== undefined) return n.complexValue;
  // [LAW:one-source-of-truth] The AST contract guarantees one of
  // intValue/floatValue/complexValue is set on a NumberNode. Reaching
  // here means the parser produced a NumberNode missing all three —
  // an internal invariant break, not a runtime input we should
  // silently coerce to undefined.
  throw new Error(
    "internal: NumberNode has none of intValue/floatValue/complexValue — parser invariant violated",
  );
}
