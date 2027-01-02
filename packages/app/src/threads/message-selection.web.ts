import { findMessageRows } from "@/agent-stream/chat-find/ranges.web";

export interface MessageSelection {
  itemId: string;
  rows: HTMLElement[];
  range: Range;
}

/**
 * The text selected in one message of the chat, the user's or the agent's. A drag often ends in
 * the space around the message, and a triple click ends in the one after it.
 */
export function selectedMessage(root: HTMLElement | null): MessageSelection | null {
  const selection = window.getSelection();
  if (!root || selection?.rangeCount !== 1 || selection.isCollapsed) return null;
  const range = selection.getRangeAt(0);
  const start = messageIdAt(root, range.startContainer);
  const end = messageIdAt(root, range.endContainer);
  if (start && start === end) {
    if (!range.toString().trim()) return null;
    return { itemId: start, rows: findMessageRows(root, start), range };
  }
  const isFromBox = [range.startContainer, range.endContainer].some((node) =>
    (node instanceof Element ? node : node.parentElement)?.closest("[data-thread-margin]"),
  );
  if ((!start && !end) || isFromBox) return null;
  return onlyMessageIn(root, range);
}

/** The selected part of the one message in a range that is larger. Null with text of several. */
function onlyMessageIn(root: HTMLElement, range: Range): MessageSelection | null {
  let itemId: string | null = null;
  let clipped: Range | null = null;
  for (const text of root.querySelectorAll('[data-message-text="true"]')) {
    if (!range.intersectsNode(text)) continue;
    const part = document.createRange();
    part.selectNodeContents(text);
    if (range.comparePoint(text, 0) < 0) part.setStart(range.startContainer, range.startOffset);
    if (range.comparePoint(text, text.childNodes.length) > 0) {
      part.setEnd(range.endContainer, range.endOffset);
    }
    if (!part.toString().trim()) continue;
    const id = messageIdAt(root, text);
    if (!id || (itemId && itemId !== id)) return null;
    if (clipped) clipped.setEnd(part.endContainer, part.endOffset);
    else clipped = part;
    itemId = id;
  }
  return itemId && clipped ? { itemId, rows: findMessageRows(root, itemId), range: clipped } : null;
}

/** Null outside a message's text, such as in a tool call, a card or the message box. */
function messageIdAt(root: HTMLElement, node: Node): string | null {
  const element = node instanceof Element ? node : node.parentElement;
  const text = element?.closest('[data-message-text="true"]');
  if (!text || !root.contains(text)) return null;
  return text.closest<HTMLElement>("[data-message-id]")?.dataset.messageId ?? null;
}
