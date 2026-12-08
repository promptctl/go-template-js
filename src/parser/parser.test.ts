import { describe, expect, it } from "vitest";
import type { Node, NodeType } from "./ast.js";
import { ParseError } from "./errors.js";
import { lookupDefine, parse } from "./parser.js";
import { stringify } from "./stringify.js";

// Local narrowing helper — `noUncheckedIndexedAccess` makes
// `root.nodes[0]` return `Node | undefined`, so every assertion would
// otherwise need its own `?.` dance. This keeps the tests readable.
function assertNode<K extends NodeType>(
  node: Node | undefined,
  kind: K,
): asserts node is Extract<Node, { type: K }> {
  if (node?.type !== kind) {
    throw new Error(`expected ${kind}, got ${node?.type ?? "undefined"}`);
  }
}

describe("parse — text and simple actions", () => {
  it("parses plain text into a single TextNode", () => {
    const { root } = parse("hello world");
    expect(root.nodes).toHaveLength(1);
    expect(root.nodes[0]).toMatchObject({ type: "Text", text: "hello world" });
  });

  it("parses {{ . }} into an Action containing a Pipe with a single Dot command", () => {
    const { root } = parse("{{ . }}");
    expect(root.nodes).toHaveLength(1);
    expect(root.nodes[0]).toMatchObject({
      type: "Action",
      pipe: {
        type: "Pipe",
        decls: [],
        isAssign: false,
        cmds: [{ type: "Command", args: [{ type: "Dot" }] }],
      },
    });
  });

  it("parses field-access actions", () => {
    const { root } = parse("{{ .foo.bar }}");
    expect(root.nodes[0]).toMatchObject({
      type: "Action",
      pipe: {
        cmds: [{ args: [{ type: "Field", idents: ["foo", "bar"] }] }],
      },
    });
  });

  it("parses identifier with arguments", () => {
    const { root } = parse('{{ printf "%d" 42 }}');
    expect(root.nodes[0]).toMatchObject({
      type: "Action",
      pipe: {
        cmds: [
          {
            args: [
              { type: "Identifier", ident: "printf" },
              { type: "String", value: "%d" },
              { type: "Number", isInt: true, intValue: 42n },
            ],
          },
        ],
      },
    });
  });
});

describe("parse — pipelines and declarations", () => {
  it("parses chained pipes", () => {
    const { root } = parse("{{ .x | upper | trim }}");
    const action = root.nodes[0];
    assertNode(action, "Action");
    expect(action.pipe.cmds).toHaveLength(3);
    expect(action.pipe.cmds[0]?.args[0]).toMatchObject({ type: "Field" });
    expect(action.pipe.cmds[1]?.args[0]).toMatchObject({ type: "Identifier", ident: "upper" });
    expect(action.pipe.cmds[2]?.args[0]).toMatchObject({ type: "Identifier", ident: "trim" });
  });

  it("parses :=  declaration", () => {
    const { root } = parse("{{ $x := .y }}");
    const action = root.nodes[0];
    assertNode(action, "Action");
    expect(action.pipe.decls).toHaveLength(1);
    expect(action.pipe.decls[0]?.idents).toEqual(["$x"]);
    expect(action.pipe.isAssign).toBe(false);
  });

  it("parses = reassignment", () => {
    const { root } = parse("{{ $x = 0 }}");
    const action = root.nodes[0];
    assertNode(action, "Action");
    expect(action.pipe.isAssign).toBe(true);
  });

  it("parses multi-variable range declaration", () => {
    const { root } = parse("{{range $i, $v := .items}}{{ $v }}{{end}}");
    const range = root.nodes[0];
    assertNode(range, "Range");
    expect(range.pipe.decls).toHaveLength(2);
    expect(range.pipe.decls[0]?.idents).toEqual(["$i"]);
    expect(range.pipe.decls[1]?.idents).toEqual(["$v"]);
  });

  it("parses parenthesized pipeline as primary", () => {
    const { root } = parse('{{ (printf "%d" 1) }}');
    const action = root.nodes[0];
    assertNode(action, "Action");
    const arg = action.pipe.cmds[0]?.args[0];
    expect(arg?.type).toBe("Pipe"); // bare paren without trailing field returns the inner pipe
  });

  it("parses (pipe).field as a Chain", () => {
    const { root } = parse("{{ (.x).y }}");
    const action = root.nodes[0];
    assertNode(action, "Action");
    const arg = action.pipe.cmds[0]?.args[0];
    expect(arg).toMatchObject({ type: "Chain", fields: ["y"] });
  });
});

