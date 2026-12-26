/**
 * @vitest-environment jsdom
 */
import { act, renderHook } from "@testing-library/react";
import type { ReactNode } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  ActionRegistryProvider,
  createActionRegistry,
  createActionScopeStore,
  type ActionRegistry,
  type ActionScopeStore,
} from "@/actions";
import { useAgentGridStore } from "@/screens/mission-control/agent-grid/store";
import { MissionControlActiveContext } from "@/screens/mission-control/focus-context";
import { GRID_NEW_AGENT_ACTION_ID, useGridNewAgentAction } from "./use-grid-new-agent-action";

let mockPathname = "/mission-control";

vi.mock("expo-router", () => ({
  usePathname: () => mockPathname,
  router: {
    navigate: vi.fn(),
  },
}));

interface Registries {
  scopes: ActionScopeStore;
  actions: ActionRegistry;
}

function createRegistries(): Registries {
  const scopes = createActionScopeStore();
  const actions = createActionRegistry({ scopes });
  actions.registerAction({ id: GRID_NEW_AGENT_ACTION_ID, title: "New workspace" });
  return { scopes, actions };
}

function createWrapper(registries: Registries, isFocused = true) {
  return function TestWrapper({ children }: { children: ReactNode }) {
    return (
      <ActionRegistryProvider {...registries}>
        <MissionControlActiveContext.Provider value={isFocused}>
          {children}
        </MissionControlActiveContext.Provider>
      </ActionRegistryProvider>
    );
  };
}

function dispatchNewWorkspace(registries: Registries): boolean {
  let handled = false;
  act(() => {
    handled = registries.actions.dispatch(GRID_NEW_AGENT_ACTION_ID);
  });
  return handled;
}

describe("useGridNewAgentAction", () => {
  beforeEach(() => {
    mockPathname = "/mission-control";
    const store = useAgentGridStore.getState();
    store.clearDraft();
    store.setView("grid");
  });

  it("opens a draft tile on New workspace when MC is active and grid view is open", () => {
    const registries = createRegistries();
    renderHook(() => useGridNewAgentAction(), { wrapper: createWrapper(registries) });

    expect(useAgentGridStore.getState().draft).toBeNull();
    expect(dispatchNewWorkspace(registries)).toBe(true);

    const draft = useAgentGridStore.getState().draft;
    expect(draft).not.toBeNull();
    expect(draft?.id).toBeTruthy();
    expect(draft?.serverId).toBeNull();
    expect(draft?.workspaceId).toBeNull();
    expect(draft?.projectKey).toBeNull();
  });

  it("does not create a duplicate draft if one is already open", () => {
    const registries = createRegistries();
    useAgentGridStore.getState().setDraft({
      id: "initial-draft-id",
      serverId: "srv-1",
      workspaceId: "ws-1",
      projectKey: "proj-1",
    });
    renderHook(() => useGridNewAgentAction(), { wrapper: createWrapper(registries) });

    // Consumed the action to prevent workspace navigation
    expect(dispatchNewWorkspace(registries)).toBe(true);
    // Draft was NOT overwritten
    const draft = useAgentGridStore.getState().draft;
    expect(draft?.id).toBe("initial-draft-id");
    expect(draft?.serverId).toBe("srv-1");
  });

  it("does not intercept New workspace when grid view is not open (commander view)", () => {
    const registries = createRegistries();
    useAgentGridStore.getState().setView("board");
    renderHook(() => useGridNewAgentAction(), { wrapper: createWrapper(registries) });

    expect(dispatchNewWorkspace(registries)).toBe(false);
    expect(useAgentGridStore.getState().draft).toBeNull();
  });

  it("does not intercept New workspace when Mission Control is not active", () => {
    const registries = createRegistries();
    renderHook(() => useGridNewAgentAction(), { wrapper: createWrapper(registries, false) });

    expect(dispatchNewWorkspace(registries)).toBe(false);
    expect(useAgentGridStore.getState().draft).toBeNull();
  });

  it("leaves New workspace to the global handler when grid view is not open", () => {
    const registries = createRegistries();
    useAgentGridStore.getState().setView("board");
    const globalHandler = vi.fn();
    registries.actions.registerHandler(GRID_NEW_AGENT_ACTION_ID, globalHandler);
    renderHook(() => useGridNewAgentAction(), { wrapper: createWrapper(registries) });

    dispatchNewWorkspace(registries);

    expect(globalHandler).toHaveBeenCalledTimes(1);
    expect(useAgentGridStore.getState().draft).toBeNull();
  });

  it("takes New workspace before the global handler while grid view is open", () => {
    const registries = createRegistries();
    const globalHandler = vi.fn();
    registries.actions.registerHandler(GRID_NEW_AGENT_ACTION_ID, globalHandler);
    renderHook(() => useGridNewAgentAction(), { wrapper: createWrapper(registries) });

    dispatchNewWorkspace(registries);

    expect(globalHandler).not.toHaveBeenCalled();
    expect(useAgentGridStore.getState().draft).not.toBeNull();
  });

  it("respects explicit isGridView and isFocused options", () => {
    const registries = createRegistries();
    useAgentGridStore.getState().setView("board");
    renderHook(() => useGridNewAgentAction({ isGridView: true, isFocused: true }), {
      // The wrapper says Mission Control is inactive; the options say it is focused.
      wrapper: createWrapper(registries, false),
    });

    expect(dispatchNewWorkspace(registries)).toBe(true);
    expect(useAgentGridStore.getState().draft).not.toBeNull();
  });
});
