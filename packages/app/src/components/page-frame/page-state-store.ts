import AsyncStorage from "@react-native-async-storage/async-storage";
import type { PageState } from "@getpaseo/protocol/page/kit";
import { z } from "zod";

// A report is a few KB (scroll offsets, form values); a page that stores more is ignored
// rather than kept, so one chatty page cannot grow this without bound.
const MAX_STATE_JSON_LENGTH = 200_000;
const MAX_PAGES = 200;

const STORAGE_KEY = "@paseo:answered-pages";
const MAX_SAVED_PAGES = 30;
const MAX_SAVED_JSON_LENGTH = 50_000;
const SAVE_DELAY_MS = 500;

interface StoredPage {
  state: PageState | null;
  height: number | null;
}

const SavedPagesSchema = z.record(
  z.string(),
  z.object({ state: z.record(z.string(), z.unknown()), height: z.number().nullable() }),
);

/** How often the page has sent something with `paseo.send`; the kit counts it in its state. */
function sentCount(state: PageState | null): number {
  const count = (state?.sent as { count?: unknown } | undefined)?.count;
  return typeof count === "number" ? count : 0;
}

/**
 * The last state and content height each page reported, by page key. A page frame unmounts
 * when its workspace tab is evicted or its row scrolls out of the chat's virtual list, so they
 * have to live outside the component. The height lets the next mount take its place in the
 * chat at once, instead of growing from the initial height under the reader.
 *
 * In memory, except for pages that sent something to their agent: those are saved on this
 * device, so the answers the reader gave are still in the page after an app reload.
 */
export class PageStateStore {
  private readonly pages = new Map<string, StoredPage>();
  private readonly listeners = new Set<() => void>();
  private saveTimer: ReturnType<typeof setTimeout> | undefined;
  private loaded = false;

  constructor(private readonly storage: Pick<typeof AsyncStorage, "getItem" | "setItem">) {
    void this.load();
  }

  /** Whether the saved pages are in. A page takes its state once, when it loads. */
  readonly isLoaded = (): boolean => this.loaded;

  readonly subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  get(key: string): PageState | null {
    return this.pages.get(key)?.state ?? null;
  }

  getHeight(key: string): number | null {
    return this.pages.get(key)?.height ?? null;
  }

  set(key: string, state: PageState): void {
    if (JSON.stringify(state).length > MAX_STATE_JSON_LENGTH) return;
    const sentBefore = sentCount(this.get(key));
    this.store(key, { state, height: this.getHeight(key) });
    const sent = sentCount(state);
    if (sent > 0) this.scheduleSave(sent === sentBefore ? SAVE_DELAY_MS : 0);
  }

  /** A page the growth limit stopped has no height of its own: it starts over, with null. */
  setHeight(key: string, height: number | null): void {
    const state = this.get(key);
    this.store(key, { state, height });
    if (sentCount(state) > 0) this.scheduleSave(SAVE_DELAY_MS);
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

  private async load(): Promise<void> {
    try {
      const saved = SavedPagesSchema.safeParse(
        JSON.parse((await this.storage.getItem(STORAGE_KEY)) ?? "{}"),
      );
      const reported = [...this.pages];
      if (saved.success)
        for (const [key, page] of Object.entries(saved.data)) this.store(key, page);
      for (const [key, page] of reported) this.store(key, page);
    } catch (error) {
      console.warn("[pages] Could not read the saved page state", error);
    }
    this.loaded = true;
    for (const listener of this.listeners) listener();
  }

  private scheduleSave(delayMs: number): void {
    clearTimeout(this.saveTimer);
    this.saveTimer = setTimeout(() => void this.save(), delayMs);
  }

  private async save(): Promise<void> {
    const answered = [...this.pages]
      .filter(
        ([, { state }]) =>
          sentCount(state) > 0 && JSON.stringify(state).length <= MAX_SAVED_JSON_LENGTH,
      )
      .slice(-MAX_SAVED_PAGES);
    try {
      await this.storage.setItem(STORAGE_KEY, JSON.stringify(Object.fromEntries(answered)));
    } catch (error) {
      console.warn("[pages] Could not save the page state", error);
    }
  }
}

export const pageStateStore = new PageStateStore(AsyncStorage);

/**
 * The state for a frame of the page, inline or full size. Both have the same answers, but each
 * scrolls on its own: only the full-size view scrolls the page itself.
 */
export function readPageState(key: string, isFullSize: boolean): PageState | null {
  const state = pageStateStore.get(key);
  return state && isFullSize ? { ...state, scroll: {} } : state;
}

export function writePageState(key: string, isFullSize: boolean, state: PageState): void {
  const scroll = pageStateStore.get(key)?.scroll ?? {};
  pageStateStore.set(key, isFullSize ? { ...state, scroll } : state);
}
