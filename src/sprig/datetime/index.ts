/**
 * Sprig date/time functions — `now`, `date`, `dateInZone`, `dateModify`,
 * `htmlDate`, `htmlDateInZone`, `duration`, `durationRound`, `toDate`,
 * `ago`, `unixEpoch`.
 *
 * All "current time" reads go through the `clock` seam so tests can
 * freeze time deterministically. [LAW:single-enforcer]
 *
 * Go format-string support: the full reference-time token set including
 * fractional seconds, all timezone forms, and both 12h and 24h clocks.
 */

import type { FuncMap } from "../../evaluator/evaluator.js";
import { dateFunctions, type SprigDateSources, systemDates } from "./_calendar.js";
import type { Clock } from "./_clock.js";
import { duration } from "./duration.js";
import { durationRound } from "./durationRound.js";
import { now } from "./now.js";
import { toDate } from "./toDate.js";

/**
 * Build the sprig date/time FuncMap.
 *
 * @param clock - Source of "current time". Defaults to `() => new Date()`.
 *   Pass a frozen clock for deterministic test output (mirrors
 *   `EngineConfig.clock`).
 */
export function sprigDatetime(clock: Clock = systemDates.clock): FuncMap {
  return sprigDatetimeIn({ ...systemDates, clock });
}

/** Build the same FuncMap with host-supplied time, calendar and parsing. */
export function sprigDatetimeIn(sources: SprigDateSources): FuncMap {
  const dates = dateFunctions(sources);
  return {
    now: {
      fn: () => now(sources.clock),
      argTypes: [],
      arity: { kind: "exact" },
    },
    date: {
      fn: dates.date,
      argTypes: ["string", "value"],
      arity: { kind: "exact" },
    },
    dateInZone: {
      fn: dates.dateInZone,
      argTypes: ["string", "value", "string"],
      arity: { kind: "exact" },
    },
    dateModify: {
      fn: dates.dateModify,
      argTypes: ["string", "value"],
      arity: { kind: "exact" },
    },
    htmlDate: {
      fn: dates.htmlDate,
      argTypes: ["value"],
      arity: { kind: "exact" },
    },
    htmlDateInZone: {
      fn: dates.htmlDateInZone,
      argTypes: ["value", "string"],
      arity: { kind: "exact" },
    },
    duration: {
      fn: duration,
      argTypes: ["value"],
      arity: { kind: "exact" },
    },
    durationRound: {
      fn: durationRound,
      argTypes: ["value"],
      arity: { kind: "exact" },
    },
    toDate: {
      fn: toDate,
      argTypes: ["string", "string"],
      arity: { kind: "exact" },
    },
    ago: {
      fn: dates.ago,
      argTypes: ["value"],
      arity: { kind: "exact" },
    },
    unixEpoch: {
      fn: dates.unixEpoch,
      argTypes: ["value"],
      arity: { kind: "exact" },
    },
  };
}
