import {
  getDesktopHost,
  type DesktopAttachedBrowserRegistration,
  type DesktopBrowserBridge,
} from "@/desktop/host";
import { useBrowserStore, type BrowserViewport } from "@/desktop/browser/store";
import { i18n } from "@/i18n/i18next";
import { WEB_SURFACE_PLANE } from "@/lib/web-surface-plane";

const RESIDENT_BROWSER_HOST_ID = "paseo-browser-resident-webviews";
const PERSISTENT_BROWSER_WRAPPER_ATTRIBUTE = "data-paseo-persistent-browser-wrapper";
const BROWSER_ID_ATTRIBUTE = "data-paseo-browser-id";
const DOM_READY_ATTRIBUTE = "data-paseo-dom-ready";
const DOM_READY_LISTENER_ATTRIBUTE = "data-paseo-dom-ready-listener";
const BROWSER_SURFACE_ATTRIBUTE = "data-paseo-browser-surface";
const RESIDENT_VIEWPORT_WIDTH = 1280;
const RESIDENT_VIEWPORT_HEIGHT = 800;

const residentWebviewsByBrowserId = new Map<string, HTMLElement>();
const residentSurfacesByBrowserId = new Map<string, HTMLElement>();
const residentWebviewSizesByBrowserId = new Map<string, { width: number; height: number }>();
const readyResidentWebviews = new WeakSet<HTMLElement>();

interface PersistentBrowserWebview {
  wrapper: HTMLElement;
  webview: HTMLElement;
  target: HTMLElement | null;
  resizeObserver: ResizeObserver | null;
  updatePosition: (() => void) | null;
}
const persistentWebviewsByBrowserId = new Map<string, PersistentBrowserWebview>();
const persistentWebviewListeners = new Set<() => void>();
const presentedSurfaces = new WeakSet<HTMLElement>();
const pointerSuspensions = new Set<symbol>();

interface BrowserWebviewElement extends HTMLElement {
  src: string;
  getWebContentsId(): number;
  executeJavaScript(code: string): Promise<unknown>;
}

interface BrowserWebviewIdentity {
  partition: string;
  browserId: string;
  serverId: string;
  workspaceId: string;
}

export interface BrowserWebviewProfileHost {
  readonly profilePartition?: string;
  registerAttachedBrowser(input: DesktopAttachedBrowserRegistration): Promise<void>;
}

function isAttachedBrowserBridge(
  browser: DesktopBrowserBridge | undefined,
): browser is BrowserWebviewProfileHost {
  return browser !== undefined && typeof browser.registerAttachedBrowser === "function";
}

function getBrowserBridge(override?: BrowserWebviewProfileHost): BrowserWebviewProfileHost {
  if (override) {
    return override;
  }
  const browser = getDesktopHost()?.browser;
  if (!isAttachedBrowserBridge(browser)) {
    throw new Error("Electron browser profile bridge is unavailable");
  }
  return browser;
}

function registerBrowserWhenAttached(
  webview: BrowserWebviewElement,
  identity: BrowserWebviewIdentity,
  browser: BrowserWebviewProfileHost,
): void {
  // Reparenting a webview can replace its guest WebContents without replacing
  // this DOM element, so every attachment needs a fresh main-process registration.
  let attachment = 0;
  webview.addEventListener("did-attach", () => {
    const current = ++attachment;
    const isCurrent = () => webview.isConnected && current === attachment;
    delete webview.dataset.registeredPartition;
    const register = async () => {
      // Electron dispatches did-attach before publishing the guest ID on the renderer element.
      // A slow first document need never become ready for the guest to be usable by ID.
      const deadline = Date.now() + 5000;
      while (isCurrent()) {
        const webContentsId = attachedGuestId(webview);
        if (webContentsId === null) {
          if (Date.now() >= deadline) throw new Error("Missing attached guest ID");
          await new Promise((resolve) => setTimeout(resolve, 16));
          continue;
        }
        await browser.registerAttachedBrowser({
          partition: identity.partition,
          browserId: identity.browserId,
          serverId: identity.serverId,
          workspaceId: identity.workspaceId,
          webContentsId,
        });
        if (isCurrent()) {
          webview.dataset.registeredPartition = identity.partition;
          webview.dispatchEvent(new Event("paseo-profile-registered"));
        }
        return;
      }
    };
    void register().catch((error) => {
      if (!isCurrent()) return;
      useBrowserStore.getState().updateBrowser(identity.browserId, {
        lastError: i18n.t("workspace.browser.profiles.attachFailed"),
      });
      console.error("[browser-webview] attached registration failed", error);
    });
  });
}

