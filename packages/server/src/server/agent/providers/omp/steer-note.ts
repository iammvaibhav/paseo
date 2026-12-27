import { parseAgentMessages } from "../../agent-messages/index.js";

/**
 * Follows a message the user typed into a running turn. Without it the model often writes its
 * answer next to a tool call, where Anthropic shortens longer prose to a summary, or answers only
 * in its thinking. An OMP turn that ends with jobs or subagents running is resumed by their results.
 */
const STEER_NOTE = `<paseo-note>The user typed this message in the chat while you work and is waiting for a reply. Write the reply first, as normal text, before any tool call; your thinking is not shown to them. A question gets its answer, not "noted". Text before a tool call is cut to about 200 characters, so keep it to one or two short sentences. If the answer needs more and you are only waiting for background jobs or subagents, write it in full and end your turn: their results wake you. Then do what the message asks, or go on with the work.</paseo-note>`;

// Any wording, so sessions written with an older note still replay clean.
const TRAILING_NOTE = /\n\n<paseo-note>[^<]*<\/paseo-note>$/;

/** Messages from agents, threads, schedules and other clients carry a marker and get no note. */
function isTypedByUser(text: string): boolean {
  const messages = parseAgentMessages(text);
  return !messages || messages.some((message) => message.source === null);
}

export function withSteerNote(text: string): string {
  return text.trim() && isTypedByUser(text) ? `${text}\n\n${STEER_NOTE}` : text;
}

export function stripSteerNote(text: string): string {
  return text.replace(TRAILING_NOTE, "");
}
