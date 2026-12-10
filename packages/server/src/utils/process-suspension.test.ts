import { describe, expect, test } from "vitest";

import {
  isSettlingAfterResume,
  noteTimerFired,
  RESUME_SETTLE_MS,
  resumeSettleRemainingMs,
} from "./process-suspension.js";

describe("process suspension", () => {
  test("a timer that fires on time is not a resume", () => {
    const now = 1_000_000_000_000;
    expect(noteTimerFired(now - 5_000, now)).toBe(false);
    expect(isSettlingAfterResume(now)).toBe(false);
  });

  test("a timer due during a sleep starts a settle window that outlasts the dark wake", () => {
    const dueAt = 2_000_000_000_000;
    // The timer was due 17 minutes ago and fires in the dark wake that ends the sleep.
    const wake = dueAt + 17 * 60_000;
    expect(noteTimerFired(dueAt, wake)).toBe(true);
    expect(isSettlingAfterResume(wake)).toBe(true);
    expect(resumeSettleRemainingMs(wake)).toBe(RESUME_SETTLE_MS);

    expect(isSettlingAfterResume(wake + RESUME_SETTLE_MS - 1)).toBe(true);
    expect(isSettlingAfterResume(wake + RESUME_SETTLE_MS)).toBe(false);
    expect(resumeSettleRemainingMs(wake + RESUME_SETTLE_MS)).toBe(0);
  });
});
