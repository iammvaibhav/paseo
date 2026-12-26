import { describe, expect, it } from "vitest";
import type { AgentUsage } from "@getpaseo/protocol/agent-types";
import { compactTokens, formatTurnDetails, resolveTurnDuration } from "./turn-metrics";

describe("compactTokens", () => {
  it("formats token counts compactly", () => {
    expect(compactTokens(0)).toBe("0");
    expect(compactTokens(512)).toBe("512");
    expect(compactTokens(1400)).toBe("1.4k");
    expect(compactTokens(12600)).toBe("12.6k");
    expect(compactTokens(1000000)).toBe("1m");
  });

  it("handles negative and non-finite values safely", () => {
    expect(compactTokens(-10)).toBe("0");
    expect(compactTokens(NaN)).toBe("0");
    expect(compactTokens(Infinity)).toBe("0");
  });
});

describe("resolveTurnDuration", () => {
  it("prefers the measured duration and knows when there is none", () => {
    expect(resolveTurnDuration({ durationMs: 4000 }, 1250)).toBe(4000);
    expect(resolveTurnDuration({ durationMs: 0 }, 1250)).toBe(1250);
    expect(resolveTurnDuration(undefined, 0)).toBeNull();
    expect(resolveTurnDuration(undefined, null)).toBeNull();
  });
});

describe("formatTurnDetails", () => {
  it("returns null when nothing is known besides the duration", () => {
    expect(formatTurnDetails(undefined)).toBeNull();
    expect(formatTurnDetails({ durationMs: 1000 })).toBeNull();
  });

  it("renders all known fields", () => {
    const metrics: AgentUsage = {
      durationMs: 10000,
      model: "claude-3-7-sonnet",
      outputTokens: 512,
      inputTokens: 1400,
      cachedInputTokens: 12600,
      cacheWriteTokens: 0,
    };
    expect(formatTurnDetails(metrics)).toBe(
      "claude-3-7-sonnet · 51 tok/s · cache 90% · in 1.4k · out 512 · cached 12.6k",
    );
  });

  it("omits unknown fields, and tok/s without a duration", () => {
    expect(formatTurnDetails({ durationMs: 4000, outputTokens: 100 })).toBe("25 tok/s · out 100");
    expect(formatTurnDetails({ durationMs: 0, outputTokens: 500 })).toBe("out 500");
  });

  it("shows a cache hit of 0%", () => {
    expect(formatTurnDetails({ inputTokens: 1000, cachedInputTokens: 0 })).toContain("cache 0%");
  });
});
