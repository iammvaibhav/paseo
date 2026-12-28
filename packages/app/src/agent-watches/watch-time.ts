import { getZonedDateTime } from "@getpaseo/protocol/zoned-time";

/** The time zone the app shows watch times in: the device's own. */
export function deviceTimeZone(): string {
  return Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
}

export interface WatchWhen {
  day: "today" | "tomorrow" | "other";
  /** "Mon, Oct 26"; used when day is "other". */
  date: string;
  /** "9:00 AM". */
  time: string;
}

const dayKey = (parts: { year: number; month: number; day: number }) =>
  Date.UTC(parts.year, parts.month - 1, parts.day);

/** Whether a clock in `timeZone` shows another time than the device's at `at`. */
export function differsFromDevice(timeZone: string, at: Date): boolean {
  const there = getZonedDateTime(at, timeZone);
  const here = getZonedDateTime(at, deviceTimeZone());
  return there.hour !== here.hour || there.minute !== here.minute;
}

/** How a watch's time reads relative to now, in timeZone. */
export function describeWatchTime(at: Date, now: Date, timeZone: string): WatchWhen {
  const days = Math.round(
    (dayKey(getZonedDateTime(at, timeZone)) - dayKey(getZonedDateTime(now, timeZone))) / 86_400_000,
  );
  const relativeDays: Record<number, WatchWhen["day"]> = { 0: "today", 1: "tomorrow" };
  return {
    day: relativeDays[days] ?? "other",
    date: new Intl.DateTimeFormat(undefined, {
      timeZone,
      weekday: "short",
      month: "short",
      day: "numeric",
    }).format(at),
    time: new Intl.DateTimeFormat(undefined, {
      timeZone,
      hour: "numeric",
      minute: "2-digit",
    }).format(at),
  };
}
