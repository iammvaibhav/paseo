import type { PageState } from "@getpaseo/protocol/page/kit";

// A report is a few KB (scroll offsets, form values); a page that stores more is ignored
// rather than kept, so one chatty page cannot grow this without bound.
const MAX_STATE_JSON_LENGTH = 200_000;
const MAX_PAGES = 200;

/**
 * The last state each page reported, by page key. A page frame unmounts when its workspace
 * tab is evicted or its row scrolls out of the chat's virtual list, so the state has to live
 * outside the component. In memory only: an app reload starts every page fresh.
 */
class PageStateStore {
  private readonly pages = new Map<string, PageState>();

  get(key: string): PageState | null {
    return this.pages.get(key) ?? null;
  }

  set(key: string, state: PageState): void {
    if (JSON.stringify(state).length > MAX_STATE_JSON_LENGTH) return;
    // Re-insert so the Map's order is least recently reported first.
    this.pages.delete(key);
    this.pages.set(key, state);
    if (this.pages.size > MAX_PAGES) {
      const oldest = this.pages.keys().next().value;
      if (oldest !== undefined) this.pages.delete(oldest);
    }
  }
}

export const pageStateStore = new PageStateStore();
