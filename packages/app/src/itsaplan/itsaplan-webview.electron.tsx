import { useEffect, useRef } from "react";
import { useIsFocused } from "expo-router/react-navigation";
import { withUnistyles } from "react-native-unistyles";
import type { Theme } from "@/styles/theme";
import {
  ensurePersistentBrowserWebview,
  getResidentBrowserWebview,
  hidePersistentBrowserWebview,
  isBrowserWebviewAttached,
  navigatePersistentBrowserWebview,
  showPersistentBrowserWebview,
} from "@/desktop/browser/resident-webviews";
import { buildItsaplanAppearance, buildItsaplanAppearanceScript } from "./itsaplan-appearance";
import { trackItsaplanGuestLoad, type ItsaplanGuestLoadTracker } from "./itsaplan-guest-load";
import type { ItsaplanEmbedProps } from "./itsaplan-webview.web";

export type { ItsaplanEmbedProps };

// Electron embed. Metro resolves .electron.tsx ahead of .web.tsx for the desktop
// build, so this replaces the iframe there — and it has to, because a
// cross-origin IFRAME cannot hold an itsaplan session at all.
//
// itsaplan is served from a different origin than the Paseo app, so an iframe's
// cookies are third-party and Chromium drops them. Observed end to end: the
// sign-in POST returns 200 with a token, the very next get-session returns
// `null`, and the button sits on "Signing in…" forever. better-auth issues its
// cookie SameSite=Lax (itsaplan packages/auth defaultCookieAttributes), which is
// never sent in a third-party context, and relaxing that to SameSite=None would
// weaken CSRF posture for a multi-user tracker to work around a container
// choice.
//
// A <webview> is not a subframe: it hosts an independent top-level document in
// its own guest WebContents, so its cookies are first-party to itsaplan's own
// origin and are kept. That is the same reason code-server's cookie auth already
// works in Paseo's browser pane.
//
// PERSISTENT, not per-mount. The guest is created once and then parked offscreen
// when the pane unmounts, exactly as VS Code Web does — see
// resident-webviews.ts. Creating and destroying it per visit reloaded the whole
// app every time the user navigated back, which is the difference between an
// instant pane and a spinner. Parking keeps the WebContents (and its session)
// alive for the rest of the app's lifetime.
//
// Warmed at launch (warmItsaplanEmbed, called from the host runtime once the
// host list is known) so the first visit reveals a loaded page instead of a
// spinner. It was lazy before, on the theory that a session which never opens
// the pane should not pay for a hot guest; in practice the pane is opened every
// session and the first-visit load was the whole cost.
//
// resident-webviews owns partition and attach: prepareBrowserWebview reads the
// partition from the desktop bridge, which matters because the main process
// refuses any attach whose partition is not the Paseo browser profile
// (packages/desktop/src/features/browser-webviews/index.ts
// isPaseoBrowserWebviewAttach). Sharing that profile also means itsaplan keeps
// the same cookie jar as the VS Code Web embed and stays signed in across
// restarts.

/** One hot guest for itsaplan, independent of workspace. */
const ITSAPLAN_BROWSER_ID = "itsaplan-embed";

interface ItsaplanGuest {
  webview: HTMLElement;
  /** Origin the guest was last pointed at. */
  origin: string;
  load: ItsaplanGuestLoadTracker;
}

/**
 * The hot guest, or null before it is first created. Module scope, because the
 * guest outlives every pane, and the record of what it shows has to survive
 * them.
 */
let guest: ItsaplanGuest | null = null;

/** The guest, created on `url` when there is none yet. Null without a desktop bridge. */
function ensureGuest(origin: string, url: string): ItsaplanGuest | null {
  const webview = ensurePersistentBrowserWebview({ browserId: ITSAPLAN_BROWSER_ID, url });
  if (!webview) {
    return null;
  }
  if (guest?.webview !== webview) {
    guest = { webview, origin, load: trackItsaplanGuestLoad(webview) };
  }
  return guest;
}

type WebviewWithScript = HTMLElement & {
  executeJavaScript?: (code: string) => Promise<unknown>;
};

const pendingPrefetchKeys = new Set<string>();
let pendingNavigateKey: string | null = null;
/**
 * Origin the guest was last pointed at. Needed because a click in the sidebar
 * knows the project but not the itsaplan address, and the fallback below has to
 * build a real URL.
 */
let lastEmbedOrigin: string | null = null;
/** Project the fallback reload already ran for, so it runs at most once per key. */
let reloadedForKey: string | null = null;

/**
 * Readiness is deliberately NOT consulted here. The gate is an attribute that
 * `did-start-loading` removes and only `dom-ready` restores, and a guest that
 * outlives every pane mount ends up with the attribute gone while it is very
 * much alive: measured on a running desktop app, `data-paseo-dom-ready` was
 * null while `executeJavaScript` resolved normally. Gating on it turned every
 * project switch into a silent queue that nothing ever flushed.
 */
