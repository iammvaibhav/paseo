import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import {
  buildPageDocument,
  buildPageKitTheme,
  PAGE_HOST_SOURCE,
  parsePageFrameMessage,
  type PageFrameMessage,
  type PageSending,
  type PageHostThemeMessage,
  type PageHostThreadsMessage,
  type PageHostVisibilityMessage,
} from "@getpaseo/protocol/page/kit";
import { START_THREAD_EVENT } from "@/threads/start-event";
import {
  framedPageSource,
  resolvePageFrameHeight,
  type PageFrameProps,
  type PageFrameThreads,
} from "./types";
import { pageStateStore, readPageState, writePageState } from "./page-state-store";
import { usePageSends } from "./use-page-sends";

// A page is its own opaque origin: it runs scripts and loads the network, but it cannot
// reach this document, its storage, or the daemon session. No popups: the kit routes
// links and window.open to the host instead. No modals: an alert() in a reply would block
// the whole app.
const HTML_SANDBOX = "allow-scripts allow-forms";
// A URL page is a real app at another origin; it keeps that origin for its own storage.
const URL_SANDBOX = "allow-scripts allow-forms allow-modals allow-same-origin allow-downloads";
const SAME_ORIGIN_URL_SANDBOX = "allow-scripts allow-forms allow-modals";

function urlSandbox(url: string): string {
  try {
    // Same origin + allow-same-origin would hand the page this document. Never grant both.
    return new URL(url).origin === window.location.origin ? SAME_ORIGIN_URL_SANDBOX : URL_SANDBOX;
  } catch {
    return SAME_ORIGIN_URL_SANDBOX;
  }
}

/**
 * True once the element has a layout box. A page runs its scripts once, on load; loaded
 * under a `display: none` ancestor (a hidden panel or route) it has no layout, so a page
 * that measures on load lays out zeros. Mermaid then throws "svg element not in render
 * tree" and leaves "Syntax error in text" diagrams behind.
 */
function useRendered(ref: React.RefObject<HTMLElement | null>): boolean {
  const [rendered, setRendered] = useState(false);
  useLayoutEffect(() => {
    const element = ref.current;
    if (rendered || !element) return;
    if (element.getClientRects().length > 0) {
      setRendered(true);
      return;
    }
    // A display: none subtree has a zero box; showing it gives the element a size.
    const observer = new ResizeObserver(() => {
      if (element.getClientRects().length > 0) setRendered(true);
    });
    observer.observe(element);
    return () => observer.disconnect();
  }, [ref, rendered]);
  return rendered;
}

/** An agent page inline in the chat: a sandboxed iframe on the chat's own background. */
type ThreadMessage = Extract<
  PageFrameMessage,
  { type: "selection" | "thread-places" | "thread-press" | "start-thread" | "thread-key" }
>;

function receiveThreadMessage(
  message: ThreadMessage,
  frame: HTMLIFrameElement,
  threads: PageFrameThreads | undefined,
  sending: PageSending | undefined,
): void {
  if (message.type === "thread-key") {
    // A frame can post arbitrary selections. Only the kit has this document's send key.
    if (
      typeof sending === "object" &&
      message.key === sending.key &&
      document.activeElement === frame
    ) {
      threads?.onSelection(message.selection, message.letter);
    }
  } else if (message.type === "selection") threads?.onSelection(message.selection);
  else if (message.type === "thread-places") threads?.onPlaces(message.places);
  else if (message.type === "thread-press") {
    const { byTouch, ids } = message;
    if (byTouch || document.activeElement === frame) threads?.onPress(ids, { byTouch });
  }
  // Only from the page the reader is in; a page cannot take the focus by itself.
  else if (document.activeElement === frame) window.dispatchEvent(new Event(START_THREAD_EVENT));
}

