import { isThreadQuestion as isThreadQuestionCall } from "@getpaseo/protocol/doc-threads/closing";
import { continuesTimelineTurn, isTimelineTurnTrigger } from "@getpaseo/protocol/timeline-turn";
import {
  getIncomingAgentMessage,
  isAgentToolCallItem,
  type AgentToolCallItem,
  type StreamItem,
} from "@/types/stream";

/**
 * Runtime turn membership shared with daemon pagination and turnMetrics stamping.
 * Canonical turn IDs take precedence over trigger-shaped rows steered into that run.
 */
export function continuesRuntimeTurn(
  previous: StreamItem | null,
  next: StreamItem | null,
): boolean {
  if (!previous || !next) return false;
  return continuesTimelineTurn(
    previous.turnId,
    next.turnId,
    isTurnTrigger(next) && !continuesProjectedTrigger(previous, next),
  );
}

/**
 * Visual turn membership: every user prompt starts a new visual turn even when
 * steered into the same provider runtime turn. Non-user / autonomous turns still
 * split on runtime turn IDs (or trigger fallback when IDs are absent).
 */
export function continuesTurn(previous: StreamItem | null, next: StreamItem | null): boolean {
  if (!previous || !next) return false;
  // Voice rows sit between agent turns: nothing continues one, and it continues nothing.
  if (isVoiceRow(previous)) return false;
  const source = turnSource(next);
  if (
    source.kind === "user_message" ||
    (next.kind === "plugin" && getIncomingAgentMessage(source))
  ) {
    return continuesProjectedTrigger(previous, next);
  }
  return continuesRuntimeTurn(previous, next);
}

/**
 * Every canonical turn owns its response, including system-triggered runs.
 */
export function continuesResponse(previous: StreamItem | null, next: StreamItem | null): boolean {
  if (!previous || !next) return false;
  return continuesTurn(previous, next);
}

export function isTurnBoundary(previous: StreamItem | null, next: StreamItem | null): boolean {
  return previous !== null && next !== null && !continuesTurn(previous, next);
}

export function isResponseBoundary(previous: StreamItem | null, next: StreamItem | null): boolean {
  return previous !== null && next !== null && !continuesResponse(previous, next);
}

/** Whether `item` begins a new chronological turn after `previous`. */
export function startsNewTurn(item: StreamItem, previous: StreamItem | null): boolean {
  return previous === null || isTurnBoundary(previous, item);
}

export function belongsToTurn(item: StreamItem, turnId: string | null): boolean {
  return turnId !== null && item.turnId === turnId;
}

/** A transcript row of a live voice conversation, not part of any agent turn. */
export function isVoiceRow(item: StreamItem): boolean {
  if (item.kind === "voice_call") return true;
  return (
    (item.kind === "user_message" || item.kind === "assistant_message") &&
    item.voiceMirrorKind !== undefined
  );
}

/** The row of a thread on the chat, standing where its question reached the agent. */
export function isThreadQuestion(item: StreamItem): item is AgentToolCallItem {
  return isAgentToolCallItem(item) && isThreadQuestionCall(item.payload.data);
}

export function turnSource(item: StreamItem): StreamItem {
  return item.kind === "plugin" ? (item.source ?? item) : item;
}

/** Inputs that start a turn when older history has no canonical turn IDs. */
export function isTurnTrigger(item: StreamItem): boolean {
  const source = turnSource(item);
  if (isAgentToolCallItem(source)) {
    return isTimelineTurnTrigger({ type: source.kind, name: source.payload.data.name });
  }
  if (source.kind === "user_message" || source.kind === "assistant_message") {
    return isTimelineTurnTrigger({ type: source.kind, voiceMirrorKind: source.voiceMirrorKind });
  }
  return source.kind === "voice_call" || isTimelineTurnTrigger({ type: source.kind });
}

/** Consecutive replacement rows for one prompt represent a single trigger. */
export function continuesProjectedTrigger(previous: StreamItem, next: StreamItem): boolean {
  return (
    previous.kind === "plugin" &&
    next.kind === "plugin" &&
    previous.source === next.source &&
    isTurnTrigger(next)
  );
}
