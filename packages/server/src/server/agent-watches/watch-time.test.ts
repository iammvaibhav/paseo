import { describe, expect, test } from "vitest";
import { repeatToCron, resolveMoment, resolveWatchTime } from "./watch-time.js";

// Monday 2026-12-28, 20:00 in Kolkata.
const now = new Date("2026-12-28T14:30:00Z");
const at = (input: Parameters<typeof resolveWatchTime>[0]) =>
  resolveWatchTime(input, now).nextAt.toISOString();

test.each([
  ["daily 09:00", "0 9 * * *"],
  ["every day at 9:05", "5 9 * * *"],
  ["weekdays 09:00", "0 9 * * 1-5"],
  ["mon,thu 18:00", "0 18 * * 1,4"],
  ["weekly on Wednesday at 20:00", "0 20 * * 3"],
  ["*/30 9-17 * * 1-5", "*/30 9-17 * * 1-5"],
  ["every 10 minutes", "*/10 * * * *"],
  ["every minute", "* * * * *"],
  ["Every 2 hours", "0 */2 * * *"],
  ["hourly", "0 * * * *"],
])("repeat %j", (repeat, cron) => {
  expect(repeatToCron(repeat)).toBe(cron);
});

test.each(["daily", "09:00", "sometimes 09:00", "daily 25:00", "mon,foo 09:00"])(
  "refuses repeat %j",
  (repeat) => {
    expect(() => repeatToCron(repeat)).toThrow("is not understood");
  },
);

test.each(["every 45 minutes", "every 90 minutes", "every 5 hours"])(
  "refuses %j, which cron cannot say",
  (repeat) => {
    expect(() => repeatToCron(repeat)).toThrow("evenly");
  },
);

describe("resolveWatchTime", () => {
  test("reads a clock time as its next occurrence, in Kolkata unless told otherwise", () => {
    expect(at({ at: "21:00" })).toBe("2026-12-28T15:30:00.000Z");
    expect(at({ at: "09:00" })).toBe("2026-12-29T03:30:00.000Z");
    expect(at({ at: "09:00", timeZone: "America/New_York" })).toBe("2026-12-29T14:00:00.000Z");
  });

  test("reads local times, instants, minutes and repeats", () => {
    expect(at({ at: "2027-01-20T09:00" })).toBe("2027-01-20T03:30:00.000Z");
    expect(at({ at: "2027-01-20T09:00:00+01:00" })).toBe("2027-01-20T08:00:00.000Z");
    expect(at({ inMinutes: 2 })).toBe("2026-12-28T14:32:00.000Z");
    expect(resolveWatchTime({ repeat: "daily 15:00" }, now)).toEqual({
      cron: "0 15 * * *",
      timeZone: "Asia/Kolkata",
      nextAt: new Date("2026-12-29T09:30:00Z"),
    });
  });

  test("refuses the past, nonsense and more or less than one time", () => {
    expect(() => at({ at: "2026-12-28T19:00" })).toThrow("in the past");
    expect(() => at({ at: "tomorrow" })).toThrow("is neither");
    expect(() => at({ at: "09:00", timeZone: "Mars/Base" })).toThrow("Unknown time zone");
    expect(() => at({})).toThrow("exactly one");
    expect(() => at({ at: "09:00", inMinutes: 5 })).toThrow("exactly one");
  });
});

test("a moment given as a date is the end of that day, and never in the past", () => {
  expect(() => resolveMoment("2026-12-27", "Asia/Kolkata", now)).toThrow("in the past");
  expect(resolveMoment("2027-01-31", "Asia/Kolkata", now).toISOString()).toBe(
    "2027-01-31T18:29:00.000Z",
  );
});
