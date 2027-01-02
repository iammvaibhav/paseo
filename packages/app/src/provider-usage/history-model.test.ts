import { expect, it } from "vitest";
import {
  cyclesOf,
  DAY,
  groupTokens,
  historyRange,
  inspectHistory,
  HOUR,
  perPercent,
  summarize,
  type Point,
  type Report,
} from "./history-model";

function point(hours: number, pct: number, end = 168, step = 60): Point {
  return { at: hours * HOUR, pct, reset: end * HOUR, step };
}
function report(hours: number, host: string, usd: number | null): Report {
  return {
    at: hours * HOUR,
    model: "opus",
    host,
    input: 10,
    write: 20,
    cached: 100,
    output: 5,
    usd,
  };
}

it("splits early drops, not a sliding idle reset, and steps through the observed windows", () => {
  const cycles = cyclesOf({
    id: "w",
    label: "7 days",
    points: [point(0, 0), point(1, 0, 169), point(2, 30, 169), point(3, 0, 171), point(4, 20, 171)],
  });
  expect(cycles).toHaveLength(2);
  const current = historyRange(cycles, "reset", 0, 4 * HOUR);
  expect(current.start).toBe(3 * HOUR);
  expect(current.pace?.full).toBe(8 * HOUR);
  expect(historyRange(cycles, "reset", 1, 4 * HOUR).last?.pct).toBe(30);
  expect(historyRange(cycles, "week", 0, 4 * HOUR).resets).toEqual([3 * HOUR]);
});

it("marks a drop when observed, not at the end of an idle stretch", () => {
  const cycles = cyclesOf({
    id: "w",
    label: "7 days",
    points: [point(0, 70), point(1, 0, 169), point(2, 0, 170), point(3, 6, 171)],
  });
  expect(historyRange(cycles, "week", 0, 3 * HOUR).resets).toEqual([HOUR]);
  expect(historyRange(cycles, "reset", 0, 3 * HOUR).start).toBe(3 * HOUR);
});

it.each(["anthropic:5h", "anthropic:7d", "anthropic:7d:fable"])(
  "holds %s between real replies, never through a reset",
  (id) => {
    const points = [
      point(0, 1, 5, 5),
      point(0.25, 2, 5, 5),
      point(0.5, 4, 5, 5),
      point(5.25, 6, 10, 5),
      point(5.5, 1, 10, 5),
    ];
    const cycles = cyclesOf({ id, label: "Claude 5 Hour", points });
    const view = historyRange(cycles, "week", 0, 6 * HOUR);
    expect(view.runs.map((run) => run.map((p) => p.pct))).toEqual([[1, 2, 4], [6], [1]]);
    expect(view.gaps).toBe(0);
    expect(view.resets).toEqual([5 * HOUR, 5.5 * HOUR]);
    expect(inspectHistory(points, view, 0.4 * HOUR, 60_000)).toEqual({ held: points[1] });
    expect(inspectHistory(points, view, 0.5 * HOUR, 60_000)).toEqual({ reading: points[2] });
    expect(inspectHistory(points, view, 5.1 * HOUR, 60_000)).toEqual({});
    const quiet = historyRange(cycles, "reset", 2, 6 * HOUR);
    expect(quiet.gaps).toBe(0);
    expect(quiet.increase).toBe(3);
  },
);

it("breaks gaps and scheduled resets, excludes missing periods from value per point", () => {
  const cycles = cyclesOf({
    id: "openai-codex:primary",
    label: "5 hours",
    points: [point(0, 0, 5), point(1, 10, 5), point(4, 30, 5), point(5, 40, 10), point(6, 50, 10)],
  });
  const view = historyRange(cycles, "month", 0, 6 * HOUR);
  expect(view.runs.map((run) => run.map((p) => p.pct))).toEqual([[0, 10], [30], [40, 50]]);
  expect(view.resets).toEqual([5 * HOUR]);
  expect(
    perPercent(view, [report(1, "dev", 4), report(3, "dev", 999), report(6, "work", 6)], {
      combinedAccounts: false,
      readerTokens: "included",
    }),
  ).toEqual({ tokens: 13.5, usd: 0.5 });
  const reports = [report(1, "dev", 4)];
  expect(
    perPercent(view, reports, { combinedAccounts: true, readerTokens: "included" }),
  ).toBeNull();
  expect(
    perPercent(view, reports, { combinedAccounts: false, readerTokens: "indexing" }),
  ).toBeNull();
  expect(perPercent(view, reports, {})).toBeNull();
  expect(historyRange(cycles, "reset", 1, 6 * HOUR).pace).toBeNull();
});

it("does not forecast on sparse, empty, or expired observations", () => {
  const range = (points: Point[], at: number) =>
    historyRange(cyclesOf({ id: "s", label: "5h", points }), "reset", 0, at);
  expect(range([], 0).last).toBeUndefined();
  expect(range([point(1, 15, 5)], HOUR).pace).toBeNull();
  const sparse = range([point(0, 0, 5, 5), point(0.5, 10, 5, 5)], HOUR / 2);
  expect(sparse.runs).toHaveLength(2);
  expect(sparse.pace).toBeNull();
  expect(range([point(0, 10, 5), point(1, 20, 5)], DAY).pace).toBeNull();
});

it("reports partial pricing and separate host totals without inventing a zero-dollar price", () => {
  const rows = [report(1, "dev", null), report(2, "work", 12)];
  expect(summarize(rows)).toMatchObject({ total: 270, usd: 12, partial: true });
  expect(groupTokens(rows, "host").map((group) => group.usd)).toEqual([null, 12]);
  expect(groupTokens(rows, "model")).toMatchObject([
    { name: "opus", total: 270, cached: 200, write: 40 },
  ]);
});
