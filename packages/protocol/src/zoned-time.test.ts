import { describe, expect, it } from "vitest";
import { zonedDateTimeToInstant } from "./zoned-time.js";

const iso = (date: Date) => date.toISOString();

describe("zonedDateTimeToInstant", () => {
  it("lands on the local time across daylight-saving changes", () => {
    const nineAm = (month: number, day: number) =>
      zonedDateTimeToInstant({ year: 2026, month, day, hour: 9, minute: 0 }, "America/New_York");
    expect(iso(nineAm(3, 8))).toBe("2026-03-08T13:00:00.000Z");
    expect(iso(nineAm(11, 1))).toBe("2026-11-01T14:00:00.000Z");
  });

  it("rolls an out-of-range day into the next month", () => {
    expect(
      iso(
        zonedDateTimeToInstant(
          { year: 2026, month: 10, day: 32, hour: 9, minute: 0 },
          "Asia/Calcutta",
        ),
      ),
    ).toBe("2026-11-01T03:30:00.000Z");
  });
});
