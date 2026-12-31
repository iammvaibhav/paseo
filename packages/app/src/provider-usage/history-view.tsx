import { useCallback, useMemo, useState } from "react";
import { Text, View } from "react-native";
import { StyleSheet } from "react-native-unistyles";
import ChevronLeft from "lucide-react-native/icons/chevron-left";
import ChevronRight from "lucide-react-native/icons/chevron-right";
import type { ProviderUsageHistory } from "@getpaseo/protocol/messages";
import { Button } from "@/components/ui/button";
import { PressHighlight } from "@/components/ui/press-highlight";
import { SegmentedControl } from "@/components/ui/segmented-control";
import { HistoryChart, count, percent, stamp } from "./history-chart";
import {
  cyclesOf,
  duration,
  groupTokens,
  historyRange,
  perPercent,
  summarize,
  type Limit,
  type Range,
  type Report,
  type ViewRange,
  type TokenTotals,
} from "./history-model";
import { formatAgo } from "./format";

const selectedState = { selected: true };
const unselectedState = { selected: false };
const expandedState = { expanded: true };
const collapsedState = { expanded: false };
const breakdowns = [
  { value: "model", label: "Model" },
  { value: "host", label: "Host" },
];
const dollars = new Intl.NumberFormat("en-US", { style: "currency", currency: "USD" });

function KindRow({ row }: { row: Pick<Report, "input" | "output" | "write" | "cached"> }) {
  return (
    <View style={styles.spread}>
      <View style={styles.column}>
        <Text style={styles.small}>New input</Text>
        <Text style={styles.text}>
          {row.input + row.write ? count(row.input + row.write) : "—"}
        </Text>
      </View>
      <View style={styles.column}>
        <Text style={styles.small}>Cached</Text>
        <Text style={styles.mint}>{row.cached ? count(row.cached) : "—"}</Text>
      </View>
      <View style={styles.column}>
        <Text style={styles.small}>Output</Text>
        <Text style={styles.text}>{row.output ? count(row.output) : "—"}</Text>
      </View>
    </View>
  );
}

function TokenGroup({ group, share }: { group: TokenTotals & { name: string }; share: number }) {
  const [open, setOpen] = useState(false);
  const toggle = useCallback(() => setOpen((value) => !value), []);
  const trackStyle = useMemo(() => [styles.fill, { width: `${share * 100}%` as const }], [share]);
  return (
    <PressHighlight
      style={styles.item}
      accessibilityRole="button"
      accessibilityState={open ? expandedState : collapsedState}
      onPress={toggle}
    >
      <View style={styles.spread}>
        <Text style={[styles.text, styles.shrink]} numberOfLines={1}>
          {group.name}
        </Text>
        <Text style={styles.text}>
          {count(group.total)}{" "}
          <Text style={styles.small}>{share < 0.01 ? "<1%" : percent(share * 100)}</Text>
        </Text>
      </View>
      <View style={styles.track}>
        <View style={trackStyle} />
      </View>
      {open ? (
        <>
          <KindRow row={group} />
          <Text style={styles.small}>
            {group.usd != null
              ? `Est. API value ${dollars.format(group.usd)}${group.partial ? " · partial" : ""}`
              : "API pricing unavailable"}
            {group.write ? `  ·  ${count(group.write)} cache writes in new input` : ""}
          </Text>
        </>
      ) : null}
    </PressHighlight>
  );
}

function Coverage({ history }: { history: ProviderUsageHistory }) {
  const combined = history.combinedAccounts !== false;
  const indexing = history.readerTokens === "indexing";
  if (!combined && history.readerTokens === "included") return null;
  const scope = combined
    ? "All accounts combined · OMP doesn’t identify the account for each token report."
    : "";
  const reader = indexing
    ? "Without prod while its sessions are indexed."
    : "Without prod · local token history unavailable.";
  return (
    <Text style={styles.small}>
      {[scope, history.readerTokens === "included" ? "" : reader].filter(Boolean).join(" ")}
    </Text>
  );
}

