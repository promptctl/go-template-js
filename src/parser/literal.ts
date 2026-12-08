// Go's string and character literals, decoded as text/template decodes them:
// a string token through strconv.Unquote, a character constant through
// strconv.UnquoteChar (text/template/parse: parse.go term, node.go newNumber).

import { ParseError } from "../errors.js";
import type { NumberNode } from "./ast.js";
import type { Quote, Token } from "./lexer.js";
import { pos } from "./pos.js";

// What one escape or character stands for, as strconv.UnquoteChar reports it —
// a rune, or (for `\x` and octal escapes) a single byte, which in a string
// sits beside its neighbours' bytes rather than being encoded as a rune — and
// the index in the body just past it.
interface Decoded {
  readonly kind: "rune" | "byte";
  readonly value: number;
  readonly next: number;
}

// An interpreted literal under decoding: `body` is the text between its quotes.
interface Literal {
  readonly token: Token;
  readonly body: string;
  readonly quote: Quote;
  readonly source: string;
}

// An interpreted literal's text, read as Go reads source: a lone surrogate is
// the UTF-16 form of ill-formed text, which strconv.UnquoteChar reads as U+FFFD
// (utf8.RuneError). toWellFormed makes that replacement once, keeping every
// index, so each later step sees only Unicode scalar values.
const interpreted = (token: Token, quote: Quote, source: string): Literal => ({
  token,
  body: token.value.slice(1, -1).toWellFormed(),
  quote,
  source,
});

/** A string token's value: strconv.Unquote of a raw (`…`) or interpreted ("…") literal. */
export function unquote(token: Token, source: string): string {
  // strconv.Unquote reads the kind off the opening quote, as here.
  return token.value.startsWith("`")
    ? // A raw literal is its text, minus carriage returns (Go spec: raw string
      // literals). Go keeps a raw string's bytes as written, so this keeps its text.
      token.value.slice(1, -1).replaceAll("\r", "")
    : unquoteInterpreted(interpreted(token, '"', source));
}

/** A character constant's value: the one rune (or byte) between its quotes. */
export function unquoteChar(token: Token, source: string): number {
  const lit = interpreted(token, "'", source);
  const { value, next } = decodeUnit(lit, 0);
  if (next !== lit.body.length)
    throw refuseConstant(lit, `malformed character constant: ${token.value}`);
  return value;
}

// The literal as Go holds it — bytes — then read back as UTF-8, once. Text
// between escapes is encoded whole, so the result is one flat string: building
// it character by character would leave V8 a cons-string (rope) node per
// character, retained for the parsed template's lifetime.
function unquoteInterpreted(lit: Literal): string {
  const parts: Uint8Array[] = [];
  let i = 0;
  for (let slash = lit.body.indexOf("\\"); slash !== -1; slash = lit.body.indexOf("\\", i)) {
    parts.push(utf8Encoder.encode(lit.body.slice(i, slash)));
    const { kind, value, next } = decodeEscape(lit, slash);
    parts.push(UNIT_BYTES[kind](value));
    i = next;
  }
  parts.push(utf8Encoder.encode(lit.body.slice(i)));
  return decodeUtf8(lit, concatBytes(parts));
}

const utf8Encoder = new TextEncoder();
// ignoreBOM keeps a leading U+FEFF: Go's "\ufeffhi" is three runes, and the
// decoder's default would drop the first.
const utf8Decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

const UNIT_BYTES: Readonly<Record<Decoded["kind"], (value: number) => Uint8Array>> = {
  rune: (value) => utf8Encoder.encode(String.fromCodePoint(value)),
  byte: (value) => Uint8Array.of(value),
};

function concatBytes(parts: readonly Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((n, part) => n + part.length, 0));
  let at = 0;
  for (const part of parts) {
    out.set(part, at);
    at += part.length;
  }
  return out;
}

// The one departure from Go here: Go accepts byte escapes that leave a string
// invalid UTF-8 (`"\xff"` renders the byte 0xff), but a JavaScript string
// holds UTF-16 text, not bytes, so such a literal has no faithful value.
// [LAW:no-silent-failure] It is refused, located at the literal whose bytes
// they are, rather than altered.
function decodeUtf8(lit: Literal, bytes: Uint8Array): string {
  try {
    return utf8Decoder.decode(bytes);
  } catch (cause) {
    throw new ParseError(
      `string literal ${lit.token.value} is not valid UTF-8: its \\x and octal escapes name bytes a JavaScript string cannot hold`,
      lit.token.pos,
      { found: lit.token.value, source: lit.source, cause },
    );
  }
}

// One character or escape, starting at `at`.
function decodeUnit(lit: Literal, at: number): Decoded {
  const c = lit.body.codePointAt(at);
  // Only an empty character constant runs out of body here.
  if (c === undefined) throw refuseConstant(lit, "invalid syntax");
  return c === BACKSLASH
    ? decodeEscape(lit, at)
    : { kind: "rune", value: c, next: at + String.fromCodePoint(c).length };
}

