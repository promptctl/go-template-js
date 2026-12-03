import { createEngine, include } from "@promptctl/go-template-js";
import { RichText, Style } from "@promptctl/rich-js";

// This adapter belongs to the application that knows both libraries.
const engine = createEngine<RichText>({
  fromString: (text) => new RichText(text),
  toString: (fragment) => fragment.plain,
  isT: (value): value is RichText => value instanceof RichText,
  concat: (parts) => RichText.fromFragments(parts),
  funcs: {
    include,
    link: {
      fn: (href: string, label: string) =>
        new RichText(label, { style: new Style({ link: href }) }),
      argTypes: ["string", "string"],
      arity: { kind: "exact" },
      returnType: "T",
    },
    trimLeadingSpace: {
      fn: (fragment: RichText) => {
        const text = fragment.plain;
        // slice uses UTF-16 offsets and carries the surviving styled spans.
        return fragment.slice(text.length - text.trimStart().length);
      },
      argTypes: ["T"],
      arity: { kind: "exact" },
      returnType: "T",
    },
  },
});

const template = engine.parse(
  '{{ define "item" }}  {{ link .url .label }}{{ end }}' +
    '{{ with include "item" . }}{{ . | trimLeadingSpace }}{{ end }}',
);

// The renderer receives RichText with the hyperlink covering all of “Docs”.
export const fragments = template.evaluate({ url: "https://example.org/docs", label: "Docs" });
