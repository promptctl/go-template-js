/**
 * Static data-flow tracing of a parsed template: for each body, the
 * invocations it makes (`template`, `block`, `include`) with the data each
 * passes, and every field reference with the value it is applied to — what
 * `Template.bodies()` reports.
 *
 * [LAW:one-source-of-truth] The scoping rules here are the evaluator's
 * (evaluator.ts, scope.ts) read statically: `:=` declares in the current
 * frame, `=` assigns the nearest frame that declared the name, `if` / `with`
 * / `range` open a construct frame around their pipe, body and else, `with`
 * and `range` give their body a frame of its own with a new dot, and a
 * parenthesised pipe opens none. The differential tests in
 * src/bodies.test.ts run both over one corpus, so the two cannot drift
 * unseen.
 *
 * Where the paths reaching a point disagree about a value — an `if` that
 * may assign it, a `range` body that may run any number of times, an `and`
 * argument that may never run — the value there is the join of the
 * candidates: the one value if they agree, `unknown` if not.
 */

import type {
  CommandNode,
  IfNode,
  ListNode,
  Node,
  PipeNode,
  RangeNode,
  StringNode,
  WithNode,
} from "../parser/ast.js";
import { defineEntries, type ParseResult } from "../parser/parser.js";
import { walk } from "../parser/walk.js";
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
  /** In the order the evaluator would make them: a call nested in another's operands first. */
  readonly calls: readonly TemplateCall[];
  /** In source order. */
  readonly references: readonly FieldReference[];
}

/**
 * How the engine treats a call of `name` with `operandCount` operands (its
 * written arguments plus a piped value):
 *
 * - `include`: renders a named body; the operands are evaluated first.
 * - `eager`: an admitted call whose operands are evaluated first.
 * - `lazy`: an admitted call whose operands may never be evaluated (`and`, `or`).
 * - `refused`: no such func, or a count it does not accept — Go refuses it
 *   before evaluating any operand.
 */
export type CallClass = "include" | "eager" | "lazy" | "refused";
export type ClassifyCall = (name: string, operandCount: number) => CallClass;

/**
 * Every body the parse can render, each traced with its own data as the
 * root: the entry point, then the defines nearest-first (this parse's own in
 * source order, then each inherited set's).
 */
export function templateBodies(
  parsed: ParseResult,
  classify: ClassifyCall,
): readonly TemplateBody[] {
  return [
    traceBody(null, parsed.root, parsed.source, classify),
    ...defineEntries(parsed.defines).map(([name, entry]) =>
      traceBody(name, entry.list, entry.source, classify),
    ),
  ];
}

function traceBody(
  name: string | null,
  list: ListNode,
  source: string,
  classify: ClassifyCall,
): TemplateBody {
  const tracer = new Tracer(classify);
  tracer.list(list);
  return { name, source, calls: tracer.calls, references: tracer.references };
}

/** A scope frame: its dot and the variables declared in it. */
interface Frame {
  readonly dot: StaticValue;
  readonly vars: Map<string, StaticValue>;
}

const DATA: StaticValue = { kind: "data", path: [] };
const NIL: StaticValue = { kind: "literal", value: null };

class Tracer {
  readonly calls: TemplateCall[] = [];
  readonly references: FieldReference[] = [];
  // Innermost frame last. A body starts as the evaluator's `rootScope`:
  // `.` and `$` are both the data.
  private frames: Frame[] = [{ dot: DATA, vars: new Map([["$", DATA]]) }];

  constructor(private readonly classify: ClassifyCall) {}

  list(list: ListNode): void {
    for (const node of list.nodes) this.statement(node);
  }

  private statement(node: Node): void {
    switch (node.type) {
      case "Text":
      case "Comment":
      case "Break":
      case "Continue":
        return;
      case "Action":
        this.pipe(node.pipe);
        return;
      case "List":
        this.list(node);
        return;
      case "If":
      case "With":
        this.conditional(node);
        return;
      case "Range":
        this.range(node);
        return;
      case "Template":
        this.record("template", literalCallee(node.name), node.pipe ? this.pipe(node.pipe) : NIL);
        return;
      // A block's body is its own named body (or, shadowed by a define of
      // its name, never runs), so it is traced there, not here.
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
    }
  }

  // `if` and `with`: a construct frame around pipe, body and else; the body
  // runs in a frame whose dot is `with`'s value (`if` keeps the dot), and
  // after `{{end}}` either arm may have run.
  private conditional(node: IfNode | WithNode): void {
    this.push(this.dot());
    const value = this.pipe(node.pipe);
    const afterPipe = this.fork();
    this.push(node.type === "With" ? value : this.dot());
    this.list(node.list);
    this.pop();
    const bodyEnd = this.frames;
    this.frames = afterPipe;
    if (node.elseList) this.list(node.elseList);
    this.join(bodyEnd);
    this.pop();
  }

