import {
  buildVideoPageHtml,
  type PageHostThreadsMessage,
  type PageRect,
  type PageSelection,
} from "@getpaseo/protocol/page/kit";
import type { PageThemeTokens } from "@getpaseo/protocol/page/theme";
import type { ThreadKey } from "@/threads/quick-prompts";

/** An agent page: its own HTML, or a URL the reader's device can load. */
export type PageSource = { kind: "html"; html: string } | { kind: "url"; url: string };

/**
 * What the frame loads. A URL naming a video file becomes a paused player page, because the
 * browser's own media document for that file starts playing as soon as the chat mounts it.
 */
export function framedPageSource(source: PageSource): PageSource {
  if (source.kind !== "url") return source;
  const html = buildVideoPageHtml(source.url);
  return html === null ? source : { kind: "html", html };
}

/** Threads on the page's text. Only an HTML page reports its text. */
export interface PageFrameThreads {
  passages: PageHostThreadsMessage["threads"];
  colors: PageHostThreadsMessage["colors"];
  /**
   * In a browser: what is selected, whenever the reader finished selecting. In a WebView: what the
   * reader starts a thread on, from the selection menu.
   */
  onSelection(selection: PageSelection | null, key?: ThreadKey): void;
  onPlaces(places: Record<string, PageRect>): void;
  /** The reader clicked or tapped the passage of these threads. */
  onPress(threadIds: readonly string[], options: { byTouch: boolean }): void;
  /** Escape pressed in the page and not handled by it. */
  onEscape(): void;
}

/** What the reader entered in the page, as JSON, and the page's own line for it (or ""). */
export interface PageFrameSend {
  data: string;
  label: string;
}

export type PageFrameSendResult = { ok: true } | { ok: false; error: string };

export interface PageFrameProps {
  source: PageSource;
  title: string;
  tokens: PageThemeTokens;
  /** Frame height of a URL page, which cannot report its own. HTML pages fit their content. */
  urlHeight?: number;
  /** Fill the parent and scroll inside, instead of fitting the content (the full-size viewer). */
  fill?: boolean;
  onOpenUrl: (url: string) => void;
  /** Escape pressed inside the page and not handled by it. Only the full-size viewer acts on it. */
  onEscape?: () => void;
  /**
   * Names this page for the reader state it reports (scroll, tabs, form values). A frame that
   * mounts again under the same key, after its tab was evicted or its row scrolled out of the
   * chat's virtual list, loads the page where the reader left it. The full-size view has the same
   * key, for what the reader entered. No key, no restore.
   */
  stateKey?: string;
  threads?: PageFrameThreads;
  /** Serves the page's `paseo.send`. Only an HTML page can send; without it, sending fails. */
  onSend?: (send: PageFrameSend) => Promise<PageFrameSendResult>;
  testID?: string;
}

export const PAGE_FRAME_MIN_HEIGHT = 80;
/** Shown before an HTML page reports its height, so the row does not jump from zero. */
export const PAGE_FRAME_INITIAL_HEIGHT = 160;
export const PAGE_URL_DEFAULT_HEIGHT = 640;

/**
 * The frame height in pixels, or null when the frame fills its parent. An HTML page is as
 * tall as its content, however long, so the chat is the only vertical scroll; the kit keeps
 * that height finite. A URL page cannot report its height and scrolls inside its frame.
 */
export function resolvePageFrameHeight(input: {
  source: PageSource;
  fill: boolean;
  contentHeight: number | null;
  urlHeight?: number;
}): number | null {
  if (input.fill) return null;
  if (input.source.kind === "url") return input.urlHeight ?? PAGE_URL_DEFAULT_HEIGHT;
  return Math.max(input.contentHeight ?? PAGE_FRAME_INITIAL_HEIGHT, PAGE_FRAME_MIN_HEIGHT);
}
