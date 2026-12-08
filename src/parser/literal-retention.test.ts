import { getHeapSnapshot } from "node:v8";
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

async function takeHeapSnapshot(): Promise<HeapSnapshot> {
  return JSON.parse(await new Response(getHeapSnapshot()).text()) as HeapSnapshot;
}

// The heap nodes of each type reachable from the object whose `probeKey`
// property is the string `probeKey`, following only the edges that make up a
// value's own data: never its hidden class (`map`) or prototype, which lead
// to the whole heap.
function reachableNodeTypes(snap: HeapSnapshot, probeKey: string): Map<string, number> {
  const { meta } = snap.snapshot;
  const nodeWidth = meta.node_fields.length;
  const edgeWidth = meta.edge_fields.length;
  const nodeType = meta.node_fields.indexOf("type");
  const nodeName = meta.node_fields.indexOf("name");
  const edgeCount = meta.node_fields.indexOf("edge_count");
  const edgeType = meta.edge_fields.indexOf("type");
  const edgeName = meta.edge_fields.indexOf("name_or_index");
  const edgeTo = meta.edge_fields.indexOf("to_node");
  const nodeTypes = meta.node_types[0];
  const edgeTypes = meta.edge_types[0];

  const firstEdge = new Map<number, number>();
  for (let node = 0, edge = 0; node < snap.nodes.length; node += nodeWidth) {
    firstEdge.set(node, edge);
    edge += (snap.nodes[node + edgeCount] ?? 0) * edgeWidth;
  }
  const edgesOf = (node: number) => {
    const start = firstEdge.get(node) ?? 0;
    const out: { type: string; name: string; to: number }[] = [];
    for (let i = 0; i < (snap.nodes[node + edgeCount] ?? 0); i++) {
      const e = start + i * edgeWidth;
      const type = edgeTypes[snap.edges[e + edgeType] ?? -1] ?? "";
      const nameOrIndex = snap.edges[e + edgeName] ?? 0;
      const name =
        type === "element" || type === "hidden"
          ? String(nameOrIndex)
          : (snap.strings[nameOrIndex] ?? "");
      out.push({ type, name, to: snap.edges[e + edgeTo] ?? 0 });
    }
    return out;
  };

  const roots: number[] = [];
  for (const node of firstEdge.keys()) {
    const probe = edgesOf(node).find(
      (e) =>
        e.type === "property" &&
        e.name === probeKey &&
        snap.strings[snap.nodes[e.to + nodeName] ?? 0] === probeKey,
    );
    if (probe !== undefined) roots.push(node);
  }
  expect(roots).toHaveLength(1);

  const seen = new Set<number>(roots);
  const queue = [...roots];
  const counts = new Map<string, number>();
  for (let node = queue.pop(); node !== undefined; node = queue.pop()) {
    const type = nodeTypes[snap.nodes[node + nodeType] ?? -1] ?? "";
    counts.set(type, (counts.get(type) ?? 0) + 1);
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
  it("holds no concatenated (cons) string for any interpreted literal, with or without escapes", async () => {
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

    const counts = reachableNodeTypes(await takeHeapSnapshot(), probeKey);

    // The walk reached the parsed literals: the template holds strings.
    expect(counts.get("string")).toBeGreaterThan(0);
    expect(counts.get("concatenated string") ?? 0).toBe(0);
    // Reading `probe` after the snapshot keeps it alive through it.
    expect(probe.parsed.root.nodes.length).toBeGreaterThan(0);
  }, 60_000);
});
