import { useSyncExternalStore } from "react";
import AsyncStorage from "@react-native-async-storage/async-storage";
import { BrowserAutomationBrowserIdSchema } from "@getpaseo/protocol/browser-automation/rpc-schemas";
import { create } from "zustand";
import { persist } from "zustand/middleware";
import { createValidatedPersistStorage } from "@/storage/validated-persist-storage";
import {
  applyBrowserPatch,
  BrowserIndexStateSchema,
  type BrowserIndexState,
  type BrowserChromeMode,
  type BrowserRecord,
  type BrowserRecordPatch,
  type BrowserRoutingMode,
  type BrowserViewport,
  createBrowserRecord,
  normalizeBrowserIndexState,
  normalizeBrowserUrl,
  removeBrowserFromIndex,
  resolveBrowserRoutingMode,
  sanitizeBrowsersForPersist,
  trimNonEmpty,
} from "./state";

export type { BrowserChromeMode } from "./state";
export {
  createFixedBrowserViewport,
  isChromeLessMode,
  isPersistentEmbeddedChrome,
  resolveBrowserChromeMode,
  resolveBrowserRoutingMode,
  RESPONSIVE_BROWSER_VIEWPORT,
  type BrowserRecord,
  type BrowserRoutingMode,
  type BrowserViewport,
} from "./state";

export interface BrowserNavigationRequest {
  url: string;
  requestId: number;
}

/**
 * A request to open a file in place inside an already-loaded VS Code Web
 * (code-server) webview, via the paseo-bridge extension — no full reload.
 * Consumed by the Electron browser pane, which relays it to the guest page.
 */
export interface BrowserBridgeOpenRequest {
  path: string;
  line: number | null;
  column: number | null;
  /** `diff` opens VS Code's diff editor for the file instead of the file. */
  mode: "file" | "diff";
  /** Diff left side. Null diffs the working tree against HEAD. */
  baseRef: string | null;
  /** Only the BrowserPane mounted for this workspace may consume the request. */
  targetWorkspaceKey: string | null;
  /**
   * URL to fall back to (via a normal reload) when the bridge is unreachable —
   * e.g. the code-server window is still cold or the extension has not started.
   */
  fallbackUrl: string | null;
  requestId: number;
}

/** VS Code commands the paseo-bridge extension runs on request. */
export type BrowserBridgeCommand = "quickOpen" | "openFile";

/**
 * A request to run a VS Code command (Quick Open, the Open File path browser)
 * inside the VS Code Web webview, via the paseo-bridge extension.
 */
export interface BrowserBridgeCommandRequest {
  command: BrowserBridgeCommand;
  /** Only the BrowserPane mounted for this workspace may consume the request. */
  targetWorkspaceKey: string | null;
  requestId: number;
}

interface BrowserStoreState extends BrowserIndexState {
  navigationRequestByBrowserId: Record<string, BrowserNavigationRequest>;
  bridgeOpenRequestByBrowserId: Record<string, BrowserBridgeOpenRequest>;
  bridgeCommandRequestByBrowserId: Record<string, BrowserBridgeCommandRequest>;
  createBrowser: (input?: {
    browserId?: string;
    initialUrl?: string;
    chrome?: BrowserChromeMode;
    routingMode?: BrowserRoutingMode;
    profileSlug?: string;
  }) => string;
  updateBrowser: (browserId: string, patch: BrowserRecordPatch) => void;
  setBrowserViewport: (browserId: string, viewport: BrowserViewport) => void;
  setBrowserRoutingMode: (browserId: string, routingMode: BrowserRoutingMode) => void;
  removeBrowser: (browserId: string) => void;
  requestNavigation: (browserId: string, url: string) => void;
  clearNavigationRequest: (browserId: string, requestId: number) => void;
  requestBridgeOpen: (
    browserId: string,
    input: {
      path: string;
      line?: number | null;
      column?: number | null;
      mode?: "file" | "diff";
      baseRef?: string | null;
      fallbackUrl?: string | null;
      targetWorkspaceKey?: string | null;
    },
  ) => void;
  clearBridgeOpenRequest: (browserId: string, requestId: number) => void;
  requestBridgeCommand: (
    browserId: string,
    input: { command: BrowserBridgeCommand; targetWorkspaceKey?: string | null },
  ) => void;
  clearBridgeCommandRequest: (browserId: string, requestId: number) => void;
}

