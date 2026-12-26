/**
 * @vitest-environment jsdom
 */
import { renderHook } from "@testing-library/react";
import { beforeEach, describe, expect, it, type Mock, vi } from "vitest";

vi.mock("@/constants/platform", () => ({
  getIsElectron: vi.fn(() => true),
}));

vi.mock("@/desktop/browser/resident-webviews", () => ({
  ensurePersistentBrowserWebview: vi.fn(),
  getPersistentBrowserWebview: vi.fn(() => null),
  isBrowserWebviewDomReady: vi.fn(() => false),
  navigatePersistentBrowserWebview: vi.fn(() => true),
  reloadPersistentBrowserWebview: vi.fn(() => true),
  removePersistentBrowserWebview: vi.fn(),
}));

let nextBrowserId = 0;
let hydrated = true;
vi.mock("@/desktop/browser/store", () => ({
  createBrowserId: vi.fn(() => `vscode-web-${(nextBrowserId += 1)}`),
  getBrowserRecord: vi.fn(() => null),
  useBrowserHydrated: vi.fn(() => hydrated),
  useBrowserStore: Object.assign(
    { getState: vi.fn(() => ({ updateBrowser: vi.fn() })) },
    { persist: { hasHydrated: () => hydrated } },
  ),
}));

vi.mock("@/desktop/host", () => ({ getDesktopHost: () => null }));

vi.mock("@/stores/workspace-layout-store", () => ({
  collectAllTabs: vi.fn((root) => root.tabs ?? []),
  useWorkspaceLayoutStore: {
    getState: vi.fn(() => ({ layoutByWorkspace: {}, closeTab: vi.fn() })),
  },
}));

import { getIsElectron } from "@/constants/platform";
import {
  ensurePersistentBrowserWebview,
  getPersistentBrowserWebview,
  navigatePersistentBrowserWebview,
  reloadPersistentBrowserWebview,
} from "@/desktop/browser/resident-webviews";
import { createBrowserId, useBrowserStore } from "@/desktop/browser/store";
import {
  type BrowserEditorDiff,
  type BrowserEditorInstance,
  ensureBrowserEditorInstance,
  isBrowserEditorInstance,
  openInBrowserEditor,
  resetBrowserEditorInstancesForTests,
  usePreloadBrowserEditor,
} from "./preload-browser-editor";

const HOST = "http://blrofc3:8765";
const WORKSPACE_FILE = "/home/u/.paseo/vscode/paseo.code-workspace";
const WORKSPACE_URL = `${HOST}/?workspace=${encodeURIComponent(WORKSPACE_FILE)}`;

type Reply = Record<string, unknown>;

/**
 * The VS Code page in the persistent webview. Each bridge call answers with
 * `answer(route, payload)`; `calls` records them in order.
 */
function fakeEditorPage(answer: (route: string, payload: Reply) => Reply = () => ({ ok: true })) {
  const calls: Array<{ route: string; payload: Reply }> = [];
  let pageUrl = WORKSPACE_URL;
  const webview = Object.assign(new EventTarget(), {
    isConnected: true,
    focus: vi.fn(),
    getURL: () => pageUrl,
    executeJavaScript: vi.fn(async (code: string) => {
      const route = /fetch\("([^"]+)"/.exec(code)?.[1] ?? "";
      const payload = JSON.parse(/const payload = (.*);/.exec(code)?.[1] ?? "{}") as Reply;
      calls.push({ route: route.replace("/proxy/8766/broker/", ""), payload });
      return answer(route.replace("/proxy/8766/broker/", ""), payload);
    }),
  });
  vi.mocked(getPersistentBrowserWebview).mockReturnValue(webview as never);
  vi.mocked(ensurePersistentBrowserWebview).mockReturnValue(webview as never);
  return {
    calls,
    routes: () => calls.map((call) => call.route),
    /** A new document committed, then finished parsing. */
    load(url = pageUrl) {
      pageUrl = url;
      webview.dispatchEvent(new Event("did-navigate"));
      webview.dispatchEvent(new Event("dom-ready"));
    },
    log(message: string) {
      webview.dispatchEvent(Object.assign(new Event("console-message"), { message }));
    },
  };
}

async function settle(): Promise<void> {
  for (let i = 0; i < 20; i += 1) {
    await Promise.resolve();
  }
}

function workspaceInstance(folder = "/repo-a"): BrowserEditorInstance {
  const instance = ensureBrowserEditorInstance({
    browserEditorUrl: HOST,
    folder,
    workspaceFile: WORKSPACE_FILE,
  });
  if (!instance) throw new Error("no instance");
  return instance;
}

const DIFF: BrowserEditorDiff = {
  comparison: "all",
  baseRef: "abc",
  baseLabel: "main",
  repo: "/repo-a",
  oldPath: null,
};