function Breakdown({
  rows,
  view,
  history,
}: {
  rows: Report[];
  view: ViewRange;
  history: ProviderUsageHistory;
}) {
  const [by, setBy] = useState("model");
  const totals = useMemo(() => summarize(rows), [rows]);
  const groups = useMemo(() => groupTokens(rows, by === "host" ? "host" : "model"), [rows, by]);
  const rate = useMemo(() => perPercent(view, rows, history), [view, rows, history]);
  if (!rows.length)
    return (
      <View style={styles.section}>
        <Text style={styles.title}>Tokens</Text>
        <Coverage history={history} />
        <Text style={styles.small}>
          No token reports for this period. Missing reports don’t mean zero use.
        </Text>
      </View>
    );
  return (
    <View style={styles.section}>
      <View style={styles.spread}>
        <Text style={styles.title}>{count(totals.total)} tokens</Text>
        <Text style={styles.small}>
          {totals.usd != null
            ? `Est. API value ${dollars.format(totals.usd)}${totals.partial ? " · partial" : ""}`
            : "API pricing unavailable"}
        </Text>
      </View>
      <Coverage history={history} />
      <View style={styles.kinds}>
        <KindRow row={totals} />
        {rate ? (
          <Text style={styles.small}>
            Per 1% observed ·{" "}
            {rate.usd != null ? `≈ ${dollars.format(rate.usd)} at API rates  ·  ` : ""}
            {count(rate.tokens)} tokens
          </Text>
        ) : null}
      </View>
      <View style={styles.spread}>
        <SegmentedControl size="sm" value={by} options={breakdowns} onValueChange={setBy} />
        <Text style={styles.small}>Share of tokens</Text>
      </View>
      <View style={styles.list}>
        {groups.map((group) => (
          <TokenGroup key={by + group.name} group={group} share={group.total / totals.total} />
        ))}
      </View>
      <Text style={styles.small}>
        OMP reports across limits. New input includes cache writes; reasoning isn’t split out.
      </Text>
    </View>
  );
}

function Forecast({ view, past }: { view: ViewRange; past: boolean }) {
  const { cycle, pace } = view;
  if (!cycle?.reset) return null;
  return (
    <View style={styles.column}>
      {pace ? (
        <Text style={pace.full < cycle.reset ? styles.notice : styles.text}>
          {pace.full < cycle.reset
            ? `At this pace, full on ${stamp(pace.full)}`
            : `At this pace, ${percent(pace.atReset)} used by reset`}
        </Text>
      ) : null}
      <Text style={styles.small}>
        {past ? "Scheduled reset" : "Resets"} {stamp(cycle.reset)}
        {!cycle.knownStart ? " · Start unknown" : ""}
      </Text>
    </View>
  );
}

function WindowControls({
  back,
  setBack,
  windows,
}: {
  back: number;
  setBack: (n: number) => void;
  windows: number;
}) {
  const earlier = useCallback(() => setBack(back + 1), [back, setBack]);
  const later = useCallback(() => setBack(back - 1), [back, setBack]);
  return (
    <View style={styles.actions}>
      <Button
        leftIcon={ChevronLeft}
        size="sm"
        variant="outline"
        disabled={back + 1 >= windows}
        accessibilityLabel="Earlier window"
        onPress={earlier}
      />
      <Button
        leftIcon={ChevronRight}
        size="sm"
        variant="outline"
        disabled={!back}
        accessibilityLabel="Later window"
        onPress={later}
      />
    </View>
  );
}

function periodOptions(expired: boolean, back: number, disabled: boolean) {
  let label = expired ? "Last window" : "Since reset";
  if (back) label = "Previous";
  return [
    { value: "reset", label, disabled },
    { value: "week", label: "7 days" },
    { value: "month", label: "30 days" },
  ];
}

function isStale({ last }: ViewRange, asOf: number) {
  return last && asOf - last.at > last.step * 90_000;
}

function LimitView({ limit, history }: { limit?: Limit; history: ProviderUsageHistory }) {
  const hasReset = limit?.points.some((p) => p.reset != null);
  const [range, setRange] = useState<Range>(hasReset ? "reset" : "week");
  const [back, setBack] = useState(0);
  const cycles = useMemo(() => (limit ? cyclesOf(limit) : []), [limit]);
  const view = useMemo(
    () => historyRange(cycles, range, back, history.asOf),
    [cycles, range, back, history.asOf],
  );
  const rows = useMemo(
    () => history.tokens.filter((r) => r.at >= view.start && r.at <= view.end),
    [history.tokens, view],
  );
  const { last, first, cycle } = view;
  const expired = cycle?.reset != null && cycle.reset <= history.asOf;
  const options = periodOptions(expired, back, !hasReset && cycles.length < 2);
  const [showOlder, setShowOlder] = useState(false);
  const toggleResets = useCallback(() => setShowOlder((value) => !value), []);
  const changeRange = useCallback((value: string) => {
    setRange(value as Range);
    setBack(0);
  }, []);
  const stale = !back && isStale(view, history.asOf);
  const past = Boolean(back || expired);
  return (
    <>
      <SegmentedControl
        options={options}
        value={range}
        fill="content"
        onValueChange={changeRange}
      />
      <View style={styles.section}>
        {last ? (
          <>
            <View style={styles.spread}>
              <View style={styles.shrink}>
                <Text style={styles.headline}>
                  {percent(last.pct)} {past || stale ? "last recorded" : "used"}
                </Text>
                <Text style={styles.small}>
                  {stamp(view.start)} – {stamp(view.end)}
                </Text>
              </View>
              {cycle ? (
                <WindowControls back={back} setBack={setBack} windows={cycles.length} />
              ) : null}
            </View>
            {first === last ? (
              <View style={styles.kinds}>
                <Text style={styles.text}>One reading · {stamp(last.at)}</Text>
                <Text style={styles.small}>A second reading will start the chart.</Text>
              </View>
            ) : (
              <HistoryChart key={`${range}:${back}`} view={view} reports={rows} />
            )}
            {stale ? (
              <Text style={styles.notice}>
                Last reading {formatAgo(new Date(last.at).toISOString())} · {stamp(last.at)}
              </Text>
            ) : null}
            <Forecast view={view} past={past} />
          </>
        ) : (
          <View style={styles.kinds}>
            <Text style={styles.text}>
              {limit ? "No readings in this period" : "No limit history yet"}
            </Text>
            <Text style={styles.small}>
              {limit
                ? "Try a longer range or an earlier window."
                : "The next successful plan reading will appear here."}
            </Text>
          </View>
        )}
        {range !== "reset" && view.resets.length > 0 ? (
          <>
            <Button size="sm" variant="ghost" onPress={toggleResets}>
              {showOlder ? "Hide reset times" : "Show reset times"}
            </Button>
            {showOlder ? (
              <Text style={styles.small}>{view.resets.map(stamp).join("  ·  ")}</Text>
            ) : null}
          </>
        ) : null}
      </View>
      <Breakdown rows={rows} view={view} history={history} />
    </>
  );
}

