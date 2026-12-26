import { useEffect } from "react";
import { getIsElectron } from "@/constants/platform";
import {
  BRIDGE_WINDOW_WAIT_MS,
  type BridgeReply,
  buildBridgePostScript,
} from "@/desktop/browser/bridge-script";
import {
  ensurePersistentBrowserWebview,
  getPersistentBrowserWebview,
  isBrowserWebviewDomReady,
  navigatePersistentBrowserWebview,
  reloadPersistentBrowserWebview,
  removePersistentBrowserWebview,
} from "@/desktop/browser/resident-webviews";
import {
  createBrowserId,
  getBrowserRecord,
  useBrowserHydrated,
  useBrowserStore,
} from "@/desktop/browser/store";
import { getDesktopHost } from "@/desktop/host";
import type { WorkingDiffComparison } from "@/git/working-diff-comparison/state";
import { i18n } from "@/i18n/i18next";
import { collectAllTabs, useWorkspaceLayoutStore } from "@/stores/workspace-layout-store";
import {
  browserEditorOriginFromUrl,
  buildBridgeCloseAllPath,
  buildBridgeCommandPath,
  buildBridgeOpenPath,
  buildBridgeRestorePath,
  buildBridgeSwitchPath,
  buildBrowserEditorUrl,
} from "@/workspace/browser-editor-url";

/**
 * One persistent VS Code Web (code-server) window per host origin, and the only
 * owner of it.
 *
 * We keep exactly ONE chrome-less `<webview>` per code-server origin, warmed in
 * the background (Electron only). This module creates it, decides which URL it
 * loads, and makes every paseo-bridge call to it. A pane only shows it; opening,
 * closing, and switching workspaces never reload it.
 *
 * With the host's workspace file known (`homeDirectory` in server_info), the
 * window opens that multi-root workspace and a project change swaps folder 1 in
 * place through the paseo-bridge, with no reload. A host without one opens
 * `?folder=<project>`, and a project change reloads the page. The window is not
 * created before the host has said which of the two it is, so it loads once.
 *
 * Bridge calls run one at a time, in order (`queue`), and only on a page that has
 * loaded and been put on the current project (`page.ready`): an open never races
 * the switch that precedes it. A failed call is reported, never answered with a
 * reload. The page reloads only when its VS Code session is gone (code-server
 * restarted, or the client was away past the reconnection grace): VS Code says so
 * in its log ("Will give up now!"), or the bridge no longer finds the page's
 * window.
 */

export interface BrowserEditorInstance {
  browserId: string;
  origin: string;
  /** The host's VS Code Web base URL from its host settings. */
  baseUrl: string;
  /**
   * What the webview loads: the host's multi-root workspace file in workspace
   * mode, otherwise `?folder=<project>`.
   */
  url: string;
  /** The project the window shows, or is switching to. */
  folder: string;
  /**
   * Workspace mode: the `.code-workspace` file the window opens. A project
   * change swaps folder 1 in place through the bridge (no reload). Null in
   * folder mode, where a project change navigates the page.
   */
  workspaceFile: string | null;
  /** The host can't switch in place; stay in folder mode. */
  workspaceModeUnsupported: boolean;
  /** Bridge calls for this window, one at a time and in order. */
  queue: Promise<void>;
  /** The page load bridge calls go to. */
  page: PageLoad;
}

/** A VS Code command the paseo-bridge runs on request. */
export type BrowserEditorCommand = "quickOpen" | "openFile";

interface PageLoad {
  /** Settles once the page has loaded and shows the current project. */
  ready: Promise<void>;
  resolveReady: () => void;
  /** Settles when the next page load starts: calls on this one are abandoned. */
  gone: Promise<void>;
  resolveGone: () => void;
  settling: boolean;
  /** One automatic reload per page load, so a broken host cannot loop. */
  reloading: boolean;
}

interface PageReply extends BridgeReply {
  /** The page navigated before the bridge answered. */
  pageGone?: boolean;
}

interface BridgeScriptHost extends HTMLElement {
  executeJavaScript(code: string): Promise<unknown>;
  getURL?: () => string;
}

