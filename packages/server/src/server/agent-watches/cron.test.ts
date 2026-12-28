import { describe, expect, test } from "vitest";
import { describeCron, nextCronRun } from "./cron.js";

const IST = "Asia/Kolkata";
// Monday 2026-12-28, 20:00 in Kolkata.
const now = Date.parse("2026-12-28T14:30:00Z");
const next = (cron: string, zone = IST, after = now) => {
  const run = nextCronRun(cron, zone, after);
  return run === null ? null : new Date(run).toISOString();
};

describe("nextCronRun", () => {
  test.each([
    ["0 9 * * *", "2026-12-29T03:30:00.000Z"],
    // The minute that is running now is over.
    ["0 20 * * *", "2026-12-29T14:30:00.000Z"],
    ["1 20 * * *", "2026-12-28T14:31:00.000Z"],
    ["0 20 * * 3", "2026-12-30T14:30:00.000Z"],
    ["0 9 * * MON-FRI", "2026-12-29T03:30:00.000Z"],
    ["0 9 * * 7", "2027-01-03T03:30:00.000Z"],
    ["*/15 * * * *", "2026-12-28T14:45:00.000Z"],
    ["0 */4 * * *", "2026-12-28T18:30:00.000Z"],
    // n8n's form with seconds.
    ["0 0 10 12 1 *", "2027-01-12T04:30:00.000Z"],
    // Either day field is enough when both are set.
    ["0 9 1 * 3", "2026-12-30T03:30:00.000Z"],
    ["0 9 29 2 *", "2028-02-29T03:30:00.000Z"],
  ])("%s", (cron, expected) => {
    expect(next(cron)).toBe(expected);
  });

  test("keeps the wall clock across daylight-saving changes", () => {
    const beforeSpring = Date.parse("2026-03-07T15:00:00Z");
    expect(next("0 9 * * *", "America/New_York", beforeSpring)).toBe("2026-03-08T13:00:00.000Z");
    const beforeAutumn = Date.parse("2026-10-31T16:00:00Z");
    expect(next("0 9 * * *", "America/New_York", beforeAutumn)).toBe("2026-11-01T14:00:00.000Z");
  });

  test("a date that never comes has no next run", () => {
    expect(next("0 9 31 2 *")).toBeNull();
  });

  test.each(["", "9 * *", "61 * * * *", "0 9 * * FOO", "*/0 * * * *"])("refuses %j", (cron) => {
    expect(() => nextCronRun(cron, IST, now)).toThrow("is not a cron expression");
  });
});

test.each([
  ["0 9 * * *", "Every day at 09:00"],
  ["0 20 * * 3", "Every Wednesday at 20:00"],
  ["30 18 * * 1,4", "Every Monday and Thursday at 18:30"],
  ["0 9 * * 1-5", "Weekdays at 09:00"],
  ["*/5 * * * *", "Every 5 minutes"],
  ["47 */4 * * *", "Every 4 hours"],
  ["0 9 1 * *", "Every month on day 1 at 09:00"],
  ["0 10 12 1 *", null],
  ["0 9-17 * * 1-5", "Schedule 0 9-17 * * 1-5"],
])("describeCron %s", (cron, expected) => {
  expect(describeCron(cron)).toBe(expected);
});
