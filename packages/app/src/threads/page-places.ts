import type { PageQuote, PageRect, PageSelection } from "@getpaseo/protocol/page/kit";
import type { PageFrameThreads } from "@/components/page-frame/types";
import type { Theme } from "@/styles/theme";
import type { MessageThread } from "./context";
import type { QuoteAnchor } from "./quote-range";

/** The threads of a page as its frame takes them. */
export function pagePassages(threads: readonly MessageThread[]): PageFrameThreads["passages"] {
  return threads.map(({ anchor, id, isOpen }) => ({
    id,
    quote: anchor.quote,
    before: anchor.before ?? "",
    after: anchor.after ?? "",
    isOpen,
  }));
}

export const pageThreadColors = (theme: Theme) => ({
  thread: theme.colors.threadHighlight,
  open: theme.colors.threadHighlightOpen,
});

export interface OpenPage {
  itemId: string;
  title: string;
  /** The page's window in this one. Null while it is not mounted or hidden. */
  frameRect(): DOMRect | null;
  selection: PageSelection | null;
  /** By thread. Null until the page has reported them. */
  places: Record<string, PageRect> | null;
  /**
   * Where each text was last. The page takes a moment to report a thread that was just started, and
   * once more when the thread is sent and gets another id.
   */
  textPlaces: Map<string, PageRect>;
}

const textKey = ({ after = "", before = "", quote }: QuoteAnchor) =>
  JSON.stringify([before, quote, after]);

/** What the pages of one chat report of their text, which this document cannot see into. */
export class PagePlaces {
  private readonly pages = new Map<string, OpenPage>();
  private readonly listeners = new Set<() => void>();
  private readonly escapeListeners = new Set<() => void>();

  readonly subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };

  /** Escape pressed inside a page, which keeps its keys from this document. */
  onEscape(listener: () => void): () => void {
    this.escapeListeners.add(listener);
    return () => {
      this.escapeListeners.delete(listener);
    };
  }

  escape(): void {
    for (const listener of this.escapeListeners) listener();
  }

  private changed(): void {
    for (const listener of this.listeners) listener();
  }

  open(page: Pick<OpenPage, "itemId" | "title" | "frameRect">): () => void {
    const opened: OpenPage = {
      ...page,
      selection: null,
      places: null,
      textPlaces: new Map(),
    };
    this.pages.set(page.itemId, opened);
    return () => {
      if (this.pages.get(page.itemId) !== opened) return;
      this.pages.delete(page.itemId);
      this.changed();
    };
  }

  clearSelection(): void {
    if (!this.selected()) return;
    for (const page of this.pages.values()) page.selection = null;
    this.changed();
  }

  setSelection(itemId: string, selection: PageSelection | null): void {
    // One selection in the chat: a new one takes the place of another page's.
    for (const page of this.pages.values()) {
      if (page.itemId === itemId) {
        page.selection = selection;
        const place = selection && boundsOf(selection.rects);
        if (place) page.textPlaces.set(textKey(selection), place);
      } else if (selection) page.selection = null;
    }
    this.changed();
  }

  setPlaces(
    itemId: string,
    places: Record<string, PageRect>,
    passages: readonly (PageQuote & { id: string })[],
  ): void {
    const page = this.pages.get(itemId);
    if (!page) return;
    page.places = places;
    for (const passage of passages) {
      const place = places[passage.id];
      if (place) page.textPlaces.set(textKey(passage), place);
    }
    this.changed();
  }

  /** The page with a selection, and where that is in this window. */
  selected(): {
    page: OpenPage;
    selection: PageSelection;
    rects: PageRect[];
    pointer: { x: number; y: number } | null;
  } | null {
    for (const page of this.pages.values()) {
      const frame = page.selection && page.frameRect();
      if (!page.selection || !frame) continue;
      const { pointer, rects } = page.selection;
      return {
        page,
        selection: page.selection,
        rects: rects.map((rect) => inWindow(rect, frame)),
        pointer: pointer && { x: frame.left + pointer.x, y: frame.top + pointer.y },
      };
    }
    return null;
  }

  /** The page is not in the document or still loads, so nothing is known of its texts. */
  isPending(itemId: string): boolean {
    return !this.pages.get(itemId)?.places;
  }

  /** Where a thread's passage is in this window. */
  find(itemId: string, placeId: string, anchor: QuoteAnchor): PageRect | null {
    const page = this.pages.get(itemId);
    const place = page?.places?.[placeId] ?? page?.textPlaces.get(textKey(anchor));
    const frame = place && page?.frameRect();
    return place && frame ? inWindow(place, frame) : null;
  }
}

function boundsOf(rects: readonly PageRect[]): PageRect | null {
  if (rects.length === 0) return null;
  return {
    left: Math.min(...rects.map(({ left }) => left)),
    top: Math.min(...rects.map(({ top }) => top)),
    right: Math.max(...rects.map(({ right }) => right)),
    bottom: Math.max(...rects.map(({ bottom }) => bottom)),
  };
}

/** A page cannot point outside its own frame, whatever it reports. */
function inWindow(rect: PageRect, frame: DOMRect): PageRect {
  const x = (value: number) => Math.min(Math.max(frame.left + value, frame.left), frame.right);
  const y = (value: number) => Math.min(Math.max(frame.top + value, frame.top), frame.bottom);
  return { left: x(rect.left), top: y(rect.top), right: x(rect.right), bottom: y(rect.bottom) };
}