describe("parse — control flow", () => {
  it("parses if/end", () => {
    const { root } = parse("{{ if .ok }}yes{{ end }}");
    const branch = root.nodes[0];
    assertNode(branch, "If");
    expect(branch.list.nodes).toEqual([expect.objectContaining({ type: "Text", text: "yes" })]);
    expect(branch.elseList).toBeUndefined();
  });

  it("parses if/else/end", () => {
    const { root } = parse("{{ if .ok }}yes{{ else }}no{{ end }}");
    const branch = root.nodes[0];
    assertNode(branch, "If");
    expect(branch.elseList?.nodes[0]).toMatchObject({ type: "Text", text: "no" });
  });

  it("desugars else if into nested IfNodes", () => {
    const { root } = parse("{{ if .a }}A{{ else if .b }}B{{ else }}C{{ end }}");
    const outer = root.nodes[0];
    assertNode(outer, "If");
    expect(outer.elseList?.nodes).toHaveLength(1);
    const inner = outer.elseList?.nodes[0];
    expect(inner?.type).toBe("If");
    if (inner?.type !== "If") return;
    expect(inner.list.nodes[0]).toMatchObject({ type: "Text", text: "B" });
    expect(inner.elseList?.nodes[0]).toMatchObject({ type: "Text", text: "C" });
  });

  it("parses range/end with else", () => {
    const { root } = parse("{{ range .items }}*{{ else }}none{{ end }}");
    const r = root.nodes[0];
    assertNode(r, "Range");
    expect(r.elseList?.nodes[0]).toMatchObject({ type: "Text", text: "none" });
  });

  it("parses with/end", () => {
    const { root } = parse("{{ with .opt }}{{ . }}{{ end }}");
    expect(root.nodes[0]?.type).toBe("With");
  });

  it("parses {{break}} as a leaf inside a range body", () => {
    const { root } = parse("{{ range .items }}{{ break }}{{ end }}");
    const r = root.nodes[0];
    assertNode(r, "Range");
    expect(r.list.nodes[0]).toMatchObject({ type: "Break" });
  });

  it("parses {{continue}} as a leaf inside a range body", () => {
    const { root } = parse("{{ range .items }}{{ continue }}{{ end }}");
    const r = root.nodes[0];
    assertNode(r, "Range");
    expect(r.list.nodes[0]).toMatchObject({ type: "Continue" });
  });

  it("preserves trim markers on {{- break -}}", () => {
    const { root } = parse("{{ range .items }}{{- break -}}{{ end }}");
    const r = root.nodes[0];
    assertNode(r, "Range");
    const b = r.list.nodes[0];
    assertNode(b, "Break");
    expect(b.trim).toEqual({ trimLeft: true, trimRight: true });
  });
});

