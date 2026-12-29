import type { DocThreadSubject } from "@getpaseo/protocol/doc-threads/types";
import { findMessageRows } from "@/agent-stream/chat-find/ranges.web";
import { getHostRuntimeStore } from "@/runtime/host-runtime";
import { planTimelinePromptJump } from "@/timeline/timeline-sync-plan";
import type { Box } from "./placement";
import { quoteRange, type QuoteAnchor } from "./quote-range";
import type { ThreadLayerProps } from "./thread-layer-props";

type Stream = Omit<ThreadLayerProps, "children">;

const DEADLINE_MS = 5_000;
/** The box beside the text starts a little above it. */
const ROOM_ABOVE = 24;
/** Enough words to find a message by, short enough to stay inside one line of its source. */
const SEARCH_WORDS = 6;

/**
 * Brings a thread's selection on screen, loading its part of the history first when needed. Does
 * nothing when it is on screen. Resolves false when the message is gone, such as after a rewind.
 */
export async function revealQuote({
  root,
  subject,
  anchor,
  serverId,
  agentId,
  getStream,
  findInPage,
  isPagePending,
  signal,
}: {
  root: HTMLElement | null;
  subject: DocThreadSubject;
  anchor: QuoteAnchor;
  serverId: string;
  agentId: string;
  getStream(): Stream;
  /** The passage of a page, which reports it once it has loaded. */
  findInPage(): Box | null;
  /** Until then the start of the page is all there is to go by. */
  isPagePending(): boolean;
  signal: AbortSignal;
}): Promise<boolean> {
  const findRow = () =>
    findMessageRows(root, subject.itemId).find((row) => row.getBoundingClientRect().height > 0);
  const find = (): Box | null => {
    const rows = findMessageRows(root, subject.itemId);
    const range = subject.kind === "message" ? quoteRange(rows, anchor) : null;
    return findInPage() ?? (range ?? findRow())?.getBoundingClientRect() ?? null;
  };
  const row = findRow();
  const shown = find();
  if (row && shown && !isPagePending() && isOnScreen(row, shown)) return true;
  if (!isLoaded(getStream(), subject.itemId)) {
    if (!(await load({ subject, anchor, serverId, agentId, getStream, signal }))) return false;
  }
  const deadline = performance.now() + DEADLINE_MS;
  let isWaiting = false;
  while (!signal.aborted && performance.now() < deadline) {
    const stream = getStream();
    if (!stream.visibleMessageIds.has(subject.itemId)) {
      stream.revealLoadedMessage(subject.itemId);
    } else {
      const place = find();
      const viewport = stream.viewportRef.current;
      if (place && isPagePending()) {
        // The browser may not load a page that is out of view.
        if (!isWaiting) viewport?.scrollToMessage?.(subject.itemId);
        isWaiting = true;
        await nextFrame();
        continue;
      }
      if (place) {
        viewport?.scrollToMessage?.(subject.itemId, {
          signal,
          targetTop: () => {
            const top = find()?.top;
            return top === undefined ? null : top - ROOM_ABOVE;
          },
        });
        await nextFrame();
        await nextFrame();
        return true;
      }
      // Mounts the message's rows; a virtualized one far away has none yet.
      viewport?.scrollToMessage?.(subject.itemId);
    }
    await nextFrame();
  }
  return false;
}

function isLoaded(stream: Stream, itemId: string): boolean {
  return stream.items.some((item) => item.id === itemId);
}

/** Loads the message's part of the history. False when the message is gone. */
async function load({
  signal,
  ...message
}: Parameters<typeof locate>[0] & { signal: AbortSignal }): Promise<boolean> {
  const cursor = await locate(message);
  if (!cursor || signal.aborted) return false;
  const { agentId, serverId } = message;
  const plan = planTimelinePromptJump(cursor);
  await getHostRuntimeStore().fetchAgentTimeline(serverId, agentId, plan);
  return true;
}

async function locate({
  subject,
  anchor,
  serverId,
  agentId,
  getStream,
}: {
  subject: DocThreadSubject;
  anchor: QuoteAnchor;
  serverId: string;
  agentId: string;
  getStream(): Stream;
}): Promise<{ epoch: string; seq: number } | null> {
  if (subject.cursor && subject.cursor.epoch === getStream().epoch) return subject.cursor;
  // The host numbers a chat anew when it loads it again, so an old position means nothing.
  const query = anchor.quote.trim().split(/\s+/).slice(0, SEARCH_WORDS).join(" ");
  const client = getHostRuntimeStore().getClient(serverId);
  if (!query || !client) return null;
  const { epoch, locations } = await client.searchAgentTimeline({ agentId, query });
  const [match] = locations;
  return match ? { epoch, seq: match.seq } : null;
}

function isOnScreen(row: HTMLElement, rect: Box): boolean {
  let top = 0;
  let bottom = window.innerHeight;
  for (let parent = row.parentElement; parent; parent = parent.parentElement) {
    if (!/auto|scroll/.test(getComputedStyle(parent).overflowY)) continue;
    const bounds = parent.getBoundingClientRect();
    top = Math.max(top, bounds.top);
    bottom = Math.min(bottom, bounds.bottom);
  }
  return rect.top >= top && rect.top < bottom;
}

function nextFrame(): Promise<void> {
  return new Promise((resolve) => requestAnimationFrame(() => resolve()));
}
