import { isThreadQuestion, isTurnBoundary } from "./turn-membership";
import { readTopicMessage } from "@getpaseo/protocol/topics";
import type { ChatDisplay } from "@/hooks/use-settings";
import type { TimelineGap } from "@/timeline/timeline-sync-plan";
import type { TimelineItemTransform } from "@/plugins/timeline/model";
import { projectPluginTimelineItems } from "@/plugins/timeline/projection";
import {
  prepareToolCallHistory,
  projectToolCallDetailLevel,
  type PreparedToolCallHistory,
  type ToolCallDetailLevel,
  type ToolCallDetailProjection,
} from "@/tool-calls/detail-level/projection";
import type { AgentMessage } from "@getpaseo/protocol/agent-message";
import { isThreadClosing, isThreadReplyTool } from "@getpaseo/protocol/doc-threads/closing";
import { legacyAgentNotificationToolCall } from "@getpaseo/protocol/paseo-tool-presentation/index";
import {
  getStreamItemMessageId,
  finalizeActiveThoughts,
  getIncomingAgentMessage,
  isAgentToolCallItem,
  type AgentToolCallItem,
  type StreamItem,
  type UserMessageItem,
} from "@/types/stream";
import { artifactOfRow, isArtifactReply } from "@/threads/artifact-thread";
import { collapseTurns, type TurnCollapse } from "./turn-collapse/model";
import type { ReadingRowReplacements } from "./reading-anchor";
import { createVoiceCallFold } from "./voice-call/model";

interface PresentationInput {
  tail: StreamItem[];
  head: StreamItem[];
  transform: TimelineItemTransform | undefined;
  display: ChatDisplay;
  autoExpandReasoning?: boolean;
  /** User messages whose collapsed turn the reader opened. */
  expandedTurnHostIds: ReadonlySet<string>;
  /** Call IDs from turns that ended with a tool call or group open and stay as they ran. */
  unfoldedCallIds?: ReadonlySet<string>;
  isTurnActive: boolean;
  /** Unloaded history between loaded ranges; no tool group spans one. */
  gaps?: readonly TimelineGap[];
  activeTurnId?: string | null;
  hasPendingPermission?: boolean;
  /** True when older rows exist above the loaded timeline. */
  hasOlderHistory?: boolean;
}

export interface StreamPresentation extends ToolCallDetailProjection {
  turns: Omit<TurnCollapse, "tail">;
  readingRowReplacements: ReadingRowReplacements;
}

function groupedRowHosts(
  rows: readonly StreamItem[],
  groups: ToolCallDetailProjection["groupsByHostId"],
): ReadonlyMap<string, string> {
  const hosts = new Map<string, string>();
  for (const row of rows) {
    const group = groups.get(row.id);
    if (!group) continue;
    for (const call of group.run.calls) {
      if (call.id !== row.id) hosts.set(call.id, row.id);
    }
  }
  return hosts;
}

/** Message id for a stream row, or the row id when the value is only row-shaped. */
export function readStreamMessageId(item: unknown): string | undefined {
  if (typeof item !== "object" || item === null || !("id" in item) || typeof item.id !== "string") {
    return undefined;
  }
  if (!("kind" in item)) {
    return item.id;
  }
  return getStreamItemMessageId(item as StreamItem);
}

/** Whether the message is this row, or one of the lines in this voice call. */
export function rowHoldsMessage(item: unknown, messageId: string): boolean {
  if (readStreamMessageId(item) === messageId) return true;
  const row = item as Partial<StreamItem> | null;
  return row?.kind === "voice_call" && row.lines!.some((line) => line.id === messageId);
}
const NO_HOSTS: ReadonlySet<string> = new Set();

const NO_COLLAPSED_TURNS: StreamPresentation["turns"] = collapseTurns({
  tail: [],
  isLatestTurnOpen: false,
  expandedHostIds: NO_HOSTS,
  unfoldedCallIds: NO_HOSTS,
  getGroupedCalls: () => undefined,
  previousSummaryRowsByHostId: new Map(),
});