function resolveGuestScriptTarget(): WebviewWithScript | null {
  const webview = getResidentBrowserWebview(ITSAPLAN_BROWSER_ID) as WebviewWithScript | null;
  if (!webview || typeof webview.executeJavaScript !== "function") {
    return null;
  }
  return webview;
}

/** False when there is no attached guest to run it, which is the case for a moment after launch. */
function runScriptInWebview(script: string): boolean {
  const webview = resolveGuestScriptTarget();
  if (!webview || !isBrowserWebviewAttached(webview)) {
    return false;
  }
  webview.executeJavaScript?.(script).catch(() => undefined);
  return true;
}

// Reports which path it took so the caller can tell a real client-side
// navigation from a no-op. The guest is persistent and never reloaded, so it can
// be running an itsaplan build whose bridge is absent — and the fallbacks below
// are not equivalent: Next's App Router ignores a synthetic popstate, so
// "postMessage then pushState" silently changes nothing.
function navigationScript(projectKey: string): string {
  const keyJson = JSON.stringify(projectKey);
  return `
    (function() {
      try {
        if (window.__paseo_itsaplan?.navigateProject) {
          window.__paseo_itsaplan.navigateProject(${keyJson});
          return "bridge";
        }
        window.postMessage({ type: 'paseo:navigate-project', projectKey: ${keyJson} }, '*');
        return "no-bridge";
      } catch (err) {
        return "error";
      }
    })()
  `;
}

/** Full guest navigation: correct project at the cost of a reload. */
function reloadGuestToProject(projectKey: string): void {
  if (!lastEmbedOrigin || reloadedForKey === projectKey) {
    return;
  }
  reloadedForKey = projectKey;
  const url = `${lastEmbedOrigin.replace(/\/+$/, "")}/project/${encodeURIComponent(projectKey)}`;
  navigatePersistentBrowserWebview(ITSAPLAN_BROWSER_ID, url);
}

/**
 * Points the running itsaplan SPA at a project client-side, avoiding a reload.
 * The inject is attempted whenever the guest element exists — see
 * `resolveGuestScriptTarget` for why readiness is not a precondition — and the
 * guest's own answer decides what happens next: a bridge call is the fast path,
 * anything else reloads the guest outright, because a slow switch beats a
 * switch that never happens.
 */
export function navigateItsaplanEmbedProject(projectKey: string): void {
  const trimmed = projectKey.trim();
  if (!trimmed) {
    return;
  }
  pendingNavigateKey = trimmed;
  const webview = resolveGuestScriptTarget();
  if (!webview) {
    return;
  }
  try {
    webview
      .executeJavaScript?.(navigationScript(trimmed))
      .then((result) => {
        if (result === "bridge") {
          pendingNavigateKey = null;
          reloadedForKey = null;
          return true;
        }
        reloadGuestToProject(trimmed);
        return false;
      })
      .catch(() => reloadGuestToProject(trimmed));
  } catch {
    // A guest detached mid-click rejects synchronously; a reload still lands.
    reloadGuestToProject(trimmed);
  }
}

function flushPendingNavigate(): void {
  if (pendingNavigateKey) {
    navigateItsaplanEmbedProject(pendingNavigateKey);
  }
}

function runPrefetchScript(key: string): boolean {
  const keyJson = JSON.stringify(key);
  const script = `
    (function() {
      try {
        if (window.__paseo_itsaplan?.prefetchProject) {
          window.__paseo_itsaplan.prefetchProject(${keyJson});
          return true;
        }
        window.postMessage({ type: 'paseo:prefetch-project', projectKey: ${keyJson} }, '*');
        return true;
      } catch (err) {
        return false;
      }
    })()
  `;
  return runScriptInWebview(script);
}

/**
 * Prefetches a project's route chunks and React Query cache inside the itsaplan webview.
 */
export function prefetchItsaplanProject(projectKey: string): void {
  const trimmed = projectKey.trim();
  if (!trimmed) {
    return;
  }
  if (!runPrefetchScript(trimmed)) {
    pendingPrefetchKeys.add(trimmed);
  }
}

/**
 * Prefetches every project the signed-in account can see.
 * itsaplan lists them and fills the React Query + route caches.
 */
export function prefetchItsaplanAllProjects(): void {
  const script = `
    (function() {
      try {
        if (window.__paseo_itsaplan?.prefetchAllProjects) {
          window.__paseo_itsaplan.prefetchAllProjects();
          return true;
        }
        window.postMessage({ type: 'paseo:prefetch-all-projects' }, '*');
        return true;
      } catch (err) {
        return false;
      }
    })()
  `;
  runScriptInWebview(script);
}

/**
 * Prefetches multiple project routes and data caches in the background.
 */
export function prefetchItsaplanProjects(projectKeys: readonly string[]): void {
  const validKeys = projectKeys.map((k) => k.trim()).filter(Boolean);
  if (validKeys.length === 0) {
    return;
  }
  for (const key of validKeys) {
    prefetchItsaplanProject(key);
  }
}

function flushPendingPrefetches(): void {
  if (pendingPrefetchKeys.size === 0) {
    return;
  }
  for (const key of pendingPrefetchKeys) {
    runPrefetchScript(key);
  }
  pendingPrefetchKeys.clear();
}

