import { ToolCallImageSourceProvider } from "@/tool-calls/image-source-context";
import { ChatFind, ChatFindExpansion } from "@/agent-stream/chat-find";
import { permissionRequestTitle } from "@/agent-stream/permission-title";
import { LoadingSpinner } from "@/components/ui/loading-spinner";
import { useRetainedValue } from "@/hooks/use-retained-value";
import React, {
  forwardRef,
  memo,
  useCallback,
  useEffect,
  useImperativeHandle,
  useMemo,
  useRef,
  useState,
  type ComponentProps,
  type ContextType,
  type ReactNode,
} from "react";
import { useTranslation } from "react-i18next";
import {
  View,
  Text,
  Pressable,
  Platform,
  type PressableStateCallbackType,
  type StyleProp,
  type ViewStyle,
} from "react-native";
import { StyleSheet, withUnistyles } from "react-native-unistyles";
import Animated, { FadeIn, FadeOut } from "react-native-reanimated";
import { useIsCompactFormFactor } from "@/constants/layout";
import { useMutation } from "@tanstack/react-query";
import Check from "lucide-react-native/icons/check";
import ChevronDown from "lucide-react-native/icons/chevron-down";
import X from "lucide-react-native/icons/x";
import {
  AssistantMessage,
  SpeakMessage,
  UserMessage,
  Notification,
  ToolCall,
  TodoListCard,
  CompactionMarker,
  AiReviewDecision,
  ProviderSwitchMarker,
  MessageOuterSpacingProvider,
  type InlinePathTarget,
} from "@/components/message";
import { PlanCard } from "@/components/plan-card";
import { getStreamItemMessageId, isAgentToolCallItem, type StreamItem } from "@/types/stream";
import type { PendingMessageSubmission } from "@/composer/submission/model";
import type { TurnPresentation } from "@/timeline/turn-liveness";
import type { PendingPermission } from "@/types/shared";
import type {
  AgentCapabilityFlags,
  AgentPermissionAction,
  AgentPermissionResponse,
} from "@getpaseo/protocol/agent-types";
import type { AgentScreenAgent } from "@/hooks/use-agent-screen-state-machine";
import { useSessionStore } from "@/stores/session-store";
import { useRevealedText } from "@/hooks/use-revealed-text";
import { buildAbsoluteExplorerPath } from "@/utils/explorer-paths";
import type { WorkspaceRef } from "@/workspace/ref";
import { useLoadOlderAgentHistory } from "@/hooks/use-load-older-agent-history";
import { resolveContentMaxWidth, useSettings } from "@/hooks/use-settings";
import { useResourceSaver } from "@/hooks/use-resource-saver";
import type { ToastApi } from "@/components/toast-host";
import { isPromptInActiveSegment } from "@/components/rewind/use-rewind-capabilities";
import { returnToTimelineTail } from "./timeline-tail-navigation";
import type { DaemonClient } from "@getpaseo/client/internal/daemon-client";
import { ToolCallDetailsContent } from "@/components/tool-call-details";
import { QuestionFormCard } from "@/components/question-form-card";
import { readSecureInputForm, SecureInputCard } from "@/components/secure-input-card";
import {
  ToolCallExpansionContext,
  useAgentToolCallExpansion,
  useExpandedToolCallGroups,
} from "@/tool-calls/expansion-context";
import {
  UserMessageExpansionContext,
  useAgentUserMessageExpansion,
} from "@/components/user-message/expansion-context";
import { ToolCallSheetProvider } from "@/components/tool-call-sheet";
import { anchorHistoryGaps, createStreamPresentation } from "./presentation";
import type { ToolCallDetailGroup } from "@/tool-calls/detail-level/projection";
import {
  isGroupableToolCall,
  isShowPageToolCall,
  isStatusReportToolCall,
} from "@/tool-calls/detail-level/grouping";
import { useUserAttribution } from "./use-user-attribution";
import {
  TOOL_CALL_RUN_DETAIL_MAX_HEIGHT,
  ToolCallRunRow,
} from "@/tool-calls/detail-level/overview/view";
import { StatusReportCard } from "@/components/status-report-card";
import { ShowPageCard } from "@/components/show-page-card";
import { isSecretCardToolCall } from "@/secret-card/model";
import { SecretCard } from "@/secret-card/secret-card";
import { IndentRail } from "@/components/indent-rail";
import type { LiveTurnInfo } from "./turn-collapse/model";
import { TurnSummaryLine } from "./turn-collapse/summary-line";
import { type AgentStreamRenderModel, buildAgentStreamRenderModel } from "./model";
import { resolveStreamRenderStrategy } from "./strategy-resolver";
import { getInitialEndPinMode } from "./native-end-pin";
import { type StreamSegmentRenderers, type StreamViewportHandle } from "./strategy";
import { estimateStreamItemHeight } from "./web-virtualization";
import { renderStreamRow, type RenderStreamItem } from "./stream-row";
import { type NearBottom, useIsNearBottom, useNearBottom } from "./near-bottom";
import { ChatOutlineRail } from "@/agent-stream/chat-outline/rail";
import { useChatOutline } from "@/agent-stream/chat-outline/use-chat-outline";
import { useVoiceRuntimeOptional } from "@/contexts/voice-context";
import { CHAT_COLUMN_RAIL_DATASET, useChatOutlineRail } from "@/chat-rail";
import { getHostRuntimeStore } from "@/runtime/host-runtime";
import { usePanelStore } from "@/stores/panel-store";
import { openExplorerSidebarView } from "@/workspace-tabs/explorer-sidebar";
import { revealWorkspaceExplorerEntry } from "@/file-explorer/workspace-tree";
import { useDesktopBrowserEditorUrl } from "@/workspace/use-desktop-browser-editor-url";
import { useHostFeature } from "@/runtime/host-features";
import { planTimelineTailFetch, type TimelineGap } from "@/timeline/timeline-sync-plan";
import { HistoryGapRow } from "./history-gap-row";
import { isPaseoSystemMessage, PaseoSystemRow } from "@/screens/mission-control/paseo-system-row";
import { MachineryMessageRow } from "./machinery-message-row";
import { useMissionControlVerbose } from "@/mission-control/use-mission-control-verbose";
import {
  CompletedTurnFooterRow,
  TurnFooter,
  resolveTurnFooterBottomSpacing,
  type AssistantTurnForkHandler,
  type InFlightTurnForkHandler,
  type TurnContentStrategy,
} from "./turn-footer";
import { resolveStreamTurnChrome, type StreamChrome } from "./stream-chrome";
import type { AssistantTurnForkBoundary } from "./turn-boundary";
import { resolveBottomOverlayTailInset } from "./bottom-overlay-inset";

import { layoutStream, type StreamLayoutItem } from "./layout";
import {
  type BottomAnchorLocalRequest,
  type BottomAnchorRouteRequest,
} from "./bottom-anchor-controller";
import { createAssistantImageOccurrenceKey } from "@/assistant-image/acquisition-cache";
import { MarkdownOccurrenceContext } from "@/components/markdown/occurrence-context";
import { AssistantSelectionCopySurface } from "@/assistant-selection-copy/surface";
import { AssistantFileLinkResolverProvider, createInlinePathOpener } from "@/assistant-file-links";
import type { AssistantTurnSourceContext } from "@/components/message";
import {
  createWorkspaceFileTabTarget,
  type WorkspaceFileLocation,
  type OpenFileDisposition,
  type WorkspaceFileOpenRequest,
} from "@/workspace/file-open";
import { navigateToWorkspace } from "@/stores/navigation-active-workspace-store";
import { useStableEvent } from "@/hooks/use-stable-event";
import { forkCopiesSession, useForkAgent } from "@/hooks/use-fork-agent";
import { isWeb } from "@/constants/platform";
import { glassOverlayStyle, type Theme } from "@/styles/theme";
import { recordRenderProfileReasons } from "@/utils/render-profiler";
import { useRetainedPanelActive } from "@/components/retained-panel";
import type { WorkspaceDraftForkSource } from "@/workspace-tabs/model";
import { PermissionCardContext } from "@/threads/permission-cards";
import { ThreadLayer } from "@/threads/thread-layer";
import { TopicMessage, useRevealTopic } from "@/topics/source";
import { MessageSelectionMenu } from "@/threads/message-selection-menu";
import { ThreadMarks } from "@/threads/thread-marks";
import { voiceTaskRequest } from "./voice-call/model";
import { VoiceCallRow, VoiceTaskRow } from "./voice-call/row";
import { clientMessageLine } from "./client-message/model";
import { ClientMessageRow } from "./client-message/row";
import { FoldedRowsProvider, useFoldedRows, type FoldedRows } from "./folded-rows";
import { isThreadRow, ThreadStreamRow } from "@/threads/thread-stream-row";
import type { ReadingRowReplacements } from "./reading-anchor";
import { readingPlaceStore } from "./reading-place-store";
import { isLoadedHistoryWithinAutoLoadBudget } from "./history-start-pagination";
import { useStreamHistoryWindow } from "./use-stream-history-window";
import { PluginMarkdownSurface } from "@/plugins/markdown-surface";
import { PluginTimelineItemView, useInstalledTimelineTransform } from "@/plugins/timeline";
import { PluginChatFooterItems, useInsidePluginChatFooter } from "@/plugins/chat-footer-items";
import { useInstalledPlugins } from "@/plugins/registry";

function renderLiveAuxiliaryNode(input: {
  pendingPermissions: ReactNode;
  turnFooter: ReactNode;
}): ReactNode {
  if (!input.pendingPermissions && !input.turnFooter) {
    return null;
  }
  return (
    <>
      {input.turnFooter}
      {input.pendingPermissions ? (
        <View style={stylesheet.contentWrapper}>
          <View style={stylesheet.listHeaderContent}>{input.pendingPermissions}</View>
        </View>
      ) : null}
    </>
  );
}

function renderPendingPermissionsNode(input: {
  pendingPermissions: PendingPermission[];
  client: DaemonClient | null;
}): ReactNode {
  if (input.pendingPermissions.length === 0) {
    return null;
  }
  return (
    <View style={stylesheet.permissionsContainer}>
      {input.pendingPermissions.map((permission) => (
        <PermissionRequestCard key={permission.key} permission={permission} client={input.client} />
      ))}
    </View>
  );
}

/**
 * Where a row sits in an opened turn: its summary line's row, a row inside the turn, or the
 * turn's last row. The rail runs through the gaps between them so the turn reads as one block.
 */
type TurnIndent = "none" | "openedHost" | "nested" | "lastNested";

function renderStreamItemWithTurnFooter(input: {
  content: ReactNode;
  layoutItem: StreamLayoutItem;
  turnIndent: TurnIndent;
  strategy: TurnContentStrategy;
  supportsTimelineCursor: boolean;
  onForkAssistantTurn?: AssistantTurnForkHandler;
  onJumpToUserMessage?: (itemId: string) => void;
  includeTurnFooter: boolean;
  supportsTurnMetrics?: boolean;
  agentModel?: string | null;
  sourceContext?: AssistantTurnSourceContext;
}): ReactNode {
  if (!input.content) {
    return null;
  }

  const footerHost = input.includeTurnFooter ? input.layoutItem.completedFooter : null;
  const footer = footerHost ? (
    <CompletedTurnFooterRow
      strategy={input.strategy}
      items={footerHost.items}
      timing={footerHost.timing}
      startIndex={footerHost.startIndex}
      turnMetrics={footerHost.turnMetrics}
      nextTurnCursor={input.layoutItem.belowItem?.timelineCursor}
      supportsTimelineCursor={input.supportsTimelineCursor}
      onForkAssistantTurn={input.onForkAssistantTurn}
      onJumpToUserMessage={input.onJumpToUserMessage}
      supportsTurnMetrics={input.supportsTurnMetrics}
      agentModel={input.agentModel}
      metrics={footerHost.metrics}
      sourceContext={input.sourceContext}
    />
  ) : null;
  const content = (
    <StreamItemWrapper
      itemId={input.layoutItem.item.id}
      gapBelow={input.layoutItem.gapBelow}
      turnIndent={input.turnIndent}
    >
      {input.content}
    </StreamItemWrapper>
  );

  if (input.layoutItem.frameOrder === "footer-then-content") {
    return (
      <>
        {footer}
        {content}
      </>
    );
  }

  return (
    <>
      {content}
      {footer}
    </>
  );
}