function isLatestTurnOpenInStream(
  tail: readonly StreamItem[],
  head: readonly StreamItem[],
  isTurnActive: boolean,
  activeTurnId: string | null | undefined,
): boolean {
  const last = tail.at(-1) ?? null;
  const first = head[0] ?? null;
  const activeTurnIsAnother = Boolean(activeTurnId && last?.turnId && activeTurnId !== last.turnId);
  if (first) {
    return !isTurnBoundary(last, first) && !activeTurnIsAnother;
  }
  return isTurnActive && (last?.turnId === undefined || activeTurnId === last.turnId);
}

function resolveThoughtActivity(input: PresentationInput) {
  const latest = input.head.at(-1) ?? input.tail.at(-1);
  const thoughtTurn = latest?.kind === "thought" ? latest.turnId : undefined;
  const identified = thoughtTurn !== undefined && input.activeTurnId !== undefined;
  const replaced = identified && thoughtTurn !== input.activeTurnId;
  const active = input.isTurnActive && !replaced;
  const streaming = active && !input.hasPendingPermission;
  // Cache restore puts the former live head in history. A directory-only
  // completion still has to reach plugins before they project those rows.
  const retained = input.tail.at(-1);
  const cachedThinking = retained?.kind === "thought" && retained.status === "loading";
  const historyIsLatest = input.head.length === 0;
  const keepLatest = streaming && cachedThinking && historyIsLatest;
  return { active, streaming, activeHistoryThought: keepLatest ? retained : undefined };
}

function isThreadReply(item: AgentToolCallItem): boolean {
  return isThreadReplyTool(item.payload.data.name) || isArtifactReply(item);
}

/** The thread a row is about, or null when it is about several. */
function threadOfRow(item: AgentToolCallItem): string | null {
  const ids: unknown = item.payload.data.metadata?.threadIds;
  return Array.isArray(ids) && ids.length === 1 && typeof ids[0] === "string" ? ids[0] : null;
}

interface ThreadFold {
  /** The threads that have their row already. */
  shown: Set<string>;
  /** What the newest question in an artifact's thread was, by thread. */
  newest: Map<string, AgentToolCallItem>;
  previous: StreamItem | null;
  /**
   * In a turn that a thread's question started: `answering` until the agent has replied in the
   * thread, `answered` until the word that closes the turn, then `closed`. It is `working`, and
   * what it says shows, from the first other tool it calls until it replies. Null outside such a
   * turn, and once the agent does or says anything else after a reply.
   */
  phase: "answering" | "working" | "answered" | "closed" | null;
  /** A thread's question reached the agent in this turn: the word that closes it is not shown. */
  isAfterQuestion: boolean;
  /**
   * The question is on an artifact. The agent often reads or changes the artifact first: that
   * shows, and what it says stays on the artifact all the same.
   */
  isOnArtifact: boolean;
}

const newThreadFold = (): ThreadFold => ({
  shown: new Set(),
  newest: new Map(),
  previous: null,
  phase: null,
  isAfterQuestion: false,
  isOnArtifact: false,
});

/** About an artifact, nobody asks the agent for one word. It may end with "I changed the title". */
const CLOSING_LINE_CHARS = 200;

/**
 * A thread has one row in the chat, at its first question; follow-ups change that row. The thread
 * shows the reply, so what the agent thinks and writes on the way to it stays out of the chat.
 * `writing` is the message the agent has not finished.
 */
