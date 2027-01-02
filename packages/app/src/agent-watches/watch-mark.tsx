import { useCallback, useMemo, useState, type ComponentProps } from "react";
import { Keyboard, Text, View, useWindowDimensions } from "react-native";
import { useTranslation } from "react-i18next";
import AlarmClock from "lucide-react-native/icons/alarm-clock";
import AlarmClockOff from "lucide-react-native/icons/alarm-clock-off";
import Eye from "lucide-react-native/icons/eye";
import EyeOff from "lucide-react-native/icons/eye-off";
import { StyleSheet, withUnistyles } from "react-native-unistyles";
import type { AgentWatches } from "@getpaseo/protocol/agent-watches";
import { DetailsSheet } from "@/components/details-sheet";
import { FloatingScrollView } from "@/components/ui/floating";
import { toolbarContentSlot } from "@/components/ui/control-geometry";
import { PressHighlight } from "@/components/ui/press-highlight";
import { HoverCard, HoverCardContent, HoverCardTrigger } from "@/components/ui/hover-card";
import { useIsCompactFormFactor } from "@/constants/layout";
import { isNative } from "@/constants/platform";
import { usePointerCapabilities } from "@/hooks/pointer-capabilities";
import { useSessionStore } from "@/stores/session-store";
import type { Theme } from "@/styles/theme";
import { resolveSessionAgent } from "@/utils/agent-snapshots";
import { AgentWatchDetails, useFormatWatchTime } from "./watch-details";

const ThemedAlarmClock = withUnistyles(AlarmClock);
const ThemedAlarmClockOff = withUnistyles(AlarmClockOff);
const ThemedEye = withUnistyles(Eye);
const ThemedEyeOff = withUnistyles(EyeOff);
const calmMapping = (theme: Theme) => ({ color: theme.colors.foregroundMuted });
const brokenMapping = (theme: Theme) => ({ color: theme.colors.destructive });

const POPOVER_WIDTH = 340;

/** What will wake the agent, as its host last pushed it. */
export function useAgentWatches(serverId: string, agentId: string): AgentWatches | null {
  return useSessionStore(
    (state) => resolveSessionAgent(state.sessions[serverId], agentId)?.watches ?? null,
  );
}

function WatchGlyph({
  watches,
  ...size
}: { watches: AgentWatches } & Pick<ComponentProps<typeof AlarmClock>, "size" | "strokeWidth">) {
  const isBroken = watches.items.some((watch) => watch.problem !== null);
  // The soonest watch comes first, so a clock means a time is known.
  const isTimed = watches.items[0]?.nextAt != null;
  if (isBroken) {
    const Icon = isTimed ? ThemedAlarmClockOff : ThemedEyeOff;
    return <Icon {...size} uniProps={brokenMapping} />;
  }
  const Icon = isTimed ? ThemedAlarmClock : ThemedEye;
  return <Icon {...size} uniProps={calmMapping} />;
}

/** "Check the visa status, Tomorrow 9:00 AM" or "Watches: 3", for a screen reader. */
function useWatchesLabel(watches: AgentWatches | null | undefined): string {
  const { t } = useTranslation();
  const formatWhen = useFormatWatchTime();
  const first = watches?.items[0];
  if (!first) return "";
  const label =
    watches.items.length > 1
      ? t("watches.mark", { count: watches.items.length })
      : [first.label, first.nextAt ? formatWhen(first.nextAt) : null].filter(Boolean).join(", ");
  return watches.items.some((watch) => watch.problem !== null)
    ? t("watches.markBroken", { label })
    : label;
}

/** Compact screens and touch-first browsers have no hover: the details open in a sheet. */
function useOpensSheet(): boolean {
  const isCompact = useIsCompactFormFactor();
  const { finePointer } = usePointerCapabilities();
  return isCompact || !finePointer;
}

function WatchSheetButton({
  serverId,
  agentId,
  watches,
  label,
  size,
  strokeWidth,
  testID,
}: {
  serverId: string;
  agentId: string;
  watches: AgentWatches;
  label: string;
  size: number;
  strokeWidth?: number;
  testID?: string;
}) {
  const { t } = useTranslation();
  const [isOpen, setIsOpen] = useState(false);
  const open = useCallback(() => {
    if (isNative) Keyboard.dismiss();
    setIsOpen(true);
  }, []);
  const close = useCallback(() => setIsOpen(false), []);
  return (
    <>
      <PressHighlight
        highlightStyle={styles.pressed}
        style={styles.toolbarMark}
        onPress={open}
        accessibilityRole="button"
        accessibilityLabel={label}
        testID={testID}
      >
        <WatchGlyph watches={watches} size={size} strokeWidth={strokeWidth} />
        <WatchCount count={watches.items.length} />
      </PressHighlight>
      <DetailsSheet open={isOpen} onClose={close} title={t("watches.title")}>
        <AgentWatchDetails
          serverId={serverId}
          agentId={agentId}
          watches={watches}
          showTitle={false}
        />
      </DetailsSheet>
    </>
  );
}