function renderListEmptyComponent(input: {
  renderModel: AgentStreamRenderModel;
  emptyStateStyle: StyleProp<ViewStyle>;
  emptyText: string;
}): ReactNode {
  if (
    input.renderModel.boundary.hasVirtualizedHistory ||
    input.renderModel.boundary.hasMountedHistory ||
    input.renderModel.boundary.hasLiveHead ||
    input.renderModel.auxiliary.pendingPermissions ||
    input.renderModel.auxiliary.turnFooter
  ) {
    return null;
  }

  return (
    <View style={input.emptyStateStyle}>
      <Text style={stylesheet.emptyStateText}>{input.emptyText}</Text>
    </View>
  );
}

export interface AgentStreamViewHandle {
  scrollToBottom(reason?: BottomAnchorLocalRequest["reason"]): void;
  scrollToItemId(itemId: string): void;
  prepareForViewportChange(): void;
}

/**
 * True when the active stream viewport synchronously pins cached history to the end before Frame 1
 * paints, so the host pane can render cached history visible on Commit 1 without a loading cover.
 */
export function hasSynchronousInitialStreamPlacement(): boolean {
  return !isWeb && getInitialEndPinMode() === "synchronous";
}

export interface AgentStreamViewProps {
  agentId: string;
  serverId?: string;
  workspace?: WorkspaceRef;
  context: AgentScreenAgent;
  streamItems: StreamItem[];
  streamHead?: StreamItem[];
  pendingPermissions: Map<string, PendingPermission>;
  pendingMessageSubmissions?: readonly PendingMessageSubmission[];
  turnPresentation: TurnPresentation;
  routeBottomAnchorRequest?: BottomAnchorRouteRequest | null;
  isAuthoritativeHistoryReady?: boolean;
  isInitialHistoryLoading?: boolean;
  revealInitialHistory?: boolean;
  suppressInitialHide?: boolean;
  /** When supplied, the host pane owns the full-pane initial-fill loading overlay. */
  onInitialHistoryVisibilityChange?: (visible: boolean) => void;
  /** Tail space required by a transparent overlay rendered at the bottom edge. */
  bottomOverlayTailClearance?: number;
  /** Bottom offset required for controls floating above that overlay. */
  bottomOverlayControlClearance?: number;
  toast?: ToastApi | null;
  onOpenWorkspaceFile?: (request: WorkspaceFileOpenRequest) => void;
  onOpenWorkspaceDirectory?: (directoryPath: string) => void;
  readOnly?: boolean;
  /**
   * `compact` drops per-turn Fork/copy/jump chrome, the live elapsed footer,
   * and the large footer inset so a small tile can show more stream text.
   * Default `full`.
   */
  chrome?: StreamChrome;
  historyPagination?: {
    hasOlder: boolean;
    isLoadingOlder: boolean;
    progressKey: string | null;
    onLoadOlder: () => boolean | Promise<boolean>;
  };
  /**
   * Enables the selection Ask popover (web): selecting stream text offers
   * Add to composer / Ask. Null or absent keeps the stream copy-only.
   */
}

const AGENT_CAPABILITY_FLAG_KEYS: (keyof AgentCapabilityFlags)[] = [
  "supportsStreaming",
  "supportsSessionPersistence",
  "supportsDynamicModes",
  "supportsMcpServers",
  "supportsReasoningStream",
  "supportsToolInvocations",
  "supportsRewindConversation",
  "supportsRewindFiles",
  "supportsRewindBoth",
];

const EMPTY_STREAM_HEAD: StreamItem[] = [];
const EMPTY_HISTORY_GAPS: TimelineGap[] = [];

// Stable identity: the strategy viewports key rows off this and re-create
// their scroll-to-message plumbing when its identity changes.
function streamItemKeyExtractor(item: StreamItem): string {
  return item.id;
}

/** The row the reader was at when this chat last unmounted, under its current id. */
function useLeftAtRowId(
  agentId: string | undefined,
  replacements: ReadingRowReplacements,
): string | null {
  const [rowId] = useState(() => (agentId ? readingPlaceStore.get(agentId)?.rowId : undefined));
  return rowId ? (replacements.get(rowId) ?? rowId) : null;
}

/** The workspace the stream is mounted in, else the one its agent record names. */
function resolveStreamWorkspaceId({
  context,
  workspace,
}: Pick<AgentStreamViewProps, "context" | "workspace">) {
  return workspace?.workspaceId ?? context.workspaceId;
}

/**
 * Where the stream's code blocks are. A read-only stream is a provider subagent's transcript,
 * whose ID names no agent, so its blocks are only in the workspace.
 */
function codeBlockPlace({
  agentId,
  context,
  workspace,
  readOnly,
}: Pick<AgentStreamViewProps, "agentId" | "context" | "workspace" | "readOnly">) {
  return {
    workspaceId: resolveStreamWorkspaceId({ context, workspace }),
    agentId: readOnly ? undefined : agentId,
  };
}

const EMPTY_PENDING_MESSAGE_SUBMISSIONS: readonly PendingMessageSubmission[] = [];

/** The source anchor a fork-mode draft submits with. */
function buildForkSource(
  sourceAgentId: string,
  boundary: AssistantTurnForkBoundary,
): WorkspaceDraftForkSource {
  return {
    sourceAgentId,
    ...(boundary.boundaryCursor ? { boundaryCursor: boundary.boundaryCursor } : {}),
    ...(boundary.boundaryMessageId ? { boundaryMessageId: boundary.boundaryMessageId } : {}),
  };
}

function resolveBottomOverlayControlOffset(clearance: number | undefined): number {
  return Math.max(16, clearance ?? 0);
}

/**
 * Owns the reader's turn disclosure. `expandedTurnHostIds` holds the turns the reader opened.
 * `unfoldedCallIds` holds call IDs from turns that ended while the reader had a tool call or
 * group open inside them: those turns stay as they ran, since folding would move the rows being
 * read. Scroll position never keeps a finished turn open; the reading anchor absorbs the fold.
 */
function useTurnCollapseControl(input: {
  agentId: string;
  toolCallExpansion: ReturnType<typeof useAgentToolCallExpansion>;
}) {
  const [expandedTurnHostIds, setExpandedTurnHostIds] = useState<ReadonlySet<string>>(new Set());
  const [unfoldedCallIds, setUnfoldedCallIds] = useState<ReadonlySet<string>>(new Set());
  const [trackedAgentId, setTrackedAgentId] = useState(input.agentId);
  const [trackedLiveTurn, setTrackedLiveTurn] = useState<LiveTurnInfo | null>(null);

  const syncLiveTurn = useCallback(
    (nextLiveTurn: LiveTurnInfo | null) => {
      if (trackedAgentId !== input.agentId) {
        setTrackedAgentId(input.agentId);
        setTrackedLiveTurn(nextLiveTurn);
        if (expandedTurnHostIds.size > 0) setExpandedTurnHostIds(new Set());
        if (unfoldedCallIds.size > 0) setUnfoldedCallIds(new Set());
        return;
      }
      if (trackedLiveTurn === null && nextLiveTurn === null) return;
      const sameRunningSegment =
        trackedLiveTurn !== null &&
        nextLiveTurn !== null &&
        (trackedLiveTurn.segmentKey === nextLiveTurn.segmentKey ||
          (trackedLiveTurn.callIds.length > 0 &&
            nextLiveTurn.callIds.includes(trackedLiveTurn.callIds[0]!)));
      if (!sameRunningSegment) {
        if (trackedLiveTurn && input.toolCallExpansion.hasOpenDisclosure(trackedLiveTurn.callIds)) {
          // Record the ended segment's own tool call IDs so it stays unfolded across both
          // steering (same runtime turnId) and later older-page prompt arrival, without leaking
          // onto a steered follow-up segment that inherits `turn:<turnId>`.
          const next = new Set(unfoldedCallIds);
          let changed = false;
          for (const callId of trackedLiveTurn.callIds) {
            if (!next.has(callId)) {
              next.add(callId);
              changed = true;
            }
          }
          if (changed) setUnfoldedCallIds(next);
        }
        setTrackedLiveTurn(nextLiveTurn);
        return;
      }
      if (
        trackedLiveTurn &&
        nextLiveTurn &&
        (trackedLiveTurn.segmentKey !== nextLiveTurn.segmentKey ||
          trackedLiveTurn.callIds.length !== nextLiveTurn.callIds.length)
      ) {
        setTrackedLiveTurn(nextLiveTurn);
      }
    },
    [
      expandedTurnHostIds,
      input.agentId,
      input.toolCallExpansion,
      trackedAgentId,
      trackedLiveTurn,
      unfoldedCallIds,
    ],
  );

  const setTurnExpanded = useCallback((hostId: string, expanded: boolean) => {
    setExpandedTurnHostIds((previous) => {
      if (previous.has(hostId) === expanded) return previous;
      const next = new Set(previous);
      if (expanded) next.add(hostId);
      else next.delete(hostId);
      return next;
    });
  }, []);

  return { expandedTurnHostIds, unfoldedCallIds, syncLiveTurn, setTurnExpanded };
}

// Keep entry/exit animations off on Android due to RN dispatchDraw crashes
// tracked in react-native-reanimated#8422.
const shouldDisableEntryExitAnimations = Platform.OS === "android";
const scrollIndicatorFadeIn = shouldDisableEntryExitAnimations ? undefined : FadeIn.duration(200);
const scrollIndicatorFadeOut = shouldDisableEntryExitAnimations ? undefined : FadeOut.duration(200);

function ScrollToBottomButton({
  nearBottom,
  isTimelineDetached,
  bottomOffset,
  onPress,
}: {
  nearBottom: NearBottom;
  isTimelineDetached: boolean;
  bottomOffset: number;
  onPress: () => void;
}) {
  const { t } = useTranslation();
  const isNearBottom = useIsNearBottom(nearBottom);
  const resourceSaver = useResourceSaver();
  const containerStyle = useMemo(
    () => [stylesheet.scrollToBottomContainer, { bottom: bottomOffset }],
    [bottomOffset],
  );
  if (isNearBottom && !isTimelineDetached) return null;
  return (
    <View style={containerStyle} dataSet={CHAT_COLUMN_RAIL_DATASET} pointerEvents="box-none">
      <Animated.View
        entering={resourceSaver ? undefined : scrollIndicatorFadeIn}
        exiting={resourceSaver ? undefined : scrollIndicatorFadeOut}
      >
        <Pressable
          style={[
            stylesheet.scrollToBottomButton,
            !resourceSaver && stylesheet.scrollToBottomShadow,
          ]}
          onPress={onPress}
          accessibilityRole="button"
          accessibilityLabel={t("agentStream.scrollToBottom")}
          testID="scroll-to-bottom-button"
        >
          <ChevronDown size={24} color={stylesheet.scrollToBottomIcon.color} />
        </Pressable>
      </Animated.View>
    </View>
  );
}

/** The stream's host: the one passed in, else the agent context's. */
function resolveStreamServerId(
  serverId: string | undefined,
  context: AgentStreamViewProps["context"],
): string {
  return serverId ?? context.serverId ?? "";
}

function resolveStreamWorkspaceRoot(context: AgentStreamViewProps["context"]): string {
  return context.cwd?.trim() || "";
}

/** What the reader opened in this chat, for its rows. */
function StreamThreads({
  permissions,
  ...layer
}: ComponentProps<typeof ThreadLayer> & {
  permissions: ComponentProps<typeof PermissionCardContext.Provider>["value"];
}) {
  return (
    <PermissionCardContext.Provider value={permissions}>
      <ThreadLayer {...layer} />
    </PermissionCardContext.Provider>
  );
}

