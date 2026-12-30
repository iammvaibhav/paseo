import type { AgentMetric, AgentUsage } from "@getpaseo/protocol/agent-types";
import React, { memo, useCallback, useMemo, type ReactNode } from "react";
import { View } from "react-native";
import { StyleSheet, withUnistyles } from "react-native-unistyles";
import { type Theme } from "@/styles/theme";
import {
  TURN_FOOTER_BOTTOM_SPACING,
  TURN_FOOTER_COMPACT_BOTTOM_SPACING,
  type TurnFooterDensity,
} from "./turn-footer-spacing";
import type { TurnTiming } from "@/timeline/turn-time";
import { getAssistantReply, type StreamItem, type TimelinePosition } from "@/types/stream";
import {
  collectAssistantResponseContentForStreamRenderStrategy,
  type StreamStrategy,
} from "./strategy";
import {
  resolveAssistantTurnForkBoundary,
  resolvePrecedingUserMessage,
  type AssistantTurnForkBoundary,
} from "./turn-boundary";
import {
  AssistantTurnFooter,
  LiveElapsed,
  STREAM_METADATA_FONT_SIZE,
  type AssistantForkTarget,
  type AssistantTurnSourceContext,
} from "@/components/message";
import type { TurnFooterHost } from "./layout";
import { AssistantForkMenu } from "@/components/assistant-fork-menu";
import { SyncedLoader } from "@/components/synced-loader";
import { useRetainedPanelActive } from "@/components/retained-panel";

const ThemedSyncedLoader = withUnistyles(SyncedLoader);
const workingIndicatorColorMapping = (theme: Theme) => ({ color: theme.colors.foreground });
export {
  TURN_FOOTER_BOTTOM_SPACING,
  TURN_FOOTER_COMPACT_BOTTOM_SPACING,
  resolveTurnFooterBottomSpacing,
  type TurnFooterDensity,
} from "./turn-footer-spacing";
// Every footer variant (running, completed with Copy, completed with only its duration) gets
// this content height, so a turn ending swaps the footer's controls without moving the rows
// above it.
const TURN_FOOTER_CONTENT_HEIGHT = 24;

export type TurnContentStrategy = StreamStrategy;
export type AssistantTurnForkHandler = (input: {
  target: AssistantForkTarget;
  boundary: AssistantTurnForkBoundary;
}) => Promise<void> | void;
export type JumpToUserMessageHandler = (itemId: string) => void;
/**
 * Fork handler for the turn that is still streaming. It deliberately takes no
 * boundary: `buildAgentForkContextAttachment` walks back from the newest
 * timeline row when neither boundary field is given, which is what captures the
 * partially streamed text the user is watching. Pinning a boundary here would
 * silently drop the live response — the opposite of what a fork button next to
 * the loader promises.
 *
 * Kept separate from `AssistantTurnForkHandler` (whose `boundary` stays
 * required) so the compiler keeps enforcing that completed turns always pin one.
 */
export type InFlightTurnForkHandler = (target: AssistantForkTarget) => Promise<void> | void;

export const TurnFooter = memo(function TurnFooter({
  isRunning,
  inFlightTurnStartedAt,
  host,
  strategy,
  supportsTimelineCursor,
  onForkAssistantTurn,
  onJumpToUserMessage,
  onForkInFlightTurn,
  density = "comfortable",
  supportsTurnMetrics,
  agentModel,
  sourceContext,
}: {
  isRunning: boolean;
  inFlightTurnStartedAt: Date | null;
  host: TurnFooterHost | null;
  strategy: TurnContentStrategy;
  supportsTimelineCursor: boolean;
  onForkAssistantTurn?: AssistantTurnForkHandler;
  onJumpToUserMessage?: JumpToUserMessageHandler;
  onForkInFlightTurn?: InFlightTurnForkHandler;
  density?: TurnFooterDensity;
  supportsTurnMetrics?: boolean;
  agentModel?: string | null;
  sourceContext?: AssistantTurnSourceContext;
}) {
  // Compact grid tiles must not keep the live elapsed row or the completed
  // 3-dot/fork chrome. Hide the whole footer, not just the fork control.
  if (density === "compact") {
    return null;
  }
  if (isRunning) {
    return (
      <TurnFooterRow>
        <RunningTurnFooter
          inFlightTurnStartedAt={inFlightTurnStartedAt}
          onForkInFlightTurn={onForkInFlightTurn}
          density={density}
        />
      </TurnFooterRow>
    );
  }
  if (!host) {
    return null;
  }
  return (
    <CompletedTurnFooterRow
      strategy={strategy}
      items={host.items}
      timing={host.timing}
      startIndex={host.startIndex}
      turnMetrics={host.turnMetrics}
      supportsTimelineCursor={supportsTimelineCursor}
      onForkAssistantTurn={onForkAssistantTurn}
      onJumpToUserMessage={onJumpToUserMessage}
      supportsTurnMetrics={supportsTurnMetrics}
      agentModel={agentModel}
      metrics={host.metrics}
      sourceContext={sourceContext}
    />
  );
});

