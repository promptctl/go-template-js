import type { Clock } from "./_clock.js";
import { formatGoLayout } from "./_format.js";
import { resolveDate } from "./_resolve.js";
import { getZoneParts, localTz, type ZoneParts } from "./_zone.js";
import { ago } from "./ago.js";
import { dateModify } from "./dateModify.js";

/** All external inputs to Sprig date functions. Read at call time. */
export interface SprigDateSources {
  readonly clock: Clock;
  readonly timeZone: () => string;
  /** Project an instant into the requested zone, including unknown-zone policy. */
  readonly parts: (date: Date, zone: string) => ZoneParts;
  /** Parse an implicit string date. Explicit toDate layouts use the Go parser. */
  readonly parseString: (text: string) => Date;
  /** Half-open epoch millisecond interval for each rounded ago result. */
  readonly onAgoValidity?: (fromMs: number, untilMs: number) => void;
}

// [LAW:effects-at-boundaries] The ordinary host supplies every ambient read here.
// Bundling only sprigDatetimeIn can drop Intl and native string parsing together.
export const systemDates: SprigDateSources = {
  clock: () => new Date(),
  timeZone: localTz,
  parts: getZoneParts,
  parseString: (text) => new Date(text),
};

const HTML_DATE = "2006-01-02";

// [LAW:single-enforcer] Every implicit date goes through the same resolver.
// The four formatting functions differ only in who supplies layout and zone.
export function dateFunctions(sources: SprigDateSources) {
  const resolve = (t: unknown) => resolveDate(t, sources.parseString);
  const dateInZone = (layout: string, t: unknown, zone: string) =>
    formatGoLayout(layout, sources.parts(resolve(t), zone));
  return {
    dateInZone,
    date: (layout: string, t: unknown) => dateInZone(layout, t, sources.timeZone()),
    htmlDate: (t: unknown) => dateInZone(HTML_DATE, t, sources.timeZone()),
    htmlDateInZone: (t: unknown, zone: string) => dateInZone(HTML_DATE, t, zone),
    dateModify: (duration: string, t: unknown) => dateModify(duration, resolve(t)),
    unixEpoch: (t: unknown) => String(Math.floor(resolve(t).getTime() / 1000)),
    ago: (t: unknown) => ago(resolve(t), sources.clock, sources.onAgoValidity),
  };
}