function open(
  instance: BrowserEditorInstance,
  path: string,
  {
    diff = null,
    threadId = null,
    onError = vi.fn(),
  }: { diff?: BrowserEditorDiff | null; threadId?: string | null; onError?: Mock } = {},
) {
  openInBrowserEditor(
    instance,
    { path, line: null, column: 1, diff, threadId, folder: instance.folder },
    onError,
  );
  return onError;
}

beforeEach(() => {
  resetBrowserEditorInstancesForTests();
  nextBrowserId = 0;
  hydrated = true;
  vi.clearAllMocks();
  vi.mocked(getIsElectron).mockReturnValue(true);
  vi.mocked(getPersistentBrowserWebview).mockReturnValue(null);
  vi.mocked(useBrowserStore.getState).mockReturnValue({
    browsersById: {},
    updateBrowser: vi.fn(),
    removeBrowser: vi.fn(),
  } as never);
});

describe("ensureBrowserEditorInstance", () => {
  it("returns null off Electron", () => {
    vi.mocked(getIsElectron).mockReturnValue(false);
    expect(
      ensureBrowserEditorInstance({ browserEditorUrl: HOST, folder: "/repo", workspaceFile: null }),
    ).toBeNull();
  });

  it("creates nothing until the host has said which mode it supports", () => {
    expect(
      ensureBrowserEditorInstance({
        browserEditorUrl: HOST,
        folder: "/repo",
        workspaceFile: undefined,
      }),
    ).toBeNull();
    expect(ensurePersistentBrowserWebview).not.toHaveBeenCalled();

    // Once known, the window loads that mode straight away: one load, no reload into the other.
    workspaceInstance("/repo");
    expect(ensurePersistentBrowserWebview).toHaveBeenCalledWith({
      browserId: "vscode-web-1",
      url: WORKSPACE_URL,
    });
    expect(navigatePersistentBrowserWebview).not.toHaveBeenCalled();
  });

  it("creates nothing before the saved browser records load, which would mint a second window", () => {
    hydrated = false;
    expect(
      ensureBrowserEditorInstance({ browserEditorUrl: HOST, folder: "/repo", workspaceFile: null }),
    ).toBeNull();
    expect(createBrowserId).not.toHaveBeenCalled();
  });

  it("keeps one instance per origin, reused across folders, and one per distinct origin", () => {
    const first = workspaceInstance("/repo");
    const second = ensureBrowserEditorInstance({
      browserEditorUrl: `${HOST}/some/deep/path`,
      folder: "/other",
      workspaceFile: undefined,
    });
    const elsewhere = ensureBrowserEditorInstance({
      browserEditorUrl: "http://host-b:8765",
      folder: "/b",
      workspaceFile: null,
    });

    expect(second).toBe(first);
    expect(second?.folder).toBe("/other");
    expect(elsewhere?.browserId).not.toBe(first.browserId);
    expect(isBrowserEditorInstance(first.browserId)).toBe(true);
  });

  it("adopts the newest persisted embedded record and removes stale duplicates", () => {
    const removeBrowser = vi.fn();
    const updateBrowser = vi.fn();
    vi.mocked(useBrowserStore.getState).mockReturnValue({
      browsersById: {
        old: { browserId: "old", chrome: "embedded", url: `${HOST}/?folder=%2Fold`, createdAt: 1 },
        current: {
          browserId: "current",
          chrome: "embedded",
          url: `${HOST}/?folder=%2Fcurrent`,
          createdAt: 2,
        },
      },
      removeBrowser,
      updateBrowser,
    } as never);

    const instance = ensureBrowserEditorInstance({
      browserEditorUrl: HOST,
      folder: "/repo",
      workspaceFile: null,
    });

    expect(instance?.browserId).toBe("current");
    expect(createBrowserId).not.toHaveBeenCalled();
    expect(removeBrowser).toHaveBeenCalledWith("old");
    // The saved URL belonged to another project; the window loads this one.
    expect(updateBrowser).toHaveBeenCalledWith("current", { url: `${HOST}/?folder=%2Frepo` });
    expect(ensurePersistentBrowserWebview).toHaveBeenCalledWith({
      browserId: "current",
      url: `${HOST}/?folder=%2Frepo`,
    });
  });
});

