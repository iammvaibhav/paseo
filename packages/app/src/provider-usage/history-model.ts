import type { ProviderUsageHistory } from "@getpaseo/protocol/messages";

export type Limit = ProviderUsageHistory["limits"][number];
export type Point = Limit["points"][number];
export type Report = ProviderUsageHistory["tokens"][number];
export type Range = "reset" | "week" | "month";
export const HOUR = 3_600_000;
export const DAY = 24 * HOUR;

export function duration(label: string): number | null {
  if (/5\s*h/i.test(label)) return 5 * HOUR;
  if (/7\s*d|week/i.test(label)) return 7 * DAY;
  if (/30\s*d/i.test(label)) return 30 * DAY;
  // Monthly billing periods have different lengths. Use observed boundaries.
  return null;
}

export function gap(a: Point, b: Point): boolean {
  const bucket = Math.max(a.step, b.step) * 60_000;
  return b.at - a.at > 1.5 * bucket || Math.floor(b.at / bucket) - Math.floor(a.at / bucket) > 1;
}

export interface Cycle {
  points: Point[];
  replyDriven: boolean;
  // The observed refill can precede a new active window by days of idle zeros.
  transition: number;
  start: number;
  end: number;
  reset: number | null;
  knownStart: boolean;
}

/** Reset estimates slide while a plan sits at zero. A changed estimate alone
 * isn't a new period; a drop is, even before the promised reset. */
export function cyclesOf(limit: Limit): Cycle[] {
  const cycles: Cycle[] = [];
  const span = duration(limit.label);
  // These are the limits OMP can update from ordinary answers. Full-report
  // fields (including Extra Usage) and the other plans are not header series.
  const replyDriven = /^anthropic:(5h|7d|7d:fable)$/.test(limit.id);
  let previous: Point | undefined;
  for (const point of limit.points) {
    const current = cycles.at(-1);
    const passed =
      previous?.reset != null && previous.reset > previous.at && point.at >= previous.reset;
    if (!current || !previous || point.pct < previous.pct || passed) {
      const boundary = passed ? previous?.reset : null;
      const start = boundary ?? point.at;
      cycles.push({
        start,
        replyDriven,
        transition: start,
        end: point.at,
        knownStart: boundary != null || point.pct === 0,
        reset: point.reset,
        points: [point],
      });
    } else {
      current.points.push(point);
      current.end = point.at;
      current.reset = point.reset;
    }
    previous = point;
  }
  if (span) inferWindowStarts(cycles, span);
  return cycles;
}

function inferWindowStarts(cycles: Cycle[], span: number) {
  for (const [i, cycle] of cycles.entries()) {
    if (!cycle.reset) continue;
    const inferred = cycle.reset - span;
    const firstUse = cycle.points.find((p) => p.pct > 0);
    // An idle window's start slides forward. Never move it past actual usage
    // or back across a drop if the provider still advertises the old reset.
    if (inferred <= (firstUse?.at ?? cycle.end) && inferred > (cycles[i - 1]?.end ?? -Infinity)) {
      cycle.start = inferred;
      cycle.knownStart = true;
    }
  }
}

export interface ViewRange {
  replyDriven: boolean;
  start: number;
  end: number;
  first?: Point;
  last?: Point;
  runs: Point[][];
  resets: number[];
  gaps: number;
  pace: { full: number; atReset: number } | null;
  increase: number;
  cycle: Cycle | null;
}

export function historyRange(cycles: Cycle[], range: Range, back: number, asOf: number): ViewRange {
  const single = range === "reset" ? cycles.at(-1 - back) : undefined;
  const { start, end, ended } = bounds(single, range, back, asOf);
  const replyDriven = cycles[0]?.replyDriven === true;
  const window = collectReadings(cycles, start, end, single);
  const first = window.runs[0]?.[0];
  const last = window.runs.at(-1)?.at(-1);
  const stale = last && end - last.at > last.step * 90_000;
  if (!replyDriven) {
    if (first && first.at - start > first.step * 90_000) window.gaps++;
    if (stale) window.gaps++;
  }
  const pace = single && !ended && !window.gaps && !stale ? projection(single, first, last) : null;
  return { start, end, first, last, replyDriven, ...window, pace, cycle: single ?? null };
}

function bounds(single: Cycle | undefined, range: Range, back: number, asOf: number) {
  const start = single?.start ?? asOf - (range === "month" ? 30 : 7) * DAY;
  const ended = back || (single?.reset && single.reset <= asOf);
  const end = single && ended ? single.end : asOf;
  return { start, end, ended };
}

