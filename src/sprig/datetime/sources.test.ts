import { describe, expect, it } from "vitest";
import {
  createEngine,
  formatGoLayout,
  type SprigDateSources,
  type SprigZoneParts,
  sprigDatetimeIn,
} from "../../index.js";

const fields: SprigZoneParts = {
  year: 2000,
  month: 1,
  day: 2,
  weekday: 0,
  hour: 0,
  hour12: 12,
  minute: 0,
  second: 0,
  ms: 0,
  tzAbbr: "HOME",
  offsetSeconds: 0,
};

const midnight = Date.UTC(2000, 0, 2);
const sources: SprigDateSources = {
  clock: () => new Date(midnight + 1250),
  timeZone: () => "HOME",
  parts: (date, zone) => ({
    ...fields,
    tzAbbr: zone,
    day: zone === "HOME" ? 2 : 1,
    second: date.getUTCSeconds(),
  }),
  parseString: (text) => new Date(text === "opening" ? midnight : NaN),
};

function engine(host: SprigDateSources) {
  return createEngine<string>({ fromString: (s) => s, funcs: sprigDatetimeIn(host) });
}

describe("host-supplied date sources", () => {
  it("uses the supplied calendar for local and named zones, reading the zone on each call", () => {
    let zone = "HOME";
    const t = engine({ ...sources, timeZone: () => zone }).parse(
      '{{ date "MST 05" now }} {{ dateInZone "MST 05" "opening" "AWAY" }} {{ htmlDate "opening" }} {{ htmlDateInZone "opening" "AWAY" }}',
    );
    expect(t.evaluate(null).join("")).toBe("HOME 01 AWAY 00 2000-01-02 2000-01-01");
    zone = "AWAY";
    expect(t.evaluate(null).join("")).toBe("AWAY 01 AWAY 00 2000-01-01 2000-01-01");
  });

  it("resolves implicit strings once and leaves dates, seconds and explicit layouts alone", () => {
    const t = engine(sources).parse(
      '{{ unixEpoch "opening" }} {{ dateModify "2s" "opening" | unixEpoch }} {{ unixEpoch now }} {{ unixEpoch 7 }} {{ unixEpoch . }} {{ toDate "2006-01-02" "1970-01-01" | unixEpoch }}',
    );
    expect(t.evaluate(3).join("")).toBe("946771200 946771202 946771201 7 3 0");
    expect(() => engine(sources).parse('{{ unixEpoch "1970-01-01" }}').evaluate(null)).toThrow(
      /cannot parse date/,
    );
  });

  it.each([
    [-501, "-1s", -1500],
    [-500, "0s", -500],
    [499, "0s", -500],
    [500, "1s", 500],
    [1499, "1s", 500],
    [1500, "2s", 1500],
  ] as const)("reports the rounded ago interval at %i ms", (elapsed, text, start) => {
    const intervals: number[][] = [];
    const t = engine({
      ...sources,
      clock: () => new Date(midnight + elapsed),
      onAgoValidity: (from, until) => intervals.push([from, until]),
    }).parse('{{ ago "opening" }}');
    expect(t.evaluate(null).join("")).toBe(text);
    expect(intervals).toEqual([[midnight + start, midnight + start + 1000]]);
  });

  it("rejects invalid instants before reporting a validity interval", () => {
    const intervals: number[][] = [];
    const t = engine({ ...sources, onAgoValidity: (...bounds) => intervals.push(bounds) }).parse(
      "{{ ago . }}",
    );
    expect(() => t.evaluate(new Date(NaN))).toThrow(/invalid date/);
    expect(intervals).toEqual([]);
  });

  it("reports only consumed layout tokens, including a fraction trimmed to empty", () => {
    const tokens: string[] = [];
    expect(
      formatGoLayout("January 02 / 02.999 Z07:00", fields, (token) => tokens.push(token)),
    ).toBe("January 02 / 02 Z");
    expect(tokens).toEqual(["January", "02", "02", ".999", "Z07:00"]);
  });
});
