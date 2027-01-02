import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { type CallTraceDevice, type CallTraceEvent, createCallTrace } from "./call-trace";

const BYTES_PER_MS = 48;

function startTrace() {
  const sent: Array<CallTraceEvent & { at: number }> = [];
  const began = Date.now();
  const device: { now: CallTraceDevice } = { now: { microphone: "Built-in", output: "running" } };
  const trace = createCallTrace({
    send: (events) => sent.push(...events.map((e) => ({ ...e, at: Date.now() - e.ago - began }))),
    readDevice: () => device.now,
    measureRoundTrip: async () => 42,
  });
  const of = (kind: string) => sent.filter((event) => event.kind === kind);
  return { trace, sent, device, of };
}

describe("call trace", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it("tells when the queue ran dry in the middle of a turn, and how much was heard at a cut", async () => {
    const { trace, of } = startTrace();
    trace.played("g1", 500 * BYTES_PER_MS, 500);
    await vi.advanceTimersByTimeAsync(800);
    trace.played("g1", 1_000 * BYTES_PER_MS, 1_000);
    await vi.advanceTimersByTimeAsync(400);
    trace.cut("interrupted");
    trace.played("g2", 200 * BYTES_PER_MS, 200);
    await vi.advanceTimersByTimeAsync(300);
    trace.cut("interrupted");
    trace.close();
    expect(of("play").map(({ at, group }) => [at, group])).toEqual([
      [0, "g1"],
      [1_200, "g2"],
    ]);
    expect(of("underrun")).toMatchObject([{ at: 500, gapMs: 300, atPlayedMs: 500, group: "g1" }]);
    expect(of("cut")).toMatchObject([{ at: 1_200, playedMs: 900, leftMs: 600, group: "g1" }]);
    // The second turn was over when it was stopped.
    expect(of("played")).toMatchObject([{ at: 1_400, playedMs: 200, group: "g2" }]);
  });

  it("notes a device that stands still, another microphone, the level and the round trip", async () => {
    const { trace, device, of } = startTrace();
    device.now = { ...device.now, outputClockMs: 0 };
    trace.played("g1", 5_000 * BYTES_PER_MS, 5_000);
    await vi.advanceTimersByTimeAsync(500);
    device.now = { ...device.now, outputClockMs: 500 };
    await vi.advanceTimersByTimeAsync(500);
    // The sound did not move since.
    await vi.advanceTimersByTimeAsync(500);
    trace.level(0.2, false);
    trace.level(0.4, true);
    device.now = { microphone: "Headset", output: "running" };
    await vi.advanceTimersByTimeAsync(5_000);
    trace.close();
    expect(of("stalled")[0]).toMatchObject({ ms: 500 });
    expect(of("device").map(({ microphone }) => microphone)).toEqual(["Built-in", "Headset"]);
    expect(of("microphone")[0]).toMatchObject({ level: 0.3, peak: 0.4, mutedPercent: 50 });
    expect(of("round_trip")[0]).toMatchObject({ ms: 42 });
  });
});