/** A booting window registers its extension host after the workbench loads (~3–10 s). */
const PAGE_BOOT_WAIT_MS = 60_000;
/** Every way VS Code ends its reconnect loop for good ends this line. */
const VSCODE_GAVE_UP_RECONNECTING = /\[reconnect\].*Will give up now!/;

const instanceByOrigin = new Map<string, BrowserEditorInstance>();
const watchedWebviews = new WeakSet<HTMLElement>();

export function isBrowserEditorInstance(browserId: string): boolean {
  return findInstance(browserId) !== null;
}

function findInstance(browserId: string): BrowserEditorInstance | null {
  for (const instance of instanceByOrigin.values()) {
    if (instance.browserId === browserId) {
      return instance;
    }
  }
  return null;
}

function newPageLoad(): PageLoad {
  const ready = Promise.withResolvers<void>();
  const gone = Promise.withResolvers<void>();
  return {
    ready: ready.promise,
    resolveReady: ready.resolve,
    gone: gone.promise,
    resolveGone: gone.resolve,
    settling: false,
    reloading: false,
  };
}

function removeDuplicateBrowserEditor(browserId: string): void {
  const layoutState = useWorkspaceLayoutStore.getState();
  const tabsToClose: Array<{ workspaceKey: string; tabId: string }> = [];
  for (const [workspaceKey, layout] of Object.entries(layoutState.layoutByWorkspace)) {
    for (const tab of collectAllTabs(layout.root)) {
      if (tab.target.kind === "browser" && tab.target.browserId === browserId) {
        tabsToClose.push({ workspaceKey, tabId: tab.tabId });
      }
    }
  }
  useBrowserStore.getState().removeBrowser(browserId);
  for (const tab of tabsToClose) {
    useWorkspaceLayoutStore.getState().closeTab(tab.workspaceKey, tab.tabId);
  }
  removePersistentBrowserWebview(browserId);
}

/**
 * Returns the persistent instance for the host, creating + warming it if needed,
 * and points it at `folder`. Never creates a second instance for the same
 * origin. Returns null off Electron, when the URL/folder can't be resolved, or
 * while a new instance could not yet pick its URL.
 *
 * `workspaceFile` is the host's workspace file: a path (workspace mode), null
 * for a host without one (folder mode), or undefined while unknown (the host
 * has not sent server_info yet). An existing instance keeps its mode when it is
 * undefined; a new one is not created until it is known, so the window never
 * loads one mode only to reload into the other.
 */
export function ensureBrowserEditorInstance(input: {
  browserEditorUrl: string;
  folder: string | null | undefined;
  workspaceFile: string | null | undefined;
}): BrowserEditorInstance | null {
  if (!getIsElectron()) {
    return null;
  }
  const origin = browserEditorOriginFromUrl(input.browserEditorUrl);
  const folder = input.folder?.trim();
  if (!origin || !folder) {
    return null;
  }
  const existing = instanceByOrigin.get(origin) ?? null;
  // Persisted browser records decide which webview id the window keeps; adopting one before
  // they load would mint a second window for the host.
  if (!existing && (input.workspaceFile === undefined || !useBrowserStore.persist.hasHydrated())) {
    return null;
  }
  const workspaceFile = resolveWorkspaceFile(existing, input.workspaceFile);
  const url = buildBrowserEditorUrl({
    baseUrl: input.browserEditorUrl,
    folderPath: folder,
    workspaceFile,
  });
  if (!url) {
    return null;
  }
  const target = { baseUrl: input.browserEditorUrl, url, folder, workspaceFile };
  if (existing) {
    retargetBrowserEditorInstance(existing, target);
    return existing;
  }
  return createBrowserEditorInstance(origin, target);
}

/** The mode a call asks for, unless the host has shown it cannot do workspace mode. */
function resolveWorkspaceFile(
  existing: BrowserEditorInstance | null,
  requested: string | null | undefined,
): string | null {
  if (existing?.workspaceModeUnsupported) {
    return null;
  }
  if (requested === undefined) {
    return existing?.workspaceFile ?? null;
  }
  return requested;
}

interface BrowserEditorTarget {
  baseUrl: string;
  url: string;
  folder: string;
  workspaceFile: string | null;
}

