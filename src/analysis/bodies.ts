/**
 * Static data-flow tracing of a parsed template: for each body, the
 * invocations it makes (`template`, `block`, `include`) with the data each
 * passes, and every field reference with the value it is applied to — what
 * `Template.bodies()` reports.
 *
 * [LAW:one-source-of-truth] What the tracer shares with the evaluator, it
 * reads from where the evaluator reads it: names resolve through the same
 * frame chain (src/scope.ts), each command is classified by the engine's
 * own dispatch (`ClassifyCommand`), a name resolves through `lookupDefine`,
 * and what an arm may assign is `assignedIn` (walk.ts). What remains its
 * own is the order each construct runs its parts in, which the
 * differential tests in src/bodies.test.ts check against evaluation over
 * one corpus.
 *
 * A path through a body ends where evaluation would stop on it: at a
 * refusal (every run that gets there fails there), a `{{break}}`, or a
 * `{{continue}}`. Nothing past that point on the path is reported, so a
 * body reports what some run of it can reach. Where the paths reaching a
 * point disagree about a value — an `if` that may assign it, a `range`
 * body that may run any number of times, an `and` operand that may never
 * run — the value there is the join of the candidates: the one value if
 * they agree, `unknown` if not.
 */

import {
  assertNever,
  type CommandNode,
  type IfNode,
  type ListNode,
  type Node,
  type PipeNode,
  type RangeNode,
  type StringNode,
  type WithNode,
} from "../parser/ast.js";
import { type Defines, defineEntries, lookupDefine, type ParseResult } from "../parser/parser.js";
import { assignedIn } from "../parser/walk.js";
import {
  assignVar,
  constructFrame,
  declareVar,
  lookupVar,
  pushScope,
  rootScope,
  type Scope,
} from "../scope.js";
import { literalValue, type StaticValue, UNKNOWN } from "./value.js";

/**
 * Where a piece of a body's source starts and ends: indices into
 * `TemplateBody.source` as JavaScript strings count them (UTF-16 code
 * units), so `source.slice(start, end)` is the text.
 */
export interface SourceSpan {
  readonly start: number;
  readonly end: number;
}

/**
 * The name a call invokes: written as a string literal, or computed. A
 * `template` or `block` name is always a literal; an `include` name is a
 * literal only when its first operand is a written string literal.
 */
export type TemplateCallee =
  | { readonly kind: "literal"; readonly name: string; readonly span: SourceSpan }
  | { readonly kind: "computed"; readonly value: StaticValue };

/** One invocation of a named body, and the data it hands that body. */
export interface TemplateCall {
  readonly form: "template" | "block" | "include";
  readonly callee: TemplateCallee;
  /** What the invoked body's `.` and `$` start as; `nil` when none is passed. */
  readonly data: StaticValue;
}

/**
 * A field chain as written — `.a.b`, the `.a.b` of `$x.a.b`, or of
 * `(pipe).a.b` — and the value it is applied to.
 */
export interface FieldReference {
  /** Exactly the chain's text: `source.slice(start, end)` is `"." + fields.join(".")`. */
  readonly span: SourceSpan;
  readonly receiver: StaticValue;
  readonly fields: readonly string[];
}

/** One body — the entry point or a named template — and what it does with its data. */
export interface TemplateBody {
  /** The define's name; `null` for the entry point. */
  readonly name: string | null;
  /** The source this body was parsed from, which its spans index. */
  readonly source: string;
  /**
   * Every call some run of the body can make, in the order the evaluator
   * would make them: a call nested in another's operands first.
   */
  readonly calls: readonly TemplateCall[];
  /** Every field chain some run of the body can apply, in source order. */
  readonly references: readonly FieldReference[];
}

/**
 * What a command does, as the engine decides it from the command's head and
 * its operand count (its written arguments plus a piped value) before
 * evaluating any operand:
 *
 * - `primary`: a head that is not a func, given no operands, is its value.
 * - `refused`: an unknown func, a count it does not accept, or a primary
 *   given operands — Go refuses it before evaluating any operand.
 * - `eager`: an admitted call whose operands are all evaluated first.
 * - `lazy`: an admitted call that evaluates its operands in order, each only
 *   if the ones before let it go on (`and`, `or`).
 * - `include`: an admitted call that renders the define its first operand
 *   names, with its second as data.
 */
export type CallClass = "primary" | "refused" | "eager" | "lazy" | "include";
export type ClassifyCommand = (head: Node, operandCount: number) => CallClass;

/**
 * Every body the parse can render, each traced with its own data as the
 * root: the entry point, then the defines nearest-first (this parse's own in
 * source order, then each inherited set's).
 */