export const CompletedTurnFooterRow = memo(function CompletedTurnFooterRow({
  strategy,
  items,
  timing,
  startIndex,
  turnMetrics,
  nextTurnCursor,
  supportsTimelineCursor,
  onForkAssistantTurn,
  onJumpToUserMessage,
  supportsTurnMetrics,
  agentModel,
  metrics,
  sourceContext,
}: {
  strategy: TurnContentStrategy;
  items: StreamItem[];
  timing?: TurnTiming;
  startIndex: number;
  turnMetrics?: AgentMetric[];
  nextTurnCursor?: TimelinePosition;
  supportsTimelineCursor: boolean;
  onForkAssistantTurn?: AssistantTurnForkHandler;
  onJumpToUserMessage?: JumpToUserMessageHandler;
  supportsTurnMetrics?: boolean;
  agentModel?: string | null;
  metrics?: AgentUsage;
  sourceContext?: AssistantTurnSourceContext;
}) {
  return (
    <TurnFooterRow>
      <CompletedTurnFooter
        strategy={strategy}
        items={items}
        timing={timing}
        startIndex={startIndex}
        turnMetrics={turnMetrics}
        nextTurnCursor={nextTurnCursor}
        supportsTimelineCursor={supportsTimelineCursor}
        onForkAssistantTurn={onForkAssistantTurn}
        onJumpToUserMessage={onJumpToUserMessage}
        supportsTurnMetrics={supportsTurnMetrics}
        agentModel={agentModel}
        metrics={metrics}
        sourceContext={sourceContext}
      />
    </TurnFooterRow>
  );
});

const WorkingIndicator = memo(function WorkingIndicator({
  inFlightTurnStartedAt = null,
  onForkInFlightTurn,
}: {
  inFlightTurnStartedAt?: Date | null;
  onForkInFlightTurn?: InFlightTurnForkHandler;
}) {
  const active = useRetainedPanelActive();
  return (
    <View style={stylesheet.turnFooterContent}>
      <View style={stylesheet.workingLoader}>
        <ThemedSyncedLoader size={14} uniProps={workingIndicatorColorMapping} />
      </View>
      {/* Match the completed-turn footer: actions precede timing metadata. */}
      {onForkInFlightTurn ? <AssistantForkMenu onFork={onForkInFlightTurn} /> : null}
      {inFlightTurnStartedAt ? (
        <LiveElapsed
          startedAt={inFlightTurnStartedAt}
          active={active}
          style={stylesheet.workingElapsed}
          testID="turn-working-elapsed"
        />
      ) : null}
    </View>
  );
});

function RunningTurnFooter({
  inFlightTurnStartedAt,
  onForkInFlightTurn,
  density = "comfortable",
}: {
  inFlightTurnStartedAt: Date | null;
  onForkInFlightTurn?: InFlightTurnForkHandler;
  density?: TurnFooterDensity;
}) {
  return (
    <View
      style={
        density === "compact"
          ? [stylesheet.turnFooterSlot, stylesheet.turnFooterSlotCompact]
          : stylesheet.turnFooterSlot
      }
      testID="turn-working-indicator"
    >
      <WorkingIndicator
        inFlightTurnStartedAt={inFlightTurnStartedAt}
        onForkInFlightTurn={onForkInFlightTurn}
      />
    </View>
  );
}

