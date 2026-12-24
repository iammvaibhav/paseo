import { findMessageRows } from "@/agent-stream/chat-find/ranges.web";

export interface MessageSelection {
  itemId: string;
  rows: HTMLElement[];
  range: Range;
}

/** The text selected in one message of the chat, the user's or the agent's. */
export function selectedMessage(root: HTMLElement | null): MessageSelection | null {
  const selection = window.getSelection();
  if (!root || selection?.rangeCount !== 1 || selection.isCollapsed) return null;
  const range = selection.getRangeAt(0);
  const start = messageIdAt(root, range.startContainer);
  if (!start || start !== messageIdAt(root, range.endContainer)) return null;
  if (!range.toString().trim()) return null;
  return { itemId: start, rows: findMessageRows(root, start), range };
}

/** Null outside a message's text, such as in a tool call, a card or the message box. */
function messageIdAt(root: HTMLElement, node: Node): string | null {
  const element = node instanceof Element ? node : node.parentElement;
  const text = element?.closest('[data-message-text="true"]');
  if (!text || !root.contains(text)) return null;
  return text.closest<HTMLElement>("[data-message-id]")?.dataset.messageId ?? null;
}