/**
 * True for a `did-start-navigation` that replaces the guest's top document.
 * `did-start-loading` is not a usable signal: it also fires for subframe loads
 * (VS Code Web starts iframes for previews and extension webviews), and no
 * `dom-ready` follows those, so readiness would stay cleared on a live page.
 */
export function isMainFrameDocumentNavigation(event: Event): boolean {
  const navigation = event as Event & { isMainFrame?: unknown; isInPlace?: unknown };
  return navigation.isMainFrame === true && navigation.isInPlace !== true;
}

/** Delays before reloading a persistent webview whose page failed to load. */
export const PERSISTENT_RELOAD_DELAYS_MS = [2_000, 5_000, 10_000, 30_000] as const;
const ERR_ABORTED = -3;

/**
 * The persistent VS Code webview loads once and is never reloaded by its pane,
 * so a page load that fails (VPN drop, laptop wake, ERR_NETWORK_CHANGED) leaves
 * it on Chromium's error page for good, which reads as VS Code stuck loading.
 * This retries the failed URL with backoff, and at once when the OS reports the
 * network back. A navigation the page replaced itself (ERR_ABORTED) is no
 * failure.
 */
function registerPersistentLoadRecovery(webview: BrowserWebviewElement): void {
  let failedUrl: string | null = null;
  let attempt = 0;
  let timer: number | undefined;
  const retry = () => {
    timer = undefined;
    if (failedUrl && webview.isConnected) {
      webview.src = failedUrl;
    }
  };
  webview.addEventListener("did-fail-load", (event) => {
    const failure = event as Event & {
      errorCode?: unknown;
      isMainFrame?: unknown;
      validatedURL?: unknown;
    };
    if (
      failure.isMainFrame !== true ||
      failure.errorCode === ERR_ABORTED ||
      typeof failure.validatedURL !== "string" ||
      !/^https?:/.test(failure.validatedURL)
    ) {
      return;
    }
    failedUrl = failure.validatedURL;
    const delay =
      PERSISTENT_RELOAD_DELAYS_MS[Math.min(attempt, PERSISTENT_RELOAD_DELAYS_MS.length - 1)];
    attempt += 1;
    window.clearTimeout(timer);
    timer = window.setTimeout(retry, delay);
  });
  webview.addEventListener("did-finish-load", () => {
    const loadedUrl = (webview as BrowserWebviewElement & { getURL?: () => string }).getURL?.();
    if (loadedUrl && /^https?:/.test(loadedUrl)) {
      failedUrl = null;
      attempt = 0;
    }
  });
  window.addEventListener("online", () => {
    if (failedUrl) {
      window.clearTimeout(timer);
      retry();
    }
  });
}

/**
 * `did-navigate` fires when a main-frame navigation commits a new document. A
 * navigation that turns into a download (VS Code's Download…) starts but never
 * commits, and the page it started from stays loaded, so the start is not when
 * the page goes away. `did-start-loading` is no signal either: it also fires for
 * subframe loads (VS Code Web's iframes), with no `dom-ready` after them.
 */
function registerBrowserReadiness(webview: HTMLElement): void {
  webview.addEventListener("did-navigate", () => {
    readyResidentWebviews.delete(webview);
    webview.removeAttribute(DOM_READY_ATTRIBUTE);
  });
  webview.addEventListener("dom-ready", () => {
    readyResidentWebviews.add(webview);
    webview.setAttribute(DOM_READY_ATTRIBUTE, "true");
  });
}

/**
 * Clears the tab's loading state for the webview's whole life. A pane listens only while it shows
 * the page, so a load that ended behind another tab left the tab's spinner running.
 */
function registerBrowserLoadEnd(webview: HTMLElement, browserId: string): void {
  webview.addEventListener("did-stop-loading", () => {
    useBrowserStore.getState().updateBrowser(browserId, { isLoading: false });
  });
}