export function templateBodies(
  parsed: ParseResult,
  classify: ClassifyCommand,
): readonly TemplateBody[] {
  const trace = (name: string | null, list: ListNode, source: string): TemplateBody => {
    const tracer = new Tracer(classify, parsed.defines);
    tracer.body(list);
    return { name, source, calls: tracer.calls, references: tracer.references };
  };
  return [
    trace(null, parsed.root, parsed.source),
    ...defineEntries(parsed.defines).map(([name, entry]) => trace(name, entry.list, entry.source)),
  ];
}

// Shared by every trace, so frozen: no consumer can change another's value.
const DATA: StaticValue = Object.freeze({ kind: "data", path: Object.freeze([]) });
const NIL: StaticValue = Object.freeze({ kind: "literal", value: null });

type StaticScope = Scope<StaticValue>;

/**
 * Where a path through a body stops before its next statement, thrown as
 * the evaluator throws its errors and signals: a refusal, which ends every
 * run that gets there; a `{{continue}}`, which resumes its range's next
 * iteration; a `{{break}}`, which resumes after its range in `scope`.
 */
class PathEnd {
  constructor(
    readonly kind: "refused" | "break" | "continue",
    readonly scope: StaticScope,
  ) {}
}

class Tracer {
  readonly calls: TemplateCall[] = [];
  readonly references: FieldReference[] = [];
  // A body starts as the evaluator's does: `.` and `$` are both the data.
  private scope: StaticScope = rootScope(DATA);

  constructor(
    private readonly classify: ClassifyCommand,
    private readonly defines: Defines,
  ) {}

  // A whole body: a refusal ends it, and the parser keeps every `break`
  // and `continue` inside a range.
  body(list: ListNode): void {
    this.reach(() => this.list(list));
  }

  private list(list: ListNode): void {
    for (const node of list.nodes) this.statement(node);
  }

  private statement(node: Node): void {
    switch (node.type) {
      case "Text":
      case "Comment":
        return;
      case "Break":
        throw new PathEnd("break", this.scope);
      case "Continue":
        throw new PathEnd("continue", this.scope);
      case "Action":
        this.pipe(node.pipe);
        return;
      case "List":
        this.list(node);
        return;
      // `if` runs its body in the construct's frame; `with` gives its body a
      // frame of its own whose dot is the pipe's value.
      case "If":
        this.conditional(node, () => this.list(node.list));
        return;
      case "With":
        this.conditional(node, (value) =>
          this.within(
            (scope) => pushScope(scope, value),
            () => this.list(node.list),
          ),
        );
        return;
      case "Range":
        this.range(node);
        return;
      // Go resolves the name before evaluating the pipe.
      case "Template":
        this.resolve(node.name.value);
        this.record("template", literalCallee(node.name), node.pipe ? this.pipe(node.pipe) : NIL);
        return;
      // A block's body is the define it registered, traced as that body.
      case "Block":
        this.record("block", literalCallee(node.name), this.pipe(node.pipe));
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
        throw new Error(`internal: ${node.type} at statement position`);
      default:
        assertNever(node);
    }
  }

  // `if` and `with`: a construct frame around pipe, body and else, and after
  // `{{end}}` either arm may have run.
  private conditional(node: IfNode | WithNode, body: (value: StaticValue) => void): void {
    this.within(constructFrame, () => {
      const value = this.pipe(node.pipe);
      const afterPipe = this.fork();
      const bodyEnd = this.reach(() => body(value));
      this.scope = afterPipe;
      const elseEnd = this.reach(() => {
        if (node.elseList) this.list(node.elseList);
      });
      this.settle([bodyEnd, elseEnd]);
    });
  }

  // `range`: the pipe's decls bind to the whole value, which is what the
  // else sees. The body may run any number of times and stop anywhere, so
  // it is traced once from a state where everything an iteration can
  // change — its decls and every variable it assigns — is already unknown.
  // That state describes every iteration's start and every point a body's
  // `break` or `continue` resumes from, so the range ends in it, or after
  // its else, or wherever a `break` in its else left off: as the
  // evaluator's outer catch has it, that `break` ends this range.
  private range(node: RangeNode): void {
    this.within(constructFrame, () => {
      const depth = depthOf(this.scope);
      this.pipe(node.pipe);
      const zeroIterations = this.fork();
      for (const decl of node.pipe.decls) this.bind(decl.idents[0], node.pipe.isAssign, UNKNOWN);
      // A name the body assigns that no frame here declares is one the
      // body declares itself, which no iteration carries to the next.
      for (const name of assignedIn([node.list])) assignVar(this.scope, name, UNKNOWN);
      const anyIteration = this.fork();
      // Wherever the body ends, the next iteration or the range's end
      // resumes from a state `anyIteration` describes.
      this.ending(
        () => {
          this.within(
            (scope) => pushScope(scope, UNKNOWN),
            () => this.list(node.list),
          );
          return undefined;
        },
        () => undefined,
      );
      this.scope = zeroIterations;
      const elseEnd = this.ending(
        () => {
          if (node.elseList) this.list(node.elseList);
          return this.scope;
        },
        (end) => {
          if (end.kind === "continue") throw end;
          return end.kind === "break" ? frameAt(end.scope, depth) : undefined;
        },
      );
      this.settle([anyIteration, elseEnd]);
    });
  }

