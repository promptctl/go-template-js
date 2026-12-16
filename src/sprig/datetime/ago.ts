import type { Clock } from "./_clock.js";
import { formatDurationNs, secondsToNs } from "./_duration.js";

/** `ago t` — Go-style duration since an instant, rounded to seconds. */
export function ago(
  date: Date,
  clock: Clock,
  onValidity?: (fromMs: number, untilMs: number) => void,
): string {
  const then = date.getTime();
  const elapsed = clock().getTime() - then;
  if (!Number.isFinite(elapsed)) throw new Error("sprig: cannot compute ago for an invalid date");

  // [LAW:one-source-of-truth] Math.round includes the lower half-second tie
  // and excludes the upper one, even for dates in the future.
  const seconds = Math.round(elapsed / 1000);
  const center = then + seconds * 1000;
  onValidity?.(center - 500, center + 500);
  return formatDurationNs(secondsToNs(seconds));
}