function foldThreads(
  rows: StreamItem[],
  fold: ThreadFold,
  writing: StreamItem | null = null,
): StreamItem[] {
  const kept = rows.filter((row) => {
    const startsTurn = fold.previous === null || isTurnBoundary(fold.previous, row);
    fold.previous = row;
    if (isThreadQuestion(row)) {
      // The next question can reach the agent before that turn ends, even after its closing line.
      if (startsTurn || fold.phase) fold.phase = "answering";
      fold.isAfterQuestion = true;
      fold.isOnArtifact = artifactOfRow(row) !== null;
      const threadId = threadOfRow(row);
      if (threadId === null) return true;
      if (fold.shown.has(threadId)) {
        // A thread in Paseo brings its newest question itself.
        if (fold.isOnArtifact) fold.newest.set(threadId, row);
        return false;
      }
      fold.shown.add(threadId);
      return true;
    }
    // So does a message the user steers into it, which can be answered with the same word.
    if (startsTurn) {
      fold.phase = null;
      fold.isAfterQuestion = false;
    }
    if (isAgentToolCallItem(row) && isThreadReply(row)) {
      if (fold.phase) fold.phase = "answered";
      return false;
    }
    if (
      fold.isAfterQuestion &&
      row.kind === "assistant_message" &&
      isThreadClosing(row.text, { isWriting: row === writing })
    ) {
      if (fold.phase === "answered") fold.phase = "closed";
      return false;
    }
    return !isAnswerTalk(row, fold);
  });
  if (kept.length === rows.length) return rows;
  return fold.newest.size === 0 ? kept : kept.map((row) => withNewestQuestion(row, fold.newest));
}

function withNewestQuestion(
  row: StreamItem,
  newest: ReadonlyMap<string, AgentToolCallItem>,
): StreamItem {
  if (!isThreadQuestion(row)) return row;
  const followUp = newest.get(threadOfRow(row) ?? "");
  if (!followUp) return row;
  const { detail } = followUp.payload.data;
  return { ...row, payload: { source: "agent", data: { ...row.payload.data, detail } } };
}

function isAnswerTalk(row: StreamItem, fold: ThreadFold): boolean {
  if (fold.phase === null || (fold.phase === "working" && row.kind !== "tool_call")) return false;
  if (row.kind === "thought" || (row.kind === "notification" && row.level === "info")) {
    return fold.phase !== "closed";
  }
  if (row.kind === "assistant_message") {
    if (fold.phase === "answering") return true;
    // The user can have asked in the thread for this, so it shows.
    const closes =
      fold.isOnArtifact && fold.phase === "answered" && row.text.length <= CLOSING_LINE_CHARS;
    fold.phase = closes ? "closed" : null;
    return closes;
  }
  // It can still reply in the thread after it looked something up.
  if (row.kind === "tool_call" && !fold.isOnArtifact) {
    fold.phase = fold.phase === "answering" || fold.phase === "working" ? "working" : null;
  }
  return false;
}

