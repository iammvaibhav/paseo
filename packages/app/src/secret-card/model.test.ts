import { describe, expect, it } from "vitest";
import { formatRemaining, resolveSecretCardView } from "./model";

const LIVE = { remainingMs: 60_000, connected: true, supported: true, state: "live" } as const;

describe("resolveSecretCardView", () => {
  it("offers the values only while the host confirms it still holds them", () => {
    expect(resolveSecretCardView(LIVE)).toBe("live");
    expect(resolveSecretCardView({ ...LIVE, state: null })).toBe("checking");
    expect(resolveSecretCardView({ ...LIVE, connected: false })).toBe("offline");
    expect(resolveSecretCardView({ ...LIVE, supported: false })).toBe("gone");
    expect(resolveSecretCardView({ ...LIVE, remainingMs: 0 })).toBe("expired");
  });

  it("keeps the host's reason after the time is up or the host is away", () => {
    expect(resolveSecretCardView({ ...LIVE, state: "dismissed", remainingMs: -1 })).toBe(
      "dismissed",
    );
    expect(resolveSecretCardView({ ...LIVE, state: "gone", connected: false })).toBe("gone");
  });
});

describe("formatRemaining", () => {
  it("counts down in minutes and hours", () => {
    expect([599_001, 9_000, 0, 3_900_000].map(formatRemaining)).toEqual([
      "10:00",
      "0:09",
      "0:00",
      "1:05:00",
    ]);
  });
});
