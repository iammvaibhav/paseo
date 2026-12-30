import { isResourceSaverEnabled } from "@/hooks/use-settings/resource-saver";

/** A page can hold a whole film, so the pages kept in memory are counted by size, not number. */
const MAX_CACHED_CHARS = 60_000_000;

/**
 * Pages read from their host. A stored page never changes, so it is fetched once, and a row that
 * scrolls away while its page is still loading finds the same download when it comes back. The
 * pages used last stay; the newest one always does, whatever its size.
 */
export class StoredPages {
  private readonly pages = new Map<string, string>();
  private readonly loading = new Map<string, Promise<string>>();
  private chars = 0;

  constructor(private readonly maxChars?: number) {}

  get(key: string): string | undefined {
    const html = this.pages.get(key);
    if (html !== undefined) {
      this.pages.delete(key);
      this.pages.set(key, html);
    }
    return html;
  }

  load(key: string, fetch: () => Promise<string>): Promise<string> {
    const running = this.loading.get(key);
    if (running) return running;
    const download = fetch()
      .then((html) => {
        this.add(key, html);
        return html;
      })
      .finally(() => this.loading.delete(key));
    this.loading.set(key, download);
    return download;
  }

  private add(key: string, html: string): void {
    this.pages.set(key, html);
    this.chars += html.length;
    const limit = this.maxChars ?? (isResourceSaverEnabled() ? 6_000_000 : MAX_CACHED_CHARS);
    for (const [oldest, { length }] of this.pages) {
      if (this.chars <= limit || oldest === key) return;
      this.pages.delete(oldest);
      this.chars -= length;
    }
  }
}

export const storedPages = new StoredPages();