function CompletedTurnFooter({
  strategy,
  items,
  timing,
  startIndex,
  turnMetrics,
  nextTurnCursor,
  supportsTimelineCursor,
  onForkAssistantTurn,
  onJumpToUserMessage,
  supportsTurnMetrics = false,
  agentModel,
  metrics: explicitMetrics,
  sourceContext,
}: {
  strategy: TurnContentStrategy;
  items: StreamItem[];
  timing?: TurnTiming;
  startIndex: number;
  turnMetrics?: AgentMetric[];
  nextTurnCursor?: TimelinePosition;
  supportsTimelineCursor: boolean;
  onForkAssistantTurn?: AssistantTurnForkHandler;
  onJumpToUserMessage?: JumpToUserMessageHandler;
  supportsTurnMetrics?: boolean;
  agentModel?: string | null;
  metrics?: AgentUsage;
  sourceContext?: AssistantTurnSourceContext;
}) {
  const assistantItem = items[startIndex];
  const metrics =
    explicitMetrics ??
    (assistantItem && assistantItem.kind === "assistant_message"
      ? assistantItem.metrics
      : undefined);
  const getContent = useCallback(
    () =>
      collectAssistantResponseContentForStreamRenderStrategy({
        strategy,
        items,
        startIndex,
      }),
    [strategy, items, startIndex],
  );
  const boundary = resolveAssistantTurnForkBoundary({
    items,
    startIndex,
    nextTurnCursor,
    supportsTimelineCursor,
  });
  const precedingUserMessage = useMemo(
    () =>
      resolvePrecedingUserMessage({
        items,
        startIndex,
        getNeighborIndex: strategy.getNeighborIndex,
      }),
    [items, startIndex, strategy],
  );
  const handleFork = useCallback(
    (target: AssistantForkTarget) => {
      if (!boundary) {
        return;
      }
      return onForkAssistantTurn?.({ target, boundary });
    },
    [boundary, onForkAssistantTurn],
  );
  const handleJumpToUserMessage = useCallback(() => {
    if (!precedingUserMessage || !onJumpToUserMessage) {
      return;
    }
    onJumpToUserMessage(precedingUserMessage.id);
  }, [onJumpToUserMessage, precedingUserMessage]);

  return (
    <View style={stylesheet.turnFooterSlot}>
      <AssistantTurnFooter
        getContent={getAssistantReply(items[startIndex]) ? getContent : undefined}
        completedAt={timing?.completedAt}
        durationMs={timing?.durationMs}
        usage={metrics}
        model={agentModel}
        turnMetricsEnabled={supportsTurnMetrics}
        onFork={boundary && onForkAssistantTurn ? handleFork : undefined}
        onJumpToUserMessage={
          precedingUserMessage && onJumpToUserMessage ? handleJumpToUserMessage : undefined
        }
        sourceContext={sourceContext}
        metrics={turnMetrics}
      />
    </View>
  );
}

function TurnFooterRow({ children }: { children: ReactNode }) {
  const rowStyle = useMemo(() => [stylesheet.streamItemWrapper, stylesheet.turnFooterRow], []);
  return (
    <View style={rowStyle} testID="turn-footer">
      {children}
    </View>
  );
}

const stylesheet = StyleSheet.create((theme) => ({
  streamItemWrapper: {
    width: "100%",
    maxWidth: theme.contentMaxWidth,
    // Web flex parents often ignore alignSelf centering; match the composer.
    marginHorizontal: "auto",
    alignSelf: "center",
    paddingHorizontal: theme.spacing[2],
  },
  // The message above drops its bottom padding for the footer (compactBottom), so this margin
  // alone sets the gap. 20 puts the footer as far below the text as the text sits below a
  // tool row: 12 message padding + 4 stream gap + 5 badge padding/border, less the footer's
  // 1px taller row.
  turnFooterRow: {
    marginTop: theme.spacing[4] + theme.spacing[1],
  },
  turnFooterSlot: {
    flexDirection: "row",
    alignItems: "center",
    alignSelf: "stretch",
    minHeight: TURN_FOOTER_CONTENT_HEIGHT + TURN_FOOTER_BOTTOM_SPACING,
    paddingBottom: TURN_FOOTER_BOTTOM_SPACING,
  },
  turnFooterSlotCompact: {
    minHeight: TURN_FOOTER_CONTENT_HEIGHT + TURN_FOOTER_COMPACT_BOTTOM_SPACING,
    paddingBottom: TURN_FOOTER_COMPACT_BOTTOM_SPACING,
  },
  turnFooterContent: {
    height: TURN_FOOTER_CONTENT_HEIGHT,
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "flex-start",
    gap: theme.spacing[3],
  },
  workingElapsed: {
    color: theme.colors.foregroundMuted,
    fontSize: STREAM_METADATA_FONT_SIZE,
    fontVariant: ["tabular-nums"],
  },
  workingLoader: {
    marginLeft: -2,
  },
}));