function normalizePositiveInteger(value: number | null | undefined): number | null {
  return typeof value === "number" && Number.isFinite(value) && value > 0
    ? Math.floor(value)
    : null;
}

export function createBrowserId(): string {
  let browserId: string;
  if (typeof globalThis.crypto?.randomUUID === "function") {
    browserId = globalThis.crypto.randomUUID();
  } else {
    const randomSuffix = Math.random().toString(16).slice(2) || "0";
    browserId = `${Date.now()}-${randomSuffix}`;
  }
  return BrowserAutomationBrowserIdSchema.parse(browserId);
}

export const useBrowserStore = create<BrowserStoreState>()(
  persist(
    (set) => ({
      browsersById: {},
      navigationRequestByBrowserId: {},
      bridgeOpenRequestByBrowserId: {},
      bridgeCommandRequestByBrowserId: {},
      createBrowser: (input) => {
        const browserId = input?.browserId
          ? BrowserAutomationBrowserIdSchema.parse(input.browserId)
          : createBrowserId();
        const record = createBrowserRecord({
          browserId,
          initialUrl: input?.initialUrl,
          chrome: input?.chrome,
          routingMode: input?.routingMode,
          profileSlug: input?.profileSlug,
          now: Date.now(),
        });

        set((state) => ({
          browsersById: {
            ...state.browsersById,
            [browserId]: record,
          },
        }));

        return browserId;
      },
      updateBrowser: (browserId, patch) => {
        set((state) => applyBrowserPatch(state, browserId, patch));
      },
      setBrowserViewport: (browserId, viewport) => {
        set((state) => applyBrowserPatch(state, browserId, { viewport }));
      },
      setBrowserRoutingMode: (browserId, routingMode) => {
        set((state) => applyBrowserPatch(state, browserId, { routingMode }));
      },
      removeBrowser: (browserId) => {
        set((state) => {
          const nextRequests = { ...state.navigationRequestByBrowserId };
          delete nextRequests[browserId];
          const nextBridgeRequests = { ...state.bridgeOpenRequestByBrowserId };
          delete nextBridgeRequests[browserId];
          const nextCommandRequests = { ...state.bridgeCommandRequestByBrowserId };
          delete nextCommandRequests[browserId];
          return {
            ...removeBrowserFromIndex(state, browserId),
            navigationRequestByBrowserId: nextRequests,
            bridgeOpenRequestByBrowserId: nextBridgeRequests,
            bridgeCommandRequestByBrowserId: nextCommandRequests,
          };
        });
      },
      requestNavigation: (browserId, url) => {
        const normalizedBrowserId = trimNonEmpty(browserId);
        const normalizedUrl = normalizeBrowserUrl(url);
        if (!normalizedBrowserId) {
          return;
        }
        set((state) => {
          const previous = state.navigationRequestByBrowserId[normalizedBrowserId];
          return {
            navigationRequestByBrowserId: {
              ...state.navigationRequestByBrowserId,
              [normalizedBrowserId]: {
                url: normalizedUrl,
                requestId: (previous?.requestId ?? 0) + 1,
              },
            },
          };
        });
      },
      clearNavigationRequest: (browserId, requestId) => {
        const normalizedBrowserId = trimNonEmpty(browserId);
        if (!normalizedBrowserId) {
          return;
        }
        set((state) => {
          const current = state.navigationRequestByBrowserId[normalizedBrowserId];
          if (!current || current.requestId !== requestId) {
            return state;
          }
          const nextRequests = { ...state.navigationRequestByBrowserId };
          delete nextRequests[normalizedBrowserId];
          return { navigationRequestByBrowserId: nextRequests };
        });
      },
      requestBridgeOpen: (browserId, input) => {
        const normalizedBrowserId = trimNonEmpty(browserId);
        const path = trimNonEmpty(input.path);
        if (!normalizedBrowserId || !path) {
          return;
        }
        set((state) => {
          const previous = state.bridgeOpenRequestByBrowserId[normalizedBrowserId];
          return {
            bridgeOpenRequestByBrowserId: {
              ...state.bridgeOpenRequestByBrowserId,
              [normalizedBrowserId]: {
                path,
                line: normalizePositiveInteger(input.line),
                column: normalizePositiveInteger(input.column),
                mode: input.mode === "diff" ? "diff" : "file",
                baseRef: trimNonEmpty(input.baseRef),
                fallbackUrl: trimNonEmpty(input.fallbackUrl),
                targetWorkspaceKey: trimNonEmpty(input.targetWorkspaceKey),
                requestId: (previous?.requestId ?? 0) + 1,
              },
            },
          };
        });
      },
      clearBridgeOpenRequest: (browserId, requestId) => {
        const normalizedBrowserId = trimNonEmpty(browserId);
        if (!normalizedBrowserId) {
          return;
        }
        set((state) => {
          const current = state.bridgeOpenRequestByBrowserId[normalizedBrowserId];
          if (!current || current.requestId !== requestId) {
            return state;
          }
          const nextRequests = { ...state.bridgeOpenRequestByBrowserId };
          delete nextRequests[normalizedBrowserId];
          return { bridgeOpenRequestByBrowserId: nextRequests };
        });
      },
      requestBridgeCommand: (browserId, input) => {
        const normalizedBrowserId = trimNonEmpty(browserId);
        if (!normalizedBrowserId) {
          return;
        }
        set((state) => {
          const previous = state.bridgeCommandRequestByBrowserId[normalizedBrowserId];
          return {
            bridgeCommandRequestByBrowserId: {
              ...state.bridgeCommandRequestByBrowserId,
              [normalizedBrowserId]: {
                command: input.command,
                targetWorkspaceKey: trimNonEmpty(input.targetWorkspaceKey),
                requestId: (previous?.requestId ?? 0) + 1,
              },
            },
          };
        });
      },
      clearBridgeCommandRequest: (browserId, requestId) => {
        const normalizedBrowserId = trimNonEmpty(browserId);
        if (!normalizedBrowserId) {
          return;
        }
        set((state) => {
          const current = state.bridgeCommandRequestByBrowserId[normalizedBrowserId];
          if (!current || current.requestId !== requestId) {
            return state;
          }
          const nextRequests = { ...state.bridgeCommandRequestByBrowserId };
          delete nextRequests[normalizedBrowserId];
          return { bridgeCommandRequestByBrowserId: nextRequests };
        });
      },
    }),
    {
      name: "workspace-browser-store",
      storage: createValidatedPersistStorage(AsyncStorage, BrowserIndexStateSchema),
      partialize: (state) => sanitizeBrowsersForPersist(state),
      merge: (persistedState, currentState) => ({
        ...currentState,
        // The first browser action can load this module and create a tab in the
        // same turn, before AsyncStorage returns the previously saved tabs.
        browsersById: {
          ...normalizeBrowserIndexState(persistedState).browsersById,
          ...currentState.browsersById,
        },
      }),
    },
  ),
);

