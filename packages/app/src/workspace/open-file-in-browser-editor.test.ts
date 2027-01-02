import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/constants/platform", () => ({
  getIsElectron: vi.fn(() => true),
}));

vi.mock("@/desktop/browser/store", () => ({
  createWorkspaceBrowser: vi.fn(() => ({ browserId: "vscode-web-1", url: "http://x" })),
  getBrowserRecord: vi.fn(() => null),
}));

const INSTANCE = {
  browserId: "vscode-web-1",
  origin: "http://blrofc3:8765",
  baseUrl: "http://blrofc3:8765",
  url: "http://blrofc3:8765/?folder=%2Frepo",
  folder: "/repo",
  workspaceFile: null,
} as unknown as BrowserEditorInstance;

vi.mock("@/workspace/preload-browser-editor", () => ({
  ensureBrowserEditorInstance: vi.fn(() => INSTANCE),
  openInBrowserEditor: vi.fn(),
  runInBrowserEditor: vi.fn(),
}));

import { getIsElectron } from "@/constants/platform";
import { createWorkspaceBrowser, getBrowserRecord } from "@/desktop/browser/store";
import {
  type BrowserEditorDiff,
  type BrowserEditorInstance,
  ensureBrowserEditorInstance,
  openInBrowserEditor,
} from "@/workspace/preload-browser-editor";
import { openBrowserEditorTab, tryOpenFileInBrowserEditor } from "./open-file-in-browser-editor";

const HOST = {
  browserEditorUrl: "http://blrofc3:8765",
  workspaceDirectory: "/repo",
  workspaceFile: null,
};

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(getIsElectron).mockReturnValue(true);
  vi.mocked(getBrowserRecord).mockReturnValue(null);
  vi.mocked(ensureBrowserEditorInstance).mockReturnValue(INSTANCE);
});

describe("openBrowserEditorTab", () => {
  it("returns false when not Electron", () => {
    vi.mocked(getIsElectron).mockReturnValue(false);
    expect(
      openBrowserEditorTab({
        ...HOST,
        workspaceTabs: [],
        openWorkspaceTabFocused: vi.fn(),
        navigateToTabId: vi.fn(),
      }),
    ).toBe(false);
  });

  it("creates the persistent instance record and opens a tab for it", () => {
    const openWorkspaceTabFocused = vi.fn(() => "tab-1");
    const navigateToTabId = vi.fn();

    expect(
      openBrowserEditorTab({
        ...HOST,
        workspaceTabs: [],
        openWorkspaceTabFocused,
        navigateToTabId,
      }),
    ).toBe(true);

    expect(createWorkspaceBrowser).toHaveBeenCalledWith({
      browserId: "vscode-web-1",
      initialUrl: INSTANCE.url,
      chrome: "embedded",
    });
    expect(openWorkspaceTabFocused).toHaveBeenCalledWith({
      kind: "browser",
      browserId: "vscode-web-1",
    });
    expect(navigateToTabId).toHaveBeenCalledWith("tab-1");
  });

  it("reveals the already-open tab without creating a new one", () => {
    vi.mocked(getBrowserRecord).mockReturnValue({ browserId: "vscode-web-1" } as never);
    const openWorkspaceTabFocused = vi.fn();
    const navigateToTabId = vi.fn();

    openBrowserEditorTab({
      ...HOST,
      workspaceTabs: [
        { tabId: "tab-existing", target: { kind: "browser", browserId: "vscode-web-1" } },
      ],
      openWorkspaceTabFocused,
      navigateToTabId,
    });

    expect(createWorkspaceBrowser).not.toHaveBeenCalled();
    expect(openWorkspaceTabFocused).not.toHaveBeenCalled();
    expect(navigateToTabId).toHaveBeenCalledWith("tab-existing");
  });

  it("declines while the host has not said which mode its window uses", () => {
    vi.mocked(ensureBrowserEditorInstance).mockReturnValue(null);
    expect(
      openBrowserEditorTab({
        ...HOST,
        workspaceFile: undefined,
        workspaceTabs: [],
        openWorkspaceTabFocused: vi.fn(),
        navigateToTabId: vi.fn(),
      }),
    ).toBe(false);
  });
});

describe("tryOpenFileInBrowserEditor", () => {
  const open = (input: { path: string; lineStart?: number; diff?: BrowserEditorDiff }) => {
    const onError = vi.fn();
    const opened = tryOpenFileInBrowserEditor({
      ...HOST,
      location: { path: input.path, lineStart: input.lineStart },
      diff: input.diff,
      workspaceTabs: [],
      openWorkspaceTabFocused: vi.fn(() => "tab-1"),
      navigateToTabId: vi.fn(),
      onError,
    });
    return { opened, request: vi.mocked(openInBrowserEditor).mock.calls[0]?.[1], onError };
  };

  it("reveals the persistent instance and opens a workspace file by absolute path", () => {
    const { opened, request } = open({ path: "src/a.ts", lineStart: 4 });
    expect(opened).toBe(true);
    expect(request).toEqual({
      path: "/repo/src/a.ts",
      line: 4,
      column: 1,
      threadId: null,
      diff: null,
      folder: "/repo",
    });
  });

  it("asks for a diff of the versions the pane compares", () => {
    const diff = {
      comparison: "all" as const,
      baseRef: "abc",
      baseLabel: "main",
      repo: "/repo",
      oldPath: "src/old.ts",
    };
    const { request } = open({ path: "/repo/src/a.ts", diff });
    expect(request).toEqual(expect.objectContaining({ path: "/repo/src/a.ts", diff }));
  });

  it("opens an absolute host path in the editor that stays rooted at the workspace", () => {
    const { opened, request } = open({ path: "/etc/hosts" });
    expect(opened).toBe(true);
    expect(ensureBrowserEditorInstance).toHaveBeenLastCalledWith({
      browserEditorUrl: "http://blrofc3:8765",
      folder: "/repo",
      workspaceFile: null,
    });
    expect(request).toEqual(expect.objectContaining({ path: "/etc/hosts", folder: "/repo" }));
  });

  it("passes a ~ path through for the host to expand", () => {
    const { request } = open({ path: "~/.omp/agent/config.yml" });
    expect(request).toEqual(expect.objectContaining({ path: "~/.omp/agent/config.yml" }));
  });

  it("returns false when not Electron", () => {
    vi.mocked(getIsElectron).mockReturnValue(false);
    expect(open({ path: "src/a.ts" }).opened).toBe(false);
    expect(openInBrowserEditor).not.toHaveBeenCalled();
  });
});
