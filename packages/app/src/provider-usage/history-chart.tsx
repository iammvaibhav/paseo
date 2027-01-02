import { useCallback, useMemo, useState } from "react";
import {
  Text,
  View,
  type LayoutChangeEvent,
  type GestureResponderEvent,
  type PointerEvent,
} from "react-native";
import Svg, { Circle, Defs, LinearGradient, Path, Stop } from "react-native-svg";
import { StyleSheet, withUnistyles } from "react-native-unistyles";
import { isNative } from "@/constants/platform";
import type { Theme } from "@/styles/theme";
import {
  DAY,
  HOUR,
  inspectHistory,
  summarize,
  type Inspection,
  type Point,
  type Report,
  type ViewRange,
} from "./history-model";

const date = new Intl.DateTimeFormat("en-GB", { day: "numeric", month: "short" });
const clock = new Intl.DateTimeFormat("en-GB", { hour: "2-digit", minute: "2-digit" });
const counts = new Intl.NumberFormat("en", { notation: "compact", maximumFractionDigits: 1 });
export const count = (n: number) => counts.format(n);
export const percent = (pct: number) => `${Number(pct.toFixed(1))}%`;
export const stamp = (at: number) => `${date.format(at)}, ${clock.format(at)}`;
const HEIGHT = 164;
const INSET = 8;
const steps = [0, 0.25, 0.5, 0.75, 1];

function Plot({
  view,
  width,
  selected,
  ceiling,
  ink,
  muted,
  seam,
  marker,
}: {
  view: ViewRange;
  width: number;
  selected?: Point;
  ceiling: number;
  ink?: string;
  muted?: string;
  seam?: string;
  marker?: string;
}) {
  const { start, end, last, runs, resets, cycle, replyDriven } = view;
  const y = useCallback(
    (pct: number) => HEIGHT - INSET - (Math.min(ceiling, pct) * (HEIGHT - 2 * INSET)) / ceiling,
    [ceiling],
  );
  const x = useCallback(
    (at: number) => INSET + ((at - start) * (width - 2 * INSET)) / Math.max(1, end - start),
    [start, width, end],
  );
  // One path per paint, not one view per reading. Hover moves only the cursor.
  const paths = useMemo(() => {
    let line = "",
      area = "",
      dots = "";
    for (const run of runs) {
      const first = run[0]!;
      if (run.length === 1) {
        dots += `M${x(first.at)} ${y(first.pct)}h0.01`;
        continue;
      }
      let trace = "";
      const showDots = replyDriven && run.length * 6 < width;
      for (const point of run) {
        const px = x(point.at).toFixed(1);
        const py = y(point.pct).toFixed(1);
        if (!trace) trace = `M${px} ${py}`;
        else trace += replyDriven ? `H${px}V${py}` : `L${px} ${py}`;
        if (showDots) dots += `M${px} ${py}h0.01`;
      }
      line += trace;
      area += `${trace}V${y(0)}H${x(first.at)}Z`;
    }
    return { line, area, dots, markers: resets.map((at) => `M${x(at)} ${y(0)}v-14`).join("") };
  }, [runs, resets, x, y, replyDriven, width]);
  const focus = selected ?? last;
  return (
    <Svg height={HEIGHT} width={width}>
      <Defs>
        <LinearGradient id="planArea" x1="0" y1="0" x2="0" y2="1">
          <Stop offset="0" stopColor={ink} stopOpacity={0.24} />
          <Stop offset="1" stopColor={ink} stopOpacity={0.025} />
        </LinearGradient>
      </Defs>
      <Path
        d={steps.map((v) => `M${INSET} ${y(v * ceiling)}H${width - INSET}`).join("")}
        stroke={seam}
      />
      {cycle?.knownStart && cycle.reset && cycle.reset > start ? (
        <Path
          d={`M${INSET} ${y(0)}L${x(end)} ${y((100 * (end - start)) / (cycle.reset - start))}`}
          stroke={muted}
          strokeDasharray="4 5"
          strokeWidth={1.25}
        />
      ) : null}
      {paths.area ? <Path d={paths.area} fill="url(#planArea)" /> : null}
      {paths.line ? (
        <Path
          d={paths.line}
          stroke={ink}
          fill="none"
          strokeWidth={2.25}
          strokeLinejoin="round"
          strokeLinecap="round"
        />
      ) : null}
      {paths.dots ? (
        <Path d={paths.dots} stroke={ink} strokeWidth={5} strokeLinecap="round" />
      ) : null}
      {paths.markers ? <Path d={paths.markers} stroke={marker} strokeWidth={2} /> : null}
      {selected ? <Path d={`M${x(selected.at)} ${INSET}V${y(0)}`} stroke={muted} /> : null}
      {focus ? (
        <>
          <Circle cx={x(focus.at)} cy={y(focus.pct)} r={8} fill={ink} opacity={0.18} />
          <Circle cx={x(focus.at)} cy={y(focus.pct)} r={4} fill={ink} />
        </>
      ) : null}
    </Svg>
  );
}
const ThemedPlot = withUnistyles(Plot, (theme: Theme) => ({
  ink: theme.colors.accentBright,
  muted: theme.colors.foregroundMuted,
  seam: theme.colors.border,
  marker: theme.colors.statusWarning,
}));

function chartCeiling({ cycle, last, start, end }: ViewRange) {
  // Zoom an early window without clipping the pace line. Comparisons always use 0–100.
  if (!cycle || !last) return 100;
  const even =
    cycle.knownStart && cycle.reset && cycle.reset > start
      ? ((end - start) * 100) / (cycle.reset - start)
      : 0;
  return Math.min(100, Math.max(20, 20 * Math.ceil(Math.max(last.pct, even) / 20)));
}