describe("bridge calls", () => {
  it("selects the project on every page load, before any open made during the load", async () => {
    const page = fakeEditorPage();
    const instance = workspaceInstance("/repo-a");
    open(instance, "/repo-a/src/a.ts");
    await settle();
    // Nothing reaches a page that has not loaded.
    expect(page.calls).toEqual([]);

    page.load();
    await settle();
    expect(page.routes()).toEqual(["switch", "open"]);
    expect(page.calls[0]?.payload).toEqual({ folder: "/repo-a", workspaceFile: WORKSPACE_FILE });
    expect(page.calls[1]?.payload).toMatchObject({ path: "/repo-a/src/a.ts", folder: "/repo-a" });

    // A later load (load recovery, a reload) opens whatever the file last held: switch again.
    page.load();
    await settle();
    expect(page.routes()).toEqual(["switch", "open", "switch"]);
  });

  it("switches projects in place and opens after the switch, without reloading", async () => {
    const page = fakeEditorPage();
    const instance = workspaceInstance("/repo-a");
    page.load();
    await settle();

    ensureBrowserEditorInstance({
      browserEditorUrl: HOST,
      folder: "/repo-b",
      workspaceFile: undefined,
    });
    open(instance, "/repo-b/README.md");
    await settle();

    expect(page.routes()).toEqual(["switch", "switch", "open"]);
    expect(page.calls[1]?.payload).toEqual({ folder: "/repo-b", workspaceFile: WORKSPACE_FILE });
    expect(navigatePersistentBrowserWebview).not.toHaveBeenCalled();
    expect(reloadPersistentBrowserWebview).not.toHaveBeenCalled();
  });

  it("reports a failed open and never reloads the window for it", async () => {
    const page = fakeEditorPage((route) =>
      route === "open" ? { ok: false, status: 500, error: "cannot open" } : { ok: true },
    );
    const instance = workspaceInstance();
    page.load();
    const onError = open(instance, "/repo-a/huge.bin");
    await settle();

    expect(onError).toHaveBeenCalledWith(expect.stringContaining("cannot open"));
    expect(navigatePersistentBrowserWebview).not.toHaveBeenCalled();
    expect(reloadPersistentBrowserWebview).not.toHaveBeenCalled();
  });

  it("says a missing file is missing", async () => {
    const page = fakeEditorPage((route) =>
      route === "open" ? { ok: false, status: 404, error: "file not found" } : { ok: true },
    );
    const instance = workspaceInstance();
    page.load();
    const onError = open(instance, "/repo-a/gone.ts");
    await settle();

    expect(onError).toHaveBeenCalledWith("File not found on the host: /repo-a/gone.ts");
  });

  it("asks the bridge for the pane's comparison, and says why there is no diff to show", async () => {
    const page = fakeEditorPage((route, payload) =>
      route === "open" && payload.path === "/repo-a/same.ts"
        ? { ok: false, status: 422, code: "unchanged", error: "no content changes" }
        : { ok: true },
    );
    const instance = workspaceInstance();
    page.load();
    const opened = open(instance, "/repo-a/a.ts", { diff: DIFF });
    const unchanged = open(instance, "/repo-a/same.ts", { diff: DIFF });
    await settle();

    expect(page.calls.find((call) => call.payload.path === "/repo-a/a.ts")?.payload).toEqual(
      expect.objectContaining({ mode: "diff", comparison: "all", baseRef: "abc", repo: "/repo-a" }),
    );
    expect(opened).not.toHaveBeenCalled();
    expect(unchanged).toHaveBeenCalledWith("same.ts has no content changes compared with main");
  });

  it.each([
    { name: "a window still booting", reply: { ok: false, status: 503, error: "no window" } },
    {
      name: "a failed switch",
      reply: { ok: false, status: 500, error: "folder change timed out" },
    },
    { name: "a slow window", reply: { ok: false, status: 504, error: "no answer within 60000ms" } },
    { name: "the network", reply: { ok: false, error: "Failed to fetch" } },
  ])("keeps switching in place after $name", async ({ reply }) => {
    const page = fakeEditorPage((route) => (route === "switch" ? reply : { ok: true }));
    const instance = workspaceInstance();
    page.load();
    await settle();

    expect(instance.workspaceFile).toBe(WORKSPACE_FILE);
    expect(navigatePersistentBrowserWebview).not.toHaveBeenCalled();
  });

  it("falls back to folder mode only when the host cannot switch in place", async () => {
    const page = fakeEditorPage((route) =>
      route === "switch" ? { ok: false, status: 404, error: "not found" } : { ok: true },
    );
    const instance = workspaceInstance("/repo-a");
    page.load();
    await settle();

    expect(instance.workspaceFile).toBeNull();
    expect(navigatePersistentBrowserWebview).toHaveBeenLastCalledWith(
      instance.browserId,
      `${HOST}/?folder=%2Frepo-a`,
    );
    // It stays there even when callers keep supplying the file.
    ensureBrowserEditorInstance({
      browserEditorUrl: HOST,
      folder: "/repo-c",
      workspaceFile: WORKSPACE_FILE,
    });
    expect(navigatePersistentBrowserWebview).toHaveBeenLastCalledWith(
      instance.browserId,
      `${HOST}/?folder=%2Frepo-c`,
    );
    expect(page.calls.at(-1)?.route).toBe("switch");
  });

  it("puts a page that left the workspace (VS Code's own Open Folder) back on it", async () => {
    const page = fakeEditorPage((route) =>
      route === "switch" ? { ok: false, status: 409, error: "no workspace file" } : { ok: true },
    );
    const instance = workspaceInstance("/repo-a");
    page.load(`${HOST}/?folder=%2Ftmp%2Felsewhere`);
    await settle();

    expect(instance.workspaceFile).toBe(WORKSPACE_FILE);
    expect(navigatePersistentBrowserWebview).toHaveBeenCalledWith(
      instance.browserId,
      WORKSPACE_URL,
    );
  });

  it("falls back to folder mode when the window could not open the workspace file", async () => {
    const page = fakeEditorPage((route) =>
      route === "switch" ? { ok: false, status: 409, error: "no workspace file" } : { ok: true },
    );
    const instance = workspaceInstance("/repo-a");
    page.load(WORKSPACE_URL);
    await settle();

    expect(instance.workspaceFile).toBeNull();
  });

  it("brings back a single-folder window's tabs on every page load", async () => {
    const page = fakeEditorPage();
    ensureBrowserEditorInstance({ browserEditorUrl: HOST, folder: "/repo", workspaceFile: null });
    page.load(`${HOST}/?folder=%2Frepo`);
    await settle();

    expect(page.routes()).toEqual(["restore"]);
  });
});