export function PageFrame({
  source: requestedSource,
  title,
  tokens,
  urlHeight,
  fill = false,
  onOpenUrl,
  onEscape,
  testID,
  stateKey,
  threads,
  onSend,
}: PageFrameProps) {
  const source = useMemo(() => framedPageSource(requestedSource), [requestedSource]);
  const iframeRef = useRef<HTMLIFrameElement | null>(null);
  const kitTheme = useMemo(() => buildPageKitTheme(tokens), [tokens]);
  // The document is built once per mount; token changes while the row stays mounted go in
  // by postMessage, so the page repaints without reloading. A full theme switch remounts the
  // chat, and the rebuilt document carries the new theme.
  const kitThemeRef = useRef(kitTheme);
  kitThemeRef.current = kitTheme;
  const html = source.kind === "html" ? source.html : null;
  const stateKeyRef = useRef(stateKey);
  stateKeyRef.current = stateKey;
  const { sending, receiveSend } = usePageSends(requestedSource, onSend, (message) =>
    iframeRef.current?.contentWindow?.postMessage(message, "*"),
  );
  const srcDoc = useMemo(
    () =>
      html === null
        ? undefined
        : buildPageDocument({
            html,
            theme: kitThemeRef.current,
            bridge: "iframe",
            scrolls: fill,
            state: stateKeyRef.current ? readPageState(stateKeyRef.current, fill) : null,
            send: sending,
          }),
    [fill, html, sending],
  );
  const [contentHeight, setContentHeight] = useState<number | null>(() =>
    stateKey ? pageStateStore.getHeight(stateKey) : null,
  );
  const onOpenUrlRef = useRef(onOpenUrl);
  onOpenUrlRef.current = onOpenUrl;
  const onEscapeRef = useRef(onEscape);
  onEscapeRef.current = onEscape;
  const rendered = useRendered(iframeRef);
  const threadsRef = useRef(threads);
  threadsRef.current = threads;
  const passages = threads?.passages;
  const threadColors = threads?.colors;
  const threadsMessage = useMemo(
    (): PageHostThreadsMessage | null =>
      passages && threadColors
        ? { source: PAGE_HOST_SOURCE, type: "threads", threads: passages, colors: threadColors }
        : null,
    [passages, threadColors],
  );
  const threadsMessageRef = useRef(threadsMessage);
  threadsMessageRef.current = threadsMessage;
  useEffect(() => {
    if (threadsMessage) iframeRef.current?.contentWindow?.postMessage(threadsMessage, "*");
  }, [threadsMessage]);

  useEffect(() => {
    function postTheme(): void {
      const message: PageHostThemeMessage = {
        source: PAGE_HOST_SOURCE,
        type: "theme",
        theme: kitThemeRef.current,
      };
      iframeRef.current?.contentWindow?.postMessage(message, "*");
    }
    function receive(event: MessageEvent): void {
      if (event.source !== iframeRef.current?.contentWindow) return;
      const message = parsePageFrameMessage(event.data);
      if (!message) return;
      if (message.type === "height") {
        setContentHeight(message.height);
        if (stateKeyRef.current) {
          pageStateStore.setHeight(stateKeyRef.current, message.limited ? null : message.height);
        }
      } else if (message.type === "open") onOpenUrlRef.current(message.url);
      else if (message.type === "escape") {
        onEscapeRef.current?.();
        threadsRef.current?.onEscape();
      } else if (message.type === "state") {
        if (stateKeyRef.current) writePageState(stateKeyRef.current, fill, message.state);
      } else if (message.type === "send") {
        receiveSend(message);
      } else if (message.type === "scroll-up") {
        // The browser scrolls the chat for a wheel over this frame, but the wheel event stays
        // in the page. The chat stops following the newest message when it sees one.
        iframeRef.current?.dispatchEvent(new WheelEvent("wheel", { bubbles: true, deltaY: -1 }));
      } else if (message.type === "ready") {
        postTheme();
        const { current } = threadsMessageRef;
        if (current) iframeRef.current?.contentWindow?.postMessage(current, "*");
      } else receiveThreadMessage(message, iframeRef.current, threadsRef.current, sending);
    }
    window.addEventListener("message", receive);
    return () => window.removeEventListener("message", receive);
  }, [fill, receiveSend, sending]);

  useEffect(() => {
    if (source.kind !== "html") return;
    const message: PageHostThemeMessage = {
      source: PAGE_HOST_SOURCE,
      type: "theme",
      theme: kitTheme,
    };
    iframeRef.current?.contentWindow?.postMessage(message, "*");
  }, [kitTheme, source.kind]);

  // A hidden tab or chat puts the frame under display: none; Chromium then drops the page's
  // scroll offset. The page cannot see that itself, so tell it when its box goes and returns.
  useEffect(() => {
    const element = iframeRef.current;
    if (!element) return;
    let visible = true;
    const observer = new ResizeObserver(() => {
      const next = element.getClientRects().length > 0;
      if (next === visible) return;
      visible = next;
      const message: PageHostVisibilityMessage = {
        source: PAGE_HOST_SOURCE,
        type: "visibility",
        visible: next,
      };
      element.contentWindow?.postMessage(message, "*");
    });
    observer.observe(element);
    return () => observer.disconnect();
  }, []);

  const height = resolvePageFrameHeight({ source, fill, contentHeight, urlHeight }) ?? "100%";

  const style = useMemo<React.CSSProperties>(
    () => ({
      display: "block",
      width: "100%",
      height,
      border: 0,
      background: "transparent",
      // Chromium paints an opaque canvas behind an iframe whose color-scheme differs from
      // the parent's; match it so the page stays on the chat's own background.
      colorScheme: tokens.colorScheme,
    }),
    [height, tokens.colorScheme],
  );

  return (
    <iframe
      ref={iframeRef}
      title={title}
      data-testid={testID}
      sandbox={source.kind === "html" ? HTML_SANDBOX : urlSandbox(source.url)}
      srcDoc={rendered ? srcDoc : undefined}
      src={rendered && source.kind === "url" ? source.url : undefined}
      referrerPolicy="no-referrer"
      style={style}
    />
  );
}