function ExpansionProviders({
  toolCalls,
  userMessages,
  foldedRows,
  children,
}: {
  toolCalls: ContextType<typeof ToolCallExpansionContext>;
  userMessages: ContextType<typeof UserMessageExpansionContext>;
  foldedRows: FoldedRows;
  children: ReactNode;
}) {
  return (
    <ToolCallExpansionContext.Provider value={toolCalls}>
      <UserMessageExpansionContext.Provider value={userMessages}>
        <FoldedRowsProvider value={foldedRows}>{children}</FoldedRowsProvider>
      </UserMessageExpansionContext.Provider>
    </ToolCallExpansionContext.Provider>
  );
}

function hasLeadingPartialTurnSummary(items: readonly StreamItem[]): boolean {
  const first = items[0];
  return first?.kind === "turn_summary" && first.isPartial === true;
}

function resolveOlderHistoryProgressKey(
  remoteProgressKey: string | null,
  historyWindowStart: number,
  hasLocalHistory: boolean,
): string | null {
  if (hasLocalHistory) {
    return `${remoteProgressKey ?? "local"}:${historyWindowStart}`;
  }
  if (remoteProgressKey === null) {
    return null;
  }
  return `${remoteProgressKey}:${historyWindowStart}`;
}

const AgentStreamViewComponent = forwardRef<AgentStreamViewHandle, AgentStreamViewProps>(
  function AgentStreamView(
    {
      agentId,
      serverId,
      workspace,
      context,
      streamItems,
      streamHead: providedStreamHead,
      pendingPermissions,
      pendingMessageSubmissions = EMPTY_PENDING_MESSAGE_SUBMISSIONS,
      turnPresentation,
      routeBottomAnchorRequest = null,
      isAuthoritativeHistoryReady = true,
      isInitialHistoryLoading,
      revealInitialHistory,
      suppressInitialHide,
      onInitialHistoryVisibilityChange,
      bottomOverlayTailClearance = 0,
      bottomOverlayControlClearance,
      toast,
      onOpenWorkspaceFile,
      onOpenWorkspaceDirectory,
      readOnly = false,
      chrome = "full",
      historyPagination,
    },
    ref,
  ) {
    const turnChrome = resolveStreamTurnChrome({ chrome, readOnly });
    const turnFooterBottomSpacing = resolveTurnFooterBottomSpacing(turnChrome.density);
    const { t } = useTranslation();
    const resourceSaver = useResourceSaver();
    const autoExpandReasoning = useSettings((settings) => settings.autoExpandReasoning);
    const chatDisplay = useSettings((settings) => settings.chatDisplay);
    const contentMaxWidth = useSettings(resolveContentMaxWidth);
    const viewportRef = useRef<StreamViewportHandle | null>(null);
    const pendingClientMessageIds = useMemo(
      () => new Set(pendingMessageSubmissions.map((submission) => submission.clientMessageId)),
      [pendingMessageSubmissions],
    );
    const isMobile = useIsCompactFormFactor();
    const streamRenderStrategy = useMemo(
      () =>
        resolveStreamRenderStrategy({
          platform: Platform.OS,
          isMobileBreakpoint: isMobile,
        }),
      [isMobile],
    );
    const nearBottom = useNearBottom(agentId);
    const [expandedInlineToolCallIds, setExpandedInlineToolCallIds] = useState<Set<string>>(
      new Set(),
    );
    // The one per-device Mission Control verbose flag: machinery prompt rows
    // (status-ask nudges) render as a muted one-line placeholder ONLY in
    // verbose mode — never the raw prompt.
    const [verbose] = useMissionControlVerbose();
    const toolCallExpansion = useAgentToolCallExpansion(agentId);
    const userMessageExpansion = useAgentUserMessageExpansion(agentId);
    const expandedToolCallGroups = useExpandedToolCallGroups(toolCallExpansion);
    const resolvedServerId = resolveStreamServerId(serverId, context);
    const transformTimelineItem = useInstalledTimelineTransform(resolvedServerId);

    const client = useSessionStore((state) => state.sessions[resolvedServerId]?.client ?? null);
    const sessionStreamHead = useSessionStore((state) =>
      state.sessions[resolvedServerId]?.agentStreamHead?.get(agentId),
    );
    const streamHead = providedStreamHead ?? sessionStreamHead;
    const forkAgent = useForkAgent({ serverId: resolvedServerId, toast, readOnly });
    const supportsAgentForkContextCursor = useHostFeature(
      resolvedServerId,
      "agentForkContextCursor",
    );
    const supportsTurnMetrics = useHostFeature(resolvedServerId, "turnMetrics");
    const timelineEpoch = useSessionStore(
      (state) => state.sessions[resolvedServerId]?.agentTimelineCursor.get(agentId)?.epoch ?? null,
    );
    const timelineRewindSeq = useSessionStore((state) => {
      const rewind = state.sessions[resolvedServerId]?.agentTimelineLatestRewind.get(agentId);
      return rewind && rewind.epoch === timelineEpoch ? rewind.seq : null;
    });
    const isTimelineDetached = useSessionStore(
      (state) => state.sessions[resolvedServerId]?.agentTimelineHasNewer.get(agentId) === true,
    );

    const workspaceId = resolveStreamWorkspaceId({ context, workspace });
    const workspaceRoot = resolveStreamWorkspaceRoot(context);
    const toolCallImageSource = useMemo(
      () => ({ client, serverId: resolvedServerId, workspaceRoot }),
      [client, resolvedServerId, workspaceRoot],
    );
    const estimateStreamRowHeight = useCallback(
      (item: StreamItem, contentWidth: number | undefined) =>
        estimateStreamItemHeight({ item, contentMaxWidth: contentWidth ?? contentMaxWidth ?? 0 }),
      [contentMaxWidth],
    );
    const agentHistoryPagination = useLoadOlderAgentHistory({
      serverId: resolvedServerId,
      agentId,
      toast,
    });
    const paginationState = useMemo(
      () =>
        historyPagination
          ? {
              isLoadingOlder: historyPagination.isLoadingOlder,
              hasOlder: historyPagination.hasOlder,
              progressKey: historyPagination.progressKey,
              loadOlder: historyPagination.onLoadOlder,
              // An injected pagination (subagent panes) has no loaded-range
              // coverage, so it never has gaps.
              gaps: EMPTY_HISTORY_GAPS,
            }
          : {
              isLoadingOlder: agentHistoryPagination.isLoadingOlder,
              hasOlder: agentHistoryPagination.hasOlder,
              progressKey: agentHistoryPagination.progressKey,
              loadOlder: agentHistoryPagination.loadOlder,
              gaps: agentHistoryPagination.gaps,
            },
      [
        historyPagination,
        agentHistoryPagination.gaps,
        agentHistoryPagination.hasOlder,
        agentHistoryPagination.isLoadingOlder,
        agentHistoryPagination.loadOlder,
        agentHistoryPagination.progressKey,
      ],
    );
    const {
      isLoadingOlder: remoteIsLoadingOlder,
      hasOlder: remoteHasOlder,
      progressKey: remoteProgressKey,
      loadOlder: loadRemoteOlder,
      gaps: historyGaps,
    } = paginationState;

    const isActive = useRetainedPanelActive();
    const opensInBrowserEditor = useDesktopBrowserEditorUrl(resolvedServerId) !== null;
    const openInlineFilesSidebar = useStableEvent(() => {
      if (!workspace) {
        return;
      }
      openExplorerSidebarView({
        isCompact: isMobile,
        workspaceKey: workspace.key,
        view: "files",
      });
    });
    const openInlineFile = useStableEvent(
      (location: WorkspaceFileLocation, disposition: OpenFileDisposition) => {
        if (onOpenWorkspaceFile) {
          onOpenWorkspaceFile({ location, disposition });
        } else if (context.workspaceId) {
          navigateToWorkspace({
            serverId: resolvedServerId,
            workspaceId: context.workspaceId,
            target: createWorkspaceFileTabTarget(location),
          });
        }
        // VS Code takes focus for its own open; revealing the file in the
        // Files sidebar too would pull it back.
        if (opensInBrowserEditor || !workspace) {
          return;
        }
        void revealWorkspaceExplorerEntry(
          { workspace, workspaceRoot: workspaceRoot || null },
          location.path,
        );
        openInlineFilesSidebar();
      },
    );
    // Inside the workspace a folder goes to VS Code's Explorer when the host has VS Code Web.
    const openInlineDirectory = useStableEvent((directoryPath: string) => {
      if (opensInBrowserEditor && onOpenWorkspaceFile) {
        onOpenWorkspaceFile({ location: { path: directoryPath }, disposition: "preferred" });
        return;
      }
      const targetPath = workspaceRoot
        ? buildAbsoluteExplorerPath({ workspaceRoot, entryPath: directoryPath })
        : directoryPath;
      onOpenWorkspaceDirectory?.(targetPath);
    });
    // A folder outside the workspace opens in the Files sidebar as its browse root.
    const openInlineOutsideDirectory = useStableEvent((directoryPath: string) => {
      if (!workspace) {
        return;
      }
      usePanelStore.getState().setExplorerBrowseRoot(workspace.key, directoryPath);
      openInlineFilesSidebar();
    });
    const inlinePathOpener = useMemo(
      () =>
        createInlinePathOpener({
          workspaceRoot,
          resolveRelativeFiles: true,
          client,
          openFile: openInlineFile,
          openDirectory: openInlineDirectory,
          openOutsideDirectory: openInlineOutsideDirectory,
        }),
      [workspaceRoot, client, openInlineFile, openInlineDirectory, openInlineOutsideDirectory],
    );
    useEffect(() => {
      if (!isActive) inlinePathOpener.cancel();
      return () => inlinePathOpener.cancel();
    }, [inlinePathOpener, isActive]);
    const handleInlinePathPress = useStableEvent(
      (target: InlinePathTarget, disposition: OpenFileDisposition) => {
        if (isActive) void inlinePathOpener.open(target, disposition);
      },
    );

    const handleToolCallOpenFile = useStableEvent((filePath: string) => {
      handleInlinePathPress({ raw: filePath, path: filePath }, "preferred");
    });

    const handleForkAssistantTurn: AssistantTurnForkHandler = useStableEvent(
      async ({ target, boundary }) => {
        // Both targets go through `useForkAgent`, which preloads the
        // chat-history snapshot on the draft so the transcript is visible in
        // the composer before submit. A tab fork additionally carries a
        // forkSource so the draft submits through the fork RPC, letting the
        // daemon re-render the transcript from the source timeline at submit
        // time (same boundary, same rendering).
        await forkAgent({
          agentId,
          agent: context,
          workspaceId: context.workspaceId,
          target,
          boundary,
          ...(target === "tab" ? { forkSource: buildForkSource(agentId, boundary) } : {}),
        });
      },
    );

    // The in-flight turn forks with no boundary at all: `buildAgentForkContextAttachment`
    // walks back from the newest timeline row when neither boundary field is given, so the
    // fork carries everything up to now, including the response still streaming
    // in front of the user. An agent whose session the host copies forks through
    // the fork RPC, because the rendered chat has a length limit.
    const handleForkInFlightTurn: InFlightTurnForkHandler = useStableEvent(async (target) => {
      await forkAgent({
        agentId,
        agent: context,
        workspaceId: context.workspaceId,
        target,
        ...(target === "tab" && forkCopiesSession(context)
          ? { forkSource: { sourceAgentId: agentId } }
          : {}),
      });
    });

    // Freeze stream presentation while this tab slot is hidden to prevent offscreen
    // cell-window and turn-lifecycle renders from background agents.
    // When isActive flips back to true, the context change triggers a re-render and
    // the component reads the current (fresh) streamItems/streamHead from props.
    const effectiveStreamItems = useRetainedValue(streamItems, isActive);
    const effectiveStreamHead = useRetainedValue(streamHead, isActive);
    const effectiveTurnPresentation = useRetainedValue(turnPresentation, isActive);
    const isTurnActive = effectiveTurnPresentation.isActive;
    const turnCollapse = useTurnCollapseControl({
      agentId,
      toolCallExpansion,
    });
    const { expandedTurnHostIds, unfoldedCallIds } = turnCollapse;
    const pendingPermissionItems = useMemo(
      () => Array.from(pendingPermissions.values()).filter((perm) => perm.agentId === agentId),
      [pendingPermissions, agentId],
    );

    const presentStream = useMemo(() => createStreamPresentation(), []);
    const presentation = useMemo(
      () =>
        presentStream({
          tail: effectiveStreamItems,
          head: effectiveStreamHead ?? EMPTY_STREAM_HEAD,
          transform: transformTimelineItem,
          display: chatDisplay,
          autoExpandReasoning,
          expandedTurnHostIds,
          unfoldedCallIds,
          isTurnActive,
          gaps: historyGaps,
          activeTurnId: effectiveTurnPresentation.turnId,
          hasPendingPermission: pendingPermissionItems.length > 0,
          hasOlderHistory: remoteHasOlder,
        }),
      [
        presentStream,
        pendingPermissionItems.length,
        effectiveStreamItems,
        effectiveStreamHead,
        transformTimelineItem,
        chatDisplay,
        autoExpandReasoning,
        expandedTurnHostIds,
        unfoldedCallIds,
        isTurnActive,
        historyGaps,
        effectiveTurnPresentation.turnId,
        remoteHasOlder,
      ],
    );
    turnCollapse.syncLiveTurn(presentation.turns.liveTurn);
    const userAttribution = useUserAttribution(resolvedServerId, presentation);
    const leftAtRowId = useLeftAtRowId(
      routeBottomAnchorRequest?.agentId,
      presentation.readingRowReplacements,
    );
    const {
      start: historyWindowStart,
      hasLocalHistory,
      revealLoadedHistory,
      loadOlder,
    } = useStreamHistoryWindow({
      items: presentation.tail,
      loadRemoteOlder,
      openAtRowId: leftAtRowId,
    });
    const isLoadingOlder = remoteIsLoadingOlder;
    const hasOlder = hasLocalHistory || remoteHasOlder;
    const leadingPartialTurn = hasLeadingPartialTurnSummary(presentation.tail);
    const canAutoLoadOlderHistory = useMemo(
      () => !leadingPartialTurn && isLoadedHistoryWithinAutoLoadBudget(effectiveStreamItems),
      [effectiveStreamItems, leadingPartialTurn],
    );
    const progressKey = resolveOlderHistoryProgressKey(
      remoteProgressKey,
      historyWindowStart,
      hasLocalHistory,
    );
    const gapByAnchorId = useMemo(
      () => anchorHistoryGaps(presentation.tail, historyGaps),
      [historyGaps, presentation.tail],
    );
    const { loadGap, loadingGapStart } = agentHistoryPagination;
    const handleLoadGap = useCallback(
      (gap: TimelineGap) => {
        void loadGap(gap);
      },
      [loadGap],
    );

    const baseRenderModel = useMemo(() => {
      return buildAgentStreamRenderModel({
        isTurnActive,
        activeTurnStartedAt: effectiveTurnPresentation.startedAt,
        tail: presentation.tail,
        head: presentation.head,
        platform: isWeb ? "web" : "native",
        isMobileBreakpoint: isMobile,
        historyStart: historyWindowStart,
        resourceSaver,
      });
    }, [
      resourceSaver,
      isMobile,
      isTurnActive,
      presentation.head,
      presentation.tail,
      effectiveTurnPresentation.startedAt,
      historyWindowStart,
    ]);
    const streamLayout = useMemo(
      () =>
        layoutStream({
          strategy: streamRenderStrategy,
          isTurnActive,
          history: baseRenderModel.history,
          liveHead: baseRenderModel.segments.liveHead,
          timingByItemId: baseRenderModel.turnTiming.byItemId,
        }),
      [
        baseRenderModel.history,
        baseRenderModel.segments.liveHead,
        baseRenderModel.turnTiming.byItemId,
        isTurnActive,
        streamRenderStrategy,
      ],
    );
    const handleTimelineHistoryLoadError = useCallback(() => {
      toast?.error(t("agentStream.historyLoadFailed"));
    }, [t, toast]);
    // Chat find and the chat outline address messages, and an assistant message is a
    // group of block rows, so these hold message ids and never row ids. Only the head
    // changes per streamed delta, so the history set is keyed on mounted history alone.
    const mountedHistoryMessageIds = useMemo(
      () => new Set(baseRenderModel.history.map(getStreamItemMessageId)),
      [baseRenderModel.history],
    );
    const mountedMessageIds = useMemo(() => {
      const liveHeadMessageIds = new Set(
        baseRenderModel.segments.liveHead.map(getStreamItemMessageId),
      );
      return {
        has: (messageId: string) =>
          mountedHistoryMessageIds.has(messageId) || liveHeadMessageIds.has(messageId),
      };
    }, [baseRenderModel.segments.liveHead, mountedHistoryMessageIds]);
    const foldedRows = useFoldedRows();
    // The one-line row that holds a message, which shows its text only while it is open.
    const foldedRowByMessageId = useMemo(() => {
      const rows = new Map<string, string>();
      for (const item of [...presentation.tail, ...presentation.head]) {
        if (item.kind === "voice_call") {
          for (const line of item.lines) if (line.voiceMirrorKind) rows.set(line.id, item.id);
        } else if (voiceTaskRequest(item) !== null || clientMessageLine(item)) {
          rows.set(item.id, item.id);
        }
      }
      return rows;
    }, [presentation.head, presentation.tail]);
    const visibleMessageIds = useMemo(
      () => ({
        has: (messageId: string) => {
          const foldedRow = foldedRowByMessageId.get(messageId);
          return foldedRow === undefined
            ? mountedMessageIds.has(messageId)
            : mountedMessageIds.has(foldedRow) && foldedRows.isOpen(foldedRow);
        },
      }),
      [mountedMessageIds, foldedRowByMessageId, foldedRows],
    );
    const outlineRail = useChatOutlineRail();
    const outlineInset = outlineRail.inset;
    const chatOutline = useChatOutline({
      agentId,
      serverId: resolvedServerId,
      timelineEpoch,
      tail: effectiveStreamItems,
      head: effectiveStreamHead,
      enabled: outlineRail.enabled,
      viewportRef,
      onJumpError: handleTimelineHistoryLoadError,
      mountedHistoryMessageIds,
      revealLoadedMessage: revealLoadedHistory,
    });

    useImperativeHandle(
      ref,
      () => ({
        scrollToBottom(reason = "jump-to-bottom") {
          viewportRef.current?.scrollToBottom(reason);
        },
        scrollToItemId(itemId: string) {
          viewportRef.current?.scrollToMessage?.(itemId);
        },
        prepareForViewportChange() {
          viewportRef.current?.prepareForViewportChange();
        },
      }),
      [],
    );

    const scrollToBottom = useCallback(() => {
      if (!isTimelineDetached) {
        viewportRef.current?.scrollToBottom("jump-to-bottom");
        return;
      }
      void returnToTimelineTail({
        fetchTail: () =>
          getHostRuntimeStore().fetchAgentTimeline(resolvedServerId, agentId, {
            ...planTimelineTailFetch(),
          }),
        scrollToBottom: () => viewportRef.current?.scrollToBottom("jump-to-bottom"),
        onError: handleTimelineHistoryLoadError,
      });
    }, [agentId, handleTimelineHistoryLoadError, isTimelineDetached, resolvedServerId]);

    const jumpToUserMessage = useCallback((itemId: string) => {
      viewportRef.current?.scrollToMessage?.(itemId);
    }, []);

    const setInlineDetailsExpanded = useCallback(
      (itemId: string, expanded: boolean) => {
        if (!streamRenderStrategy.shouldDisableParentScrollOnInlineDetailsExpansion()) {
          return;
        }
        setExpandedInlineToolCallIds((previous) => {
          const next = new Set(previous);
          if (expanded) {
            next.add(itemId);
          } else {
            next.delete(itemId);
          }
          return next;
        });
      },
      [streamRenderStrategy],
    );

    // The summary line holds its row around this; chat find opens a turn without a hold.
    const { setTurnExpanded } = turnCollapse;
    // Chat find reveals a match inside a collapsed turn by opening the turn first.
    const revealLoadedMessage = useStableEvent((messageId: string): boolean => {
      const foldedRow = foldedRowByMessageId.get(messageId);
      if (foldedRow !== undefined) {
        const isClosed = !foldedRows.isOpen(foldedRow);
        foldedRows.setOpen(foldedRow, true);
        return isClosed || revealLoadedHistory(foldedRow);
      }
      const disclosureKey = presentation.turns.disclosureKeyByFoldedMessageId.get(messageId);
      if (disclosureKey && !expandedTurnHostIds.has(disclosureKey)) {
        setTurnExpanded(disclosureKey, true);
        return true;
      }
      return revealLoadedHistory(messageId);
    });
    // Read through a stable event so a collapse rerun does not change the renderer identity;
    // nested rows are revised through `historyRowRevision`.
    const getTurnIndent = useStableEvent((layoutItem: StreamLayoutItem): TurnIndent => {
      const { nestedItemIds } = presentation.turns;
      const { item } = layoutItem;
      if (nestedItemIds.has(item.id)) {
        const below = layoutItem.belowItem;
        return below && nestedItemIds.has(below.id) ? "nested" : "lastNested";
      }
      return item.kind === "turn_summary" && item.expanded ? "openedHost" : "none";
    });

    const setToolCallGroupExpanded = toolCallExpansion.setGroupExpanded;

    // Groups without a choice follow the turn: open while the agent is still working in
    // them, folded once that run of work ends.
    const isToolCallGroupExpanded = useCallback(
      (group: ToolCallDetailGroup) =>
        expandedToolCallGroups.isExpanded(group.run.id, !isMobile && !group.run.isSealed),
      [expandedToolCallGroups, isMobile],
    );

    const activeSegmentStartSeq = useSessionStore(
      (state) =>
        state.sessions[resolvedServerId]?.agentTimelineCursor.get(agentId)?.activeSegmentStartSeq ??
        0,
    );

    const renderUserMessageItem = useCallback(
      (layoutItem: StreamLayoutItem, item: Extract<StreamItem, { kind: "user_message" }>) => {
        // Machinery rows (status asks) are the daemon's prompts,
        // not user prose: verbose mode shows a muted one-line placeholder so
        // the row stays auditable without leaking the raw prompt text; normal
        // mode renders nothing (matching the pre-row behavior — steers were
        // never visible in the chat).
        if (item.classification === "machinery") {
          return verbose ? <MachineryMessageRow timestamp={item.timestamp.getTime()} /> : null;
        }
        const request = voiceTaskRequest(item);
        if (request !== null) return <VoiceTaskRow item={item} request={request} />;
        // `<paseo-system>` envelopes (fleet digests, schedule fires, notify-on-
        // finish) are system-injected context, not user prose: render them as
        // the same collapsed divider the Mission Control thread uses so the
        // raw envelope text never leaks into any transcript.
        if (isPaseoSystemMessage(item.text)) {
          return <PaseoSystemRow text={item.text} timestamp={item.timestamp.getTime()} />;
        }
        const canRewindPrompt = isPromptInActiveSegment(item.timelineCursor, activeSegmentStartSeq);
        const attribution = userAttribution.describe(
          item,
          layoutItem.aboveItem?.kind === "user_message" ? layoutItem.aboveItem : null,
          layoutItem.belowItem?.kind === "user_message" ? layoutItem.belowItem : null,
        );
        const line = clientMessageLine(item);
        const message = (
          <>
            <ThreadMarks messageId={getStreamItemMessageId(item)} />
            <UserMessage
              itemId={item.id}
              isWhole={line !== null}
              serverId={resolvedServerId}
              agentId={agentId}
              messageId={item.messageId}
              message={item.text}
              topicLink={item.topicLink}
              sender={item.sender}
              author={attribution.author}
              images={item.images}
              attachments={item.attachments}
              timestamp={item.timestamp.getTime()}
              capabilities={canRewindPrompt ? context.capabilities : undefined}
              client={client}
              isFirstInGroup={layoutItem.isFirstInUserGroup || attribution.startsRun}
              isLastInGroup={layoutItem.isLastInUserGroup || attribution.endsRun}
              isPending={
                item.clientMessageId !== undefined &&
                pendingClientMessageIds.has(item.clientMessageId)
              }
            />
          </>
        );
        if (!line) return message;
        return (
          <ClientMessageRow rowId={item.id} line={line}>
            {message}
          </ClientMessageRow>
        );
      },
      [
        activeSegmentStartSeq,
        context.capabilities,
        agentId,
        client,
        pendingClientMessageIds,
        resolvedServerId,
        verbose,
        userAttribution,
      ],
    );

    const renderWithFileLinks = useCallback(
      (children: ReactNode) => (
        <AssistantFileLinkResolverProvider
          client={client}
          serverId={resolvedServerId}
          workspace={workspace}
          workspaceRoot={workspaceRoot}
          onOpenWorkspaceFile={handleInlinePathPress}
          toast={toast}
        >
          {children}
        </AssistantFileLinkResolverProvider>
      ),
      [client, handleInlinePathPress, resolvedServerId, toast, workspace, workspaceRoot],
    );

    const renderAssistantMessageItem = useCallback(
      (layoutItem: StreamLayoutItem, item: Extract<StreamItem, { kind: "assistant_message" }>) => {
        return renderWithFileLinks(
          <>
            <ThreadMarks messageId={getStreamItemMessageId(item)} />
            <ChatFindExpansion messageId={getStreamItemMessageId(item)}>
              {(renderFullContent) => (
                <MessageSelectionMenu item={item}>
                  {(selectionActions) => (
                    <AssistantMessage
                      renderFullContent={renderFullContent}
                      occurrenceKey={createAssistantImageOccurrenceKey({
                        agentId,
                        itemId: item.id,
                      })}
                      message={item.text}
                      timestamp={item.timestamp.getTime()}
                      workspaceRoot={workspaceRoot}
                      serverId={resolvedServerId}
                      client={client}
                      spacing={layoutItem.assistantSpacing}
                      phase={layoutItem.phase}
                      selectionActions={selectionActions}
                    />
                  )}
                </MessageSelectionMenu>
              )}
            </ChatFindExpansion>
          </>,
        );
      },
      [agentId, client, renderWithFileLinks, resolvedServerId, workspaceRoot],
    );

    const renderSingleToolCallItem = useCallback(
      (
        item: Extract<StreamItem, { kind: "tool_call" }>,
        isLastInSequence: boolean,
        options: { maxDetailHeight?: number; standalone?: boolean; autoExpanded?: boolean } = {},
      ) => {
        const { payload } = item;

        if (payload.source === "agent") {
          const data = payload.data;

          if (
            data.name === "speak" &&
            data.detail.type === "unknown" &&
            typeof data.detail.input === "string" &&
            data.detail.input.trim()
          ) {
            return (
              <SpeakMessage message={data.detail.input} timestamp={item.timestamp.getTime()} />
            );
          }

          if (isStatusReportToolCall(item)) {
            return <StatusReportCard detail={data.detail} />;
          }

          if (isAgentToolCallItem(item) && isThreadRow(item)) {
            return (
              <ThreadStreamRow
                item={item}
                serverId={resolvedServerId}
                workspaceId={context.workspaceId ?? null}
                isLastInSequence={isLastInSequence}
              />
            );
          }

          if (isSecretCardToolCall(item)) {
            return <SecretCard detail={data.detail} serverId={resolvedServerId} />;
          }

          if (isShowPageToolCall(item)) {
            return (
              <ShowPageCard
                detail={data.detail}
                status={data.status}
                serverId={resolvedServerId}
                itemId={item.id}
                agentId={agentId}
                shownAt={item.timestamp}
                stateKey={`${resolvedServerId}:${agentId}:${item.id}`}
              />
            );
          }

          return (
            <ToolCallSlot
              itemId={item.id}
              agentId={agentId}
              itemTimestampMs={item.timestamp.getTime()}
              onInlineDetailsExpandedChangeByItemId={setInlineDetailsExpanded}
              toolName={data.name}
              mcp={data.mcp}
              error={data.error}
              status={data.status}
              detail={data.detail}
              cwd={context.cwd}
              serverId={resolvedServerId}
              metadata={data.metadata}
              isLastInSequence={isLastInSequence}
              onOpenFilePath={handleToolCallOpenFile}
              standalone={options.standalone}
              maxDetailHeight={options.maxDetailHeight}
              autoExpanded={options.autoExpanded}
            />
          );
        }

        const data = payload.data;
        return (
          <ToolCallSlot
            itemId={item.id}
            agentId={agentId}
            itemTimestampMs={item.timestamp.getTime()}
            onInlineDetailsExpandedChangeByItemId={setInlineDetailsExpanded}
            toolName={data.toolName}
            args={data.arguments}
            result={data.result}
            status={data.status}
            isLastInSequence={isLastInSequence}
            onOpenFilePath={handleToolCallOpenFile}
            standalone={options.standalone}
            maxDetailHeight={options.maxDetailHeight}
            autoExpanded={options.autoExpanded}
          />
        );
      },
      [
        agentId,
        context.cwd,
        context.workspaceId,
        resolvedServerId,
        setInlineDetailsExpanded,
        handleToolCallOpenFile,
      ],
    );

    // Read through a stable event so live group updates do not change the renderer identity
    // every tick; history hosts whose group changed are revised through `historyRowRevision`.
    const getToolCallGroup = useStableEvent((hostId: string) =>
      presentation.groupsByHostId.get(hostId),
    );
    const renderToolCallItem = useCallback(
      (
        layoutItem: StreamLayoutItem,
        item: Extract<StreamItem, { kind: "tool_call" | "thought" }>,
      ) => {
        const group = getToolCallGroup(item.id);
        // Alone, a thread's row opens the thread; there is nothing to summarize or unfold.
        if (
          isAgentToolCallItem(item) &&
          isThreadRow(item) &&
          (group?.run.calls.length ?? 1) === 1
        ) {
          return renderSingleToolCallItem(item, layoutItem.isLastInToolSequence);
        }
        // Standalone non-groupable tool calls (`plan`, `speak`) keep their dedicated renderers in `renderSingleToolCallItem`.
        if (
          !group &&
          item.kind === "tool_call" &&
          !isGroupableToolCall(item, autoExpandReasoning)
        ) {
          return renderSingleToolCallItem(item, layoutItem.isLastInToolSequence);
        }
        const expanded = group ? isToolCallGroupExpanded(group) : false;
        // While the run is live, the step it is on shows its details and every earlier
        // step folds; the whole group folds once the run ends (reply text or turn end).
        const liveCallId = group && !group.run.isSealed ? group.run.latest.id : null;
        const autoExpandedFor = (id: string) =>
          liveCallId === null ? undefined : id === liveCallId;
        return (
          <ToolCallRunRow
            item={item}
            group={group}
            isGroupExpanded={expanded}
            isLastInSequence={layoutItem.isLastInToolSequence}
            cwd={context.cwd}
            serverId={resolvedServerId}
            autoExpandReasoning={autoExpandReasoning}
            // A lone thought (no tool call in its run yet) is the live step while it
            // streams, so it shows open until it finishes.
            autoExpanded={
              !group && item.kind === "thought" && item.status === "loading" ? true : undefined
            }
            onGroupExpandedChange={setToolCallGroupExpanded}
            onOpenFilePath={handleToolCallOpenFile}
            onInlineDetailsExpandedChangeByItemId={setInlineDetailsExpanded}
          >
            {group && expanded
              ? group.run.calls.map((call, index) => (
                  <React.Fragment key={call.id}>
                    {call.kind === "thought" ? (
                      // Reasoning is grouped only while Expand thinking is off, so an opened
                      // group shows each settled thought as a closed row like any other call.
                      <ThoughtSlot
                        itemId={call.id}
                        text={call.text}
                        status={call.status}
                        isLastInSequence={index === group.run.calls.length - 1}
                        defaultExpanded={false}
                        autoExpanded={autoExpandedFor(call.id)}
                        maxDetailHeight={TOOL_CALL_RUN_DETAIL_MAX_HEIGHT}
                        standalone={false}
                        onInlineDetailsExpandedChangeByItemId={setInlineDetailsExpanded}
                      />
                    ) : (
                      renderSingleToolCallItem(call, index === group.run.calls.length - 1, {
                        maxDetailHeight: TOOL_CALL_RUN_DETAIL_MAX_HEIGHT,
                        standalone: false,
                        autoExpanded: autoExpandedFor(call.id),
                      })
                    )}
                  </React.Fragment>
                ))
              : null}
          </ToolCallRunRow>
        );
      },
      [
        autoExpandReasoning,
        context.cwd,
        isToolCallGroupExpanded,
        getToolCallGroup,
        handleToolCallOpenFile,
        renderSingleToolCallItem,
        resolvedServerId,
        setInlineDetailsExpanded,
        setToolCallGroupExpanded,
      ],
    );

    const renderStreamItemContent = useCallback(
      (item: StreamItem, layoutItem: StreamLayoutItem) => {
        switch (item.kind) {
          case "user_message":
            return renderUserMessageItem(layoutItem, item);

          case "assistant_message":
            return renderAssistantMessageItem(layoutItem, item);

          case "thought":
            return renderToolCallItem(layoutItem, item);

          case "tool_call":
            return renderToolCallItem(layoutItem, item);

          case "turn_summary":
            return <TurnSummaryLine item={item} onExpandedChange={setTurnExpanded} />;

          case "voice_call":
            return <VoiceCallRow item={item} />;

          case "notification":
            return <Notification level={item.level} message={item.message} />;

          case "todo_list":
            return <TodoListCard items={item.items} activity={item.activity} />;

          case "compaction":
            return (
              <CompactionMarker
                status={item.status}
                trigger={item.trigger}
                preTokens={item.preTokens}
              />
            );
          case "ai_review_decision":
            return (
              <AiReviewDecision
                decision={item.decision}
                toolName={item.toolName}
                reason={item.reason}
              />
            );

          case "provider_switch":
            return (
              <ProviderSwitchMarker
                serverId={resolvedServerId}
                fromProvider={item.fromProvider}
                toProvider={item.toProvider}
                fromModel={item.fromModel}
                toModel={item.toModel}
                context={item.context}
              />
            );

          case "plugin":
            return renderWithFileLinks(
              <PluginTimelineItemView
                agentId={agentId}
                workspaceId={workspaceId}
                item={item}
                serverId={resolvedServerId}
              />,
            );

          default:
            return null;
        }
      },
      [
        agentId,
        renderUserMessageItem,
        renderAssistantMessageItem,
        renderToolCallItem,
        renderWithFileLinks,
        setTurnExpanded,
        resolvedServerId,
        workspaceId,
      ],
    );

    const bottomTurnFooterHost = streamLayout.auxiliaryTurnFooter;

    // Keyed on its values: `context` is a new object on every agent update, and a new source
    // context changes the renderer, which would render every history row again.
    const sourceServerId = context.serverId ?? serverId;
    const sourceProjectKey = context.projectPlacement?.projectKey;
    const sourceContext = useMemo(
      () => ({
        agentId,
        serverId: sourceServerId,
        cwd: context.cwd,
        projectKey: sourceProjectKey,
      }),
      [agentId, sourceServerId, context.cwd, sourceProjectKey],
    );
    const renderStreamItem = useCallback<RenderStreamItem>(
      (item, layoutItem) => {
        const rendered = renderStreamItemContent(item, layoutItem);
        const content =
          item.kind === "user_message" ||
          item.kind === "assistant_message" ||
          item.kind === "plugin" ? (
            <TopicMessage serverId={resolvedServerId} agentId={agentId} item={item}>
              {rendered}
            </TopicMessage>
          ) : (
            rendered
          );
        const row = renderStreamItemWithTurnFooter({
          content,
          layoutItem,
          turnIndent: getTurnIndent(layoutItem),
          strategy: streamRenderStrategy,
          supportsTimelineCursor: supportsAgentForkContextCursor,
          onForkAssistantTurn: turnChrome.suppressTurnActions ? undefined : handleForkAssistantTurn,
          onJumpToUserMessage: jumpToUserMessage,
          includeTurnFooter: turnChrome.includeTurnFooter,
          supportsTurnMetrics,
          agentModel: context.model,
          sourceContext,
        });
        const gap = gapByAnchorId.get(layoutItem.item.id);
        if (!gap) return row;
        return (
          <>
            {row}
            <HistoryGapRow
              gap={gap}
              loading={loadingGapStart === gap.startSeq}
              onLoad={handleLoadGap}
            />
          </>
        );
      },
      [
        context.model,
        agentId,
        resolvedServerId,
        gapByAnchorId,
        getTurnIndent,
        handleForkAssistantTurn,
        handleLoadGap,
        jumpToUserMessage,
        loadingGapStart,
        renderStreamItemContent,
        streamRenderStrategy,
        supportsAgentForkContextCursor,
        supportsTurnMetrics,
        turnChrome.includeTurnFooter,
        turnChrome.suppressTurnActions,
        sourceContext,
      ],
    );

    const renderPermissions = useCallback(
      (permissions: PendingPermission[]) =>
        renderPendingPermissionsNode({ pendingPermissions: permissions, client }),
      [client],
    );
    const pendingPermissionsNode = useMemo(
      () =>
        renderPendingPermissionsNode({
          pendingPermissions: pendingPermissionItems,
          client,
        }),
      [client, pendingPermissionItems],
    );
    const turnFooterNode = useMemo(
      () =>
        turnChrome.includeTurnFooter && (isTurnActive || bottomTurnFooterHost) ? (
          <TurnFooter
            isRunning={isTurnActive}
            inFlightTurnStartedAt={baseRenderModel.turnTiming.runningStartedAt}
            host={bottomTurnFooterHost}
            strategy={streamRenderStrategy}
            supportsTimelineCursor={supportsAgentForkContextCursor}
            onForkAssistantTurn={
              turnChrome.suppressTurnActions ? undefined : handleForkAssistantTurn
            }
            onJumpToUserMessage={jumpToUserMessage}
            onForkInFlightTurn={turnChrome.suppressTurnActions ? undefined : handleForkInFlightTurn}
            density={turnChrome.density}
            supportsTurnMetrics={supportsTurnMetrics}
            agentModel={context.model}
            sourceContext={sourceContext}
          />
        ) : null,
      [
        handleForkAssistantTurn,
        handleForkInFlightTurn,
        jumpToUserMessage,
        turnChrome.density,
        turnChrome.includeTurnFooter,
        turnChrome.suppressTurnActions,
        isTurnActive,
        baseRenderModel.turnTiming.runningStartedAt,
        bottomTurnFooterHost,
        streamRenderStrategy,
        supportsAgentForkContextCursor,
        supportsTurnMetrics,
        context.model,
        sourceContext,
      ],
    );
    const renderModel = useMemo<AgentStreamRenderModel>(() => {
      return {
        ...baseRenderModel,
        boundary: baseRenderModel.boundary,
        auxiliary: {
          pendingPermissions: pendingPermissionsNode,
          turnFooter: turnFooterNode,
        },
      };
    }, [baseRenderModel, pendingPermissionsNode, turnFooterNode]);

    const emptyStateStyle = useMemo(() => [stylesheet.emptyState, stylesheet.contentWrapper], []);
    const scrollToBottomOffset = resolveBottomOverlayControlOffset(bottomOverlayControlClearance);
    const listEmptyComponent = useMemo(
      () =>
        renderListEmptyComponent({
          renderModel,
          emptyStateStyle,
          emptyText: t("agentStream.empty"),
        }),
      [renderModel, emptyStateStyle, t],
    );

    const { boundary, auxiliary } = renderModel;

    const layoutHistoryItemById = useMemo(() => {
      const itemById = new Map<string, StreamLayoutItem>();
      for (const item of streamLayout.history) {
        itemById.set(item.item.id, item);
      }
      return itemById;
    }, [streamLayout.history]);

    const layoutLiveHeadItemById = useMemo(() => {
      const itemById = new Map<string, StreamLayoutItem>();
      for (const item of streamLayout.liveHead) {
        itemById.set(item.item.id, item);
      }
      return itemById;
    }, [streamLayout.liveHead]);

    const voiceRuntime = useVoiceRuntimeOptional();
    // The reading row is the first one at the top of the screen. Live voice reads what is there
    // when the user refers to it; scroll metrics update near-bottom first, so it is current.
    const handleReadingPositionChange = useStableEvent((rowId: string | null) => {
      const row =
        rowId === null
          ? undefined
          : (layoutHistoryItemById.get(rowId) ?? layoutLiveHeadItemById.get(rowId));
      const seq = row?.item.timelineCursor?.seq ?? null;
      chatOutline.reportReadingPosition(seq);
      if (resolvedServerId) {
        voiceRuntime?.reportChatView(resolvedServerId, agentId, {
          seq,
          atLatest: nearBottom.get(),
        });
      }
    });

    const renderHistoryRow = useCallback(
      (item: StreamItem) =>
        renderStreamRow({
          item,
          layoutItemById: layoutHistoryItemById,
          renderStreamItem,
          viewportRef,
        }),
      [layoutHistoryItemById, renderStreamItem],
    );

    const renderHistoryVirtualizedRow = useCallback<
      StreamSegmentRenderers["renderHistoryVirtualizedRow"]
    >((item) => renderHistoryRow(item), [renderHistoryRow]);
    const renderHistoryMountedRow = useCallback<StreamSegmentRenderers["renderHistoryMountedRow"]>(
      (item) => renderHistoryRow(item),
      [renderHistoryRow],
    );
    // useStableEvent keeps the function reference stable across flushes.
    // layoutLiveHeadItemById and renderStreamItem are read from the ref at call time,
    // so the live-head render always uses the latest layout without causing renderers
    // to be a new object on every text-chunk flush.
    const renderLiveHeadRow: StreamSegmentRenderers["renderLiveHeadRow"] = useStableEvent(
      (item: StreamItem) =>
        renderStreamRow({
          item,
          layoutItemById: layoutLiveHeadItemById,
          renderStreamItem,
          viewportRef,
        }),
    );
    const insideChatFooter = useInsidePluginChatFooter();
    const hasChatFooterItems = useInstalledPlugins().some(
      (plugin) => plugin.serverId === resolvedServerId && plugin.chatFooterItems.length > 0,
    );
    const pluginFooters = useMemo(
      () =>
        !readOnly && !insideChatFooter && hasChatFooterItems ? (
          <PluginChatFooterItems
            agentId={agentId}
            workspaceId={workspaceId}
            serverId={resolvedServerId}
          />
        ) : null,
      [readOnly, insideChatFooter, hasChatFooterItems, agentId, workspaceId, resolvedServerId],
    );
    const renderLiveAuxiliary = useCallback<StreamSegmentRenderers["renderLiveAuxiliary"]>(
      () =>
        renderLiveAuxiliaryNode({
          pendingPermissions: auxiliary.pendingPermissions,
          turnFooter: auxiliary.turnFooter,
        }),
      [auxiliary.pendingPermissions, auxiliary.turnFooter],
    );
    // Padding under the content, not a footer row: an idle chat then has no footer to lay out.
    const bottomOverlayInset = resolveBottomOverlayTailInset({
      requiredTailClearance: bottomOverlayTailClearance,
      existingTailSpacing:
        auxiliary.turnFooter && !auxiliary.pendingPermissions ? turnFooterBottomSpacing : 0,
    });

    const renderers = useMemo<StreamSegmentRenderers>(
      () => ({
        renderHistoryVirtualizedRow,
        renderHistoryMountedRow,
        renderLiveHeadRow,
        renderLiveAuxiliary,
      }),
      [
        renderHistoryVirtualizedRow,
        renderHistoryMountedRow,
        renderLiveHeadRow,
        renderLiveAuxiliary,
      ],
    );

    const streamScrollEnabled =
      !streamRenderStrategy.shouldDisableParentScrollOnInlineDetailsExpansion() ||
      expandedInlineToolCallIds.size === 0;
    const { nestedItemIds } = presentation.turns;
    const historyRowRevision = useMemo(
      () => ({
        contentById: {
          has: (id: string) => presentation.historyGroupUpdatesByHostId.has(id),
        },
        displayStateById: {
          // An opened lone call also marks its future group open; that row stays unrevised
          // until a group actually forms there.
          has: (id: string) =>
            (expandedToolCallGroups.hasChoice(id) && getToolCallGroup(id) !== undefined) ||
            nestedItemIds.has(id),
        },
        globalDisplayState: isMobile,
      }),
      [
        expandedToolCallGroups,
        getToolCallGroup,
        isMobile,
        nestedItemIds,
        presentation.historyGroupUpdatesByHostId,
      ],
    );

    const findItems = useMemo(
      () => [...effectiveStreamItems, ...(effectiveStreamHead ?? [])],
      [effectiveStreamItems, effectiveStreamHead],
    );
    useRevealTopic({
      serverId: resolvedServerId,
      agentId,
      epoch: timelineEpoch,
      items: findItems,
      viewportRef,
      revealLoadedMessage,
      visibleMessageIds,
      scrollToBottom,
      // A cached window is replaced when the first authoritative tail lands.
      active: isActive && isAuthoritativeHistoryReady,
    });
    const streamRows = (
      <ExpansionProviders
        toolCalls={toolCallExpansion}
        userMessages={userMessageExpansion}
        foldedRows={foldedRows}
      >
        {streamRenderStrategy.render({
          readingRowReplacements: presentation.readingRowReplacements,
          agentId,
          segments: renderModel.segments,
          historyRowRevision,
          liveHeadRowRevision: expandedToolCallGroups,
          boundary,
          renderers,
          listEmptyComponent,
          pluginFooters,
          viewportRef,
          routeBottomAnchorRequest,
          isAuthoritativeHistoryReady,
          isInitialHistoryLoading,
          revealInitialHistory,
          suppressInitialHide,
          onInitialHistoryVisibilityChange,
          onNearBottomChange: nearBottom.set,
          onReadingPositionChange: handleReadingPositionChange,
          onNearHistoryStart: loadOlder,
          isLoadingOlderHistory: isLoadingOlder,
          hasOlderHistory: hasOlder,
          canAutoLoadOlderHistory,
          olderHistoryProgressKey: progressKey,
          scrollEnabled: streamScrollEnabled,
          listStyle: stylesheet.list,
          baseListContentContainerStyle: isMobile
            ? stylesheet.listContentContainerCompact
            : stylesheet.listContentContainerWide,
          forwardListContentContainerStyle: stylesheet.forwardListContentContainer,
          keyExtractor: streamItemKeyExtractor,
          estimateItemSize: estimateStreamRowHeight,
          contentMaxWidth,
          outlineInset,
          bottomOverlayInset,
        })}
      </ExpansionProviders>
    );
    const outline =
      outlineInset > 0 && chatOutline.prompts.length >= 2 ? (
        <ChatOutlineRail
          prompts={chatOutline.prompts}
          activePrompt={chatOutline.activePrompt}
          onJumpToPrompt={chatOutline.jumpToPrompt}
        />
      ) : null;
    const chatBody = (
      <ToolCallImageSourceProvider value={toolCallImageSource}>
        <ToolCallSheetProvider>
          <AssistantSelectionCopySurface style={stylesheet.container}>
            <MessageOuterSpacingProvider disableOuterSpacing>
              {streamRows}
            </MessageOuterSpacingProvider>
            {outline}
            <ScrollToBottomButton
              nearBottom={nearBottom}
              isTimelineDetached={isTimelineDetached}
              bottomOffset={scrollToBottomOffset}
              onPress={scrollToBottom}
            />
          </AssistantSelectionCopySurface>
        </ToolCallSheetProvider>
      </ToolCallImageSourceProvider>
    );
    return (
      <PluginMarkdownSurface
        serverId={resolvedServerId}
        {...codeBlockPlace({ agentId, context, workspace, readOnly })}
      >
        <ChatFind
          agentId={agentId}
          serverId={resolvedServerId}
          epoch={timelineEpoch}
          rewindSeq={timelineRewindSeq}
          items={findItems}
          viewportRef={viewportRef}
          revealLoadedMessage={revealLoadedMessage}
          visibleMessageIds={visibleMessageIds}
        >
          <StreamThreads
            permissions={renderPermissions}
            epoch={timelineEpoch}
            items={findItems}
            viewportRef={viewportRef}
            revealLoadedMessage={revealLoadedMessage}
            visibleMessageIds={visibleMessageIds}
          >
            {chatBody}
          </StreamThreads>
        </ChatFind>
      </PluginMarkdownSurface>
    );
  },
);

