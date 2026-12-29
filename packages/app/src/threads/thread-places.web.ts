import type { DocThread } from "@getpaseo/protocol/doc-threads/types";
import { findMessageRows } from "@/agent-stream/chat-find/ranges.web";
import { isOnWholeChat, type NewThread, type OpenBox } from "./open-threads";
import type { PagePlaces } from "./page-places";
import type { Box } from "./placement";
import { quoteRange } from "./quote-range";

/** What a box is about. Null for a thread on a file or on the whole chat, which has no place in it. */
export function aboutOf(box: OpenBox, threads: readonly DocThread[]): NewThread | null {
  if (box.kind === "new") return isOnWholeChat(box.thread) ? null : box.thread;
  const thread = threads.find((candidate) => candidate.id === box.threadId);
  return thread?.subject && !isOnWholeChat(thread)
    ? { subject: thread.subject, anchor: thread.anchor }
    : null;
}

/** What a page calls the text of the box. */
export function placeIdOf(box: OpenBox): string {
  return box.kind === "thread" ? box.threadId : box.key;
}

/** Finds the texts of threads in the window, again and again while they are in the document. */
export class ThreadPlaces {
  // Finding a quote reads the whole message; asking a found range for its place does not.
  private readonly ranges = new Map<string, Range>();

  constructor(
    private readonly getRoot: () => HTMLElement | null,
    private readonly pages: PagePlaces | null,
  ) {}

  /** Null while the text is not in the document. `isExact` is false when only its message is. */
  find(box: OpenBox, threads: readonly DocThread[]): { rect: Box; isExact: boolean } | null {
    const about = aboutOf(box, threads);
    if (!about) return null;
    const { anchor, subject } = about;
    const inPage = this.pages?.find(subject.itemId, placeIdOf(box), anchor);
    if (inPage) return { rect: inPage, isExact: true };
    const held = this.ranges.get(box.key);
    if (held && !held.collapsed && held.startContainer.isConnected) {
      const rect = shownRect(held);
      if (rect) return { rect, isExact: true };
    }
    this.ranges.delete(box.key);
    const rows = findMessageRows(this.getRoot(), subject.itemId);
    const range = subject.kind === "message" ? quoteRange(rows, anchor) : null;
    const rect = range && shownRect(range);
    if (rect) {
      this.ranges.set(box.key, range);
      return { rect, isExact: true };
    }
    const row = rows.map(shownRect).find((candidate) => candidate !== null);
    return row ? { rect: row, isExact: false } : null;
  }

  isHeld(key: string): boolean {
    return this.ranges.get(key)?.startContainer.isConnected === true;
  }
}

function shownRect(target: Range | HTMLElement): DOMRect | null {
  const rect = target.getBoundingClientRect();
  return rect.height > 0 ? rect : null;
}