const BACKSLASH = 0x5c;

const isSurrogate = (c: number) => c >= 0xd800 && c <= 0xdfff;

// The escape whose backslash sits at `slash`.
function decodeEscape(lit: Literal, slash: number): Decoded {
  const decode = ESCAPES[lit.quote].get(lit.body.charAt(slash + 1));
  if (decode === undefined) throw invalidSyntax(lit, slash, slash + 2);
  return decode(lit, slash);
}

type EscapeDecoder = (lit: Literal, slash: number) => Decoded;

// `\n`, `\t`, …: the letter stands for one fixed rune.
const runeEscape =
  (value: number): EscapeDecoder =>
  (_lit, slash) => ({ kind: "rune", value, next: slash + 2 });

// `\xhh` and `\ooo`: exactly `width` digits in `radix`, naming one byte.
// Octal has no letter — its first digit follows the backslash directly.
const byteEscape =
  (digitsAt: number, width: number, radix: 8 | 16): EscapeDecoder =>
  (lit, slash) => {
    const start = slash + digitsAt;
    const end = start + width;
    const value = readDigits(lit, slash, start, end, radix);
    if (value > 0xff) throw invalidSyntax(lit, slash, end);
    return { kind: "byte", value, next: end };
  };

// `\uhhhh` and `\Uhhhhhhhh`: exactly `width` hex digits naming a Unicode
// scalar value — a code point that is not a surrogate half.
const codePointEscape =
  (width: number): EscapeDecoder =>
  (lit, slash) => {
    const start = slash + 2;
    const end = start + width;
    const value = readDigits(lit, slash, start, end, 16);
    if (value > 0x10ffff || isSurrogate(value)) {
      throw invalidSyntax(lit, slash, end);
    }
    return { kind: "rune", value, next: end };
  };

const DIGITS: Readonly<Record<8 | 16, RegExp>> = { 8: /^[0-7]+$/, 16: /^[0-9a-fA-F]+$/ };

// The digits body[start, end) of the escape at `slash`: all must be there,
// and all must be digits of `radix`.
function readDigits(
  lit: Literal,
  slash: number,
  start: number,
  end: number,
  radix: 8 | 16,
): number {
  const digits = lit.body.slice(start, end);
  if (end > lit.body.length || !DIGITS[radix].test(digits)) throw invalidSyntax(lit, slash, end);
  return Number.parseInt(digits, radix);
}

const octalEscape = byteEscape(1, 3, 8);

// strconv.UnquoteChar's escapes common to both quotes.
const COMMON_ESCAPES: readonly (readonly [string, EscapeDecoder])[] = [
  ["a", runeEscape(0x07)],
  ["b", runeEscape(0x08)],
  ["f", runeEscape(0x0c)],
  ["n", runeEscape(0x0a)],
  ["r", runeEscape(0x0d)],
  ["t", runeEscape(0x09)],
  ["v", runeEscape(0x0b)],
  ["\\", runeEscape(BACKSLASH)],
  ...[..."01234567"].map((digit) => [digit, octalEscape] as const),
  ["x", byteEscape(2, 2, 16)],
  ["u", codePointEscape(4)],
  ["U", codePointEscape(8)],
];

// The escapes allowed inside each quote: the common set, plus that quote —
// `\"` only inside "…", `\'` only inside '…'.
const ESCAPES: Readonly<Record<Quote, ReadonlyMap<string, EscapeDecoder>>> = {
  '"': new Map([...COMMON_ESCAPES, ['"', runeEscape(0x22)]]),
  "'": new Map([...COMMON_ESCAPES, ["'", runeEscape(0x27)]]),
};

// Go's refusal of a malformed literal, located at the offending escape
// (body[from, to)). The lexer ends an interpreted literal at any newline, so
// the escape is on the token's line, `from + 1` characters past its opening
// quote.
function invalidSyntax(lit: Literal, from: number, to: number): ParseError {
  const { line, column, offset } = lit.token.pos;
  return new ParseError("invalid syntax", pos(line, column + from + 1, offset + from + 1), {
    expected: "valid escape sequence",
    found: lit.body.slice(from, to),
    source: lit.source,
  });
}

// Go's refusal of a character constant as a whole, located at the constant.
function refuseConstant(lit: Literal, message: string): ParseError {
  return new ParseError(message, lit.token.pos, { found: lit.token.value, source: lit.source });
}

/**
 * The JS value a number literal evaluates to: a safe integer as a `number`, a
 * larger one as a `bigint`, a float as a `number`, a complex as its
 * `[real, imag]` pair. Shared by evaluation and static introspection, so a
 * literal reads the same to both.
 */
export function numberValue(n: NumberNode): number | bigint | readonly [number, number] {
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