function agentCapabilityFlagsEqual(
  left: AgentCapabilityFlags | undefined,
  right: AgentCapabilityFlags | undefined,
): boolean {
  return AGENT_CAPABILITY_FLAG_KEYS.every((key) => left?.[key] === right?.[key]);
}

function collectAgentProjectPlacementDiffs(
  left: AgentScreenAgent["projectPlacement"],
  right: AgentScreenAgent["projectPlacement"],
): string[] {
  const reasons: string[] = [];
  if (left?.checkout?.cwd !== right?.checkout?.cwd) {
    reasons.push("agent.projectPlacement.checkout.cwd");
  }
  if (left?.checkout?.isGit !== right?.checkout?.isGit) {
    reasons.push("agent.projectPlacement.checkout.isGit");
  }
  if (left?.projectName !== right?.projectName) {
    reasons.push("agent.projectPlacement.projectName");
  }
  if (left?.projectKey !== right?.projectKey) {
    reasons.push("agent.projectPlacement.projectKey");
  }
  return reasons;
}

function collectAgentSetupDiffs(left: AgentScreenAgent, right: AgentScreenAgent): string[] {
  const reasons: string[] = [];
  if (left.provider !== right.provider) reasons.push("agent.provider");
  if (left.currentModeId !== right.currentModeId) reasons.push("agent.currentModeId");
  if (left.model !== right.model) reasons.push("agent.model");
  if (left.thinkingOptionId !== right.thinkingOptionId) {
    reasons.push("agent.thinkingOptionId");
  }
  if (left.runtimeInfo?.modeId !== right.runtimeInfo?.modeId) {
    reasons.push("agent.runtimeInfo.modeId");
  }
  if (left.runtimeInfo?.model !== right.runtimeInfo?.model) {
    reasons.push("agent.runtimeInfo.model");
  }
  if (left.runtimeInfo?.thinkingOptionId !== right.runtimeInfo?.thinkingOptionId) {
    reasons.push("agent.runtimeInfo.thinkingOptionId");
  }
  if (left.options !== right.options) reasons.push("agent.options");
  if (left.controls !== right.controls) reasons.push("agent.controls");
  return reasons;
}

