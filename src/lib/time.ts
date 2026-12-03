/**
 * Wall-clock handling in the user's own time zone. Garmin wants most
 * timestamps twice: once as local wall-clock time and once as UTC.
 */

export interface Moment {
  /** Local wall-clock time, `YYYY-MM-DDTHH:mm:ss.SSS`, no offset. Garmin's "local" timestamp format. */
  local: string;
  /** The same instant in UTC, same format. Garmin's "GMT" timestamp format. */
  gmt: string;
  /** Local calendar date, `YYYY-MM-DD`. */
  date: string;
  epochMs: number;
}

const formatters = new Map<string, Intl.DateTimeFormat>();

export function isValidTimeZone(zone: unknown): zone is string {
  if (typeof zone !== "string" || !zone) return false;
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: zone });
    return true;
  } catch {
    return false;
  }
}

function formatter(zone: string): Intl.DateTimeFormat {
  let fmt = formatters.get(zone);
  if (!fmt) {
    fmt = new Intl.DateTimeFormat("en-US", {
      timeZone: zone,
      hourCycle: "h23",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
    });
    formatters.set(zone, fmt);
  }
  return fmt;
}

/** The wall-clock fields of an instant in a zone, expressed as if they were UTC. */
function wallAsUtcMs(zone: string, epochMs: number): number {
  const parts: Record<string, number> = {};
  for (const part of formatter(zone).formatToParts(new Date(epochMs))) {
    if (part.type !== "literal") parts[part.type] = Number(part.value);
  }
  return Date.UTC(parts.year!, parts.month! - 1, parts.day!, parts.hour!, parts.minute!, parts.second!) + (epochMs % 1000);
}

function fmt(ms: number): string {
  return new Date(ms).toISOString().slice(0, 23);
}

/** Today's date where the user is. */
export function todayIn(zone: string, nowMs = Date.now()): string {
  return fmt(wallAsUtcMs(zone, nowMs)).slice(0, 10);
}

const ISO_RE = /^(\d{4})-(\d{2})-(\d{2})(?:[T ](\d{2}):(\d{2})(?::(\d{2})(?:\.(\d{1,9}))?)?)?(Z|[+-]\d{2}:?\d{2})?$/i;

/**
 * Resolve an optional ISO 8601 timestamp to both of Garmin's formats.
 *
 * - With an offset or `Z`: that offset's wall clock is the local time.
 * - Without one: it is wall-clock time in `zone`.
 * - Omitted: now, in `zone`.
 *
 * Returns null when the text is not a timestamp.
 */
export function resolveMoment(timestamp: string | undefined | null, zone: string, nowMs = Date.now()): Moment | null {
  if (!timestamp) {
    const wall = wallAsUtcMs(zone, nowMs);
    return { local: fmt(wall), gmt: fmt(nowMs), date: fmt(wall).slice(0, 10), epochMs: nowMs };
  }
  const match = ISO_RE.exec(timestamp.trim());
  if (!match) return null;
  const [, y, mo, d, h = "00", mi = "00", s = "00", frac = "", off] = match;
  const millis = Number((frac + "000").slice(0, 3));
  const wall = Date.UTC(Number(y), Number(mo) - 1, Number(d), Number(h), Number(mi), Number(s), millis);
  if (Number.isNaN(wall) || fmt(wall).slice(0, 10) !== `${y}-${mo}-${d}`) return null;

  let epochMs: number;
  if (off) {
    let offsetMinutes = 0;
    if (off.toUpperCase() !== "Z") {
      const sign = off[0] === "-" ? -1 : 1;
      const digits = off.slice(1).replace(":", "");
      offsetMinutes = sign * (Number(digits.slice(0, 2)) * 60 + Number(digits.slice(2, 4)));
    }
    epochMs = wall - offsetMinutes * 60_000;
  } else {
    // Find the instant whose wall clock in `zone` reads `wall`. Two rounds settle DST edges.
    let guess = wall - (wallAsUtcMs(zone, wall) - wall);
    guess = wall - (wallAsUtcMs(zone, guess) - guess);
    epochMs = guess;
  }
  return { local: fmt(wall), gmt: fmt(epochMs), date: fmt(wall).slice(0, 10), epochMs };
}