export function getBrowserRecord(browserId: string): BrowserRecord | null {
  const normalizedBrowserId = trimNonEmpty(browserId);
  if (!normalizedBrowserId) {
    return null;
  }
  return useBrowserStore.getState().browsersById[normalizedBrowserId] ?? null;
}

export function createWorkspaceBrowser(input?: {
  browserId?: string;
  initialUrl?: string;
  chrome?: BrowserChromeMode;
  routingMode?: BrowserRoutingMode;
  profileSlug?: string;
}): {
  browserId: string;
  url: string;
} {
  const browserId = useBrowserStore.getState().createBrowser(input);
  const record = getBrowserRecord(browserId);
  return {
    browserId,
    url: record?.url ?? normalizeBrowserUrl(input?.initialUrl),
  };
}

export function normalizeWorkspaceBrowserUrl(value: string | null | undefined): string {
  return normalizeBrowserUrl(value);
}

export function waitForBrowserHydration(): Promise<void> {
  if (useBrowserStore.persist.hasHydrated()) return Promise.resolve();
  return new Promise((resolve) => {
    const unsubscribe = useBrowserStore.persist.onFinishHydration(() => {
      unsubscribe();
      resolve();
    });
  });
}

function subscribeToBrowserHydration(onChange: () => void): () => void {
  return useBrowserStore.persist.onFinishHydration(onChange);
}

export function useBrowserHydrated(): boolean {
  return useSyncExternalStore(subscribeToBrowserHydration, useBrowserStore.persist.hasHydrated);
}
