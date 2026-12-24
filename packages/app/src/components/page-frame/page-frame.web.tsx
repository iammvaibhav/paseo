import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import {
  buildPageDocument,
  buildPageKitTheme,
  PAGE_HOST_SOURCE,
  parsePageFrameMessage,
  type PageHostThemeMessage,
  type PageHostVisibilityMessage,
} from "@getpaseo/protocol/page/kit";
import { framedPageSource, resolvePageFrameHeight, type PageFrameProps } from "./types";
import { pageStateStore } from "./page-state-store";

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
  const srcDoc = useMemo(
    () =>
      html === null
        ? undefined
        : buildPageDocument({
            html,
            theme: kitThemeRef.current,
            bridge: "iframe",
            scrolls: fill,
            state: stateKeyRef.current ? pageStateStore.get(stateKeyRef.current) : null,
          }),
    [fill, html],
  );
  const [contentHeight, setContentHeight] = useState<number | null>(() =>
    stateKey ? pageStateStore.getHeight(stateKey) : null,
  );
  const onOpenUrlRef = useRef(onOpenUrl);
  onOpenUrlRef.current = onOpenUrl;
  const onEscapeRef = useRef(onEscape);
  onEscapeRef.current = onEscape;
  const rendered = useRendered(iframeRef);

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
      else if (message.type === "escape") onEscapeRef.current?.();
      else if (message.type === "state") {
        if (stateKeyRef.current) pageStateStore.set(stateKeyRef.current, message.state);
      } else if (message.type === "scroll-up") {
        // The browser scrolls the chat for a wheel over this frame, but the wheel event stays
        // in the page. The chat stops following the newest message when it sees one.
        iframeRef.current?.dispatchEvent(new WheelEvent("wheel", { bubbles: true, deltaY: -1 }));
      } else postTheme();
    }
    window.addEventListener("message", receive);
    return () => window.removeEventListener("message", receive);
  }, []);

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