describe("a lost VS Code session", () => {
  it("reloads the page once when VS Code gives up reconnecting", async () => {
    const page = fakeEditorPage();
    workspaceInstance();
    page.load();
    await settle();

    page.log(
      "[remote-connection][Management   ][b55a9…][reconnect][WebSocket(blrofc3:8765)] A permanent error occurred in the reconnecting loop! Will give up now! Error:",
    );
    page.log("[remote-connection][ExtensionHost][b9339…][reconnect] Will give up now! Error:");
    page.log("[remote-connection][Management   ][b55a9…][reconnect] resolving connection...");

    expect(reloadPersistentBrowserWebview).toHaveBeenCalledTimes(1);
  });

  it("reloads when the bridge no longer finds the page's window, and opens on the new page", async () => {
    let lost = true;
    const page = fakeEditorPage((route) =>
      route === "open" && lost ? { ok: false, status: 503, windowLost: true } : { ok: true },
    );
    const instance = workspaceInstance();
    page.load();
    await settle();
    const onError = open(instance, "/repo-a/a.ts");
    await settle();
    expect(reloadPersistentBrowserWebview).toHaveBeenCalledTimes(1);

    lost = false;
    page.load();
    await settle();

    expect(page.routes()).toEqual(["switch", "open", "switch", "open"]);
    expect(onError).not.toHaveBeenCalled();
  });
});

describe("usePreloadBrowserEditor", () => {
  const base = {
    browserEditorUrl: HOST,
    workspaceDirectory: "/repo-a",
    workspaceKey: "server-1:workspace-a",
    workspaceFile: WORKSPACE_FILE as string | null | undefined,
    isActive: true,
  };

  it("does nothing while the workspace is not active", () => {
    renderHook(() => usePreloadBrowserEditor({ ...base, isActive: false }));
    expect(ensurePersistentBrowserWebview).not.toHaveBeenCalled();
  });

  it("warms the window once the host's mode is known, and keeps it across a reconnect", () => {
    const { rerender } = renderHook((props) => usePreloadBrowserEditor(props), {
      initialProps: { ...base, workspaceFile: undefined } as typeof base,
    });
    expect(ensurePersistentBrowserWebview).not.toHaveBeenCalled();

    rerender(base);
    expect(ensurePersistentBrowserWebview).toHaveBeenCalledWith({
      browserId: "vscode-web-1",
      url: WORKSPACE_URL,
    });

    // A reconnect clears server_info for a moment: no reload into folder mode.
    rerender({ ...base, workspaceFile: undefined });
    rerender({ ...base, workspaceFile: undefined, workspaceDirectory: "/repo-b" });
    expect(navigatePersistentBrowserWebview).not.toHaveBeenCalled();
  });

  it("reloads a single-folder window into the newly active folder", () => {
    const { rerender } = renderHook((props) => usePreloadBrowserEditor(props), {
      initialProps: { ...base, workspaceFile: null } as typeof base,
    });
    rerender({
      ...base,
      workspaceFile: null,
      workspaceDirectory: "/repo-b",
      workspaceKey: "server-1:workspace-b",
    });
    expect(navigatePersistentBrowserWebview).toHaveBeenCalledWith(
      "vscode-web-1",
      `${HOST}/?folder=%2Frepo-b`,
    );
  });
});
