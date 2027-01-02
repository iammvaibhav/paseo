import { useCallback, useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";

export interface ItsaplanEmbedProps {
  origin: string;
  project?: string;
  /** Bump to remount the embed (retry after a failed load). */
  attempt: number;
  onLoaded: () => void;
  onFailed: () => void;
  testID?: string;
}

// Web fallback for the native WebView (the app ships to both platforms — see
// html-preview.web.tsx). A cross-origin iframe keeps its own cookies and
// storage, so itsaplan's session stays isolated from the Paseo origin without a
// sandbox that would break sign-in. `allow-top-navigation` is deliberately not
// granted: the frame may navigate itself within our shell but never take over
// the Paseo window. Unlike the native side there is no reliable error signal
// for an unreachable origin (load fires either way): the probe below catches
// origins that refuse connections, and the screen's load timeout the ones that
// never answer.
const IFRAME_STYLE = {
  flex: 1,
  minHeight: 0,
  border: "none",
  backgroundColor: "white",
} as const;

/** Each origin and each retry gets a fresh iframe: `src` is fixed when the frame mounts. */
export function ItsaplanEmbed(props: ItsaplanEmbedProps) {
  return <ItsaplanFrame key={`${props.attempt}:${props.origin}`} {...props} />;
}

function ItsaplanFrame({ origin, project, onLoaded, onFailed, testID }: ItsaplanEmbedProps) {
  const { t } = useTranslation();
  const [loaded, setLoaded] = useState(false);
  const iframeRef = useRef<HTMLIFrameElement | null>(null);
  const srcRef = useRef<string | null>(null);
  if (srcRef.current == null) {
    const trimmed = project?.trim();
    srcRef.current = trimmed
      ? `${origin.replace(/\/+$/, "")}/project/${encodeURIComponent(trimmed)}`
      : origin;
  }
  const unreachableRef = useRef(false);
  const handleLoad = useCallback(() => {
    if (unreachableRef.current) {
      return;
    }
    setLoaded(true);
    onLoaded();
  }, [onLoaded]);

  // Reachability probe. An opaque no-cors request resolves on any HTTP response
  // and rejects only when the connection itself fails (refused, DNS, TLS) — or
  // when redirects loop. The origin root is itsaplan's sign-in bounce (/ →
  // sign-in → /), and this cookie-less probe never keeps the session cookie, so
  // probing the root looped until the fetch failed and showed "Cannot reach
  // itsaplan" over a working board. A no-cors fetch must follow redirects, so
  // probe a static path that has none.
  useEffect(() => {
    let cancelled = false;
    const controller = new AbortController();
    fetch(new URL("/favicon.ico", origin), {
      mode: "no-cors",
      cache: "no-store",
      signal: controller.signal,
    }).catch(() => {
      if (cancelled) {
        return;
      }
      unreachableRef.current = true;
      onFailed();
    });
    return () => {
      cancelled = true;
      controller.abort();
    };
  }, [origin, onFailed]);

  useEffect(() => {
    if (!loaded || project == null || !iframeRef.current?.contentWindow) {
      return;
    }
    iframeRef.current.contentWindow.postMessage(
      { type: "paseo:navigate-project", projectKey: project.trim() },
      "*",
    );
  }, [project, loaded]);

  return (
    <iframe
      ref={iframeRef}
      data-testid={testID}
      title={t("sidebar.sections.itsaplan")}
      src={srcRef.current ?? origin}
      onLoad={handleLoad}
      // itsaplan is a trusted first-party app the user points this at, and it
      // needs same-origin to read its own session cookie and run its own
      // scripts. That pair is what the rule objects to, and it is right that
      // the combination gives no isolation — a same-origin frame can clear its
      // own sandbox. Kept anyway as the narrowest declaration of intent (no
      // top-navigation, no downloads, no pointer lock). Contrast
      // html-preview.web.tsx, which renders UNTRUSTED repo documents and must
      // withhold allow-same-origin for the sandbox to mean anything.
      // eslint-disable-next-line react/iframe-missing-sandbox
      sandbox="allow-scripts allow-same-origin allow-forms allow-popups"
      referrerPolicy="no-referrer"
      style={IFRAME_STYLE}
    />
  );
}

/**
 * No-op outside the Electron shell. Only the desktop build keeps a persistent
 * guest that can be warmed ahead of time; an iframe and a react-native WebView
 * are created by rendering them.
 */
export function warmItsaplanEmbed(_origin: string): void {}

export function navigateItsaplanEmbedProject(_projectKey: string): void {}

export function prefetchItsaplanProject(_projectKey: string): void {}

export function prefetchItsaplanProjects(_projectKeys: readonly string[]): void {}

export function prefetchItsaplanAllProjects(): void {}