function collectAgentScreenAgentDiffs(left: AgentScreenAgent, right: AgentScreenAgent): string[] {
  const reasons: string[] = [];
  if (left.serverId !== right.serverId) reasons.push("agent.serverId");
  if (left.id !== right.id) reasons.push("agent.id");
  if (left.workspaceId !== right.workspaceId) reasons.push("agent.workspaceId");
  if (left.status !== right.status) reasons.push("agent.status");
  if (left.cwd !== right.cwd) reasons.push("agent.cwd");
  if (!agentCapabilityFlagsEqual(left.capabilities, right.capabilities)) {
    reasons.push("agent.capabilities");
  }
  if (left.lastError !== right.lastError) reasons.push("agent.lastError");
  reasons.push(...collectAgentSetupDiffs(left, right));
  reasons.push(...collectAgentProjectPlacementDiffs(left.projectPlacement, right.projectPlacement));
  return reasons;
}

function bottomAnchorRouteRequestsEqual(
  left: BottomAnchorRouteRequest | null | undefined,
  right: BottomAnchorRouteRequest | null | undefined,
): boolean {
  return (
    left?.agentId === right?.agentId &&
    left?.reason === right?.reason &&
    left?.requestKey === right?.requestKey
  );
}

function historyPaginationPropsEqual(
  left: AgentStreamViewProps["historyPagination"],
  right: AgentStreamViewProps["historyPagination"],
): boolean {
  return (
    left?.hasOlder === right?.hasOlder &&
    left?.isLoadingOlder === right?.isLoadingOlder &&
    left?.progressKey === right?.progressKey &&
    left?.onLoadOlder === right?.onLoadOlder
  );
}