/** Paseo's palette for the guest, as a script; null until the pane has rendered once. */
let appearanceScript: string | null = null;

function sendAppearance(): void {
  if (appearanceScript) runScriptInWebview(appearanceScript);
}

/**
 * Keeps the guest on Paseo's palette. Only this leaf re-renders on a theme change (it gets the
 * theme through `withUnistyles`), not the pane.
 */
function AppearanceSync({ appearanceJson }: { appearanceJson: string }): null {
  useEffect(() => {
    appearanceScript = buildItsaplanAppearanceScript(JSON.parse(appearanceJson));
    sendAppearance();
  }, [appearanceJson]);
  return null;
}

const ThemedAppearanceSync = withUnistyles(AppearanceSync);
const appearanceMapping = (theme: Theme) => ({
  appearanceJson: JSON.stringify(buildItsaplanAppearance(theme)),
});

function warmGuestCaches(): void {
  sendAppearance();
  flushPendingPrefetches();
  prefetchItsaplanAllProjects();
  flushPendingNavigate();
}

/**
 * Create the itsaplan guest and start loading it before anyone opens the pane.
 * Safe to call repeatedly: the guest is created once, and a call for an origin
 * that is already loading or loaded does nothing.
 */
export function warmItsaplanEmbed(origin: string): void {
  if (guest !== null || !ensureGuest(origin, origin)) {
    return;
  }
  lastEmbedOrigin = origin;
}

const CONTAINER_STYLE = {
  flex: 1,
  minHeight: 0,
  position: "relative",
} as const;

export function ItsaplanEmbed({
  origin,
  project,
  attempt,
  onLoaded,
  onFailed,
  testID,
}: ItsaplanEmbedProps) {
  const containerRef = useRef<HTMLDivElement | null>(null);
  // Read callbacks through a ref: they change identity on every render of the
  // parent, and re-running the effect would re-park and re-reveal the guest.
  const handlersRef = useRef({ onLoaded, onFailed });
  handlersRef.current = { onLoaded, onFailed };

  const desiredProjectRef = useRef<string | undefined>(project);
  desiredProjectRef.current = project;
  const lastAttemptRef = useRef(attempt);
  // The stack keeps a covered screen mounted and mounts another one for a second
  // visit, so several panes can share the one guest. Only the one on screen
  // drives it.
  const isFocused = useIsFocused();

  useEffect(() => {
    const container = containerRef.current;
    if (!container || !isFocused) {
      return undefined;
    }
    lastEmbedOrigin = origin;
    const activeProject = desiredProjectRef.current?.trim();
    const initialUrl = activeProject
      ? `${origin.replace(/\/+$/, "")}/project/${encodeURIComponent(activeProject)}`
      : origin;
    const current = ensureGuest(origin, initialUrl);
    if (!current) {
      // No desktop bridge, or no document to attach to: the pane's unreachable
      // state is the honest outcome rather than an empty container.
      handlersRef.current.onFailed();
      return undefined;
    }

    const retried = lastAttemptRef.current !== attempt;
    lastAttemptRef.current = attempt;
    // A guest that already shows this origin is left alone: navigating it would
    // throw away a loaded page.
    if (current.origin !== origin || retried || current.load.get() === "failed") {
      current.origin = origin;
      current.load.restart();
      navigatePersistentBrowserWebview(ITSAPLAN_BROWSER_ID, initialUrl);
    }

    const syncGuest = () => {
      if (current.load.get() !== "ready") {
        return;
      }
      warmGuestCaches();
      if (desiredProjectRef.current) {
        navigateItsaplanEmbedProject(desiredProjectRef.current);
      }
    };
    // The guest paints above the screen, so it is shown only with a page in it:
    // over the screen's error state it would cover the Retry button.
    const present = () => {
      const load = current.load.get();
      if (load === "ready") {
        showPersistentBrowserWebview(ITSAPLAN_BROWSER_ID, container);
        handlersRef.current.onLoaded();
        return;
      }
      hidePersistentBrowserWebview(ITSAPLAN_BROWSER_ID);
      if (load === "failed") {
        handlersRef.current.onFailed();
      }
    };

    const unsubscribe = current.load.subscribe(present);
    current.webview.addEventListener("did-finish-load", syncGuest);
    present();
    syncGuest();

    return () => {
      unsubscribe();
      current.webview.removeEventListener("did-finish-load", syncGuest);
      // Park, never destroy: this is what keeps the next visit instant. Not when
      // the next pane already shows it.
      hidePersistentBrowserWebview(ITSAPLAN_BROWSER_ID, container);
    };
  }, [origin, attempt, isFocused]);

  useEffect(() => {
    if (project != null) {
      navigateItsaplanEmbedProject(project);
    }
  }, [project]);

  return (
    <div ref={containerRef} style={CONTAINER_STYLE} data-testid={testID}>
      <ThemedAppearanceSync uniProps={appearanceMapping} />
    </div>
  );
}
