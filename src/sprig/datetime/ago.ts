import type { Clock } from "./_clock.js";
import { formatDurationSeconds } from "./_duration.js";

/** `ago t` — Go-style duration since an instant, rounded to seconds. */
export function ago(
  date: Date,
  clock: Clock,
  onValidity?: (fromMs: number, untilMs: number) => void,
): string {
  const then = date.getTime();
  const now = clock().getTime();

  // [LAW:one-source-of-truth] Place each timestamp in seconds relative to
  // the lower half-second tie. Subtracting the timestamps in milliseconds
  // first can exceed Number.MAX_SAFE_INTEGER and move the tie by a millisecond.
  const offset = (then % 1000) - 500;
  const bucket = Math.floor((now - offset) / 1000);
  const from = bucket * 1000 + offset;
  onValidity?.(from, from + 1000);
  return formatDurationSeconds(bucket - Math.trunc(then / 1000));
}