const STREAM_VIEW_SHALLOW_PROPS = [
  "agentId",
  "serverId",
  "workspace",
  "streamItems",
  "streamHead",
  "pendingPermissions",
  "pendingMessageSubmissions",
  "turnPresentation",
  "isAuthoritativeHistoryReady",
  "isInitialHistoryLoading",
  "revealInitialHistory",
  "suppressInitialHide",
  "onInitialHistoryVisibilityChange",
  "bottomOverlayTailClearance",
  "bottomOverlayControlClearance",
  "toast",
  "onOpenWorkspaceFile",
  "onOpenWorkspaceDirectory",
  "readOnly",
  "chrome",
] as const satisfies ReadonlyArray<keyof AgentStreamViewProps>;
function agentStreamViewPropsEqual(
  left: AgentStreamViewProps,
  right: AgentStreamViewProps,
): boolean {
  const reasons: string[] = [];
  for (const prop of STREAM_VIEW_SHALLOW_PROPS) {
    if (left[prop] !== right[prop]) {
      reasons.push(prop);
    }
  }
  reasons.push(...collectAgentScreenAgentDiffs(left.context, right.context));
  if (
    !bottomAnchorRouteRequestsEqual(left.routeBottomAnchorRequest, right.routeBottomAnchorRequest)
  ) {
    reasons.push("routeBottomAnchorRequest");
  }
  if (!historyPaginationPropsEqual(left.historyPagination, right.historyPagination)) {
    reasons.push("historyPagination");
  }
  recordRenderProfileReasons(`AgentStreamView:${right.agentId}`, reasons);
  return reasons.length === 0;
}

