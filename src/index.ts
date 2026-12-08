/**
 * Public entrypoint for go-template-js.
 *
 * [LAW:one-source-of-truth] This file is the *only* declaration of
 * the package's stability surface. Anything not re-exported here is
 * internal — subject to change without a major-version bump. The
 * README's "Versioning policy" section is the human-readable mirror
 * of what lives below.
 *
 * Exposed:
 * - Error hierarchy: TemplateError → ParseError, EvalError; EvalError
 *   → FuncNotFoundError, ArgCountError, TypeMismatchError,
 *   MissingFieldError; the ErrorKind discriminator string union.
 * - Static introspection: ReferencedCall / ReferencedArg /
 *   ReferencedLiteral (see Template.referencedCalls);
 *   TemplateBody / TemplateCall / TemplateCallee / FieldReference /
 *   StaticValue / SourceSpan (see Template.bodies); and
 *   staticDictEntries, the literal-`(dict …)` argument reader.
 * - Sub-template inheritance: Defines, the opaque set a parse can invoke
 *   (Template.defines, Engine.parse's `inherit` parameter).
 * - Error classes: FailError (thrown by sprig `fail`).
 * - `include`: render a define as a value of the engine's output type, opt-in via `funcs`.
 * - Provenance: `marked` / `unmarked` / Marked, the carrier a func returns to mark its
 *   call (reported through EngineConfig.emitted / decided).
 *
 * Hidden (intentionally): the parser/lexer/walker/stringifier modules,
 * concrete AST node interfaces, position helpers, internal symbols.
 * Reach into `src/parser/...` directly if you need them — and accept
 * that those imports carry no compatibility promise.
 */

export type {
  FieldReference,
  SourceSpan,
  TemplateBody,
  TemplateCall,
  TemplateCallee,
} from "./analysis/bodies.js";
export type { ReferencedArg, ReferencedCall, ReferencedLiteral } from "./analysis/referenced.js";
export type { StaticValue } from "./analysis/value.js";
export {
  type ArgCount,
  ArgCountError,
  type ErrorKind,
  EvalError,
  FailError,
  FuncNotFoundError,
  MissingFieldError,
  NotIntegerError,
  ParseError,
  TemplateError,
  TypeMismatchError,
} from "./errors.js";
export {
  type ArgRole,
  type ArgSlot,
  type ArgType,
  type Arity,
  createEngine,
  type Delims,
  Engine,
  type EngineConfig,
  type FuncMap,
  type MissingKeyOption,
  type OutputComposition,
  Template,
  type TemplateFunc,
} from "./evaluator/evaluator.js";
export { include } from "./evaluator/include.js";
export { type Marked, marked, unmarked } from "./evaluator/marks.js";
export { Defines } from "./parser/parser.js";
export { sprigConversions } from "./sprig/conversions/index.js";
export { sprigDatetime } from "./sprig/datetime/index.js";
export { sprigDefaults } from "./sprig/defaults/index.js";
export { sprigDicts, staticDictEntries } from "./sprig/dicts/index.js";
export { sprigFlow } from "./sprig/flow/index.js";
export { sprigHash } from "./sprig/hash/index.js";
export { sprigLists } from "./sprig/lists/index.js";
export { sprigMath } from "./sprig/math/index.js";
export { sprigRandom } from "./sprig/random/index.js";
export { sprigRegex } from "./sprig/regex/index.js";
export { sprigSemver } from "./sprig/semver/index.js";
export { sprigStrings } from "./sprig/strings/index.js";
export { sprigTypes } from "./sprig/types/index.js";
