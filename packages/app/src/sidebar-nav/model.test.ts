import { describe, expect, it } from "vitest";
import type { PluginSidebarGroup } from "@/plugins/sidebar-groups";
import {
  builtinSidebarNavShortcutAction,
  moveSidebarNavItem,
  pluginSidebarNavKey,
  resolveSidebarNavItems,
  setSidebarNavItemVisible,
  type SidebarNavItem,
  type SidebarNavPreference,
} from "./model";

function group(pluginId: string, contributionId: string): PluginSidebarGroup {
  return {
    kind: "item",
    key: `${pluginId}/sidebar/${contributionId}`,
    pluginId,
    contributionId,
    title: contributionId,
    targets: [],
  };
}

const kanban = group("kanban", "board");
const notes = group("notes", "inbox");
const kanbanKey = pluginSidebarNavKey(kanban);
const notesKey = pluginSidebarNavKey(notes);

function summarize(items: readonly SidebarNavItem[]): SidebarNavPreference[] {
  return items.map(({ key, visible }) => ({ key, visible }));
}

describe("resolveSidebarNavItems", () => {
  it("yields builtins then plugins, all visible, when nothing is stored", () => {
    const items = resolveSidebarNavItems({
      section: "header",
      pluginGroups: [kanban, notes],
      preferences: [],
    });

    expect(summarize(items)).toEqual([
      { key: "new-workspace", visible: true },
      { key: "search", visible: true },
      { key: kanbanKey, visible: true },
      { key: notesKey, visible: true },
    ]);
    expect(items[2]).toEqual({ kind: "plugin", key: kanbanKey, group: kanban, visible: true });
    expect(items[0]).toEqual({
      kind: "builtin",
      key: "new-workspace",
      id: "new-workspace",
      visible: true,
    });
  });

  it("keeps the stored order and appends newly available items as visible", () => {
    const items = resolveSidebarNavItems({
      section: "header",
      pluginGroups: [notes, kanban],
      preferences: [
        { key: kanbanKey, visible: false },
        { key: "search", visible: true },
      ],
    });

    expect(summarize(items)).toEqual([
      { key: kanbanKey, visible: false },
      { key: "search", visible: true },
      { key: "new-workspace", visible: true },
      { key: notesKey, visible: true },
    ]);
  });

  it("skips keys that are unknown, retired, or not currently available", () => {
    const items = resolveSidebarNavItems({
      section: "header",
      pluginGroups: [],
      preferences: [
        { key: notesKey, visible: false },
        { key: "bogus", visible: true },
        { key: "history", visible: false },
        { key: "schedules", visible: true },
        { key: "search", visible: true },
      ],
    });

    expect(items.map((item) => item.key)).toEqual(["search", "new-workspace"]);
  });

  it("lets the first of duplicate keys win", () => {
    const items = resolveSidebarNavItems({
      section: "header",
      pluginGroups: [],
      preferences: [
        { key: "search", visible: false },
        { key: "search", visible: true },
      ],
    });

    expect(summarize(items)).toEqual([
      { key: "search", visible: false },
      { key: "new-workspace", visible: true },
    ]);
  });
});

describe("setSidebarNavItemVisible", () => {
  it("toggles one item and writes the full resolved order", () => {
    const items = resolveSidebarNavItems({
      section: "header",
      pluginGroups: [kanban],
      preferences: [],
    });

    const next = setSidebarNavItemVisible({ items, key: "search", visible: false, previous: [] });

    expect(next).toEqual([
      { key: "new-workspace", visible: true },
      { key: "search", visible: false },
      { key: kanbanKey, visible: true },
    ]);
  });

  it("carries preferences for unavailable plugins through an unrelated edit", () => {
    const previous: SidebarNavPreference[] = [
      { key: notesKey, visible: false },
      { key: "search", visible: true },
    ];
    const items = resolveSidebarNavItems({
      section: "header",
      pluginGroups: [],
      preferences: previous,
    });

    const next = setSidebarNavItemVisible({ items, key: "search", visible: false, previous });

    expect(next).toEqual([
      { key: notesKey, visible: false },
      { key: "search", visible: false },
      { key: "new-workspace", visible: true },
    ]);
  });

  it("keeps an unavailable plugin in its configured position", () => {
    const previous: SidebarNavPreference[] = [
      { key: "new-workspace", visible: true },
      { key: notesKey, visible: false },
      { key: "search", visible: true },
    ];
    const items = resolveSidebarNavItems({
      section: "header",
      pluginGroups: [],
      preferences: previous,
    });

    const next = setSidebarNavItemVisible({ items, key: "search", visible: false, previous });

    expect(next).toEqual([
      { key: "new-workspace", visible: true },
      { key: notesKey, visible: false },
      { key: "search", visible: false },
    ]);
    expect(
      summarize(
        resolveSidebarNavItems({
          section: "header",
          pluginGroups: [notes],
          preferences: next,
        }),
      ),
    ).toEqual(next);
  });

  it("returns the normalized list unchanged for an unknown key", () => {
    const items = resolveSidebarNavItems({
      section: "header",
      pluginGroups: [],
      preferences: [],
    });

    const next = setSidebarNavItemVisible({ items, key: "bogus", visible: false, previous: [] });

    expect(next).toEqual(summarize(items));
  });
});