export const AgentStreamView = memo(AgentStreamViewComponent, agentStreamViewPropsEqual);
AgentStreamView.displayName = "AgentStreamView";

interface ToolCallSlotProps extends Omit<
  ComponentProps<typeof ToolCall>,
  "onInlineDetailsExpandedChange"
> {
  itemId: string;
  agentId?: string;
  itemTimestampMs?: number;
  onInlineDetailsExpandedChangeByItemId: (itemId: string, expanded: boolean) => void;
}

interface ThoughtSlotProps {
  itemId: string;
  onInlineDetailsExpandedChangeByItemId: (itemId: string, expanded: boolean) => void;
  text: string;
  status: Extract<StreamItem, { kind: "thought" }>["status"];
  isLastInSequence: boolean;
  defaultExpanded: boolean;
  autoExpanded?: boolean;
  standalone?: boolean;
  maxDetailHeight?: number;
}

// Reasoning text is paced the same way assistant text is; see @/hooks/use-revealed-text.
function ThoughtSlot({
  itemId,
  onInlineDetailsExpandedChangeByItemId,
  text,
  status,
  isLastInSequence,
  defaultExpanded,
  autoExpanded,
  standalone,
  maxDetailHeight,
}: ThoughtSlotProps) {
  const revealedText = useRevealedText(text, status === "ready" ? "complete" : "streaming");
  return (
    <ToolCallSlot
      itemId={itemId}
      onInlineDetailsExpandedChangeByItemId={onInlineDetailsExpandedChangeByItemId}
      toolName="thinking"
      args={revealedText.trimEnd()}
      status={status === "ready" ? "completed" : "executing"}
      isLastInSequence={isLastInSequence}
      defaultExpanded={defaultExpanded}
      autoExpanded={autoExpanded}
      standalone={standalone}
      maxDetailHeight={maxDetailHeight}
      forceInline={defaultExpanded}
    />
  );
}

function ToolCallSlot({
  itemId,
  agentId,
  itemTimestampMs,
  onInlineDetailsExpandedChangeByItemId,
  ...rest
}: ToolCallSlotProps) {
  const handleExpandedChange = useCallback(
    (expanded: boolean) => onInlineDetailsExpandedChangeByItemId(itemId, expanded),
    [onInlineDetailsExpandedChangeByItemId, itemId],
  );
  const occurrenceContext = useMemo(
    () => ({
      occurrenceKey: agentId ? createAssistantImageOccurrenceKey({ agentId, itemId }) : undefined,
      itemTimestampMs,
    }),
    [agentId, itemId, itemTimestampMs],
  );
  return (
    <MarkdownOccurrenceContext.Provider value={occurrenceContext}>
      <ToolCall {...rest} itemId={itemId} onInlineDetailsExpandedChange={handleExpandedChange} />
    </MarkdownOccurrenceContext.Provider>
  );
}

const ThemedLoadingSpinner = withUnistyles(LoadingSpinner);
const ThemedCheckIcon = withUnistyles(Check);
const ThemedXIcon = withUnistyles(X);

const primaryColorMapping = (theme: Theme) => ({
  color: theme.colors.foreground,
});
const mutedColorMapping = (theme: Theme) => ({
  color: theme.colors.foregroundMuted,
});

const pressableStyle = ({
  pressed,
  hovered = false,
}: PressableStateCallbackType & { hovered?: boolean }) => [
  permissionStyles.optionButton,
  hovered ? permissionStyles.optionButtonHovered : null,
  pressed ? permissionStyles.optionButtonPressed : null,
];

interface PermissionActionButtonProps {
  action: AgentPermissionAction;
  isRespondingAction: boolean;
  isResponding: boolean;
  isPrimary: boolean;
  Icon: typeof ThemedCheckIcon;
  testID: string;
  onPress: (action: AgentPermissionAction) => void;
}

function PermissionActionButton({
  action,
  isRespondingAction,
  isResponding,
  isPrimary,
  Icon,
  testID,
  onPress,
}: PermissionActionButtonProps) {
  const handlePress = useCallback(() => onPress(action), [onPress, action]);
  const optionTextStyle = isPrimary
    ? [permissionStyles.optionText, permissionStyles.optionTextPrimary]
    : permissionStyles.optionText;
  const colorMapping = isPrimary ? primaryColorMapping : mutedColorMapping;
  return (
    <Pressable
      accessibilityRole="button"
      testID={testID}
      style={pressableStyle}
      onPress={handlePress}
      disabled={isResponding}
    >
      {isRespondingAction ? (
        <ThemedLoadingSpinner size="small" uniProps={colorMapping} />
      ) : (
        <View style={permissionStyles.optionContent}>
          <View style={permissionStyles.optionIcon}>
            <Icon size={14} uniProps={colorMapping} />
          </View>
          <Text style={optionTextStyle}>{action.label}</Text>
        </View>
      )}
    </Pressable>
  );
}