function collectReadings(cycles: Cycle[], start: number, end: number, single?: Cycle | null) {
  const runs: Point[][] = [];
  const resets: number[] = [];
  let gaps = 0;
  let increase = 0;
  for (const [i, cycle] of cycles.entries()) {
    if (single && cycle !== single) continue;
    if (cycle.end < start || cycle.transition > end) continue;
    if (!single && i && cycle.transition >= start) resets.push(cycle.transition);
    let previous: Point | undefined;
    let run: Point[] = [];
    for (const point of cycle.points) {
      if (point.at < start || point.at > end) continue;
      if (previous && !cycle.replyDriven && gap(previous, point)) {
        gaps++;
        run = [];
      }
      if (!run.length) runs.push(run);
      else if (previous) increase += point.pct - previous.pct;
      run.push(point);
      previous = point;
    }
  }
  return { runs, resets, gaps, increase };
}

export interface Inspection {
  reading?: Point;
  held?: Point;
}

/** Snap to an observed dot, not an entire empty bucket. A held value is
 * context for the cursor, never a synthetic reading or a token bucket. */
export function inspectHistory(
  points: Point[],
  view: ViewRange,
  at: number,
  radius: number,
): Inspection {
  let lo = 0,
    hi = points.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (points[mid]!.at < at) lo = mid + 1;
    else hi = mid;
  }
  const left = points[lo - 1];
  const right = points[lo];
  let nearest = right;
  if (left && (!right || at - left.at < right.at - at)) nearest = left;
  if (!nearest) return {};
  const bucket = nearest.step * 60_000;
  const snap = view.replyDriven ? Math.min(radius, bucket / 2) : bucket;
  if (Math.abs(nearest.at - at) <= snap) return { reading: nearest };
  if (!view.replyDriven || !left || (left.reset != null && at >= left.reset)) return {};
  return { held: left };
}

function projection({ start, reset, knownStart }: Cycle, first?: Point, last?: Point) {
  if (
    !knownStart ||
    !reset ||
    reset <= start ||
    !first ||
    !last ||
    last.at <= first.at ||
    last.pct <= 0 ||
    last.pct >= 100
  )
    return null;
  return {
    full: start + ((last.at - start) * 100) / last.pct,
    atReset: (last.pct * (reset - start)) / (last.at - start),
  };
}

export interface TokenTotals extends Pick<Report, "input" | "cached" | "write" | "output" | "usd"> {
  total: number;
  partial: boolean;
}

export function summarize(reports: Report[]): TokenTotals {
  let input = 0,
    cached = 0,
    write = 0,
    output = 0,
    priced = 0,
    value = 0;
  for (const row of reports) {
    input += row.input;
    cached += row.cached;
    write += row.write;
    output += row.output;
    if (row.usd != null) {
      value += row.usd;
      priced++;
    }
  }
  return {
    input,
    cached,
    write,
    output,
    total: input + cached + write + output,
    usd: priced ? value : null,
    partial: priced < reports.length,
  };
}

/** Only compare tokens bracketed by readings. Never divide a month's tokens by
 * the percent left after its last reset, or charge a gap to the next reading. */
export function perPercent(
  view: ViewRange,
  reports: Report[],
  coverage: Pick<ProviderUsageHistory, "combinedAccounts" | "readerTokens">,
) {
  // An old reader has neither flag. Never price a single account against
  // a provider-wide or still-incomplete numerator.
  if (
    coverage.combinedAccounts !== false ||
    coverage.readerTokens !== "included" ||
    view.increase < 1
  )
    return null;
  let run = 0;
  const totals = summarize(
    reports.filter((row) => {
      while (run < view.runs.length && view.runs[run]!.at(-1)!.at < row.at) run++;
      const points = view.runs[run];
      return points && row.at > points[0]!.at;
    }),
  );
  if (!totals.total) return null;
  return {
    tokens: totals.total / view.increase,
    usd: totals.usd && !totals.partial ? totals.usd / view.increase : null,
  };
}

export function groupTokens(rows: Report[], key: "model" | "host") {
  const groups = new Map<string, Report[]>();
  for (const row of rows) {
    const group = groups.get(row[key]);
    if (group) group.push(row);
    else groups.set(row[key], [row]);
  }
  const result = [];
  for (const [name, items] of groups) result.push({ name, ...summarize(items) });
  return result.sort((a, b) => b.total - a.total);
}
