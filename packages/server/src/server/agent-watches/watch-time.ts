import { zonedDateTimeToInstant, getZonedDateTime } from "@getpaseo/protocol/zoned-time";
import { nextCronRun } from "./cron.js";

export const DEFAULT_WATCH_TIME_ZONE = "Asia/Kolkata";
const MAX_HORIZON_MS = 5 * 366 * 24 * 60 * 60_000;

const NAIVE_LOCAL_TIME = /^(\d{4})-(\d{2})-(\d{2})[T ](\d{1,2}):(\d{2})(?::00)?$/;
const EXPLICIT_ZONE = /(Z|[+-]\d{2}:?\d{2})$/i;
const CLOCK_TIME = /^([01]?\d|2[0-3]):([0-5]\d)$/;
const DAY_CODES = ["sun", "mon", "tue", "wed", "thu", "fri", "sat"];

export interface WatchTimeInput {
  at?: string;
  inMinutes?: number;
  repeat?: string;
  timeZone?: string;
}

/** When a time watch wakes its agent: `cron` is null for a one-off. */
export interface WatchTime {
  cron: string | null;
  timeZone: string;
  nextAt: Date;
}

/** "daily 09:00", "weekdays 09:00", "mon,thu 18:00" or a 5-field cron expression, as cron. */
export function repeatToCron(repeat: string): string {
  const text = repeat.trim();
  if (text.split(/\s+/).length === 5 && !text.includes(":")) return text;
  const words = text
    .toLowerCase()
    .split(/[\s,]+/)
    .filter((word) => !["every", "weekly", "on", "at", "and"].includes(word));
  const clock = CLOCK_TIME.exec(words.pop() ?? "");
  const invalid = new Error(
    `repeat "${repeat}" is not understood. Use "daily 09:00", "weekdays 09:00", "mon,thu 18:00" or a 5-field cron expression`,
  );
  if (!clock) throw invalid;
  const time = `${Number(clock[2])} ${Number(clock[1])}`;
  if (words.length === 1 && ["daily", "day"].includes(words[0]!)) return `${time} * * *`;
  if (words.length === 1 && ["weekdays", "weekday"].includes(words[0]!)) return `${time} * * 1-5`;
  const days = words.map((word) =>
    /^(sun|mon|tue|wed|thu|fri|sat)[a-z]*$/.test(word) ? DAY_CODES.indexOf(word.slice(0, 3)) : -1,
  );
  if (days.length === 0 || days.includes(-1)) throw invalid;
  return `${time} * * ${[...new Set(days)].sort((a, b) => a - b).join(",")}`;
}

function resolveAt(at: string, timeZone: string, now: Date): Date {
  const text = at.trim();
  const clock = CLOCK_TIME.exec(text);
  if (clock) {
    // A bare clock time is the next time the clock shows it.
    const today = getZonedDateTime(now, timeZone);
    const time = { ...today, hour: Number(clock[1]), minute: Number(clock[2]) };
    const instant = zonedDateTimeToInstant(time, timeZone);
    return instant > now
      ? instant
      : zonedDateTimeToInstant({ ...time, day: time.day + 1 }, timeZone);
  }
  const naive = NAIVE_LOCAL_TIME.exec(text);
  if (naive) {
    const [year, month, day, hour, minute] = naive.slice(1).map(Number) as [
      number,
      number,
      number,
      number,
      number,
    ];
    return zonedDateTimeToInstant({ year, month, day, hour, minute }, timeZone);
  }
  const instant = Date.parse(text);
  if (!EXPLICIT_ZONE.test(text) || Number.isNaN(instant)) {
    throw new Error(
      `"${at}" is neither a time like 18:00, a local time like 2027-01-20T09:00, nor an ISO instant with offset`,
    );
  }
  return new Date(instant);
}

export function assertTimeZone(timeZone: string): void {
  try {
    Intl.DateTimeFormat("en-US", { timeZone });
  } catch {
    throw new Error(`Unknown time zone "${timeZone}"`);
  }
}

/** The end of a repeating watch: a date means the end of that day. */
export function resolveUntil(until: string, timeZone: string, now: Date): Date {
  const date = /^\d{4}-\d{2}-\d{2}$/.test(until.trim()) ? `${until.trim()}T23:59` : until;
  return resolveAt(date, timeZone, now);
}

/** The time a fleet_watch call names; throws a message for the caller. */
export function resolveWatchTime(input: WatchTimeInput, now: Date): WatchTime {
  const given = [input.at, input.inMinutes, input.repeat].filter((value) => value !== undefined);
  if (given.length !== 1) throw new Error("Give exactly one of at, inMinutes, repeat");
  const timeZone = input.timeZone ?? DEFAULT_WATCH_TIME_ZONE;
  assertTimeZone(timeZone);
  if (input.repeat !== undefined) {
    const cron = repeatToCron(input.repeat);
    const next = nextCronRun(cron, timeZone, now.getTime());
    if (next === null) throw new Error(`repeat "${input.repeat}" never comes`);
    return { cron, timeZone, nextAt: new Date(next) };
  }
  const nextAt =
    input.at !== undefined
      ? resolveAt(input.at, timeZone, now)
      : new Date(now.getTime() + input.inMinutes! * 60_000);
  if (nextAt <= now) throw new Error(`${nextAt.toISOString()} is in the past`);
  if (nextAt.getTime() - now.getTime() > MAX_HORIZON_MS) {
    throw new Error(`${nextAt.toISOString()} is more than five years away`);
  }
  return { cron: null, timeZone, nextAt };
}