function PermissionRequestCard({
  permission,
  client,
}: {
  permission: PendingPermission;
  client: DaemonClient | null;
}) {
  const { t } = useTranslation();
  const isMobile = useIsCompactFormFactor();

  const { request } = permission;
  const isPlanRequest = request.kind === "plan";
  const title = isPlanRequest
    ? t("agentStream.permission.plan")
    : (permissionRequestTitle(request) ?? t("agentStream.permission.required"));
  const description = request.description ?? "";
  const resolvedToolCallDetail = useMemo(
    () =>
      request.detail ?? {
        type: "unknown" as const,
        input: request.input ?? null,
        output: null,
      },
    [request.detail, request.input],
  );
  const resolvedActions = useMemo((): AgentPermissionAction[] => {
    if (request.kind === "question") {
      return [];
    }
    if (Array.isArray(request.actions) && request.actions.length > 0) {
      return request.actions;
    }
    return [
      {
        id: "reject",
        label: t("agentStream.permission.deny"),
        behavior: "deny",
        variant: "danger",
        intent: "dismiss",
      },
      {
        id: "accept",
        label: isPlanRequest
          ? t("agentStream.permission.implement")
          : t("agentStream.permission.accept"),
        behavior: "allow",
        variant: "primary",
      },
    ];
  }, [isPlanRequest, request, t]);

  const planMarkdown = useMemo(() => {
    if (!request) {
      return undefined;
    }
    const planFromMetadata =
      typeof request.metadata?.planText === "string" ? request.metadata.planText : undefined;
    if (planFromMetadata) {
      return planFromMetadata;
    }
    const candidate = request.input?.["plan"];
    if (typeof candidate === "string") {
      return candidate;
    }
    return undefined;
  }, [request]);

  const permissionMutation = useMutation({
    mutationFn: async (input: {
      agentId: string;
      requestId: string;
      response: AgentPermissionResponse;
    }) => {
      if (!client) {
        throw new Error(t("common.errors.daemonClientUnavailable"));
      }
      return client.respondToPermissionAndWait(
        input.agentId,
        input.requestId,
        input.response,
        15000,
      );
    },
  });
  const {
    reset: resetPermissionMutation,
    mutateAsync: respondToPermission,
    isPending: isResponding,
  } = permissionMutation;

  const [respondingActionId, setRespondingActionId] = useState<string | null>(null);

  useEffect(() => {
    resetPermissionMutation();
    setRespondingActionId(null);
  }, [permission.request.id, resetPermissionMutation]);
  const handleResponse = useCallback(
    (response: AgentPermissionResponse) => {
      respondToPermission({
        agentId: permission.agentId,
        requestId: permission.request.id,
        response,
      }).catch((error) => {
        console.error("[PermissionRequestCard] Failed to respond to permission:", error);
      });
    },
    [permission.agentId, permission.request.id, respondToPermission],
  );
  const handleActionPress = useCallback(
    (action: AgentPermissionAction) => {
      setRespondingActionId(action.id);
      if (action.behavior === "allow") {
        handleResponse({
          behavior: "allow",
          selectedActionId: action.id,
        });
        return;
      }
      handleResponse({
        behavior: "deny",
        selectedActionId: action.id,
        message: "Denied by user",
      });
    },
    [handleResponse],
  );

  const optionsContainerStyle = useMemo(
    () => [
      permissionStyles.optionsContainer,
      !isMobile && permissionStyles.optionsContainerDesktop,
    ],
    [isMobile],
  );
  const secureInputForm = useMemo(() => readSecureInputForm(request), [request]);
  // Values go over secure_input.submit, not the permission response, so they are never broadcast.
  const submitSecureInput = useCallback(
    async (values: Record<string, string>) => {
      if (!client) {
        throw new Error(t("common.errors.daemonClientUnavailable"));
      }
      await client.submitSecureInput(permission.agentId, permission.request.id, values);
    },
    [client, permission.agentId, permission.request.id, t],
  );
  const cancelSecureInput = useCallback(
    () => handleResponse({ behavior: "deny", message: "Cancelled by user" }),
    [handleResponse],
  );
  const occurrenceContext = useMemo(
    () => ({
      occurrenceKey: createAssistantImageOccurrenceKey({
        agentId: permission.agentId,
        itemId: `permission:${permission.request.id}`,
      }),
    }),
    [permission.agentId, permission.request.id],
  );

  if (secureInputForm) {
    return (
      <SecureInputCard
        request={request}
        form={secureInputForm}
        onSubmit={submitSecureInput}
        onCancel={cancelSecureInput}
        isCancelling={isResponding}
      />
    );
  }

  if (request.kind === "question") {
    const responseFailed =
      permissionMutation.isError &&
      permissionMutation.variables?.agentId === permission.agentId &&
      permissionMutation.variables?.requestId === permission.request.id;
    const responseError = responseFailed ? t("message.question.responseFailed") : null;
    return (
      <MarkdownOccurrenceContext.Provider value={occurrenceContext}>
        <QuestionFormCard
          permission={permission}
          onRespond={handleResponse}
          isResponding={isResponding}
          responseError={responseError}
        />
      </MarkdownOccurrenceContext.Provider>
    );
  }

  const footer = (
    <>
      <Text testID="permission-request-question" style={permissionStyles.question}>
        {t("agentStream.permission.question")}
      </Text>

      <View style={optionsContainerStyle}>
        {resolvedActions.map((action) => {
          const isPrimary = action.variant === "primary";
          const isRespondingAction = respondingActionId === action.id;
          const Icon = action.behavior === "allow" ? ThemedCheckIcon : ThemedXIcon;
          let testID: string;
          if (action.behavior === "deny") testID = "permission-request-deny";
          else if (action.id === "accept" || action.id === "implement")
            testID = "permission-request-accept";
          else testID = `permission-request-action-${action.id}`;

          return (
            <PermissionActionButton
              key={action.id}
              action={action}
              isRespondingAction={isRespondingAction}
              isResponding={isResponding}
              isPrimary={isPrimary}
              Icon={Icon}
              testID={testID}
              onPress={handleActionPress}
            />
          );
        })}
      </View>
    </>
  );

  if (isPlanRequest && planMarkdown) {
    return (
      <MarkdownOccurrenceContext.Provider value={occurrenceContext}>
        <PlanCard
          title={title}
          description={description}
          text={planMarkdown}
          outcome="pending"
          footer={footer}
          testID="permission-plan-card"
          disableOuterSpacing
        />
      </MarkdownOccurrenceContext.Provider>
    );
  }
  return (
    <MarkdownOccurrenceContext.Provider value={occurrenceContext}>
      <View style={permissionStyles.container}>
        <Text style={permissionStyles.title}>{title}</Text>

        {description ? <Text style={permissionStyles.description}>{description}</Text> : null}

        {planMarkdown ? (
          <PlanCard
            title={t("agentStream.permission.proposedPlan")}
            text={planMarkdown}
            testID="permission-plan-card"
            disableOuterSpacing
          />
        ) : null}

        {!isPlanRequest ? (
          <ToolCallDetailsContent
            detail={resolvedToolCallDetail}
            maxHeight={200}
            toolName={request.name}
          />
        ) : null}

        {footer}
      </View>
    </MarkdownOccurrenceContext.Provider>
  );
}

const stylesheet = StyleSheet.create((theme) => ({
  container: {
    flex: 1,
    backgroundColor: theme.colors.surfacePane,
  },
  contentWrapper: {
    width: "100%",
    maxWidth: theme.contentMaxWidth,
    // Web flex parents often ignore alignSelf centering; match the composer.
    marginHorizontal: "auto",
    alignSelf: "center",
    paddingHorizontal: theme.spacing[2],
  },
  listContentContainerCompact: {
    paddingVertical: 0,
    flexGrow: 1,
    paddingHorizontal: theme.spacing[3],
  },
  listContentContainerWide: {
    paddingVertical: 0,
    flexGrow: 1,
    paddingHorizontal: theme.spacing[4],
  },
  forwardListContentContainer: {
    paddingTop: theme.spacing[4],
    paddingBottom: theme.spacing[4],
  },
  list: {
    flex: 1,
  },
  streamItemWrapper: {
    width: "100%",
    maxWidth: theme.contentMaxWidth,
    // Web flex parents often ignore alignSelf centering; match the composer.
    marginHorizontal: "auto",
    alignSelf: "center",
    paddingHorizontal: theme.spacing[2],
  },
  emptyState: {
    flex: 1,
    alignItems: "center",
    justifyContent: "center",
    paddingVertical: theme.spacing[12],
  },
  permissionsContainer: {
    gap: theme.spacing[2],
  },
  listHeaderContent: {
    gap: theme.spacing[3],
  },
  syncingIndicator: {
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[2],
    paddingVertical: theme.spacing[1],
    paddingLeft: theme.spacing[2],
  },
  syncingIndicatorText: {
    color: theme.colors.foregroundMuted,
    fontSize: theme.fontSize.base,
  },
  emptyStateText: {
    color: theme.colors.foregroundMuted,
    fontSize: theme.fontSize.base,
    textAlign: "center",
  },
  scrollToBottomContainer: {
    position: "absolute",
    left: 0,
    right: 0,
    alignItems: "center",
  },
  scrollToBottomButton: {
    width: 48,
    height: 48,
    borderRadius: 24,
    backgroundColor: theme.colors.surface2,
    alignItems: "center",
    justifyContent: "center",
    ...glassOverlayStyle(theme),
  },
  scrollToBottomShadow: theme.shadow.sm,
  scrollToBottomIcon: {
    color: theme.colors.foreground,
  },
}));

const permissionStyles = StyleSheet.create((theme) => ({
  container: {
    marginVertical: theme.spacing[3],
    padding: theme.spacing[3],
    borderRadius: theme.spacing[2],
    borderWidth: 1,
    gap: theme.spacing[2],
    backgroundColor: theme.colors.surface1,
    borderColor: theme.colors.border,
  },
  title: {
    fontSize: theme.fontSize.base,
    lineHeight: 22,
    color: theme.colors.foreground,
  },
  description: {
    fontSize: theme.fontSize.base,
    lineHeight: 20,
    color: theme.colors.foregroundMuted,
  },
  section: {
    gap: theme.spacing[2],
  },
  sectionTitle: {
    fontSize: theme.fontSize.sm,
  },
  question: {
    fontSize: theme.fontSize.base,
    marginTop: theme.spacing[1],
    marginBottom: theme.spacing[1],
    color: theme.colors.foregroundMuted,
  },
  optionsContainer: {
    gap: theme.spacing[2],
  },
  optionsContainerDesktop: {
    flexDirection: "row",
    flexWrap: "wrap",
    justifyContent: "flex-start",
    alignItems: "center",
    width: "100%",
  },
  // Buttons sit in a wrapping row on desktop. Capping them at the row width lets a long
  // option label wrap inside its button instead of running past the card.
  optionButton: {
    maxWidth: "100%",
    paddingVertical: theme.spacing[2],
    paddingHorizontal: theme.spacing[3],
    borderRadius: theme.borderRadius.md,
    alignItems: "center",
    borderWidth: theme.borderWidth[1],
    backgroundColor: theme.colors.surface1,
    borderColor: theme.colors.borderAccent,
  },
  optionButtonHovered: {
    backgroundColor: theme.colors.surface2,
  },
  optionButtonPressed: {
    opacity: 0.9,
  },
  optionContent: {
    flexShrink: 1,
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[2],
  },
  // Keeps the icon at full size when the label beside it wraps.
  optionIcon: {
    flexShrink: 0,
  },
  optionText: {
    flexShrink: 1,
    fontSize: theme.fontSize.base,
    fontWeight: theme.fontWeight.normal,
    color: theme.colors.foregroundMuted,
  },
  optionTextPrimary: {
    color: theme.colors.foreground,
  },
}));

interface StreamItemWrapperProps {
  itemId: string;
  gapBelow: number;
  turnIndent: TurnIndent;
  children: ReactNode;
}

function StreamItemWrapper({ itemId, gapBelow, turnIndent, children }: StreamItemWrapperProps) {
  const wrapperStyle = useMemo(
    () => [
      stylesheet.streamItemWrapper,
      { marginBottom: turnIndent === "nested" || turnIndent === "openedHost" ? 0 : gapBelow },
    ],
    [gapBelow, turnIndent],
  );
  const gapStyle = useMemo(() => ({ paddingBottom: gapBelow }), [gapBelow]);
  const rowIdentity = {
    testID: `stream-item-${itemId}`,
    nativeID: `stream-item-${itemId}`,
    collapsable: false,
  };
  switch (turnIndent) {
    case "none":
    case "openedHost":
      return (
        <View style={wrapperStyle} {...rowIdentity}>
          {children}
          {turnIndent === "openedHost" ? <IndentRail style={gapStyle} /> : null}
        </View>
      );
    case "nested":
      return (
        <View style={wrapperStyle} {...rowIdentity}>
          <IndentRail style={gapStyle}>{children}</IndentRail>
        </View>
      );
    case "lastNested":
      return (
        <View style={wrapperStyle} {...rowIdentity}>
          <IndentRail>{children}</IndentRail>
        </View>
      );
  }
}
