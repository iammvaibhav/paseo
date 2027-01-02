import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { Platform, StyleSheet as RNStyleSheet } from "react-native";
import { WebView, type WebViewMessageEvent } from "react-native-webview";
import type { ShouldStartLoadRequest } from "react-native-webview/lib/WebViewTypes";
import {
  buildPageDocument,
  buildPageKitTheme,
  PAGE_HOST_SOURCE,
  parsePageFrameMessage,
  type PageHostSendResultMessage,
  type PageHostStartThreadMessage,
  type PageHostThemeMessage,
  type PageHostThreadsMessage,
} from "@getpaseo/protocol/page/kit";
import { useRetainedPanelActive } from "@/components/retained-panel";
import { framedPageSource, resolvePageFrameHeight, type PageFrameProps } from "./types";
import { pageStateStore, readPageState, writePageState } from "./page-state-store";
import { usePageSends } from "./use-page-sends";

const ORIGIN_WHITELIST = ["*"];

function originOf(url: string): string | null {
  try {
    return new URL(url).origin;
  } catch {
    return null;
  }
}

/** An agent page inline in the chat on iOS and Android: a transparent WebView. */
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
  const { t } = useTranslation();
  const source = useMemo(() => framedPageSource(requestedSource), [requestedSource]);
  const webViewRef = useRef<WebView | null>(null);
  const kitTheme = useMemo(() => buildPageKitTheme(tokens), [tokens]);
  // Built once per mount; token changes while mounted are injected, so the page repaints
  // without reloading.
  const kitThemeRef = useRef(kitTheme);
  kitThemeRef.current = kitTheme;
  const html = source.kind === "html" ? source.html : null;
  const stateKeyRef = useRef(stateKey);
  stateKeyRef.current = stateKey;
  const send = useCallback(
    (
      message:
        | PageHostThemeMessage
        | PageHostThreadsMessage
        | PageHostStartThreadMessage
        | PageHostSendResultMessage,
    ) => {
      webViewRef.current?.injectJavaScript(
        `window.__paseoPageReceive && window.__paseoPageReceive(${JSON.stringify(message)}); true;`,
      );
    },
    [],
  );
  const { sending, receiveSend } = usePageSends(requestedSource, onSend, send);
  const webViewSource = useMemo(
    () =>
      html === null
        ? { uri: source.kind === "url" ? source.url : "about:blank" }
        : {
            html: buildPageDocument({
              html,
              theme: kitThemeRef.current,
              bridge: "webview",
              scrolls: fill,
              state: stateKeyRef.current ? readPageState(stateKeyRef.current, fill) : null,
              send: sending,
            }),
          },
    [fill, html, sending, source],
  );
  const [contentHeight, setContentHeight] = useState<number | null>(() =>
    stateKey ? pageStateStore.getHeight(stateKey) : null,
  );
  const [limited, setLimited] = useState(false);
  // A page runs its scripts once, on load. Native keeps a hidden panel's chat live under
  // display: none, so wait until the panel has been on screen: a page that measures on load
  // (Mermaid, D3) has no layout to measure while hidden.
  const panelActive = useRetainedPanelActive();
  const shownRef = useRef(panelActive);
  if (panelActive) shownRef.current = true;

  const injectTheme = useCallback(
    () => send({ source: PAGE_HOST_SOURCE, type: "theme", theme: kitThemeRef.current }),
    [send],
  );

  const passages = threads?.passages;
  const threadColors = threads?.colors;
  const injectThreads = useCallback(() => {
    if (!passages || !threadColors) return;
    send({ source: PAGE_HOST_SOURCE, type: "threads", threads: passages, colors: threadColors });
  }, [passages, send, threadColors]);
  useEffect(injectThreads, [injectThreads]);
  // Android would show these entries in place of its own, Copy among them.
  const offersThreads =
    threads !== undefined && source.kind === "html" && !fill && Platform.OS === "ios";
  const menuItems = useMemo(
    () => (offersThreads ? [{ key: "startThread", label: t("threads.start") }] : undefined),
    [offersThreads, t],
  );
  // A page cannot open the box by itself: its selection counts once per press of the menu.
  const startsThreadRef = useRef(false);
  const startThread = useCallback(() => {
    startsThreadRef.current = true;
    send({ source: PAGE_HOST_SOURCE, type: "start-thread" });
  }, [send]);

  useEffect(() => {
    if (source.kind === "html") injectTheme();
  }, [injectTheme, kitTheme, source.kind]);

  const handleMessage = useCallback(
    (event: WebViewMessageEvent) => {
      let value: unknown;
      try {
        value = JSON.parse(event.nativeEvent.data);
      } catch {
        return;
      }
      const message = parsePageFrameMessage(value);
      if (!message) return;
      if (message.type === "height") {
        setContentHeight(message.height);
        setLimited(message.limited);
        if (stateKey) pageStateStore.setHeight(stateKey, message.limited ? null : message.height);
      } else if (message.type === "open") onOpenUrl(message.url);
      else if (message.type === "escape") onEscape?.();
      else if (message.type === "state") {
        if (stateKey) writePageState(stateKey, fill, message.state);
      } else if (message.type === "send") {
        receiveSend(message);
      } else if (message.type === "ready") {
        injectTheme();
        injectThreads();
      } else if (message.type === "thread-press") {
        threads?.onPress(message.ids, { byTouch: message.byTouch });
      } else if (message.type === "selection" && startsThreadRef.current) {
        startsThreadRef.current = false;
        threads?.onSelection(message.selection);
      }
    },
    [fill, injectTheme, injectThreads, onEscape, onOpenUrl, receiveSend, stateKey, threads],
  );

  const pageOrigin = source.kind === "url" ? originOf(source.url) : null;
  const handleShouldStartLoad = useCallback(
    (request: ShouldStartLoadRequest) => {
      const { url } = request;
      if (url === "about:blank" || url.startsWith("data:") || url.startsWith("about:srcdoc")) {
        return true;
      }
      // Sub-frames (embeds) load in place; isTopFrame is iOS-only, so only an explicit
      // `true` counts as a top-level navigation.
      if (request.isTopFrame !== true) return true;
      if (pageOrigin !== null && originOf(url) === pageOrigin) return true;
      if (/^https?:\/\//i.test(url)) onOpenUrl(url);
      return false;
    },
    [onOpenUrl, pageOrigin],
  );

  const scrolls = source.kind === "url" || fill || limited;
  const height = resolvePageFrameHeight({ source, fill, contentHeight, urlHeight });
  const style = useMemo(
    () => [styles.webView, height === null ? styles.fill : { height }],
    [height],
  );

  if (!shownRef.current) return null;
  return (
    <WebView
      ref={webViewRef}
      testID={testID}
      accessibilityLabel={title}
      source={webViewSource}
      originWhitelist={ORIGIN_WHITELIST}
      style={style}
      containerStyle={styles.container}
      onMessage={handleMessage}
      menuItems={menuItems}
      onCustomMenuSelection={startThread}
      onShouldStartLoadWithRequest={handleShouldStartLoad}
      scrollEnabled={scrolls}
      nestedScrollEnabled={scrolls}
      bounces={false}
      setSupportMultipleWindows={false}
      allowsLinkPreview={false}
      javaScriptEnabled
      domStorageEnabled
    />
  );
}

const styles = RNStyleSheet.create({
  // A transparent WebView is not opaque, so the chat background shows through.
  webView: { backgroundColor: "transparent" },
  container: { backgroundColor: "transparent" },
  fill: { flex: 1 },
});
