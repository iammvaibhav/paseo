export interface ZonedDateTime {
  year: number;
  /** 1-12. */
  month: number;
  day: number;
  hour: number;
  minute: number;
}

/** The wall-clock date and time `instant` shows in `timeZone`, plus its weekday (0 = Sunday). */
export function getZonedDateTime(
  instant: Date,
  timeZone: string,
): ZonedDateTime & { weekday: number } {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone,
    hourCycle: "h23",
    year: "numeric",
    month: "numeric",
    day: "numeric",
    hour: "numeric",
    minute: "numeric",
    weekday: "short",
  }).formatToParts(instant);
  const read = (type: Intl.DateTimeFormatPartTypes) =>
    Number(parts.find((part) => part.type === type)?.value);
  const weekday = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"].indexOf(
    parts.find((part) => part.type === "weekday")?.value ?? "",
  );
  return {
    year: read("year"),
    month: read("month"),
    day: read("day"),
    hour: read("hour"),
    minute: read("minute"),
    weekday,
  };
}

/**
 * The instant a wall-clock time in `timeZone` names. Out-of-range fields roll
 * over (day 32 → next month). In a DST gap the time shifts forward; in an
 * overlap the earlier instant wins.
 */
export function zonedDateTimeToInstant(local: ZonedDateTime, timeZone: string): Date {
  const wallAsUtc = Date.UTC(local.year, local.month - 1, local.day, local.hour, local.minute);
  const offsetAt = (instant: number) => {
    const shown = getZonedDateTime(new Date(instant), timeZone);
    return (
      Date.UTC(shown.year, shown.month - 1, shown.day, shown.hour, shown.minute) -
      Math.floor(instant / 60_000) * 60_000
    );
  };
  // Two passes settle the offset on either side of a DST change.
  let instant = wallAsUtc - offsetAt(wallAsUtc);
  instant = wallAsUtc - offsetAt(instant);
  return new Date(instant);
}
