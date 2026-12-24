import type { PageState } from "@getpaseo/protocol/page/kit";

// A report is a few KB (scroll offsets, form values); a page that stores more is ignored
// rather than kept, so one chatty page cannot grow this without bound.
const MAX_STATE_JSON_LENGTH = 200_000;
const MAX_PAGES = 200;

interface StoredPage {
  state: PageState | null;
  height: number | null;
}

/**
 * The last state and content height each page reported, by page key. A page frame unmounts
 * when its workspace tab is evicted or its row scrolls out of the chat's virtual list, so they
 * have to live outside the component. The height lets the next mount take its place in the
 * chat at once, instead of growing from the initial height under the reader. In memory only:
 * an app reload starts every page fresh.
 */
class PageStateStore {
  private readonly pages = new Map<string, StoredPage>();

  get(key: string): PageState | null {
    return this.pages.get(key)?.state ?? null;
  }

  getHeight(key: string): number | null {
    return this.pages.get(key)?.height ?? null;
  }

  set(key: string, state: PageState): void {
    if (JSON.stringify(state).length > MAX_STATE_JSON_LENGTH) return;
    this.store(key, { state, height: this.getHeight(key) });
  }

  /** A page the growth limit stopped has no height of its own: it starts over, with null. */
  setHeight(key: string, height: number | null): void {
    this.store(key, { state: this.get(key), height });
  }

  private store(key: string, page: StoredPage): void {
    // Re-insert so the Map's order is least recently reported first.
    this.pages.delete(key);
    this.pages.set(key, page);
    if (this.pages.size > MAX_PAGES) {
      const oldest = this.pages.keys().next().value;
      if (oldest !== undefined) this.pages.delete(oldest);
    }
  }
}

export const pageStateStore = new PageStateStore();
