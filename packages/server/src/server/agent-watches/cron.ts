/**
 * The first instant after `afterMs` that a 5-field cron expression names in
 * `timeZone`, or null when there is none within eight years. A 6-field
 * expression (n8n's, seconds first) is read without its seconds. A time a
 * daylight-saving change skips fires an hour later.
 *
 * Self-contained on purpose: scripts/n8n/agent-watches.mjs copies this function's
 * source into the n8n workflows, so Paseo and n8n agree on every next time. Refer to
 * nothing outside it.
 */
export function nextCronRun(expression: string, timeZone: string, afterMs: number): number | null {
  const fields = expression.trim().toUpperCase().split(/\s+/);
  if (fields.length === 6) fields.shift();
  if (fields.length !== 5) throw new Error(`"${expression}" is not a cron expression`);
  const names = [
    [],
    [],
    [],
    ["JAN", "FEB", "MAR", "APR", "MAY", "JUN", "JUL", "AUG", "SEP", "OCT", "NOV", "DEC"],
    ["SUN", "MON", "TUE", "WED", "THU", "FRI", "SAT"],
  ];
  const parse = (index: number, low: number, high: number): Set<number> => {
    const read = (text: string): number => {
      const named = names[index]!.indexOf(text as never);
      const value = named >= 0 ? named + (index === 3 ? 1 : 0) : Number(text);
      if (!/^(\d+|[A-Z]{3})$/.test(text) || !(value >= low && value <= high)) {
        throw new Error(`"${expression}" is not a cron expression`);
      }
      return value;
    };
    const values = new Set<number>();
    for (const part of fields[index]!.split(",")) {
      const [range, stepText] = part.split("/") as [string, string | undefined];
      const step = stepText === undefined ? 1 : Number(stepText);
      if (!Number.isInteger(step) || step < 1) {
        throw new Error(`"${expression}" is not a cron expression`);
      }
      let from = low;
      let to = index === 4 ? 6 : high;
      if (range !== "*" && range !== "?") {
        const ends = range.split("-");
        from = read(ends[0]!);
        if (ends.length > 1) to = read(ends[1]!);
        else if (stepText === undefined) to = from;
      }
      for (let value = from; value <= to; value += step) {
        values.add(index === 4 ? value % 7 : value);
      }
    }
    return values;
  };
  const minutes = [...parse(0, 0, 59)].sort((a, b) => a - b);
  const hours = [...parse(1, 0, 23)].sort((a, b) => a - b);
  const monthDays = parse(2, 1, 31);
  const months = parse(3, 1, 12);
  const weekDays = parse(4, 0, 7);
  const anyMonthDay = /^[*?]/.test(fields[2]!);
  const anyWeekDay = /^[*?]/.test(fields[4]!);

  const format = new Intl.DateTimeFormat("en-US", {
    timeZone,
    hourCycle: "h23",
    year: "numeric",
    month: "numeric",
    day: "numeric",
    hour: "numeric",
    minute: "numeric",
  });
  // The wall clock `instant` shows in timeZone, as if it were UTC.
  const wallClock = (instant: number): number => {
    const shown: Record<string, number> = {};
    for (const part of format.formatToParts(new Date(instant))) {
      shown[part.type] = Number(part.value);
    }
    return Date.UTC(shown.year!, shown.month! - 1, shown.day!, shown.hour!, shown.minute!);
  };
  const toInstant = (wall: number): number => {
    const offsetAt = (instant: number) =>
      wallClock(instant) - Math.floor(instant / 60_000) * 60_000;
    return wall - offsetAt(wall - offsetAt(wall));
  };

  const today = new Date(wallClock(afterMs));
  for (let ahead = 0; ahead <= 366 * 8; ahead += 1) {
    const day = new Date(
      Date.UTC(today.getUTCFullYear(), today.getUTCMonth(), today.getUTCDate() + ahead),
    );
    if (!months.has(day.getUTCMonth() + 1)) continue;
    const onMonthDay = monthDays.has(day.getUTCDate());
    const onWeekDay = weekDays.has(day.getUTCDay());
    // Cron's rule: with both day fields set, either one is enough.
    const matches = anyMonthDay || anyWeekDay ? onMonthDay && onWeekDay : onMonthDay || onWeekDay;
    if (!matches) continue;
    for (const hour of hours) {
      for (const minute of minutes) {
        const instant = toInstant(day.getTime() + (hour * 60 + minute) * 60_000);
        if (instant > afterMs) return instant;
      }
    }
  }
  return null;
}

const DAY_NAMES = [
  "Sunday",
  "Monday",
  "Tuesday",
  "Wednesday",
  "Thursday",
  "Friday",
  "Saturday",
  "Sunday",
];
const DAY_CODES = ["SUN", "MON", "TUE", "WED", "THU", "FRI", "SAT"];

function describeDays(field: string): string | null {
  if (field === "*" || field === "?") return "Every day";
  if (field === "1-5" || field === "MON-FRI") return "Weekdays";
  const days = field.split(",").map((part) => {
    const code = DAY_CODES.indexOf(part);
    if (code >= 0) return DAY_NAMES[code];
    return /^[0-7]$/.test(part) ? DAY_NAMES[Number(part)] : undefined;
  });
  if (days.some((day) => day === undefined)) return null;
  if (days.length === 1) return `Every ${days[0]}`;
  return `Every ${days.slice(0, -1).join(", ")} and ${days.at(-1)}`;
}

/**
 * How often a cron expression runs, in plain words; null when it names one
 * date (n8n has no one-off schedule, so a one-off is a date that is archived
 * after it fired).
 */
export function describeCron(expression: string): string | null {
  const fields = expression.trim().toUpperCase().split(/\s+/);
  if (fields.length === 6) fields.shift();
  const [minute, hour, monthDay, month, weekDay] = fields as [
    string,
    string,
    string,
    string,
    string,
  ];
  const fallback = `Schedule ${fields.join(" ")}`;
  const everyDate = /^[*?]$/.test(monthDay) && month === "*";
  const steps = (field: string) =>
    field === "*" ? 1 : Number(/^(?:\*|0)\/(\d+)$/.exec(field)?.[1]);
  if (everyDate && /^[*?]$/.test(weekDay)) {
    if (hour === "*" && steps(minute)) {
      return steps(minute) === 1 ? "Every minute" : `Every ${steps(minute)} minutes`;
    }
    if (/^\d+$/.test(minute) && steps(hour)) {
      return steps(hour) === 1 ? "Every hour" : `Every ${steps(hour)} hours`;
    }
  }
  if (!/^\d+$/.test(minute) || !/^\d+(,\d+)*$/.test(hour)) return fallback;
  const times = hour
    .split(",")
    .map((value) => `${value.padStart(2, "0")}:${minute.padStart(2, "0")}`)
    .join(" and ");
  if (everyDate) {
    const days = describeDays(weekDay);
    return days ? `${days} at ${times}` : fallback;
  }
  if (/^\d+$/.test(monthDay) && /^[*?]$/.test(weekDay)) {
    if (month === "*") return `Every month on day ${monthDay} at ${times}`;
    if (/^(\d+|[A-Z]{3})$/.test(month)) return null;
  }
  return fallback;
}