  private pipe(pipe: PipeNode): StaticValue {
    const [first, ...rest] = pipe.cmds;
    let value = this.command(first, []);
    for (const cmd of rest) value = this.command(cmd, [value]);
    for (const decl of pipe.decls) this.bind(decl.idents[0], pipe.isAssign, value);
    return value;
  }

  // `piped` holds the previous command's value, if any: Go appends it as the
  // last operand.
  private command(cmd: CommandNode, piped: readonly StaticValue[]): StaticValue {
    const [head, ...args] = cmd.args;
    switch (this.classify(head, args.length + piped.length)) {
      case "primary":
        return this.operand(head);
      case "refused":
        throw new PathEnd("refused", this.scope);
      case "eager":
        this.operands(args);
        return UNKNOWN;
      case "lazy":
        this.shortCircuit(args);
        return UNKNOWN;
      case "include": {
        // Admission holds include to two operands, the name and the data,
        // and only the last can be piped, so the name is written.
        const [name, data] = [...this.operands(args), ...piped] as [StaticValue, StaticValue];
        const written = args[0] as Node;
        // The name resolves once the operands have run, as the evaluator's
        // `include` resolves it; only a literal name can be resolved here.
        if (name.kind === "literal" && typeof name.value === "string") this.resolve(name.value);
        this.record(
          "include",
          written.type === "String" ? literalCallee(written) : { kind: "computed", value: name },
          data,
        );
        return UNKNOWN;
      }
    }
  }

  private operands(nodes: readonly Node[]): StaticValue[] {
    return nodes.map((node) => this.operand(node));
  }

  // Each operand runs only if every one before it let the call go on, so
  // the state after is any of the states before each operand but the
  // first, or the one after the last.
  private shortCircuit(nodes: readonly Node[]): void {
    const stops: StaticScope[] = [];
    const end = this.reach(() => {
      for (const node of nodes) {
        stops.push(this.fork());
        this.operand(node);
      }
    });
    this.settle([...stops.slice(1), end]);
  }

  private operand(node: Node): StaticValue {
    switch (node.type) {
      case "Dot":
        return this.dot();
      case "String":
      case "Bool":
      case "Nil":
      case "Number":
        return literalValue(node);
      case "Field":
        return this.reference(this.dot(), node.idents, node.pos.offset);
      case "Variable": {
        const [name, ...fields] = node.idents;
        const value = this.lookup(name);
        return fields.length === 0
          ? value
          : this.reference(value, fields, node.pos.offset + name.length);
      }
      case "Chain":
        return this.reference(this.operand(node.node), node.fields, node.fieldsPos.offset);
      case "Pipe":
        return this.pipe(node);
      // A func named as an operand is a call with no operands; its result is
      // only known by running it.
      case "Identifier":
        if (this.classify(node, 0) === "refused") throw new PathEnd("refused", this.scope);
        return UNKNOWN;
      case "Text":
      case "Comment":
      case "List":
      case "Command":
      case "Action":
      case "If":
      case "Range":
      case "With":
      case "Break":
      case "Continue":
      case "Template":
      case "Block":
        throw new Error(`internal: ${node.type} at operand position`);
    }
  }

  private reference(receiver: StaticValue, fields: readonly string[], start: number): StaticValue {
    const end = start + 1 + fields.join(".").length;
    this.references.push({ span: { start, end }, receiver, fields });
    return receiver.kind === "data"
      ? { kind: "data", path: [...receiver.path, ...fields] }
      : UNKNOWN;
  }

  private record(form: TemplateCall["form"], callee: TemplateCallee, data: StaticValue): void {
    this.calls.push({ form, callee, data });
  }

  // A name no define holds is refused where it resolves, as the evaluator's
  // `definedEntry` refuses it.
  private resolve(name: string): void {
    if (lookupDefine(this.defines, name) === undefined) throw new PathEnd("refused", this.scope);
  }