function retargetBrowserEditorInstance(
  instance: BrowserEditorInstance,
  target: BrowserEditorTarget,
): void {
  const folderChanged = instance.folder !== target.folder;
  instance.baseUrl = target.baseUrl;
  instance.folder = target.folder;
  instance.workspaceFile = target.workspaceFile;
  if (instance.url !== target.url) {
    // Folder mode, or the mode changed: VS Code Web bootstraps one workbench
    // per URL. The page load selects the project.
    navigateBrowserEditorInstance(instance, target.url);
    return;
  }
  if (target.workspaceFile && folderChanged) {
    // Reads `instance.folder` when it runs, so a burst of changes lands on the last.
    enqueue(instance, async () => {
      const page = await loadedPage(instance);
      await switchProjectOnPage(instance, page, BRIDGE_WINDOW_WAIT_MS);
    });
  }
}

function createBrowserEditorInstance(
  origin: string,
  target: BrowserEditorTarget,
): BrowserEditorInstance {
  // Browser records persist across app launches while this in-memory registry
  // does not. Adopt the newest embedded record for this origin and remove stale
  // duplicates, otherwise every relaunch can create another hidden code-server
  // window competing for the bridge port.
  const persistedRecords = Object.values(useBrowserStore.getState().browsersById ?? {})
    .filter(
      (record) => record.chrome === "embedded" && browserEditorOriginFromUrl(record.url) === origin,
    )
    .sort((left, right) => right.createdAt - left.createdAt);
  const persisted = persistedRecords[0] ?? null;
  for (const duplicate of persistedRecords.slice(1)) {
    removeDuplicateBrowserEditor(duplicate.browserId);
  }

  const browserId = persisted?.browserId ?? createBrowserId();
  // The workspace making this call is authoritative. Persisted records are only
  // reused for identity/partition continuity; their URL may belong to the
  // previously active workspace, or to the other mode.
  const instance: BrowserEditorInstance = {
    browserId,
    origin,
    ...target,
    workspaceModeUnsupported: false,
    queue: Promise.resolve(),
    page: newPageLoad(),
  };
  instanceByOrigin.set(origin, instance);
  ensurePersistentBrowserWebview({ browserId, url: target.url });
  watchInstancePage(instance);
  if (persisted && persisted.url !== target.url) {
    useBrowserStore.getState().updateBrowser(browserId, { url: target.url });
  }
  return instance;
}

/** Loads a new URL in the window, shown or parked: the page load selects the project. */
function navigateBrowserEditorInstance(instance: BrowserEditorInstance, url: string): void {
  instance.url = url;
  if (getBrowserRecord(instance.browserId)) {
    useBrowserStore.getState().updateBrowser(instance.browserId, { url });
  }
  navigatePersistentBrowserWebview(instance.browserId, url);
}

function watchInstancePage(instance: BrowserEditorInstance): void {
  const webview = getPersistentBrowserWebview(instance.browserId);
  if (!webview || watchedWebviews.has(webview)) {
    return;
  }
  watchedWebviews.add(webview);
  // A new document committed (see registerBrowserReadiness for why not the start).
  webview.addEventListener("did-navigate", () => {
    startPageLoad(instance);
  });
  webview.addEventListener("dom-ready", () => {
    void settlePageLoad(instance);
  });
  webview.addEventListener("console-message", (event) => {
    const message = (event as Event & { message?: unknown }).message;
    if (typeof message === "string" && VSCODE_GAVE_UP_RECONNECTING.test(message)) {
      reloadBrowserEditorPage(instance, "VS Code gave up reconnecting");
    }
  });
  if (isBrowserWebviewDomReady(webview)) {
    void settlePageLoad(instance);
  }
}

function startPageLoad(instance: BrowserEditorInstance): void {
  const previous = instance.page;
  instance.page = newPageLoad();
  previous.resolveGone();
  // Wakes calls waiting on the old page; they move on to the new one.
  previous.resolveReady();
}