export function HistoryChart({ view, reports }: { view: ViewRange; reports: Report[] }) {
  const [width, setWidth] = useState(0);
  const [hover, setHover] = useState<Inspection>();
  const { start, end, last, runs, cycle } = view;
  const points = useMemo(() => runs.flat(), [runs]);
  const inspect = useCallback(
    (px: number) => {
      const at =
        start + Math.min(1, Math.max(0, (px - INSET) / (width - 2 * INSET))) * (end - start);
      const next = inspectHistory(points, view, at, ((end - start) * 6) / (width - 2 * INSET));
      setHover((current) =>
        current && current.reading === next.reading && current.held === next.held ? current : next,
      );
    },
    [points, view, width, start, end],
  );
  const measure = useCallback((e: LayoutChangeEvent) => setWidth(e.nativeEvent.layout.width), []);
  const move = useCallback(
    (e: PointerEvent) => {
      inspect(e.nativeEvent.offsetX);
    },
    [inspect],
  );
  const leave = useCallback((e: PointerEvent) => {
    if (e.nativeEvent.pointerType === "mouse") setHover(undefined);
  }, []);
  // A DOM TouchEvent has no locationX. Its pointer event has already positioned
  // the cursor. Native builds without pointer events use the touch coordinates.
  const touch = useCallback(
    (e: GestureResponderEvent) => {
      if (isNative) inspect(e.nativeEvent.locationX);
    },
    [inspect],
  );
  const point = hover === undefined ? last : hover.reading;
  const held = hover?.held;
  const total = useMemo(() => {
    if (!point) return null;
    // OMP merges client reports into fixed five-minute buckets. A short
    // sample gets its own bucket, not the entire hour's total.
    const bucket = point.step * 60_000;
    const begin = Math.floor(point.at / bucket) * bucket;
    return summarize(reports.filter((row) => row.at >= begin && row.at < begin + bucket));
  }, [point, reports]);
  const label = end - start < 2 * DAY ? clock : date;
  const ceiling = chartCeiling(view);
  return (
    <View style={styles.block}>
      <View style={styles.legend}>
        <Text style={styles.active}>● Used</Text>
        {cycle?.knownStart && cycle.reset ? <Text style={styles.note}>┄ Even pace</Text> : null}
        {view.resets.length ? (
          <Text style={styles.marker}>
            │ {view.resets.length} {view.resets.length === 1 ? "reset" : "resets"}
          </Text>
        ) : null}
        {view.gaps ? (
          <Text style={styles.note}>
            {view.gaps} {view.gaps === 1 ? "gap" : "gaps"}
          </Text>
        ) : null}
      </View>
      <View style={styles.row}>
        <View style={styles.axis}>
          {steps.map((v) => (
            <Text key={v} style={styles.note}>
              {(1 - v) * ceiling}%
            </Text>
          ))}
        </View>
        <View
          style={styles.graph}
          onLayout={measure}
          testID="usage-history-plot"
          accessibilityLabel="Plan use over time"
          accessibilityRole="image"
          onPointerDown={move}
          onPointerMove={move}
          onPointerLeave={leave}
          onTouchStart={touch}
          onTouchMove={touch}
        >
          <View pointerEvents="none">
            {width > INSET * 2 ? (
              <ThemedPlot
                view={view}
                width={width}
                selected={hover?.reading ?? held}
                ceiling={ceiling}
              />
            ) : null}
          </View>
          <View style={styles.ticks} pointerEvents="none">
            {[0, 0.5, 1].map((f) => (
              <Text key={f} style={styles.note}>
                {label.format(start + f * (end - start))}
              </Text>
            ))}
          </View>
        </View>
      </View>
      <View style={styles.readout} testID="usage-history-inspect">
        {point ? (
          <>
            <Text style={styles.note}>
              {stamp(point.at)} · <Text style={styles.active}>{percent(point.pct)}</Text>
            </Text>
            <Text style={styles.note}>
              {total?.total
                ? `${count(total.total)} tokens / ${point.step * 60_000 === HOUR ? "hour" : `${point.step} min`}`
                : "No token report"}
            </Text>
          </>
        ) : (
          <Text style={styles.note}>
            {held
              ? `No reading · Last ${percent(held.pct)} at ${label === clock ? clock.format(held.at) : stamp(held.at)}`
              : "No reading here"}
          </Text>
        )}
      </View>
    </View>
  );
}

const styles = StyleSheet.create((theme) => ({
  block: { gap: theme.spacing[2] },
  row: { flexDirection: "row", gap: theme.spacing[1] },
  legend: { flexDirection: "row", flexWrap: "wrap", gap: theme.spacing[4] },
  graph: { flex: 1, minWidth: 0 },
  axis: { height: HEIGHT, justifyContent: "space-between", alignItems: "flex-end" },
  ticks: {
    flexDirection: "row",
    justifyContent: "space-between",
    paddingHorizontal: theme.spacing[2],
  },
  note: {
    color: theme.colors.foregroundMuted,
    fontSize: theme.fontSize.sm,
    fontVariant: ["tabular-nums"],
  },
  marker: { color: theme.colors.statusWarning, fontSize: theme.fontSize.sm },
  active: {
    color: theme.colors.accentBright,
    fontSize: theme.fontSize.sm,
    fontWeight: theme.fontWeight.medium,
  },
  readout: {
    flexDirection: "row",
    flexWrap: "wrap",
    gap: theme.spacing[1],
    justifyContent: "space-between",
    backgroundColor: theme.colors.surface2,
    borderRadius: theme.borderRadius.lg,
    padding: theme.spacing[2],
  },
}));