  // ---------------------------------------------------------------------
  // Scope: the shared chain (src/scope.ts), binding static values.
  // ---------------------------------------------------------------------

  private dot(): StaticValue {
    return this.scope.dot;
  }

  // The one push, paired with its pop, so every state a join meets has the
  // same frames.
  private within(enter: (scope: StaticScope) => StaticScope, run: () => void): void {
    const depth = depthOf(this.scope);
    this.scope = enter(this.scope);
    run();
    this.scope = frameAt(this.scope, depth);
  }

  // Reading or assigning a name no frame declared is the evaluator's
  // "undefined variable" refusal.
  private lookup(name: string): StaticValue {
    const value = lookupVar(this.scope, name);
    if (value === undefined) throw new PathEnd("refused", this.scope);
    return value;
  }

  private bind(name: string, isAssign: boolean, value: StaticValue): void {
    if (!isAssign) declareVar(this.scope, name, value);
    else if (!assignVar(this.scope, name, value)) throw new PathEnd("refused", this.scope);
  }

  private fork(): StaticScope {
    return copyScope(this.scope);
  }

  // The state `run` ends in, or `undefined` where every run through it is
  // refused; a `break` or `continue` goes on to its range.
  private reach(run: () => void): StaticScope | undefined {
    return this.ending(
      () => {
        run();
        return this.scope;
      },
      (end) => {
        if (end.kind !== "refused") throw end;
        return undefined;
      },
    );
  }

  // `run`'s end state, or what `stopped` makes of the path end it threw.
  private ending(
    run: () => StaticScope | undefined,
    stopped: (end: PathEnd) => StaticScope | undefined,
  ): StaticScope | undefined {
    try {
      return run();
    } catch (e) {
      if (!(e instanceof PathEnd)) throw e;
      return stopped(e);
    }
  }

  // Where paths meet, the state is the join of those that get there; with
  // none, no run gets past this point.
  private settle(ends: readonly (StaticScope | undefined)[]): void {
    const [first, ...rest] = ends.filter((end) => end !== undefined);
    if (first === undefined) throw new PathEnd("refused", this.scope);
    this.scope = rest.reduce(joinScopes, first);
  }
}

function depthOf(scope: StaticScope): number {
  return scope.parent === undefined ? 0 : 1 + depthOf(scope.parent);
}

// `scope`'s chain from the frame at `depth` up: what a construct at that
// depth resumes in, the frames inside it dropped as leaving drops them.
function frameAt(scope: StaticScope, depth: number): StaticScope {
  if (depthOf(scope) === depth) return scope;
  if (scope.parent === undefined) throw new Error(`internal: no frame at depth ${depth}`);
  return frameAt(scope.parent, depth);
}

function copyScope(scope: StaticScope): StaticScope {
  return {
    dot: scope.dot,
    parent: scope.parent && copyScope(scope.parent),
    vars: new Map(scope.vars),
  };
}

function joinScopes(a: StaticScope, b: StaticScope): StaticScope {
  const vars = new Map<string, StaticValue>();
  for (const name of new Set([...a.vars.keys(), ...b.vars.keys()])) {
    vars.set(name, joinValues(a.vars.get(name), b.vars.get(name)));
  }
  return { dot: joinValues(a.dot, b.dot), parent: joinParents(a.parent, b.parent), vars };
}

function joinParents(
  a: StaticScope | undefined,
  b: StaticScope | undefined,
): StaticScope | undefined {
  if (a === undefined && b === undefined) return undefined;
  if (a === undefined || b === undefined) {
    throw new Error("internal: joined scopes of unequal depth");
  }
  return joinScopes(a, b);
}

// One value where both agree; `unknown` where they differ — including a
// variable only one path declared.
function joinValues(a: StaticValue | undefined, b: StaticValue | undefined): StaticValue {
  return a !== undefined && b !== undefined && sameValue(a, b) ? a : UNKNOWN;
}

function sameValue(a: StaticValue, b: StaticValue): boolean {
  switch (a.kind) {
    case "data":
      return (
        b.kind === "data" &&
        a.path.length === b.path.length &&
        a.path.every((field, i) => field === b.path[i])
      );
    // `Object.is`, as evaluation tells values apart: `-0` prints apart from `0`.
    case "literal":
      return b.kind === "literal" && Object.is(a.value, b.value);
    case "unknown":
      return b.kind === "unknown";
  }
}

function literalCallee(name: StringNode): TemplateCallee {
  const start = name.pos.offset;
  return { kind: "literal", name: name.value, span: { start, end: start + name.raw.length } };
}
