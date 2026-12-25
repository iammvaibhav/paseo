import { randomUUID } from "node:crypto";
import type { AgentTimelineItem } from "./agent-sdk-types.js";

/**
 * Live voice transcript rows. In voice mode a faster voice model (Gemini Live) talks with the
 * user about an agent. Each heard utterance and each spoken reply is mirrored into that agent's
 * timeline as a `user_message` / `assistant_message` carrying `voiceMirrorKind: "qa"`, so the
 * conversation reads in the chat and reaches the agent's model on its next turn.
 *
 * They are display rows and model context, never prompts: they are not rewind anchors, not
 * provider-history prompts, and never the agent's own last reply. Their `messageId` carries
 * {@link VOICE_MIRROR_MESSAGE_ID_PREFIX}, and they have no `clientMessageId`, so submitted-prompt
 * reconciliation never matches them.
 */
export const VOICE_MIRROR_MESSAGE_ID_PREFIX = "voice:";

export type VoiceMirrorRole = "user" | "assistant";

export function isVoiceMirrorItem(item: AgentTimelineItem): boolean {
  return (
    (item.type === "user_message" || item.type === "assistant_message") &&
    item.voiceMirrorKind !== undefined
  );
}

/** `callId` lets the app show the lines of one call as one row. */
export function createVoiceMirrorItem(
  role: VoiceMirrorRole,
  text: string,
  callId?: string,
): AgentTimelineItem {
  const call = callId ? `${callId}:` : "";
  const messageId = `${VOICE_MIRROR_MESSAGE_ID_PREFIX}${call}${randomUUID()}`;
  return role === "user"
    ? { type: "user_message", text, messageId, voiceMirrorKind: "qa" }
    : { type: "assistant_message", text, messageId, voiceMirrorKind: "qa" };
}
