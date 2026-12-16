/**
 * Normalise the heterogeneous `t` argument accepted by date functions.
 *
 * Go sprig's `dateInZone` accepts: `time.Time`, `int64`, `int`, `int32`.
 * JS side: `Date`, `number` (Unix seconds), `bigint` (Unix seconds),
 * `string` (ISO / Go-layout string).
 *
 * When `t` is already a `Date`, it is returned unchanged.
 * When `t` is a number or bigint, it is treated as Unix seconds (matching
 * Go's `time.Unix(n, 0)` — NOT milliseconds).
 * When `t` is a string, the host supplies the parser.
 *
 * [LAW:single-enforcer] One place owns `t → Date` normalisation.
 * All date functions call this; none duplicate the logic.
 */
export function resolveDate(t: unknown, parseString: (text: string) => Date): Date {
  let date: Date;
  if (t instanceof Date) date = t;
  else if (typeof t === "bigint" || typeof t === "number") date = new Date(Number(t) * 1000);
  else if (typeof t === "string") date = parseString(t);
  else throw new Error(`sprig: unsupported date type: ${typeof t}`);

  // [LAW:parse-dont-validate] Every conversion can yield Invalid Date, including
  // a number of Unix seconds outside Date's range.
  if (Number.isFinite(date.getTime())) return date;
  if (typeof t === "string") throw new Error(`sprig: cannot parse date value ${JSON.stringify(t)}`);
  throw new Error("sprig: invalid date");
}
