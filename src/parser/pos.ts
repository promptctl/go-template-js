/**
 * Source position for AST nodes.
 *
 * `line` and `column` are 1-indexed for human-readable error reporting.
 * `offset` is a 0-indexed index into the source string — a UTF-16 code
 * unit, as JavaScript strings count, so `source.slice(offset)` starts at
 * the node. `column` counts the same units.
 *
 * [LAW:one-source-of-truth] All AST nodes carry the same Pos shape — there
 * is exactly one canonical position type, never per-node ad-hoc shapes.
 */
export interface Pos {
  readonly line: number;
  readonly column: number;
  readonly offset: number;
}

export function pos(line: number, column: number, offset: number): Pos {
  return { line, column, offset };
}