/** After every page load: put the window on the current project, then let calls through. */
async function settlePageLoad(instance: BrowserEditorInstance): Promise<void> {
  const page = instance.page;
  if (page.settling) {
    return;
  }
  page.settling = true;
  try {
    if (instance.workspaceFile) {
      await switchProjectOnPage(instance, page, PAGE_BOOT_WAIT_MS);
    } else {
      // A fresh single-folder window opens with no editors (code-server's own
      // session restore is unreliable): bring back the project's tabs. The page's
      // `?folder=` names the project.
      await callPage(instance, page, buildBridgeRestorePath(), {}, PAGE_BOOT_WAIT_MS);
    }
  } finally {
    page.resolveReady();
  }
}

/** The current page once it is ready, following reloads that happen meanwhile. */
async function loadedPage(instance: BrowserEditorInstance): Promise<PageLoad> {
  for (;;) {
    const page = instance.page;
    await page.ready;
    if (page !== instance.page) {
      continue;
    }
    if (!page.reloading) {
      return page;
    }
    // A reload is on its way: calls wait for the page it brings.
    await page.gone;
  }
}

function enqueue(instance: BrowserEditorInstance, task: () => Promise<void>): void {
  instance.queue = instance.queue.then(task).catch((error: unknown) => {
    console.warn("[paseo-bridge] call failed", error);
  });
}

async function callPage(
  instance: BrowserEditorInstance,
  page: PageLoad,
  route: string,
  payload: Record<string, unknown>,
  waitMs: number = BRIDGE_WINDOW_WAIT_MS,
): Promise<PageReply> {
  const webview = getPersistentBrowserWebview(instance.browserId) as BridgeScriptHost | null;
  if (!webview || page !== instance.page) {
    return PAGE_GONE;
  }
  const reply = await Promise.race<PageReply>([
    webview.executeJavaScript(buildBridgePostScript(route, payload, waitMs)).then(
      (result) => (result ?? {}) as PageReply,
      (error: unknown) => scriptFailure(page, error),
    ),
    page.gone.then(() => PAGE_GONE),
  ]);
  if (reply.windowLost) {
    reloadBrowserEditorPage(instance, "the bridge no longer finds the page's VS Code window");
  }
  return reply;
}

const PAGE_GONE: PageReply = { ok: false, error: "page reloaded", pageGone: true };

/**
 * A script fails when its document goes away under it, and the new document's
 * `did-navigate` can arrive a moment after the failure. Wait that moment before
 * calling it a real failure.
 */
async function scriptFailure(page: PageLoad, error: unknown): Promise<PageReply> {
  const failure = Promise.withResolvers<PageReply>();
  const timer = setTimeout(() => failure.resolve({ ok: false, error: String(error) }), 1000);
  const reply = await Promise.race([failure.promise, page.gone.then(() => PAGE_GONE)]);
  clearTimeout(timer);
  return reply;
}

/** The page's VS Code session is gone: reload it (its tabs come back with the project). */
function reloadBrowserEditorPage(instance: BrowserEditorInstance, reason: string): void {
  const page = instance.page;
  if (page.reloading) {
    return;
  }
  page.reloading = true;
  console.warn(`[paseo-bridge] reloading ${instance.origin}: ${reason}`);
  reloadPersistentBrowserWebview(instance.browserId);
}

function pageShowsInstanceUrl(instance: BrowserEditorInstance): boolean {
  const webview = getPersistentBrowserWebview(instance.browserId) as BridgeScriptHost | null;
  const pageUrl = webview?.getURL?.();
  if (!pageUrl) {
    return false;
  }
  try {
    const page = new URL(pageUrl);
    const expected = new URL(instance.url);
    return (
      page.origin === expected.origin &&
      page.searchParams.get("workspace") === expected.searchParams.get("workspace") &&
      page.searchParams.get("folder") === expected.searchParams.get("folder")
    );
  } catch {
    return false;
  }
}