/** Source messages reach plugins before display projection. */
export function createStreamPresentation() {
  const userMessageCache = new WeakMap<UserMessageItem, UserMessageItem>();
  const legacyNotificationCache = new WeakMap<AgentToolCallItem, AgentToolCallItem>();

  function presentUserMessage(item: UserMessageItem): UserMessageItem {
    const cached = userMessageCache.get(item);
    if (cached) return cached;

    const topic = readTopicMessage(item.text);
    if (topic) {
      const row = { ...item, text: topic.text, topicLink: { id: topic.id, title: topic.title } };
      userMessageCache.set(item, row);
      return row;
    }
    // Recognize the complete voice envelope, including older messages without the
    // instruction suffix. Leave quoted examples and unrelated XML untouched.
    const spokenInput =
      /^\s*<spoken-input>([\s\S]*?)<\/spoken-input>(?:\s*<instruction>This message was spoken by the user\.[\s\S]*?<\/instruction>)?\s*$/.exec(
        item.text,
      );
    const projected = spokenInput ? { ...item, text: spokenInput[1].trim() } : item;
    userMessageCache.set(item, projected);
    return projected;
  }

  // COMPAT(agentNotificationMetadata): added in v0.18.1, remove after 2027-06-01.
  function presentLegacyNotification(item: AgentToolCallItem, message: AgentMessage): StreamItem {
    const cached = legacyNotificationCache.get(item);
    if (cached) return cached;
    const { agentMessage: _legacy, ...data } = item.payload.data;
    const presented: AgentToolCallItem = {
      ...item,
      payload: { source: "agent", data: { ...data, ...legacyAgentNotificationToolCall(message) } },
    };
    legacyNotificationCache.set(item, presented);
    return presented;
  }

  let historySource: StreamItem[] | undefined;
  let historyThought: StreamItem | undefined;
  let historyTransform: TimelineItemTransform | undefined;
  let historyRows: StreamItem[] = [];
  let historyThreads = newThreadFold();
  const foldVoiceCalls = createVoiceCallFold();
  let preparedTail: StreamItem[] | undefined;
  let preparedAutoExpandReasoning: boolean | undefined;
  let preparedLevel: ToolCallDetailLevel | undefined;
  let preparedHistory: PreparedToolCallHistory | null = null;
  let preparedGaps: readonly TimelineGap[] | undefined;
  let historyGroupHosts: ReadonlyMap<string, string> = new Map();
  let collapsedSource: StreamItem[] | undefined;
  let collapsedIsLatestTurnOpen = false;
  let collapsedHasOlderHistory = false;
  let collapsedExpandedHostIds: ReadonlySet<string> | undefined;
  let collapsedUnfoldedCallIds: ReadonlySet<string> | undefined;
  let collapsed: TurnCollapse | undefined;

  function presentRows(item: StreamItem): StreamItem[] {
    if (isAgentToolCallItem(item)) {
      // The discussion owns one live card, not one tool row per revision.
      if (item.payload.data.name === "topic" && item.payload.data.status === "completed") return [];
      const message = getIncomingAgentMessage(item);
      if (message) {
        return [
          {
            kind: "user_message",
            id: item.id,
            turnId: item.turnId,
            timelineCursor: item.timelineCursor,
            timestamp: item.timestamp,
            text: message.text,
            sender: message.sender,
          },
        ];
      }
      const legacy = item.payload.data.agentMessage;
      if (legacy) return [presentLegacyNotification(item, legacy)];
    }
    return [item.kind === "user_message" ? presentUserMessage(item) : item];
  }

  function collapse(
    projection: ToolCallDetailProjection,
    input: PresentationInput,
  ): Omit<StreamPresentation, "readingRowReplacements"> {
    if (input.display !== "collapseTurns") {
      return { ...projection, turns: NO_COLLAPSED_TURNS };
    }
    const isLatestTurnOpen = isLatestTurnOpenInStream(
      projection.tail,
      projection.head,
      input.isTurnActive,
      input.activeTurnId,
    );
    const hasOlderHistory = Boolean(input.hasOlderHistory);
    if (
      !collapsed ||
      collapsedSource !== projection.tail ||
      collapsedIsLatestTurnOpen !== isLatestTurnOpen ||
      collapsedHasOlderHistory !== hasOlderHistory ||
      collapsedExpandedHostIds !== input.expandedTurnHostIds ||
      collapsedUnfoldedCallIds !== (input.unfoldedCallIds ?? NO_HOSTS)
    ) {
      collapsed = collapseTurns({
        tail: projection.tail,
        isLatestTurnOpen,
        hasOlderHistory,
        expandedHostIds: input.expandedTurnHostIds,
        unfoldedCallIds: input.unfoldedCallIds ?? NO_HOSTS,
        getGroupedCalls: (itemId) => projection.groupsByHostId.get(itemId)?.run.calls,
        previousSummaryRowsByHostId:
          collapsed?.summaryRowsByHostId ?? NO_COLLAPSED_TURNS.summaryRowsByHostId,
      });
      collapsedSource = projection.tail;
      collapsedIsLatestTurnOpen = isLatestTurnOpen;
      collapsedHasOlderHistory = hasOlderHistory;
      collapsedExpandedHostIds = input.expandedTurnHostIds;
      collapsedUnfoldedCallIds = input.unfoldedCallIds ?? NO_HOSTS;
    }
    const { tail, ...turns } = collapsed;
    if (turns.nestedItemIds.size === 0) return { ...projection, tail, turns };
    // Opening a turn reveals its raw calls; those rows must not become group hosts again.
    const withoutExpandedRows = (groups: StreamPresentation["groupsByHostId"]) => ({
      size: groups.size - [...turns.nestedItemIds].filter((id) => groups.has(id)).length,
      get: (id: string) => (turns.nestedItemIds.has(id) ? undefined : groups.get(id)),
      has: (id: string) => !turns.nestedItemIds.has(id) && groups.has(id),
    });
    return {
      ...projection,
      tail,
      turns,
      groupsByHostId: withoutExpandedRows(projection.groupsByHostId),
      historyGroupUpdatesByHostId: withoutExpandedRows(projection.historyGroupUpdatesByHostId),
    };
  }

  return (input: PresentationInput): StreamPresentation => {
    const level: ToolCallDetailLevel = input.display === "full" ? "detailed" : "overview";
    const head: StreamItem[] = [];
    const { active, streaming, activeHistoryThought } = resolveThoughtActivity(input);
    const historyChanged = historySource !== input.tail || historyTransform !== input.transform;
    if (historyChanged || historyThought !== activeHistoryThought) {
      const history = finalizeActiveThoughts(input.tail, activeHistoryThought);
      historyThreads = newThreadFold();
      historyRows = foldThreads(
        projectPluginTimelineItems(history, input.transform).flatMap<StreamItem>((item) =>
          presentRows(item),
        ),
        historyThreads,
      );
      historySource = input.tail;
      historyTransform = input.transform;
      historyThought = activeHistoryThought;
    }
    let live = input.head;
    if (!streaming) live = finalizeActiveThoughts(live);
    for (const item of projectPluginTimelineItems(live, input.transform, "streaming")) {
      const blocks = presentRows(item);
      head.push(...blocks);
    }
    const voiceFold = foldVoiceCalls(
      historyRows,
      foldThreads(
        head,
        { ...historyThreads, shown: new Set(historyThreads.shown), newest: new Map() },
        active ? (head.at(-1) ?? null) : null,
      ),
    );
    const headRows = voiceFold.head;
    const tailRows = voiceFold.tail;
    if (
      preparedTail !== tailRows ||
      preparedLevel !== level ||
      preparedAutoExpandReasoning !== input.autoExpandReasoning ||
      preparedGaps !== input.gaps
    ) {
      preparedHistory = prepareToolCallHistory(
        level,
        tailRows,
        input.autoExpandReasoning,
        input.gaps?.length ? new Set(anchorHistoryGaps(tailRows, input.gaps).keys()) : undefined,
      );
      historyGroupHosts = preparedHistory
        ? groupedRowHosts(preparedHistory.grouped.tail, preparedHistory.grouped.groupsByHostId)
        : new Map();
      preparedTail = tailRows;
      preparedLevel = level;
      preparedAutoExpandReasoning = input.autoExpandReasoning;
      preparedGaps = input.gaps;
    }
    const projection = projectToolCallDetailLevel({
      level,
      tail: tailRows,
      head: headRows,
      preparedHistory,
      isTurnActive: active,
    });
    const result = collapse(projection, input);
    // Only the trailing retained group can absorb head rows. Reuse the retained
    // index across streaming updates rather than walking the full history again.
    const last = projection.tail.at(-1);
    const liveGroupHosts = groupedRowHosts(
      last ? [last, ...projection.head] : projection.head,
      projection.groupsByHostId,
    );
    const retainedGroupHosts = historyGroupHosts;
    return {
      ...result,
      readingRowReplacements: {
        get(id) {
          if (result.turns.nestedItemIds.has(id)) return undefined;
          const groupHost = liveGroupHosts.get(id) ?? retainedGroupHosts.get(id) ?? id;
          return (
            result.turns.replacementRowIdByHiddenRowId.get(id) ??
            result.turns.replacementRowIdByHiddenRowId.get(groupHost) ??
            (groupHost === id ? undefined : groupHost)
          );
        },
      },
    };
  };
}

/** Each gap belongs below the last loaded row that comes before it, keyed by row id. */
export function anchorHistoryGaps(
  rows: readonly StreamItem[],
  gaps: readonly TimelineGap[],
): ReadonlyMap<string, TimelineGap> {
  const anchors = new Map<string, TimelineGap>();
  for (const gap of gaps) {
    const row = rows.findLast(
      (item) => item.timelineCursor?.epoch === gap.epoch && item.timelineCursor.seq < gap.startSeq,
    );
    if (row) anchors.set(row.id, gap);
  }
  return anchors;
}
