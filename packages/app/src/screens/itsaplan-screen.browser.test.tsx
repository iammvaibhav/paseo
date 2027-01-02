import React, { act } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { clearResidentBrowserWebviewsForTests } from "@/desktop/browser/resident-webviews";
import { prefetchItsaplanProject, warmItsaplanEmbed } from "@/itsaplan/itsaplan-webview";
import {
  leavePane,
  makeItsaplanHost,
  openPane,
  retryButton,
  retryIsClickable,
  setCovered,
  setHosts,
  spinner,
} from "@/test/itsaplan-pane";

vi.mock("expo-router", async (importActual) => ({
  ...(await importActual<typeof import("expo-router")>()),
  useLocalSearchParams: () => ({}),
}));
// Metro picks the .electron file in the desktop app.
vi.mock("@/itsaplan/itsaplan-webview", () => import("@/itsaplan/itsaplan-webview.electron"));
vi.mock("@/components/headers/menu-header", () => ({ MenuHeader: () => null }));

const ORIGIN = "http://tracker-host:3001";
type Guest = HTMLElement & { src: string };

/** Scripts Paseo ran in the page. */
let scripts: string[] = [];

function guest(): Guest {
  const webview = document.querySelector<Guest>('[data-paseo-browser-id="itsaplan-embed"]');
  if (!webview) throw new Error("The itsaplan guest was not created");
  return webview;
}

/** Answers the scripts Paseo runs in the page; `status` is the document's HTTP status. */
function servePage(status = 200): void {
  Object.assign(guest(), {
    getWebContentsId: () => 1,
    executeJavaScript: async (code: string) => {
      scripts.push(code);
      return code.includes("responseStatus") ? status : "bridge";
    },
  });
}

/** Until the page process is attached, Electron's methods on the element throw on the spot. */
function delayAttachment(): void {
  const notAttached = () => {
    throw new Error(
      "The WebView must be attached to the DOM and the dom-ready event emitted before this method can be called.",
    );
  };
  Object.assign(guest(), { getWebContentsId: notAttached, executeJavaScript: notAttached });
}

async function emit(type: string, detail: Record<string, unknown> = {}): Promise<void> {
  await act(async () => {
    guest().dispatchEvent(Object.assign(new Event(type), detail));
  });
}

async function loadPage(status = 200): Promise<void> {
  servePage(status);
  await emit("did-navigate");
  await emit("dom-ready");
  await emit("did-finish-load");
}

/** Electron's order for a failed load: the error page is ready and finished like any page. */
async function failLoad(): Promise<void> {
  servePage(0);
  await emit("did-fail-load", { isMainFrame: true, errorCode: -102, validatedURL: ORIGIN });
  await emit("dom-ready");
  await emit("did-finish-load");
}

const paneShowsGuest = () => guest().parentElement?.getAttribute("aria-hidden") === "false";

beforeEach(() => {
  scripts = [];
  vi.stubGlobal("React", React);
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("fetch", async () => new Response(null));
  vi.stubGlobal("paseoDesktop", {
    platform: "darwin",
    browser: { registerAttachedBrowser: async () => undefined },
    browserEditor: { setInsecureOrigins: async () => undefined },
  });
  setHosts([makeItsaplanHost("Tracker")]);
});

afterEach(async () => {
  await leavePane();
  clearResidentBrowserWebviewsForTests();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("ItsaplanScreen in the desktop app", () => {
  it("shows no spinner over a page that loaded before the pane opened", async () => {
    warmItsaplanEmbed(ORIGIN);
    await loadPage();

    await openPane();

    expect(spinner()).toBeNull();
    expect(paneShowsGuest()).toBe(true);
  });

  it("shows no spinner after leaving the pane and coming back", async () => {
    await openPane();
    expect(spinner()).not.toBeNull();
    await loadPage();
    expect(spinner()).toBeNull();

    await leavePane();
    await openPane();

    expect(spinner()).toBeNull();
    expect(paneShowsGuest()).toBe(true);
  });

  it("takes the page off screen while another screen covers the pane", async () => {
    await openPane();
    await loadPage();

    await setCovered(true);
    expect(paneShowsGuest()).toBe(false);

    await setCovered(false);
    expect(paneShowsGuest()).toBe(true);
    expect(spinner()).toBeNull();
  });

  // Both come from an effect right after launch, where a throw replaces the whole app with its
  // error screen: the sidebar prefetches the projects it lists, the pane sends Paseo's palette.
  it("waits with prefetch and palette until the page is attached", async () => {
    await openPane();
    await leavePane();
    delayAttachment();

    prefetchItsaplanProject("PASEO");
    await openPane();
    expect(scripts).toEqual([]);

    await loadPage();
    expect(scripts.filter((code) => code.includes('prefetchProject("PASEO")'))).toHaveLength(1);
    expect(spinner()).toBeNull();
  });

  it("keeps the page when the host list changes under it", async () => {
    await openPane();
    await loadPage();

    setHosts([makeItsaplanHost("Tracker, renamed")]);

    expect(spinner()).toBeNull();
    expect(retryButton()).toBeNull();
  });

  it("drops the spinner once the page is usable, without waiting for a slow image", async () => {
    await openPane();
    servePage();
    await emit("did-navigate");
    await emit("dom-ready");

    expect(spinner()).toBeNull();
    expect(paneShowsGuest()).toBe(true);
  });

  it("offers a retry that can be clicked when the page cannot be reached", async () => {
    await openPane();
    await failLoad();

    expect(spinner()).toBeNull();
    expect(retryIsClickable()).toBe(true);

    guest().src = "chrome-error://chromewebdata/";
    await act(async () => retryButton()?.click());
    expect(guest().src).toBe(ORIGIN);
    expect(spinner()).not.toBeNull();

    await loadPage();
    expect(spinner()).toBeNull();
    expect(retryButton()).toBeNull();

    // The retry is done: coming back must not reload the page it brought up.
    guest().src = "http://tracker-host:3001/project/PASEO";
    await leavePane();
    await openPane();
    expect(guest().src).toBe("http://tracker-host:3001/project/PASEO");
    expect(spinner()).toBeNull();
  });

  it("offers a retry when a proxy answers for a stopped itsaplan", async () => {
    await openPane();
    await loadPage(502);

    expect(spinner()).toBeNull();
    expect(retryIsClickable()).toBe(true);
  });

  it("offers a retry when the page process dies", async () => {
    await openPane();
    await loadPage();
    await emit("render-process-gone");

    expect(retryIsClickable()).toBe(true);
  });

  it("loads again when it is opened after a failed load in the background", async () => {
    await openPane();
    await leavePane();
    await failLoad();
    guest().src = "chrome-error://chromewebdata/";

    await openPane();

    expect(guest().src).toBe(ORIGIN);
    await loadPage();
    expect(spinner()).toBeNull();
  });

  it("stops spinning when nothing answers, and still shows a page that arrives late", async () => {
    vi.useFakeTimers();
    await openPane();
    await act(async () => vi.advanceTimersByTime(9_999));
    expect(spinner()).not.toBeNull();
    await act(async () => vi.advanceTimersByTime(1));
    expect(spinner()).toBeNull();
    expect(retryIsClickable()).toBe(true);

    await loadPage();
    expect(retryButton()).toBeNull();
    expect(paneShowsGuest()).toBe(true);
  });
});