async function switchProjectOnPage(
  instance: BrowserEditorInstance,
  page: PageLoad,
  waitMs: number,
): Promise<void> {
  const { folder, workspaceFile } = instance;
  if (!workspaceFile) {
    return;
  }
  const started = Date.now();
  const result = await callPage(
    instance,
    page,
    buildBridgeSwitchPath(),
    { folder, workspaceFile },
    waitMs,
  );
  console.log(
    `[paseo-bridge] switch folder=${folder} ok=${result.ok === true} status=${result.status ?? "-"} switched=${String(result.switched ?? "-")} bridgeMs=${String(result.ms ?? "-")} totalMs=${Date.now() - started}${result.error ? ` error=${result.error}` : ""}`,
  );
  if (result.ok || result.pageGone || instance.workspaceFile !== workspaceFile) {
    return;
  }
  if (result.status === 409) {
    // The page's window does not have the workspace file open. Either the page
    // shows something else (VS Code's own Open Folder…), or the host could not
    // open the file.
    if (!pageShowsInstanceUrl(instance)) {
      navigateBrowserEditorInstance(instance, instance.url);
    } else {
      fallBackToFolderMode(instance);
    }
    return;
  }
  if (result.status === 404) {
    // A bridge from before in-place switching.
    fallBackToFolderMode(instance);
  }
  // Anything else (a slow or failed switch, a window still booting) is not about
  // the host: the next project change or page load switches again.
}

/** For the rest of the session: this host cannot switch in place. */
function fallBackToFolderMode(instance: BrowserEditorInstance): void {
  instance.workspaceModeUnsupported = true;
  instance.workspaceFile = null;
  const folderUrl = buildBrowserEditorUrl({
    baseUrl: instance.baseUrl,
    folderPath: instance.folder,
  });
  if (folderUrl) {
    navigateBrowserEditorInstance(instance, folderUrl);
  }
}

/** Gives the VS Code page keyboard focus, so typing lands in its editor. */
function focusBrowserEditor(instance: BrowserEditorInstance): void {
  getPersistentBrowserWebview(instance.browserId)?.focus();
  void getDesktopHost()
    ?.browser?.focus?.(instance.browserId)
    .catch((error: unknown) => {
      console.error("[paseo-bridge] focus failed", error);
    });
}

/** Which two versions VS Code's diff editor compares: the ones the Changes pane shows. */
export interface BrowserEditorDiff {
  comparison: WorkingDiffComparison;
  /**
   * The commit (or, before the diff has settled or on an old host, the ref) the pane compares
   * with. Null for uncommitted changes: HEAD.
   */
  baseRef: string | null;
  /** The base's name in the tab title and in messages. */
  baseLabel: string;
  /** Absolute root of the repository the file belongs to. */
  repo: string;
  /** Where a renamed file was, relative to `repo`. */
  oldPath: string | null;
}

export interface BrowserEditorOpenRequest {
  /** Absolute host path, or `~/…` (the bridge expands it on the host). */
  path: string;
  line: number | null;
  column: number | null;
  /** Set: open VS Code's diff editor for the file instead of the file. */
  diff: BrowserEditorDiff | null;
  /** Set: unfold this thread once the file is open. */
  threadId: string | null;
  /** The workspace directory the open came from. */
  folder: string;
}

/**
 * Opens a file or folder in the window after any pending project switch, and
 * focuses it. A failure goes to `onError` (shown to the user); the window is
 * never reloaded for one.
 */
export function openInBrowserEditor(
  instance: BrowserEditorInstance,
  request: BrowserEditorOpenRequest,
  onError: (message: string) => void,
): void {
  const payload = {
    path: request.path,
    ...(request.line ? { line: request.line } : {}),
    ...(request.column ? { column: request.column } : {}),
    ...(request.diff ? { mode: "diff", ...request.diff } : {}),
    ...(request.threadId ? { thread: request.threadId } : {}),
    folder: request.folder,
  };
  const requestedAt = Date.now();
  const attempt = (isRetry: boolean) =>
    enqueue(instance, async () => {
      const page = await loadedPage(instance);
      const started = Date.now();
      const result = await callPage(instance, page, buildBridgeOpenPath(), payload);
      // totalMs counts from the click, including waiting for a load or a switch.
      console.log(
        `[paseo-bridge] ${request.diff ? `diff comparison=${request.diff.comparison}` : "file"} path=${request.path} ok=${result.ok === true} status=${result.status ?? "-"} bridgeMs=${Date.now() - started} totalMs=${Date.now() - requestedAt}${result.error ? ` error=${result.error}` : ""}`,
      );
      if (result.ok) {
        focusBrowserEditor(instance);
        return;
      }
      if ((result.pageGone || result.windowLost) && !isRetry) {
        // The page reloaded under the open (or is reloading because its session
        // was lost): run it on the new page.
        attempt(true);
        return;
      }
      onError(openFailureMessage(request, result));
    });
  attempt(false);
}