describe("parse — sub-templates", () => {
  it('parses {{template "name"}} without args', () => {
    const { root } = parse('{{ template "footer" }}');
    expect(root.nodes[0]).toMatchObject({
      type: "Template",
      name: { type: "String", raw: '"footer"', value: "footer" },
    });
  });

  // Offsets index the JS string, so a span computed from them slices out
  // exactly what was written even past text outside the BMP.
  it("places a template or block name, and a chain's fields, where they were written", () => {
    const source = 'é🎉日本{{template "f\x6fo"}}{{block `b` .}}{{end}}{{(.).x.y}}';
    const { root } = parse(source);
    const [, template, block, action] = root.nodes;
    if (template?.type !== "Template" || block?.type !== "Block" || action?.type !== "Action") {
      throw new Error("expected Template, Block, Action");
    }
    const at = (offset: number, text: string) => source.slice(offset, offset + text.length);
    expect(at(template.name.pos.offset, template.name.raw)).toBe('"f\x6fo"');
    expect(template.name.value).toBe("foo");
    expect(at(block.name.pos.offset, block.name.raw)).toBe("`b`");
    const chain = action.pipe.cmds[0]?.args[0];
    if (chain?.type !== "Chain") throw new Error("expected Chain");
    expect(at(chain.fieldsPos.offset, ".x.y")).toBe(".x.y");
  });

  it('parses {{template "name" .}} with pipeline', () => {
    const { root } = parse('{{ template "footer" . }}');
    const t = root.nodes[0];
    if (t?.type !== "Template") throw new Error("expected Template");
    expect(t.pipe?.cmds[0]?.args[0]?.type).toBe("Dot");
  });

  it("captures {{define}} blocks into the defines map", () => {
    const { root, defines } = parse('{{define "hdr"}}H{{end}}main');
    expect(root.nodes).toEqual([expect.objectContaining({ type: "Text", text: "main" })]);
    expect(defines.has("hdr")).toBe(true);
    expect(lookupDefine(defines, "hdr")?.list.nodes[0]).toMatchObject({ type: "Text", text: "H" });
  });

  it("parses {{block}} which both defines and invokes", () => {
    const { root, defines } = parse('{{block "hdr" .}}H{{end}}');
    const b = root.nodes[0];
    expect(b?.type).toBe("Block");
    expect(lookupDefine(defines, "hdr")?.list.nodes[0]).toMatchObject({ type: "Text", text: "H" });
  });
});

describe("parse — comments and trim markers", () => {
  it("preserves comments as nodes", () => {
    const { root } = parse("a{{/* note */}}b");
    expect(root.nodes.map((n) => n.type)).toEqual(["Text", "Comment", "Text"]);
  });

  it("strips trailing whitespace before {{- and leading after -}}", () => {
    const { root } = parse("foo  \n  {{- .x -}}\n  baz");
    const texts = root.nodes.filter((n) => n.type === "Text");
    expect(texts.map((n) => (n.type === "Text" ? n.text : ""))).toEqual(["foo", "baz"]);
  });

  it("preserves trim flags on Action and Comment nodes", () => {
    const { root } = parse("{{- .x -}}");
    const action = root.nodes[0];
    expect(action?.type).toBe("Action");
    if (action?.type !== "Action") return;
    expect(action.trim).toEqual({ trimLeft: true, trimRight: true });
  });
});