function WatchCount({ count }: { count: number }) {
  return count > 1 ? <Text style={styles.count}>{count}</Text> : null;
}

/** A sidebar shortcut to Watches; a plain indicator on a workspace tab. */
export function AgentWatchMark({
  watches,
  onPress,
  testID,
}: {
  watches: AgentWatches | null | undefined;
  onPress?: () => void;
  testID?: string;
}) {
  const label = useWatchesLabel(watches);
  if (!watches) return null;
  const content = (
    <>
      <WatchGlyph watches={watches} size={onPress ? 14 : 12} />
      <WatchCount count={watches.items.length} />
    </>
  );
  return onPress ? (
    <PressHighlight
      style={styles.mark}
      highlightStyle={styles.pressed}
      hitSlop={10}
      onPress={onPress}
      accessibilityRole="button"
      accessibilityLabel={label}
      testID={testID}
    >
      {content}
    </PressHighlight>
  ) : (
    <View style={styles.mark} accessibilityLabel={label} accessible testID={testID}>
      {content}
    </View>
  );
}

function ComposerWatchDetails(props: Omit<ComponentProps<typeof AgentWatchDetails>, "showTitle">) {
  const { height } = useWindowDimensions();
  const viewport = useMemo(() => ({ maxHeight: height * 0.7 }), [height]);
  return (
    <FloatingScrollView style={viewport} keyboardShouldPersistTaps="handled">
      <AgentWatchDetails {...props} showTitle />
    </FloatingScrollView>
  );
}

/** The same sign in the chat's composer, where hovering or tapping it lists the watches. */
export function ComposerWatchMark({
  serverId,
  agentId,
  glyph,
}: {
  serverId: string;
  agentId: string;
  glyph: { size: number; strokeWidth: number };
}) {
  const { t } = useTranslation();
  const watches = useAgentWatches(serverId, agentId);
  const label = useWatchesLabel(watches);
  const formatWhen = useFormatWatchTime();
  const opensSheet = useOpensSheet();
  if (!watches) return null;
  if (opensSheet) {
    return (
      <WatchSheetButton
        serverId={serverId}
        agentId={agentId}
        watches={watches}
        label={label}
        size={glyph.size}
        strokeWidth={glyph.strokeWidth}
        testID="composer-watches"
      />
    );
  }
  const nextAt = watches.items[0]?.nextAt;
  return (
    <HoverCard>
      <HoverCardTrigger focusable accessibilityLabel={label}>
        <View style={styles.toolbarMark} testID="composer-watches">
          <WatchGlyph watches={watches} size={glyph.size} strokeWidth={glyph.strokeWidth} />
          {nextAt ? <Text style={styles.count}>{formatWhen(nextAt)}</Text> : null}
          {watches.items.length > 1 ? (
            <Text style={styles.count}>
              {nextAt ? `+${watches.items.length - 1}` : watches.items.length}
            </Text>
          ) : null}
        </View>
      </HoverCardTrigger>
      <HoverCardContent
        placement="top"
        offset={8}
        role="dialog"
        accessibilityLabel={t("watches.title")}
        testID="composer-watches-details"
        style={styles.popover}
      >
        <ComposerWatchDetails serverId={serverId} agentId={agentId} watches={watches} />
      </HoverCardContent>
    </HoverCard>
  );
}

const styles = StyleSheet.create((theme) => ({
  mark: {
    flexShrink: 0,
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "center",
    gap: 2,
  },
  pressed: {
    backgroundColor: theme.colors.interactionHighlight,
  },
  toolbarMark: {
    borderRadius: theme.borderRadius.full,
    ...toolbarContentSlot(),
    flexShrink: 0,
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "center",
    gap: theme.spacing[1],
  },
  count: {
    color: theme.colors.foregroundMuted,
    fontSize: theme.fontSize.sm,
  },
  popover: {
    width: POPOVER_WIDTH,
    padding: theme.spacing[3],
  },
}));