function openFailureMessage(request: BrowserEditorOpenRequest, result: PageReply): string {
  const { path, diff } = request;
  if (result.status === 404) {
    return i18n.t("panels.file.notFoundOnHost", { path });
  }
  // The bridge has no diff to show for this file (DiffUnavailableError in extension.js).
  if (diff && result.status === 422) {
    const name = path.startsWith(`${diff.repo}/`) ? path.slice(diff.repo.length + 1) : path;
    switch (result.code) {
      case "unchanged":
        return i18n.t("panels.file.vsCodeDiffUnchanged", { path: name, base: diff.baseLabel });
      case "renamed":
        return i18n.t("panels.file.vsCodeDiffRenamed", {
          path: name,
          oldPath: diff.oldPath,
          base: diff.baseLabel,
        });
      case "directory":
        return i18n.t("panels.file.vsCodeDiffNestedRepository", { path: name });
    }
  }
  return i18n.t("panels.file.openInVsCodeFailed", {
    path,
    error: result.error ?? `HTTP ${result.status ?? "-"}`,
  });
}

/** Focuses the window and runs a VS Code command in it (Quick Open, the Open File path browser). */
export function runInBrowserEditor(
  instance: BrowserEditorInstance,
  command: BrowserEditorCommand,
  folder: string,
): void {
  enqueue(instance, async () => {
    const page = await loadedPage(instance);
    // Focus first: VS Code puts Quick Open in the focused window, and keys
    // typed right after the shortcut must land in it.
    focusBrowserEditor(instance);
    const result = await callPage(instance, page, buildBridgeCommandPath(), { command, folder });
    console.log(
      `[paseo-bridge] command ${command} ok=${result.ok === true} status=${result.status ?? "-"}${result.error ? ` error=${result.error}` : ""}`,
    );
  });
}

/** The workspace closed its VS Code tab: close that project's editors (unsaved ones stay). */
export function closeBrowserEditorProject(browserId: string, folder: string): void {
  const instance = findInstance(browserId);
  if (!instance) {
    return;
  }
  enqueue(instance, async () => {
    const page = await loadedPage(instance);
    await callPage(instance, page, buildBridgeCloseAllPath(), { folder });
  });
}

/** For tests: drop registry state without touching the DOM resident map. */
export function resetBrowserEditorInstancesForTests(): void {
  instanceByOrigin.clear();
}

/**
 * Warms VS Code Web for the active workspace's host and keeps its single per-host
 * instance on the active workspace's folder. Mount from the workspace screen with
 * `isActive` = whether this workspace is the one being viewed; when a different
 * workspace becomes active, its folder wins (in-place switch in workspace mode,
 * background reload otherwise). Electron only; no-op elsewhere.
 */
export function usePreloadBrowserEditor(input: {
  browserEditorUrl: string | null | undefined;
  workspaceDirectory: string | null | undefined;
  workspaceKey: string | null | undefined;
  /** The host's workspace file; see ensureBrowserEditorInstance. */
  workspaceFile: string | null | undefined;
  isActive: boolean;
}): void {
  const { browserEditorUrl, workspaceDirectory, workspaceKey, workspaceFile, isActive } = input;
  const hydrated = useBrowserHydrated();
  useEffect(() => {
    if (!getIsElectron() || !isActive || !hydrated) {
      return;
    }
    const url = browserEditorUrl?.trim();
    if (!url || !workspaceKey?.trim()) {
      return;
    }
    ensureBrowserEditorInstance({
      browserEditorUrl: url,
      folder: workspaceDirectory,
      workspaceFile,
    });
  }, [browserEditorUrl, workspaceDirectory, workspaceKey, workspaceFile, isActive, hydrated]);
}
