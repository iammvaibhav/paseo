/**
 * What the persistent itsaplan guest has on screen: nothing usable yet, a page, or a failed load.
 *
 * Tracked from the guest's creation, not from the pane: the guest loads while no pane is mounted
 * (it is warmed at launch and parked between visits), so a pane that waited for a load event of
 * its own could miss the only one there is.
 */
export type ItsaplanGuestLoad = "loading" | "ready" | "failed";

export interface ItsaplanGuestLoadTracker {
  get: () => ItsaplanGuestLoad;
  /** The caller is about to point the guest somewhere else. */
  restart: () => void;
  subscribe: (listener: () => void) => () => void;
}

type GuestWebview = HTMLElement & {
  executeJavaScript?: (code: string) => Promise<unknown>;
};

const ERR_ABORTED = -3;
const RESPONSE_STATUS_SCRIPT = `performance.getEntriesByType("navigation")[0]?.responseStatus`;

/**
 * A page counts as loaded at `dom-ready`: `did-finish-load` waits for every image and script, so
 * one slow request would hold the spinner over a page the user can already work in. Once loaded it
 * stays loaded through its own reloads and redirects, until a main-frame load fails.
 */
export function trackItsaplanGuestLoad(webview: GuestWebview): ItsaplanGuestLoadTracker {
  let state: ItsaplanGuestLoad = "loading";
  // Chromium's error page fires `dom-ready` and `did-finish-load` like any page, but only a real
  // document fires `did-navigate`.
  let showsErrorPage = false;
  let documentCount = 0;
  const listeners = new Set<() => void>();
  const set = (next: ItsaplanGuestLoad) => {
    if (next === state) return;
    state = next;
    for (const listener of listeners) listener();
  };

  // The webview tag's events carry no HTTP status, and a proxy in front of a stopped itsaplan
  // answers 502 with an empty body.
  const failOnServerError = async () => {
    const checked = documentCount;
    const status = await webview.executeJavaScript?.(RESPONSE_STATUS_SCRIPT);
    if (checked === documentCount && typeof status === "number" && status >= 500) set("failed");
  };

  webview.addEventListener("did-navigate", () => {
    documentCount += 1;
    showsErrorPage = false;
  });
  webview.addEventListener("dom-ready", () => {
    if (showsErrorPage) return;
    set("ready");
    failOnServerError().catch(() => undefined);
  });
  webview.addEventListener("did-fail-load", (event) => {
    // A failed subresource leaves the page usable, and a navigation the page replaced is aborted.
    const failure = event as Event & { isMainFrame?: boolean; errorCode?: number };
    if (failure.isMainFrame === false || failure.errorCode === ERR_ABORTED) return;
    documentCount += 1;
    showsErrorPage = true;
    set("failed");
  });
  webview.addEventListener("render-process-gone", () => set("failed"));

  return {
    get: () => state,
    restart: () => set("loading"),
    subscribe: (listener) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  };
}