function trimNonEmpty(value: string | null | undefined): string | null {
  if (typeof value !== "string") {
    return null;
  }
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function readDocument(): Document | null {
  return typeof document === "undefined" ? null : document;
}

function applyResidentHostParkingStyle(host: HTMLElement): void {
  // The host is permanent. Individual browser surfaces switch between their
  // pane bounds and the proven paintable 1x1 parking geometry.
  host.removeAttribute("aria-hidden");
  host.style.position = "fixed";
  host.style.left = "0";
  host.style.top = "0";
  host.style.width = "100vw";
  host.style.height = "100vh";
  host.style.overflow = "visible";
  host.style.opacity = "1";
  host.style.pointerEvents = "none";
  host.style.display = "block";
  host.style.zIndex = String(WEB_SURFACE_PLANE.browser);
  host.style.clipPath = "";
  host.style.visibility = "visible";
  host.style.transform = "";
}

function applySurfacePointerEvents(surface: HTMLElement): void {
  surface.style.pointerEvents =
    presentedSurfaces.has(surface) && pointerSuspensions.size === 0 ? "auto" : "none";
}

function applyAllSurfacePointerEvents(): void {
  for (const surface of residentSurfacesByBrowserId.values()) {
    applySurfacePointerEvents(surface);
  }
}

/**
 * A browser page runs out of process and takes the pointer events over it. An app drag that
 * crosses browser surfaces holds them off until it calls the returned release.
 */
export function suspendBrowserSurfacePointerEvents(): () => void {
  const suspension = Symbol();
  pointerSuspensions.add(suspension);
  applyAllSurfacePointerEvents();
  return () => {
    pointerSuspensions.delete(suspension);
    applyAllSurfacePointerEvents();
  };
}

function applyParkedBrowserSurfaceStyle(surface: HTMLElement): void {
  surface.setAttribute("aria-hidden", "true");
  surface.setAttribute("inert", "");
  surface.setAttribute("tabindex", "-1");
  surface.style.position = "fixed";
  surface.style.left = "0";
  surface.style.top = "0";
  surface.style.width = "1px";
  surface.style.height = "1px";
  surface.style.overflow = "hidden";
  surface.style.opacity = "1";
  presentedSurfaces.delete(surface);
  applySurfacePointerEvents(surface);
  surface.style.display = "block";
  surface.style.visibility = "visible";
  surface.style.transform = "";
}

function getBrowserSurface(browserId: string, ownerDocument: Document): HTMLElement {
  const existing = residentSurfacesByBrowserId.get(browserId);
  if (existing?.isConnected) {
    return existing;
  }
  const surface = ownerDocument.createElement("div");
  surface.setAttribute(BROWSER_SURFACE_ATTRIBUTE, browserId);
  applyParkedBrowserSurfaceStyle(surface);
  getResidentBrowserHost(ownerDocument).appendChild(surface);
  residentSurfacesByBrowserId.set(browserId, surface);
  return surface;
}

function getResidentBrowserHost(ownerDocument: Document): HTMLElement {
  const existing = ownerDocument.getElementById(RESIDENT_BROWSER_HOST_ID);
  if (existing) {
    applyResidentHostParkingStyle(existing);
    return existing;
  }

  const host = ownerDocument.createElement("div");
  host.id = RESIDENT_BROWSER_HOST_ID;
  applyResidentHostParkingStyle(host);
  ownerDocument.body.appendChild(host);
  return host;
}

function findBrowserWebview(browserId: string, ownerDocument: Document): HTMLElement | null {
  for (const element of ownerDocument.querySelectorAll(`[${BROWSER_ID_ATTRIBUTE}]`)) {
    if (!(element instanceof HTMLElement)) {
      continue;
    }
    if (element.getAttribute(BROWSER_ID_ATTRIBUTE) === browserId) {
      return element;
    }
  }
  return null;
}

function dimensionsForBrowser(browserId: string | null): { width: number; height: number } {
  if (!browserId) {
    return { width: RESIDENT_VIEWPORT_WIDTH, height: RESIDENT_VIEWPORT_HEIGHT };
  }
  return (
    residentWebviewSizesByBrowserId.get(browserId) ?? {
      width: RESIDENT_VIEWPORT_WIDTH,
      height: RESIDENT_VIEWPORT_HEIGHT,
    }
  );
}

function applyResidentWebviewStyle(webview: HTMLElement, browserId: string | null): void {
  const dimensions = dimensionsForBrowser(browserId);
  webview.style.display = "inline-flex";
  webview.style.flex = "0 0 auto";
  webview.style.width = `${dimensions.width}px`;
  webview.style.height = `${dimensions.height}px`;
  webview.style.border = "0";
  webview.style.background = "transparent";
  webview.style.position = "absolute";
  webview.style.left = "0";
  webview.style.top = "0";
  webview.style.marginTop = "0";
  webview.style.zIndex = "0";
}

function clearResidentWebviewParkingStyle(webview: HTMLElement): void {
  webview.style.position = "";
  webview.style.left = "";
  webview.style.top = "";
  webview.style.marginTop = "";
  webview.style.zIndex = "";
}

function applyPersistentWrapperParking(record: PersistentBrowserWebview): void {
  record.target = null;
  record.resizeObserver?.disconnect();
  record.resizeObserver = null;
  if (record.updatePosition && typeof window !== "undefined") {
    window.removeEventListener("resize", record.updatePosition);
    window.removeEventListener("scroll", record.updatePosition, true);
  }
  record.updatePosition = null;

  const { wrapper, webview } = record;
  wrapper.setAttribute("aria-hidden", "true");
  wrapper.style.position = "fixed";
  wrapper.style.left = "0";
  wrapper.style.top = "0";
  wrapper.style.width = "1px";
  wrapper.style.height = "1px";
  wrapper.style.overflow = "hidden";
  wrapper.style.opacity = "1";
  wrapper.style.pointerEvents = "none";
  wrapper.style.zIndex = String(WEB_SURFACE_PLANE.browser);
  wrapper.style.visibility = "visible";

  applyResidentWebviewStyle(webview, webview.getAttribute(BROWSER_ID_ATTRIBUTE));
}

export function rememberBrowserWebviewSize(input: {
  browserId: string;
  width: number;
  height: number;
}): { width: number; height: number } | null {
  const browserId = trimNonEmpty(input.browserId);
  if (!browserId || input.width <= 0 || input.height <= 0) {
    return null;
  }
  const dimensions = {
    width: Math.max(1, Math.round(input.width)),
    height: Math.max(1, Math.round(input.height)),
  };
  residentWebviewSizesByBrowserId.set(browserId, dimensions);
  return dimensions;
}

function applyBrowserWebviewDimensions(
  webview: HTMLElement,
  dimensions: { width: number; height: number },
): void {
  webview.style.display = "flex";
  webview.style.border = "0";
  webview.style.background = "transparent";
  webview.style.flex = "0 0 auto";
  webview.style.width = `${Math.max(1, Math.round(dimensions.width))}px`;
  webview.style.height = `${Math.max(1, Math.round(dimensions.height))}px`;
}

export function applyInactiveBrowserWebviewViewport(
  browserId: string,
  webview: HTMLElement,
  viewport: BrowserViewport,
): void {
  if (viewport.mode === "fixed") {
    rememberBrowserWebviewSize({ browserId, width: viewport.width, height: viewport.height });
  }
  applyResidentWebviewStyle(webview, trimNonEmpty(browserId));
}

export function presentBrowserWebview(
  browserId: string,
  webview: HTMLElement,
  anchor: HTMLElement,
  clip: HTMLElement,
  viewport: BrowserViewport,
): void {
  const normalizedBrowserId = trimNonEmpty(browserId);
  if (!normalizedBrowserId) {
    return;
  }
  const ownerDocument = readDocument();
  if (!ownerDocument) {
    return;
  }
  const surface = getBrowserSurface(normalizedBrowserId, ownerDocument);
  if (webview.parentElement !== surface) {
    surface.appendChild(webview);
  }
  const anchorBounds = anchor.getBoundingClientRect();
  const clipBounds = clip.getBoundingClientRect();
  const left = Math.max(anchorBounds.left, clipBounds.left);
  const top = Math.max(anchorBounds.top, clipBounds.top);
  const right = Math.min(
    anchorBounds.left + anchorBounds.width,
    clipBounds.left + clipBounds.width,
  );
  const bottom = Math.min(
    anchorBounds.top + anchorBounds.height,
    clipBounds.top + clipBounds.height,
  );
  const surfaceLeft = Math.ceil(left);
  const surfaceTop = Math.ceil(top);
  const surfaceRight = Math.floor(right);
  const surfaceBottom = Math.floor(bottom);
  const hasVisibleArea = surfaceRight > surfaceLeft && surfaceBottom > surfaceTop;
  surface.setAttribute("aria-hidden", "false");
  surface.removeAttribute("inert");
  surface.removeAttribute("tabindex");
  surface.style.position = "fixed";
  surface.style.left = `${surfaceLeft}px`;
  surface.style.top = `${surfaceTop}px`;
  surface.style.width = `${Math.max(0, surfaceRight - surfaceLeft)}px`;
  surface.style.height = `${Math.max(0, surfaceBottom - surfaceTop)}px`;
  surface.style.overflow = "hidden";
  surface.style.opacity = "1";
  if (hasVisibleArea) {
    presentedSurfaces.add(surface);
  } else {
    presentedSurfaces.delete(surface);
  }
  applySurfacePointerEvents(surface);
  surface.style.display = "flex";
  surface.style.visibility = "visible";
  clearResidentWebviewParkingStyle(webview);
  applyBrowserWebviewDimensions(
    webview,
    viewport.mode === "responsive"
      ? { width: anchorBounds.width, height: anchorBounds.height }
      : viewport,
  );
  webview.style.position = "absolute";
  webview.style.left = `${Math.round(anchorBounds.left - surfaceLeft)}px`;
  webview.style.top = `${Math.round(anchorBounds.top - surfaceTop)}px`;
}

export function prepareBrowserWebview(
  webview: HTMLElement,
  input: {
    browserId: string;
    serverId: string;
    workspaceId: string;
    initialUrl?: string | null;
    partition?: string;
    profileHost?: BrowserWebviewProfileHost;
  },
): void {
  const browser = getBrowserBridge(input.profileHost);
  const targetPartition = input.partition ?? browser.profilePartition ?? "persist:paseo-browser";
  webview.setAttribute(BROWSER_ID_ATTRIBUTE, input.browserId);
  webview.setAttribute("partition", targetPartition);
  webview.setAttribute("allowpopups", "true");
  webview.setAttribute("spellcheck", "false");
  webview.setAttribute("autosize", "on");
  // Electron appends app-identifying tokens that some sites reject. Set this before
  // navigation; internal webviews (such as login) do not use this browser helper.
  webview.setAttribute(
    "useragent",
    navigator.userAgent.replace(/\s+(?:Paseo|Electron)\/[\d.]+/g, ""),
  );
  if (input.initialUrl) {
    (webview as BrowserWebviewElement).src = input.initialUrl;
  }
  registerBrowserWhenAttached(
    webview as BrowserWebviewElement,
    {
      partition: targetPartition,
      browserId: input.browserId,
      serverId: input.serverId,
      workspaceId: input.workspaceId,
    },
    browser,
  );
  if (!webview.hasAttribute(DOM_READY_LISTENER_ATTRIBUTE)) {
    webview.setAttribute(DOM_READY_LISTENER_ATTRIBUTE, "true");
    registerBrowserReadiness(webview);
    registerBrowserLoadEnd(webview, input.browserId);
  }
}

export function isBrowserWebviewDomReady(webview: HTMLElement): boolean {
  return webview.getAttribute(DOM_READY_ATTRIBUTE) === "true" || readyResidentWebviews.has(webview);
}

export function isResidentBrowserWebviewReady(webview: HTMLElement): boolean {
  return readyResidentWebviews.has(webview) || webview.getAttribute(DOM_READY_ATTRIBUTE) === "true";
}

export function getResidentBrowserWebviewPartition(webview: HTMLElement): string | null {
  return trimNonEmpty(webview.getAttribute("partition"));
}

export function ensureResidentBrowserWebview(input: {
  browserId: string;
  serverId: string;
  workspaceId: string;
  url: string;
  partition?: string;
  profileHost?: BrowserWebviewProfileHost;
}): HTMLElement | null {
  const browserId = trimNonEmpty(input.browserId);
  if (!browserId) {
    return null;
  }
  const ownerDocument = readDocument();
  if (!ownerDocument) {
    return null;
  }

  const browser = getBrowserBridge(input.profileHost);
  const desiredPartition = input.partition ?? browser.profilePartition ?? "persist:paseo-browser";

  const resident = residentWebviewsByBrowserId.get(browserId) ?? null;
  if (resident?.isConnected) {
    if (getResidentBrowserWebviewPartition(resident) === desiredPartition) {
      releaseResidentBrowserWebview(browserId, resident);
      return resident;
    }
    removeResidentBrowserWebview(browserId);
  }

  const existing = findBrowserWebview(browserId, ownerDocument);
  if (existing) {
    if (getResidentBrowserWebviewPartition(existing) === desiredPartition) {
      if (
        existing.parentElement?.id === RESIDENT_BROWSER_HOST_ID ||
        existing.parentElement?.hasAttribute(BROWSER_SURFACE_ATTRIBUTE)
      ) {
        releaseResidentBrowserWebview(browserId, existing);
      }
      return existing;
    }
    existing.remove();
  }

  const webview = ownerDocument.createElement("webview") as BrowserWebviewElement;
  prepareBrowserWebview(webview, {
    browserId,
    serverId: input.serverId,
    workspaceId: input.workspaceId,
    initialUrl: input.url,
    partition: desiredPartition,
    profileHost: browser,
  });
  releaseResidentBrowserWebview(browserId, webview);
  return webview;
}

/**
 * Creates a webview whose wrapper is appended to document.body exactly once.
 * Showing, hiding, and workspace switching only change wrapper geometry; the
 * `<webview>` is never detached/reparented, because Electron destroys and
 * recreates guest WebContents when a webview leaves the DOM.
 */
export function ensurePersistentBrowserWebview(input: {
  browserId: string;
  /** The host the page belongs to; host-agnostic pages such as itsaplan have none. */
  serverId?: string;
  workspaceId?: string;
  url: string;
  profileHost?: BrowserWebviewProfileHost;
}): HTMLElement | null {
  const browserId = trimNonEmpty(input.browserId);
  if (!browserId) {
    return null;
  }
  const ownerDocument = readDocument();
  if (!ownerDocument) {
    return null;
  }
  const existing = persistentWebviewsByBrowserId.get(browserId);
  if (existing?.wrapper.isConnected && existing.webview.isConnected) {
    return existing.webview;
  }

  const wrapper = ownerDocument.createElement("div");
  wrapper.setAttribute(PERSISTENT_BROWSER_WRAPPER_ATTRIBUTE, browserId);
  const webview = ownerDocument.createElement("webview") as BrowserWebviewElement;
  // Persistent browser-editor webviews are workspace-agnostic (one per host
  // origin), so there is no meaningful workspaceId — fall back to the stable
  // browserId as the registration key. A host-agnostic page falls back the same
  // way for its host, which also keeps it out of every host's browser automation.
  prepareBrowserWebview(webview, {
    browserId,
    serverId: input.serverId ?? browserId,
    workspaceId: input.workspaceId ?? browserId,
    initialUrl: input.url,
    profileHost: input.profileHost,
  });
  registerPersistentLoadRecovery(webview);
  wrapper.appendChild(webview);
  ownerDocument.body.appendChild(wrapper);

  const record: PersistentBrowserWebview = {
    wrapper,
    webview,
    target: null,
    resizeObserver: null,
    updatePosition: null,
  };
  persistentWebviewsByBrowserId.set(browserId, record);
  applyPersistentWrapperParking(record);
  notifyPersistentBrowserWebviews();
  return webview;
}

/**
 * Calls `listener` whenever a persistent webview is created or removed. A pane that shows one
 * (VS Code Web) never creates it: the page's owner does, with the URL it decided on, and the
 * pane waits for it here.
 */
export function subscribePersistentBrowserWebviews(listener: () => void): () => void {
  persistentWebviewListeners.add(listener);
  return () => {
    persistentWebviewListeners.delete(listener);
  };
}

function notifyPersistentBrowserWebviews(): void {
  for (const listener of persistentWebviewListeners) {
    listener();
  }
}

export function showPersistentBrowserWebview(browserId: string, target: HTMLElement): boolean {
  const normalizedBrowserId = trimNonEmpty(browserId);
  if (!normalizedBrowserId) {
    return false;
  }
  const record = persistentWebviewsByBrowserId.get(normalizedBrowserId);
  if (!record || !target.isConnected) {
    return false;
  }

  record.resizeObserver?.disconnect();
  if (record.updatePosition && typeof window !== "undefined") {
    window.removeEventListener("resize", record.updatePosition);
    window.removeEventListener("scroll", record.updatePosition, true);
  }
  record.target = target;
  const updatePosition = () => {
    if (record.target !== target || !target.isConnected) {
      return;
    }
    const rect = target.getBoundingClientRect();
    record.wrapper.style.left = `${Math.round(rect.left)}px`;
    record.wrapper.style.top = `${Math.round(rect.top)}px`;
    record.wrapper.style.width = `${Math.max(1, Math.round(rect.width))}px`;
    record.wrapper.style.height = `${Math.max(1, Math.round(rect.height))}px`;
  };
  record.updatePosition = updatePosition;

  const { wrapper, webview } = record;
  wrapper.setAttribute("aria-hidden", "false");
  wrapper.style.position = "fixed";
  wrapper.style.overflow = "hidden";
  wrapper.style.opacity = "1";
  wrapper.style.pointerEvents = "auto";
  wrapper.style.zIndex = String(WEB_SURFACE_PLANE.browser);
  wrapper.style.visibility = "visible";
  webview.style.display = "flex";
  webview.style.position = "absolute";
  webview.style.left = "0";
  webview.style.top = "0";
  webview.style.width = "100%";
  webview.style.height = "100%";
  webview.style.border = "0";
  webview.style.pointerEvents = "auto";
  updatePosition();

  if (typeof ResizeObserver !== "undefined") {
    record.resizeObserver = new ResizeObserver(updatePosition);
    record.resizeObserver.observe(target);
  }
  if (typeof window !== "undefined") {
    window.addEventListener("resize", updatePosition);
    window.addEventListener("scroll", updatePosition, true);
    window.requestAnimationFrame(updatePosition);
  }
  return true;
}

/**
 * Parks the persistent webview. With `owner`, only when that pane is the one showing it: every
 * workspace keeps its own tab for the single VS Code webview, and the outgoing workspace's pane
 * can clean up after the incoming one has already shown it.
 */
export function hidePersistentBrowserWebview(
  browserId: string,
  owner?: HTMLElement | null,
): boolean {
  const normalizedBrowserId = trimNonEmpty(browserId);
  const record = normalizedBrowserId
    ? persistentWebviewsByBrowserId.get(normalizedBrowserId)
    : null;
  if (!record) {
    return false;
  }
  if (
    owner !== undefined &&
    record.target &&
    record.target !== owner &&
    record.target.isConnected
  ) {
    return false;
  }
  applyPersistentWrapperParking(record);
  return true;
}

/** Reloads the persistent webview's current page, whether it shows or is parked. */
export function reloadPersistentBrowserWebview(browserId: string): boolean {
  const record = persistentWebviewsByBrowserId.get(browserId.trim());
  const reload = (record?.webview as (HTMLElement & { reload?: () => void }) | undefined)?.reload;
  if (!record || typeof reload !== "function") {
    return false;
  }
  reload.call(record.webview);
  return true;
}

export function navigatePersistentBrowserWebview(browserId: string, url: string): boolean {
  const normalizedBrowserId = trimNonEmpty(browserId);
  const normalizedUrl = trimNonEmpty(url);
  const record = normalizedBrowserId
    ? persistentWebviewsByBrowserId.get(normalizedBrowserId)
    : null;
  if (!record || !normalizedUrl) {
    return false;
  }
  (record.webview as BrowserWebviewElement).src = normalizedUrl;
  return true;
}

export function getPersistentBrowserWebview(browserId: string): HTMLElement | null {
  const record = persistentWebviewsByBrowserId.get(browserId.trim());
  return record?.webview.isConnected ? record.webview : null;
}

export function removePersistentBrowserWebview(browserId: string): void {
  const normalizedBrowserId = trimNonEmpty(browserId);
  if (!normalizedBrowserId) {
    return;
  }
  const record = persistentWebviewsByBrowserId.get(normalizedBrowserId);
  persistentWebviewsByBrowserId.delete(normalizedBrowserId);
  if (!record) {
    return;
  }
  applyPersistentWrapperParking(record);
  record.wrapper.remove();
  notifyPersistentBrowserWebviews();
}

export function getResidentBrowserWebview(browserId: string): HTMLElement | null {
  const normalizedBrowserId = trimNonEmpty(browserId);
  if (!normalizedBrowserId) {
    return null;
  }
  const resident = residentWebviewsByBrowserId.get(normalizedBrowserId) ?? null;
  if (resident?.isConnected) {
    return resident;
  }
  const ownerDocument = readDocument();
  return ownerDocument ? findBrowserWebview(normalizedBrowserId, ownerDocument) : null;
}

export function takeResidentBrowserWebview(browserId: string): HTMLElement | null {
  const normalizedBrowserId = trimNonEmpty(browserId);
  if (!normalizedBrowserId) {
    return null;
  }

  const webview = residentWebviewsByBrowserId.get(normalizedBrowserId) ?? null;
  if (!webview) {
    return null;
  }

  return webview;
}

/**
 * Moves an adopted webview back to the resident host without destroying it.
 * Used when the persistent VS Code Web instance transfers between retained
 * workspace screens.
 */
export function parkBrowserWebview(browserId: string): boolean {
  const normalizedBrowserId = trimNonEmpty(browserId);
  if (!normalizedBrowserId) {
    return false;
  }
  const ownerDocument = readDocument();
  if (!ownerDocument) {
    return false;
  }
  const webview =
    residentWebviewsByBrowserId.get(normalizedBrowserId) ??
    findBrowserWebview(normalizedBrowserId, ownerDocument);
  if (!webview) {
    return false;
  }
  releaseResidentBrowserWebview(normalizedBrowserId, webview);
  return true;
}

export function releaseResidentBrowserWebview(browserId: string, webview: HTMLElement): void {
  const normalizedBrowserId = trimNonEmpty(browserId);
  if (!normalizedBrowserId) {
    webview.remove();
    return;
  }
  const ownerDocument = readDocument();
  if (!ownerDocument) {
    return;
  }

  residentWebviewsByBrowserId.set(normalizedBrowserId, webview);
  applyResidentWebviewStyle(webview, normalizedBrowserId);
  const surface = getBrowserSurface(normalizedBrowserId, ownerDocument);
  applyParkedBrowserSurfaceStyle(surface);
  if (webview.parentElement !== surface) {
    surface.appendChild(webview);
  }
}

export function resizeResidentBrowserWebview(input: {
  browserId: string;
  width: number;
  height: number;
}): { width: number; height: number } | null {
  const normalizedBrowserId = trimNonEmpty(input.browserId);
  if (!normalizedBrowserId) {
    return null;
  }
  const dimensions = rememberBrowserWebviewSize(input);
  if (!dimensions) {
    return null;
  }

  const ownerDocument = readDocument();
  const webview = ownerDocument ? findBrowserWebview(normalizedBrowserId, ownerDocument) : null;
  if (webview) {
    applyBrowserWebviewDimensions(webview, dimensions);
  }

  return dimensions;
}

/**
 * Navigate a currently-parked webview to a new URL (used to re-root the single
 * VS Code Web instance to the active workspace's folder). Sets `src` directly so
 * the parked-but-painting webview reloads in the background. Returns false when
 * the webview isn't parked here (it's adopted into a pane — navigate via the
 * browser store's navigation request instead).
 */
export function navigateResidentBrowserWebview(browserId: string, url: string): boolean {
  const normalizedBrowserId = trimNonEmpty(browserId);
  const normalizedUrl = trimNonEmpty(url);
  if (!normalizedBrowserId || !normalizedUrl) {
    return false;
  }
  const webview = residentWebviewsByBrowserId.get(normalizedBrowserId);
  if (!webview) {
    return false;
  }
  (webview as BrowserWebviewElement).src = normalizedUrl;
  return true;
}

export function removeResidentBrowserWebview(browserId: string): void {
  const normalizedBrowserId = trimNonEmpty(browserId);
  if (!normalizedBrowserId) {
    return;
  }

  const resident = residentWebviewsByBrowserId.get(normalizedBrowserId) ?? null;
  const surface = residentSurfacesByBrowserId.get(normalizedBrowserId) ?? null;
  residentWebviewsByBrowserId.delete(normalizedBrowserId);
  residentSurfacesByBrowserId.delete(normalizedBrowserId);
  residentWebviewSizesByBrowserId.delete(normalizedBrowserId);
  resident?.remove();
  surface?.remove();
}

export function clearResidentBrowserWebviewsForTests(): void {
  for (const webview of residentWebviewsByBrowserId.values()) {
    webview.remove();
  }
  residentWebviewsByBrowserId.clear();
  residentSurfacesByBrowserId.clear();
  residentWebviewSizesByBrowserId.clear();
  for (const record of persistentWebviewsByBrowserId.values()) {
    applyPersistentWrapperParking(record);
    record.wrapper.remove();
  }
  persistentWebviewsByBrowserId.clear();
  readDocument()?.getElementById(RESIDENT_BROWSER_HOST_ID)?.remove();
}

declare global {
  interface Window {
    __paseoResidentWebviews?: {
      showPersistentBrowserWebview: typeof showPersistentBrowserWebview;
      hidePersistentBrowserWebview: typeof hidePersistentBrowserWebview;
      ensurePersistentBrowserWebview: typeof ensurePersistentBrowserWebview;
    };
  }
}

if (typeof window !== "undefined") {
  window.__paseoResidentWebviews = {
    showPersistentBrowserWebview,
    hidePersistentBrowserWebview,
    ensurePersistentBrowserWebview,
  };
}

function hasGuestApi(element: HTMLElement): element is BrowserWebviewElement {
  return (
    "getWebContentsId" in element &&
    typeof element.getWebContentsId === "function" &&
    "executeJavaScript" in element &&
    typeof element.executeJavaScript === "function"
  );
}

function attachedGuestId(webview: BrowserWebviewElement): number | null {
  try {
    const id = webview.getWebContentsId();
    return Number.isInteger(id) && id > 0 ? id : null;
  } catch (error) {
    // Electron exposes no error code for a webview awaiting its guest.
    if (
      typeof error === "object" &&
      error !== null &&
      "message" in error &&
      error.message ===
        "The WebView must be attached to the DOM and the dom-ready event emitted before this method can be called."
    )
      return null;
    throw error;
  }
}

/**
 * Whether the webview has its page process. Until then Electron's methods on the element throw at
 * once instead of rejecting, so an element that exists cannot necessarily take a script.
 */
export function isBrowserWebviewAttached(webview: HTMLElement): boolean {
  return hasGuestApi(webview) && attachedGuestId(webview) !== null;
}

async function guestViewportMatches(browserId: string, matches: string): Promise<boolean> {
  const webview = getResidentBrowserWebview(browserId);
  if (!webview || !hasGuestApi(webview)) return false;
  const id = attachedGuestId(webview);
  if (id === null) return false;
  const matched = await webview.executeJavaScript(matches);
  return (
    matched === true &&
    webview === getResidentBrowserWebview(browserId) &&
    attachedGuestId(webview) === id
  );
}

export async function waitForGuestViewport(
  browserId: string,
  dimensions: { width: number; height: number },
): Promise<boolean> {
  if (!getResidentBrowserWebview(browserId)) return true;

  // Electron can defer evaluation until loading stops. Bound even the first read.
  const timeoutMs = 5000;
  const deadline = Date.now() + timeoutMs;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<boolean>((resolve) => {
    timer = setTimeout(() => resolve(false), timeoutMs);
  });
  const matches = `window.innerWidth === ${dimensions.width} && window.innerHeight === ${dimensions.height}`;
  try {
    while (Date.now() < deadline) {
      const matched = await Promise.race([guestViewportMatches(browserId, matches), timeout]);
      if (Date.now() >= deadline) return false;
      if (matched) return true;
      await Promise.race([new Promise((resolve) => setTimeout(resolve, 16)), timeout]);
    }
    return false;
  } finally {
    clearTimeout(timer);
  }
}
