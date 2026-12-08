import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { writeHeapSnapshot } from "node:v8";
import { describe, expect, it } from "vitest";
import { parse } from "./parser.js";

// V8 heap snapshot format (HeapSnapshotGenerator): `nodes` and `edges` are flat
// arrays of fixed-width records described by `snapshot.meta`; a node's edges
// are the next `edge_count` records after its predecessors' edges.
interface HeapSnapshot {
  readonly snapshot: {
    readonly meta: {
      readonly node_fields: readonly string[];
      readonly node_types: readonly [readonly string[], ...unknown[]];
      readonly edge_fields: readonly string[];
      readonly edge_types: readonly [readonly string[], ...unknown[]];
    };
  };
  readonly nodes: readonly number[];
  readonly edges: readonly number[];
  readonly strings: readonly string[];
}

// Through a file, not v8.getHeapSnapshot()'s stream: on Node 20.19 (the
// engines floor) that stream yields nothing for minutes, while the file is
// written in a fraction of a second on every supported Node.
function takeHeapSnapshot(): HeapSnapshot {
  const dir = mkdtempSync(join(tmpdir(), "literal-retention-"));
  try {
    const file = writeHeapSnapshot(join(dir, "parsed.heapsnapshot"));
    return JSON.parse(readFileSync(file, "utf8")) as HeapSnapshot;
  } finally {
    rmSync(dir, { recursive: true });
  }
}

// The snapshot's own description of its layout, read loudly: a field or type
// name this walk relies on that the snapshot does not list means V8 changed
// its format, and a walk that defaulted past that would pass while checking
// nothing.
function position(names: readonly string[], name: string): number {
  const at = names.indexOf(name);
  if (at === -1) {
    throw new Error(`heap snapshot meta lists no ${JSON.stringify(name)} in [${names.join(", ")}]`);
  }
  return at;
}

function known<T>(value: T | undefined, what: string): T {
  if (value === undefined) throw new Error(`heap snapshot has no ${what}`);
  return value;
}

const entry = <T>(list: readonly T[], at: number): T =>
  known(list[at], `entry ${at} of ${list.length}`);

// The heap nodes of each type reachable from the object whose `probeKey`
// property is the string `probeKey`, following only the edges that make up a
// value's own data: never its hidden class (`map`) or prototype, which lead
// to the whole heap.
function reachableNodeTypes(snap: HeapSnapshot, probeKey: string): Map<string, number> {
  const { meta } = snap.snapshot;
  const nodeWidth = meta.node_fields.length;
  const edgeWidth = meta.edge_fields.length;
  const nodeType = position(meta.node_fields, "type");
  const nodeName = position(meta.node_fields, "name");
  const edgeCount = position(meta.node_fields, "edge_count");
  const edgeType = position(meta.edge_fields, "type");
  const edgeName = position(meta.edge_fields, "name_or_index");
  const edgeTo = position(meta.edge_fields, "to_node");
  const nodeTypes = meta.node_types[0];
  const edgeTypes = meta.edge_types[0];
  const edgesIn = (node: number) => entry(snap.nodes, node + edgeCount);

  const firstEdge = new Map<number, number>();
  for (let node = 0, edge = 0; node < snap.nodes.length; node += nodeWidth) {
    firstEdge.set(node, edge);
    edge += edgesIn(node) * edgeWidth;
  }
  const edgesOf = (node: number) => {
    const start = known(firstEdge.get(node), `node at ${node}`);
    return Array.from({ length: edgesIn(node) }, (_, i) => {
      const e = start + i * edgeWidth;
      const type = entry(edgeTypes, entry(snap.edges, e + edgeType));
      const nameOrIndex = entry(snap.edges, e + edgeName);
      const name =
        type === "element" || type === "hidden"
          ? String(nameOrIndex)
          : entry(snap.strings, nameOrIndex);
      return { type, name, to: entry(snap.edges, e + edgeTo) };
    });
  };

  const roots = [...firstEdge.keys()].filter((node) =>
    edgesOf(node).some(
      (e) =>
        e.type === "property" &&
        e.name === probeKey &&
        entry(snap.strings, entry(snap.nodes, e.to + nodeName)) === probeKey,
    ),
  );
  expect(roots).toHaveLength(1);

  // Every node type starts at zero, so a type absent from the count reads as
  // "none reached", and a type the snapshot does not define reads as absent.
  const counts = new Map(nodeTypes.map((type) => [type, 0]));
  const seen = new Set<number>(roots);
  const queue = [...roots];
  for (let node = queue.pop(); node !== undefined; node = queue.pop()) {
    const type = entry(nodeTypes, entry(snap.nodes, node + nodeType));
    counts.set(type, known(counts.get(type), `node type ${type}`) + 1);
    for (const e of edgesOf(node)) {
      const ownData =
        ["property", "element", "internal"].includes(e.type) &&
        !["map", "__proto__"].includes(e.name);
      if (ownData && !seen.has(e.to)) {
        seen.add(e.to);
        queue.push(e.to);
      }
    }
  }
  return counts;
}

describe("parse — what a parsed template retains for its string literals", () => {
  it("holds no concatenated (cons) string for any interpreted literal, with or without escapes", () => {
    // Every literal is past V8's 13-character threshold, below which
    // concatenation copies instead of building a cons node.
    const name = "a define name long enough to build a rope";
    const source = [
      `{{define "${name}"}}{{.}}{{end}}`,
      `{{template "${name}" "an operand handed to the template, long"}}`,
      `{{printf "%s and %s" "a plain operand with no escape at all" "tab\\there, newline\\nthere, \\u00e9 \\x41 \\101 \\\\ \\" end"}}`,
      `{{if eq "a comparison literal in an if pipeline" .}}yes{{end}}`,
    ].join("");
    const probeKey = `literal-retention-probe-${Math.random()}`;
    const probe = { [probeKey]: probeKey, parsed: parse(source) };

    const counts = reachableNodeTypes(takeHeapSnapshot(), probeKey);

    // The walk reached the parsed literals: the template holds strings.
    expect(counts.get("string")).toBeGreaterThan(0);
    // `toBe(0)` fails on undefined, so a renamed rope type fails here too.
    expect(counts.get("concatenated string")).toBe(0);
    // Reading `probe` after the snapshot keeps it alive through it.
    expect(probe.parsed.root.nodes.length).toBeGreaterThan(0);
    // Writing the snapshot is V8's work, not this walk's: inside a vitest
    // worker it took 7.5s on Node 20.19 and 1.9s on Node 26 (Apple M-series,
    // 2026-12-08), against 0.3s in a bare process.
  }, 60_000);
});