describe("parse — literals", () => {
  it.each([
    ["{{ 0xff }}", 255n],
    ["{{ 0o17 }}", 15n],
    ["{{ 0b1010 }}", 10n],
    ["{{ -42 }}", -42n],
  ])("parses integer literal %s = %s", (src, expected) => {
    const { root } = parse(src);
    const action = root.nodes[0];
    assertNode(action, "Action");
    const num = action.pipe.cmds[0]?.args[0];
    if (num?.type !== "Number") throw new Error("expected Number");
    expect(num.intValue).toBe(expected);
  });

  it("parses float literals", () => {
    const { root } = parse("{{ 1.5e2 }}");
    const action = root.nodes[0];
    assertNode(action, "Action");
    const num = action.pipe.cmds[0]?.args[0];
    if (num?.type !== "Number") throw new Error("expected Number");
    expect(num.isFloat).toBe(true);
    expect(num.floatValue).toBe(150);
  });

  it("decodes string escapes", () => {
    const { root } = parse('{{ "a\\nb\\tc" }}');
    const action = root.nodes[0];
    assertNode(action, "Action");
    const s = action.pipe.cmds[0]?.args[0];
    if (s?.type !== "String") throw new Error("expected String");
    expect(s.value).toBe("a\nb\tc");
  });

  // Go renders these as raw bytes that are not UTF-8; a JS string cannot hold
  // them, so the engine refuses rather than render something else.
  it.each([
    ['"\\xff"', "a byte no UTF-8 sequence starts with"],
    ['"\\xc3"', "a lead byte with no continuation"],
    ['"\\xc3\\u00bf"', "a lead byte followed by a rune escape's own bytes"],
    ['"\\303é"', "a lead byte followed by literal text"],
  ])("refuses %s (%s)", (literal) => {
    let err: unknown;
    try {
      parse(`{{ ${literal} }}`);
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(ParseError);
    expect((err as ParseError).message).toBe(
      `string literal ${literal} is not valid UTF-8: its \\x and octal escapes name bytes a JavaScript string cannot hold`,
    );
    expect((err as ParseError).pos).toEqual({ line: 1, column: 4, offset: 3 });
  });

  it("preserves raw string content verbatim", () => {
    const { root } = parse("{{ `line1\nline2` }}");
    const action = root.nodes[0];
    assertNode(action, "Action");
    const s = action.pipe.cmds[0]?.args[0];
    if (s?.type !== "String") throw new Error("expected String");
    expect(s.value).toBe("line1\nline2");
  });

  it("parses rune literals as Numbers via codepoint", () => {
    const { root } = parse("{{ 'x' }}");
    const action = root.nodes[0];
    assertNode(action, "Action");
    const c = action.pipe.cmds[0]?.args[0];
    if (c?.type !== "Number") throw new Error("expected Number");
    expect(c.intValue).toBe(BigInt("x".codePointAt(0) ?? 0));
  });

  // Go refuses each of these in parse, not execute, at the escape (or, for a
  // character constant holding no character or two, at the constant). The corpus
  // pins Go's words (negative-literal-*); this pins where and when.
  it.each([
    ['"\\q"', "invalid syntax", "\\q", 5],
    ['"a\\\'b"', "invalid syntax", "\\'", 6],
    ["'\\\"'", "invalid syntax", '\\"', 5],
    ['"\\xZZ"', "invalid syntax", "\\xZZ", 5],
    ['"\\x4"', "invalid syntax", "\\x4", 5],
    ['"\\x4\\x41"', "invalid syntax", "\\x4\\", 5],
    ['"\\400"', "invalid syntax", "\\400", 5],
    ['"\\08"', "invalid syntax", "\\08", 5],
    ['"\\uD800"', "invalid syntax", "\\uD800", 5],
    ['"\\u+123"', "invalid syntax", "\\u+123", 5],
    ['"\\U00110000"', "invalid syntax", "\\U00110000", 5],
    ["''", "invalid syntax", "''", 4],
    ["'ab'", "malformed character constant: 'ab'", "'ab'", 4],
  ])("refuses %s at parse: %s, found %j at column %i", (literal, message, found, column) => {
    let err: unknown;
    try {
      parse(`{{ ${literal} }}`);
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(ParseError);
    expect((err as ParseError).message).toBe(message);
    expect((err as ParseError).found).toBe(found);
    expect((err as ParseError).pos).toEqual({ line: 1, column, offset: column - 1 });
  });

  const literalValue = (source: string) => {
    const action = parse(source).root.nodes[0];
    assertNode(action, "Action");
    return action.pipe.cmds[0]?.args[0];
  };

  // A leading U+FEFF is a rune like any other (Go: "﻿hi" is three runes),
  // however it is written.
  it.each([
    ['"\\ufeffhi"', "an escape"],
    ['"\\xef\\xbb\\xbfhi"', "its UTF-8 bytes"],
    ['"﻿hi"', "the character itself"],
    ["`﻿hi`", "the character itself, raw"],
  ])("keeps a leading U+FEFF in %s (%s)", (literal) => {
    const s = literalValue(`{{ ${literal} }}`);
    if (s?.type !== "String") throw new Error("expected String");
    expect(s.value).toBe("﻿hi");
  });

  // A lone surrogate is UTF-16's ill-formed text; Go's strconv.UnquoteChar
  // reads ill-formed UTF-8 as U+FFFD, in a string and a character constant
  // alike. A raw string keeps its text, as Go keeps a raw string's bytes.
  it("reads a lone surrogate in an interpreted literal as U+FFFD", () => {
    const s = literalValue('{{ "a\ud800b" }}');
    if (s?.type !== "String") throw new Error("expected String");
    expect(s.value).toBe("a�b");

    const c = literalValue("{{ '\udc00' }}");
    if (c?.type !== "Number") throw new Error("expected Number");
    expect(c.intValue).toBe(0xfffdn);
  });
});

describe("parse — edge cases from ticket", () => {
  it("strings containing }} do not confuse the lexer", () => {
    const { root } = parse('{{ "}}" }}');
    const action = root.nodes[0];
    assertNode(action, "Action");
    const s = action.pipe.cmds[0]?.args[0];
    expect(s?.type).toBe("String");
  });

  it("backtick strings span newlines", () => {
    const { root } = parse("{{ `a\nb\nc` }}");
    const action = root.nodes[0];
    assertNode(action, "Action");
    const s = action.pipe.cmds[0]?.args[0];
    if (s?.type !== "String") throw new Error("expected String");
    expect(s.value).toBe("a\nb\nc");
  });

  it("deeply nested pipelines don't lose structure", () => {
    const { root } = parse("{{ a (b (c .x)) }}");
    const action = root.nodes[0];
    assertNode(action, "Action");
    expect(action.pipe.cmds[0]?.args).toHaveLength(2);
    expect(action.pipe.cmds[0]?.args[1]?.type).toBe("Pipe"); // (b (c .x)) is a parenthesised pipe
  });

  it("comment containing what looks like an action", () => {
    const { root } = parse("{{/* {{not an action}} */}}");
    expect(root.nodes[0]).toMatchObject({ type: "Comment" });
  });
});

describe("parse — round-trip via stringify", () => {
  it.each([
    "Hello, {{ .name }}!",
    "{{ if .ok }}yes{{ else }}no{{ end }}",
    "{{ range $i := .items }}*{{ end }}",
    "{{ range .items }}{{ break }}{{ end }}",
    "{{ range .items }}{{ continue }}{{ end }}",
    '{{ template "footer" . }}',
    "{{ .x | upper | trim }}",
  ])("round-trips %s", (src) => {
    const { root } = parse(src);
    const round = stringify(root);
    // Re-parse the round-tripped output; the resulting AST should
    // match the original structurally (we compare a stringify of both,
    // since canonicalisation may have normalised whitespace).
    const reparsed = parse(round);
    expect(stringify(reparsed.root)).toBe(round);
  });
});

describe("parse — error cases", () => {
  it("rejects unclosed action", () => {
    expect(() => parse("{{ .x ")).toThrow();
  });

  it("rejects unclosed branch", () => {
    expect(() => parse("{{ if .x }}")).toThrow();
  });

  it("rejects empty action", () => {
    expect(() => parse("{{ }}")).toThrow(/empty action/);
  });

  it("rejects redefinition of a template", () => {
    expect(() => parse('{{define "x"}}A{{end}}{{define "x"}}B{{end}}')).toThrow(/redefinition/);
  });

  it("rejects {{break}} outside any range", () => {
    expect(() => parse("{{ break }}")).toThrow(/\{\{break\}\} outside of \{\{range\}\}/);
  });

  it("a range declares at most two variables; any other pipeline one, as Go refuses", () => {
    expect(parse("{{ range $i, $e := .x }}{{ end }}")).toBeDefined();
    expect(() => parse("{{ range $a, $b, $c := .x }}{{ end }}")).toThrow(
      /too many declarations in range/,
    );
    expect(() => parse("{{ $a, $b := 1 }}")).toThrow(/too many declarations in command/);
    expect(() => parse("{{ with $a, $b := 1 }}{{ end }}")).toThrow(/too many declarations in with/);
  });

  it("a pipeline with no command is missing its value, named as Go names it", () => {
    expect(() => parse('{{ block "b" }}{{ end }}')).toThrow(/missing value for block clause/);
    expect(() => parse("{{ if }}{{ end }}")).toThrow(/missing value for if/);
    expect(() => parse("{{ ( ) }}")).toThrow(/missing value for parenthesized pipeline/);
    expect(() => parse("{{ $x := }}")).toThrow(/missing value for command/);
  });

  it("a dotted variable is no declaration target, as Go refuses", () => {
    expect(() => parse("{{ $x := 1 }}{{ $x.y := 2 }}")).toThrow();
    expect(() => parse("{{ $x := 1 }}{{ $x.y = 2 }}")).toThrow();
  });

  it("rejects {{continue}} outside any range", () => {
    expect(() => parse("{{ continue }}")).toThrow(/\{\{continue\}\} outside of \{\{range\}\}/);
  });

  it("rejects {{break}} inside a define even if the define is nested in a range", () => {
    expect(() => parse('{{ range . }}{{ define "x" }}{{ break }}{{ end }}{{ end }}')).toThrow(
      /\{\{break\}\} outside of \{\{range\}\}/,
    );
  });

  it("rejects {{break}} in a range else clause with no outer range to catch it", () => {
    // A range's else clause does not iterate, so it cannot catch a
    // break aimed at its own range. With no outer range either, the
    // signal would have no catcher — reject at parse time instead of
    // letting it crash at execute time.
    expect(() => parse("{{ range . }}{{ else }}{{ break }}{{ end }}")).toThrow(
      /\{\{break\}\} outside of \{\{range\}\}/,
    );
  });

  it("accepts {{break}} in a range else clause when an outer range exists", () => {
    // Parser-side rule mirrors Go: rangeDepth is decremented before
    // parsing the else, so break/continue in an else needs another
    // enclosing range to push rangeDepth back above zero. The break
    // then terminates the *inner* range at runtime (matches Go's
    // outer-recover-on-walkBreak); the outer range only sees the
    // inner range return normally.
    const { root } = parse("{{ range . }}{{ range . }}body{{ else }}{{ break }}{{ end }}{{ end }}");
    const outer = root.nodes[0];
    assertNode(outer, "Range");
    const inner = outer.list.nodes[0];
    assertNode(inner, "Range");
    expect(inner.elseList?.nodes[0]).toMatchObject({ type: "Break" });
  });
});

describe("inherited defines", () => {
  const preamble = parse('{{define "hdr"}}H{{end}}{{define "ftr"}}F{{end}}');

  it("a template parsed against a Defines can see every inherited name", () => {
    const { defines, ownDefines } = parse('{{template "hdr"}}', undefined, preamble.defines);
    expect(defines.has("hdr")).toBe(true);
    expect(defines.has("ftr")).toBe(true);
    expect(ownDefines.size).toBe(0);
  });

  it("shares the inherited bodies by reference, never by copy", () => {
    const a = parse("a", undefined, preamble.defines);
    const b = parse("b", undefined, preamble.defines);
    expect(lookupDefine(a.defines, "hdr")).toBe(lookupDefine(preamble.defines, "hdr"));
    expect(lookupDefine(a.defines, "hdr")).toBe(lookupDefine(b.defines, "hdr"));
  });

  it("own defines chain in front of inherited ones", () => {
    const { defines, ownDefines } = parse('{{define "x"}}X{{end}}', undefined, preamble.defines);
    expect(ownDefines.has("x")).toBe(true);
    expect(lookupDefine(defines, "hdr")).toBe(lookupDefine(preamble.defines, "hdr"));
  });

  it("an entry remembers the source it was parsed from", () => {
    const { defines } = parse("body", undefined, preamble.defines);
    expect(lookupDefine(defines, "hdr")?.source).toBe(preamble.source);
  });

  it("redefining an inherited name is the same error as redefining a local one", () => {
    expect(() => parse('{{define "hdr"}}again{{end}}', undefined, preamble.defines)).toThrow(
      /redefinition of template "hdr"/,
    );
  });

  it("a block whose name is inherited falls back to the inherited define", () => {
    const { defines, ownDefines } = parse(
      '{{block "hdr" .}}fallback{{end}}',
      undefined,
      preamble.defines,
    );
    expect(ownDefines.has("hdr")).toBe(false);
    expect(lookupDefine(defines, "hdr")).toBe(lookupDefine(preamble.defines, "hdr"));
  });
});