  // `range`: the pipe's decls bind to the whole value, which is what the
  // else sees. The body may run any number of times, and stop at any
  // `break` or `continue`, so it is traced once from a state where
  // everything an iteration can change — its decls and every variable it
  // assigns — is already unknown. That state holds at every iteration
  // boundary, so after `{{end}}` it joins with the zero-iteration path.
  private range(node: RangeNode): void {
    this.push(this.dot());
    this.pipe(node.pipe);
    const zeroIterations = this.fork();
    for (const decl of node.pipe.decls) this.bind(decl.idents[0], node.pipe.isAssign, UNKNOWN);
    for (const name of assignedIn(node.list)) this.bind(name, true, UNKNOWN);
    const anyIteration = this.fork();
    this.push(UNKNOWN);
    this.list(node.list);
    this.frames = zeroIterations;
    if (node.elseList) this.list(node.elseList);
    this.join(anyIteration);
    this.pop();
  }

  private pipe(pipe: PipeNode): StaticValue {
    let piped: readonly StaticValue[] = [];
    for (const cmd of pipe.cmds) piped = [this.command(cmd, piped)];
    const [value] = piped as [StaticValue];
    for (const decl of pipe.decls) this.bind(decl.idents[0], pipe.isAssign, value);
    return value;
  }

  // `piped` holds the previous command's value, if any: Go appends it as the
  // last operand.
  private command(cmd: CommandNode, piped: readonly StaticValue[]): StaticValue {
    const [head, ...args] = cmd.args as [Node, ...Node[]];
    const operandCount = args.length + piped.length;
    // Go's notAFunction: a primary given operands refuses before evaluating any.
    if (head.type !== "Identifier") {
      if (operandCount === 0) return this.operand(head);
      this.maybe(() => this.operands(cmd.args));
      return UNKNOWN;
    }
    switch (this.classify(head.ident, operandCount)) {
      case "refused":
      case "lazy":
        this.maybe(() => this.operands(args));
        return UNKNOWN;
      case "eager":
        this.operands(args);
        return UNKNOWN;
      case "include": {
        const [name, data] = [...this.operands(args), ...piped] as [StaticValue, StaticValue];
        const written = args[0];
        this.record(
          "include",
          written?.type === "String" ? literalCallee(written) : { kind: "computed", value: name },
          data,
        );
        return UNKNOWN;
      }
    }
  }

  private operands(nodes: readonly Node[]): StaticValue[] {
    return nodes.map((node) => this.operand(node));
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

  // ---------------------------------------------------------------------
  // Scope frames.
  // ---------------------------------------------------------------------

  private dot(): StaticValue {
    return (this.frames.at(-1) as Frame).dot;
  }

  private push(dot: StaticValue): void {
    this.frames.push({ dot, vars: new Map() });
  }

  private pop(): void {
    this.frames.pop();
  }

  private lookup(name: string): StaticValue {
    return this.declaring(name)?.vars.get(name) ?? UNKNOWN;
  }

  // The nearest frame that declared `name`, as the evaluator's `findFrame` walks.
  private declaring(name: string): Frame | undefined {
    for (let i = this.frames.length - 1; i >= 0; i--) {
      const frame = this.frames[i] as Frame;
      if (frame.vars.has(name)) return frame;
    }
    return undefined;
  }

  // `:=` declares in the innermost frame; `=` assigns the nearest frame that
  // declared the name. A name no frame declared is the evaluator's
  // "undefined variable" error, so nothing is bound.
  private bind(name: string, isAssign: boolean, value: StaticValue): void {
    const frame = isAssign ? this.declaring(name) : (this.frames.at(-1) as Frame);
    frame?.vars.set(name, value);
  }

  private fork(): Frame[] {
    return this.frames.map((f) => ({ dot: f.dot, vars: new Map(f.vars) }));
  }

  // What may or may not run: trace it, then join with the state it started from.
  private maybe(run: () => void): void {
    const before = this.fork();
    run();
    this.join(before);
  }

  // Both states have the same frames: every construct pops what it pushed
  // before a join.
  private join(other: readonly Frame[]): void {
    this.frames = this.frames.map((frame, i) => {
      const that = other[i] as Frame;
      const vars = new Map<string, StaticValue>();
      for (const name of new Set([...frame.vars.keys(), ...that.vars.keys()])) {
        vars.set(name, joinValues(frame.vars.get(name), that.vars.get(name)));
      }
      return { dot: joinValues(frame.dot, that.dot), vars };
    });
  }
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
    case "literal":
      return b.kind === "literal" && a.value === b.value;
    case "unknown":
      return b.kind === "unknown";
  }
}

function literalCallee(name: StringNode): TemplateCallee {
  const start = name.pos.offset;
  return { kind: "literal", name: name.value, span: { start, end: start + name.raw.length } };
}

// Every variable an `=` in `list` assigns, including in its nested
// constructs and parenthesised pipes. A block's body is a body of its own.
function assignedIn(list: ListNode): ReadonlySet<string> {
  const names = new Set<string>();
  const step = (node: Node): boolean => {
    if (node.type === "Pipe" && node.isAssign) {
      for (const decl of node.decls) names.add(decl.idents[0]);
    }
    if (node.type !== "Block") return true;
    walk(node.pipe, step);
    return false;
  };
  walk(list, step);
  return names;
}
