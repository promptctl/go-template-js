// Go's string and character literals, decoded as text/template decodes them:
// a string token through strconv.Unquote, a character constant through
// strconv.UnquoteChar (text/template/parse: parse.go term, node.go newNumber).

import { ParseError } from "../errors.js";
import type { Quote, Token } from "./lexer.js";
import type { Pos } from "./pos.js";

// What one escape or character stands for, as strconv.UnquoteChar reports it:
// a rune, or — for `\x` and octal escapes — a single byte, which in a string
// sits beside its neighbours' bytes rather than being encoded as a rune.
interface Unit {
  readonly kind: "rune" | "byte";
  readonly value: number;
}

// A decoded unit and the index in the body just past it.
interface Decoded {
  readonly unit: Unit;
  readonly next: number;
}

// An interpreted literal under decoding: `body` is the text between its quotes.
interface Literal {
  readonly token: Token;
  readonly body: string;
  readonly quote: Quote;
  readonly source: string;
}

/** A string token's value: strconv.Unquote of a raw (`…`) or interpreted ("…") literal. */
export function unquote(token: Token, source: string): string {
  const body = token.value.slice(1, -1);
  // strconv.Unquote reads the kind off the opening quote, as here.
  return token.value.startsWith("`")
    ? // A raw literal is its text, minus carriage returns (Go spec: raw string literals).
      body.replaceAll("\r", "")
    : unquoteInterpreted({ token, body, quote: '"', source });
}

/** A character constant's value: the one rune (or byte) between its quotes. */
export function unquoteChar(token: Token, source: string): number {
  const lit: Literal = { token, body: token.value.slice(1, -1), quote: "'", source };
  const { unit, next } = decodeUnit(lit, 0);
  if (next !== lit.body.length) {
    throw new ParseError(`malformed character constant: ${token.value}`, token.pos, {
      found: token.value,
      source,
    });
  }
  return unit.value;
}

// The literal as Go holds it — bytes — then read back as UTF-8, once. Text
// between escapes is encoded whole, so the result is one flat string: building
// it character by character would leave V8 a cons-string (rope) node per
// character, retained for the parsed template's lifetime.
// [LAW:one-source-of-truth] exception: text between escapes reaches U+FFFD
// for a lone surrogate through TextEncoder (WHATWG Encoding's rule), not
// through sourceRune; the two state the same rule, and parser.test.ts pins
// both paths to it.
function unquoteInterpreted(lit: Literal): string {
  const parts: Uint8Array[] = [];
  let i = 0;
  for (let slash = lit.body.indexOf("\\"); slash !== -1; slash = lit.body.indexOf("\\", i)) {
    parts.push(utf8Encoder.encode(lit.body.slice(i, slash)));
    const { unit, next } = decodeEscape(lit, slash);
    parts.push(UNIT_BYTES[unit.kind](unit.value));
    i = next;
  }
  parts.push(utf8Encoder.encode(lit.body.slice(i)));
  return decodeUtf8(lit, concatBytes(parts));
}

const utf8Encoder = new TextEncoder();
// ignoreBOM keeps a leading U+FEFF: Go's "\ufeffhi" is three runes, and the
// decoder's default would drop the first.
const utf8Decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

const UNIT_BYTES: Readonly<Record<Unit["kind"], (value: number) => Uint8Array>> = {
  rune: (value) => utf8Encoder.encode(String.fromCodePoint(value)),
  byte: (value) => Uint8Array.of(value),
};

function concatBytes(parts: readonly Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((n, part) => n + part.length, 0));
  parts.reduce((at, part) => {
    out.set(part, at);
    return at + part.length;
  }, 0);
  return out;
}

// [LAW:no-silent-failure] exception to Go parity: Go accepts byte escapes that
// leave a string invalid UTF-8 (`"\xff"` renders the byte 0xff); a JavaScript
// string holds UTF-16 text, not bytes, so such a literal has no faithful value
// here and is refused rather than altered.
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
  if (c === undefined) throw invalidSyntax(lit, at, at);
  return c === BACKSLASH
    ? decodeEscape(lit, at)
    : { unit: { kind: "rune", value: sourceRune(c) }, next: at + String.fromCodePoint(c).length };
}

const BACKSLASH = 0x5c;

const isSurrogate = (c: number) => c >= 0xd800 && c <= 0xdfff;

// The rune a source character stands for. A lone surrogate is the UTF-16 form
// of ill-formed text, which Go's strconv.UnquoteChar reads as U+FFFD
// (utf8.RuneError); a paired one never reaches here, as codePointAt joins it.
const sourceRune = (c: number) => (isSurrogate(c) ? 0xfffd : c);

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
  (_lit, slash) => ({ unit: { kind: "rune", value }, next: slash + 2 });

// `\xhh` and `\ooo`: exactly `width` digits in `radix`, naming one byte.
// Octal has no letter — its first digit follows the backslash directly.
const byteEscape =
  (digitsAt: number, width: number, radix: 8 | 16): EscapeDecoder =>
  (lit, slash) => {
    const start = slash + digitsAt;
    const end = start + width;
    const value = readDigits(lit, slash, start, end, radix);
    if (value > 0xff) throw invalidSyntax(lit, slash, end);
    return { unit: { kind: "byte", value }, next: end };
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
    return { unit: { kind: "rune", value }, next: end };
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
  const at: Pos = { line, column: column + from + 1, offset: offset + from + 1 };
  return new ParseError("invalid syntax", at, {
    expected: "valid escape sequence",
    found: lit.body.slice(from, to),
    source: lit.source,
  });
}