describe("moveSidebarNavItem", () => {
  const items = resolveSidebarNavItems({
    section: "header",
    pluginGroups: [kanban],
    preferences: [],
  });
  const among = items.map((item) => item.key);

  it("moves an item up", () => {
    const next = moveSidebarNavItem({ items, among, key: "search", direction: "up", previous: [] });

    expect(next.map((preference) => preference.key)).toEqual([
      "search",
      "new-workspace",
      kanbanKey,
    ]);
  });

  it("moves an item down", () => {
    const next = moveSidebarNavItem({
      items,
      among,
      key: "search",
      direction: "down",
      previous: [],
    });

    expect(next.map((preference) => preference.key)).toEqual([
      "new-workspace",
      kanbanKey,
      "search",
    ]);
  });

  it("leaves the order alone at the boundaries", () => {
    const first = moveSidebarNavItem({
      items,
      among,
      key: "new-workspace",
      direction: "up",
      previous: [],
    });
    const last = moveSidebarNavItem({
      items,
      among,
      key: kanbanKey,
      direction: "down",
      previous: [],
    });

    expect(first).toEqual(summarize(items));
    expect(last).toEqual(summarize(items));
  });

  it("returns the normalized list unchanged for an unknown key", () => {
    const next = moveSidebarNavItem({
      items,
      among,
      key: "bogus",
      direction: "down",
      previous: [],
    });

    expect(next).toEqual(summarize(items));
  });

  it("swaps with the neighbour among the given keys and leaves the rest in place", () => {
    const withNotes = resolveSidebarNavItems({
      section: "header",
      pluginGroups: [kanban, notes],
      preferences: [
        { key: "new-workspace", visible: true },
        { key: kanbanKey, visible: true },
        { key: "search", visible: true },
        { key: notesKey, visible: true },
      ],
    });

    const next = moveSidebarNavItem({
      items: withNotes,
      among: [kanbanKey, notesKey],
      key: notesKey,
      direction: "up",
      previous: [],
    });

    expect(next.map((preference) => preference.key)).toEqual([
      "new-workspace",
      notesKey,
      "search",
      kanbanKey,
    ]);
  });

  it("drops duplicate carried-over keys", () => {
    const previous: SidebarNavPreference[] = [
      { key: notesKey, visible: false },
      { key: notesKey, visible: true },
    ];

    const next = moveSidebarNavItem({ items, among, key: "search", direction: "up", previous });

    expect(next.filter((preference) => preference.key === notesKey)).toEqual([
      { key: notesKey, visible: false },
    ]);
  });
});

describe("builtinSidebarNavShortcutAction", () => {
  it("maps each builtin to its keyboard shortcut", () => {
    expect(builtinSidebarNavShortcutAction("new-workspace")).toBe("paseo/workspace.new");
    expect(builtinSidebarNavShortcutAction("search")).toBe("paseo/command-center.toggle");
  });
});

describe("footer section", () => {
  const sync = group("sync", "status");
  const syncKey = pluginSidebarNavKey(sync);

  it("resolves only plugin rows: the footer has no built-in items", () => {
    const items = resolveSidebarNavItems({
      section: "footer",
      pluginGroups: [sync],
      preferences: [],
    });

    expect(summarize(items)).toEqual([{ key: syncKey, visible: true }]);
  });

  it("ignores header built-ins stored in footer preferences", () => {
    const items = resolveSidebarNavItems({
      section: "footer",
      pluginGroups: [],
      preferences: [{ key: "search", visible: false }],
    });

    expect(summarize(items)).toEqual([]);
  });

  it("ignores the footer icon buttons and the removed Usage summary stored in preferences", () => {
    const items = resolveSidebarNavItems({
      section: "footer",
      pluginGroups: [sync],
      preferences: [
        { key: "add-project", visible: false },
        { key: "hosts", visible: false },
        { key: "import", visible: false },
        { key: "help", visible: false },
        { key: "usage", visible: true },
        { key: syncKey, visible: false },
      ],
    });

    expect(summarize(items)).toEqual([{ key: syncKey, visible: false }]);
  });

  it("moves and hides footer rows while keeping an unavailable plugin's entry", () => {
    const notesPreference = { key: notesKey, visible: false };
    const previous: SidebarNavPreference[] = [notesPreference];
    const items = resolveSidebarNavItems({
      section: "footer",
      pluginGroups: [sync, kanban],
      preferences: previous,
    });

    const moved = moveSidebarNavItem({
      items,
      among: items.map((item) => item.key),
      key: kanbanKey,
      direction: "up",
      previous,
    });
    const hidden = setSidebarNavItemVisible({
      items: resolveSidebarNavItems({
        section: "footer",
        pluginGroups: [sync, kanban],
        preferences: moved,
      }),
      key: syncKey,
      visible: false,
      previous: moved,
    });

    expect(hidden).toEqual([
      notesPreference,
      { key: kanbanKey, visible: true },
      { key: syncKey, visible: false },
    ]);
  });
});