function LimitButton({
  item,
  selected,
  history,
  onSelect,
}: {
  item: Limit;
  selected: boolean;
  history: ProviderUsageHistory;
  onSelect: (label: string) => void;
}) {
  const last = item.points.at(-1);
  const title = item.label
    .replace(/^Claude |^Grok Build /i, "")
    .replace(/5 hours?/i, "5h")
    .replace(/(7|30) days?/i, "$1d");
  const retired = last && history.asOf - last.at > 7 * 24 * 3600_000;
  const select = useCallback(() => onSelect(item.label), [onSelect, item.label]);
  const value = last && history.limits.length > 1 ? `  ${percent(last.pct)}` : "";
  return (
    <Button
      size="sm"
      variant={selected ? "secondary" : "ghost"}
      accessibilityState={selected ? selectedState : unselectedState}
      onPress={select}
    >{`${title}${retired ? " · past" : value}`}</Button>
  );
}

export function HistoryView({ history }: { history: ProviderUsageHistory }) {
  const [label, setLabel] = useState<string>();
  const limits = history.limits;
  const chosen =
    limits.find((item) => item.label === label) ??
    limits.find(
      (item) => duration(item.label) && item.points.at(-1)?.at === limits[0]?.points.at(-1)?.at,
    ) ??
    limits[0];
  return (
    <View style={styles.root} testID="plan-history-content">
      <View style={styles.limits}>
        {limits.map((item) => (
          <LimitButton
            key={item.label}
            item={item}
            selected={item === chosen}
            history={history}
            onSelect={setLabel}
          />
        ))}
      </View>
      <LimitView key={chosen?.label} history={history} limit={chosen} />
    </View>
  );
}

const styles = StyleSheet.create((theme) => ({
  root: { gap: theme.spacing[3], paddingBottom: theme.spacing[4] },
  limits: { flexDirection: "row", flexWrap: "wrap", gap: theme.spacing[1] },
  actions: { flexDirection: "row", gap: theme.spacing[1] },
  shrink: { flexShrink: 1, gap: theme.spacing[1] },
  column: { gap: theme.spacing[1] },
  section: { gap: theme.spacing[3], paddingTop: theme.spacing[2] },
  spread: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: theme.spacing[2],
    flexWrap: "wrap",
  },
  title: {
    fontSize: theme.fontSize.base,
    fontWeight: theme.fontWeight.medium,
    color: theme.colors.foreground,
  },
  headline: {
    fontSize: theme.fontSize["3xl"],
    fontWeight: theme.fontWeight.medium,
    color: theme.colors.foreground,
  },
  text: {
    fontSize: theme.fontSize.base,
    color: theme.colors.foreground,
    fontVariant: ["tabular-nums"],
  },
  mint: {
    fontSize: theme.fontSize.base,
    color: theme.colors.accentBright,
    fontVariant: ["tabular-nums"],
  },
  notice: { fontSize: theme.fontSize.base, color: theme.colors.statusWarning },
  small: {
    fontSize: theme.fontSize.sm,
    color: theme.colors.foregroundMuted,
    lineHeight: theme.fontSize.sm * 1.5,
  },
  kinds: {
    backgroundColor: theme.colors.surface2,
    borderRadius: theme.borderRadius.xl,
    padding: theme.spacing[3],
    gap: theme.spacing[2],
  },
  list: { gap: theme.spacing[1] },
  item: { gap: theme.spacing[2], paddingVertical: theme.spacing[2] },
  track: {
    height: 4,
    backgroundColor: theme.colors.surface3,
    borderRadius: theme.borderRadius.sm,
    overflow: "hidden",
  },
  fill: {
    height: 4,
    backgroundColor: theme.colors.accentBright,
    borderRadius: theme.borderRadius.sm,
    minWidth: 2,
  },
}));
