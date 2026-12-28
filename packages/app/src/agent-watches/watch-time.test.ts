import { describe, expect, it } from "vitest";
import { describeWatchTime } from "./watch-time";

const IST = "Asia/Calcutta";

describe("describeWatchTime", () => {
  // 23:50 on Oct 31 in Kolkata.
  const lateOct31 = new Date("2026-10-31T18:20:00Z");

  it("names today and tomorrow by the zone's calendar", () => {
    expect(describeWatchTime(new Date("2026-10-31T18:25:00Z"), lateOct31, IST).day).toBe("today");
    expect(describeWatchTime(new Date("2026-10-31T18:35:00Z"), lateOct31, IST).day).toBe(
      "tomorrow",
    );
    expect(describeWatchTime(new Date("2026-11-02T03:30:00Z"), lateOct31, IST).day).toBe("other");
  });
});
