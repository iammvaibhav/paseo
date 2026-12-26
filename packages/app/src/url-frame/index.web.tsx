import { type CSSProperties, useCallback, useEffect, useRef, useState } from "react";
import type { UrlFrameProps } from "@getpaseo/plugin/client/ui";

// The page is a real app on another origin: it keeps its own storage and dialogs, and its links
// open in the reader's browser.
const SANDBOX =
  "allow-scripts allow-same-origin allow-forms allow-modals allow-downloads allow-popups allow-popups-to-escape-sandbox";

/** A refused page fires `load` as well, and a page that is there has spoken by then. */
const SILENT_AFTER_LOAD_MS = 4_000;
const NO_LOAD_MS = 20_000;

const styles = {
  root: { position: "relative", display: "flex", flex: 1, width: "100%", minHeight: 0 },
  frame: { display: "block", flex: 1, width: "100%", minHeight: 0, border: 0 },
  hiddenFrame: {
    display: "block",
    flex: 1,
    width: "100%",
    minHeight: 0,
    border: 0,
    visibility: "hidden",
  },
  fallback: { position: "absolute", inset: 0, display: "flex", flexDirection: "column" },
} satisfies Record<string, CSSProperties>;

function isOwnOrigin(url: string): boolean {
  return new URL(url, window.location.href).origin === window.location.origin;
}

export function UrlFrame(props: UrlFrameProps) {
  // allow-same-origin on the app's own origin would hand the page this document.
  if (isOwnOrigin(props.url)) return null;
  // Another page starts over: whether the last one showed says nothing about it.
  return <Frame key={props.url} {...props} />;
}

function Frame({ url, title, testID, isReady, fallback }: UrlFrameProps) {
  const frame = useRef<HTMLIFrameElement>(null);
  const isReadyRef = useRef(isReady);
  isReadyRef.current = isReady;
  const watches = isReady !== undefined;
  const [loaded, setLoaded] = useState(false);
  const [state, setState] = useState<"waiting" | "ready" | "silent">("waiting");
  const handleLoad = useCallback(() => setLoaded(true), []);
  const failed = state === "silent" && fallback !== undefined;

  useEffect(() => {
    if (!watches) return;
    const onMessage = (event: MessageEvent) => {
      if (event.source !== frame.current?.contentWindow) return;
      if (isReadyRef.current?.(event.data)) setState("ready");
    };
    window.addEventListener("message", onMessage);
    return () => window.removeEventListener("message", onMessage);
  }, [watches]);

  useEffect(() => {
    if (!watches || state !== "waiting") return;
    const timer = setTimeout(() => setState("silent"), loaded ? SILENT_AFTER_LOAD_MS : NO_LOAD_MS);
    return () => clearTimeout(timer);
  }, [watches, state, loaded]);

  return (
    <div style={styles.root}>
      <iframe
        ref={frame}
        src={url}
        title={title}
        data-testid={testID}
        sandbox={SANDBOX}
        allow="clipboard-read; clipboard-write; fullscreen"
        referrerPolicy="no-referrer"
        onLoad={handleLoad}
        style={failed ? styles.hiddenFrame : styles.frame}
      />
      {failed ? <div style={styles.fallback}>{fallback}</div> : null}
    </div>
  );
}
