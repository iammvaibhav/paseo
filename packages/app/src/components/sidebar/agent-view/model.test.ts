import { describe, expect, it } from "vitest";
import { AGENT_PINNED_AT_LABEL } from "@getpaseo/protocol/agent-labels";
import type {
  LifecycleBucket,
  LifecycleBucketGroup,
  LifecycleRow,
} from "@/mission-control/lifecycle";
import { agentWorkspaceKey, buildSidebarAgentViewSections } from "./model";

function makeRow(input: {
  id: string;
  serverId?: string;
  workspaceId?: string | null;
  bucket?: LifecycleBucket;
  title?: string;
  sortTime?: number;
  pinnedAt?: string;
}): LifecycleRow {
  return {
    agent: {
      id: input.id,
      serverId: input.serverId ?? "server-1",
      workspaceId: input.workspaceId !== undefined ? input.workspaceId : "workspace-1",
      title: input.title ?? null,
      name: null,
      labels: input.pinnedAt ? { [AGENT_PINNED_AT_LABEL]: input.pinnedAt } : {},
    } as LifecycleRow["agent"],
    bucket: input.bucket ?? "running",
    sortTime: input.sortTime ?? 0,
  } as LifecycleRow;
}

function makeGroup(bucket: LifecycleBucket, rows: LifecycleRow[]): LifecycleBucketGroup {
  return {
    bucket,
    rows,
  };
}

function keysOf(sections: readonly { key: string }[]): string[] {
  return sections.map((section) => section.key);
}

function searchFor(
  query: string,
  agentKeys: string[],
  transcriptPositions: Record<string, number> = {},
) {
  return {
    words: query.toLowerCase().split(/\s+/),
    agentKeys: new Set(agentKeys),
    transcriptPositions: new Map(Object.entries(transcriptPositions)),
  };
}

describe("sidebar agent view model", () => {
  describe("agentWorkspaceKey", () => {
    it("formats serverId and workspaceId as serverId:workspaceId", () => {
      expect(agentWorkspaceKey("host-a", "ws-123")).toBe("host-a:ws-123");
    });
  });

  describe("buildSidebarAgentViewSections", () => {
    const emptyMapping = new Map<string, string>();

    it("lists Running (needs you first), then one Recent list newest first, closed agents included", () => {
      const needsYouRow = makeRow({ id: "1", bucket: "needs_you", sortTime: 20 });
      const runningRow = makeRow({ id: "2", bucket: "running" });
      const readyRow = makeRow({ id: "3", bucket: "ready", sortTime: 10 });
      const doneRow = makeRow({ id: "4", bucket: "done", sortTime: 30 });
      const olderReadyRow = makeRow({ id: "6", bucket: "ready", sortTime: 5 });
      const dormantRow = makeRow({ id: "5", bucket: "dormant", sortTime: 40 });

      // Pass in mixed/reverse order including dormant
      const groups: LifecycleBucketGroup[] = [
        makeGroup("done", [doneRow]),
        makeGroup("dormant", [dormantRow]),
        makeGroup("running", [runningRow]),
        makeGroup("needs_you", [needsYouRow]),
        makeGroup("ready", [readyRow, olderReadyRow]),
      ];

      const sections = buildSidebarAgentViewSections({
        groups,
        hostFilters: [],
        projectFilters: [],
        projectViewKeyByWorkspaceKey: emptyMapping,
        pinnedAgentOrder: [],
        search: null,
      });

      expect(keysOf(sections)).toEqual(["running", "recent"]);
      expect(sections[0].rows).toEqual([needsYouRow, runningRow]);
      expect(sections[1].rows).toEqual([dormantRow, doneRow, readyRow, olderReadyRow]);
    });

    it("hoists pinned agents of any bucket into Pinned, newest pin first unless reordered", () => {
      const pinnedRunning = makeRow({
        id: "p1",
        bucket: "running",
        pinnedAt: "2026-11-01T00:00:00Z",
      });
      const pinnedDormant = makeRow({
        id: "p2",
        bucket: "dormant",
        pinnedAt: "2026-11-03T00:00:00Z",
      });
      const pinnedReady = makeRow({ id: "p3", bucket: "ready", pinnedAt: "2026-11-02T00:00:00Z" });
      const readyRow = makeRow({ id: "r1", bucket: "ready" });
      const groups = [
        makeGroup("running", [pinnedRunning]),
        makeGroup("ready", [pinnedReady, readyRow]),
        makeGroup("dormant", [pinnedDormant]),
      ];
      const build = (pinnedAgentOrder: string[]) =>
        buildSidebarAgentViewSections({
          groups,
          hostFilters: [],
          projectFilters: [],
          projectViewKeyByWorkspaceKey: emptyMapping,
          pinnedAgentOrder,
          search: null,
        });

      const byPinTime = build([]);
      expect(keysOf(byPinTime)).toEqual(["pinned", "recent"]);
      expect(byPinTime[0].rows).toEqual([pinnedDormant, pinnedReady, pinnedRunning]);
      expect(byPinTime[1].rows).toEqual([readyRow]);

      // A dragged order wins; a pin missing from it keeps its newest-first slot.
      const dragged = build(["server-1:p1", "server-1:p3"]);
      expect(dragged[0].rows).toEqual([pinnedDormant, pinnedRunning, pinnedReady]);
    });

    it("a search lists matching closed (dormant) and Done agents, even with Done hidden", () => {
      const doneRow = makeRow({ id: "d1", bucket: "done", sortTime: 2 });
      const closedRow = makeRow({ id: "c1", serverId: "macbook", bucket: "dormant", sortTime: 1 });
      const otherClosedRow = makeRow({ id: "c2", bucket: "dormant" });
      const groups = [
        makeGroup("done", [doneRow]),
        makeGroup("dormant", [closedRow, otherClosedRow]),
      ];

      const sections = buildSidebarAgentViewSections({
        groups,
        hostFilters: [],
        projectFilters: [],
        projectViewKeyByWorkspaceKey: emptyMapping,
        pinnedAgentOrder: [],
        search: searchFor("fix", ["server-1:d1", "macbook:c1"]),
      });
      expect(keysOf(sections)).toEqual(["results"]);
      expect(sections[0].rows).toEqual([doneRow, closedRow]);
    });

    it("filters rows by hostFilters allowlist", () => {
      const host1Row = makeRow({ id: "h1", serverId: "srv-1" });
      const host2Row = makeRow({ id: "h2", serverId: "srv-2" });
      const groups = [makeGroup("running", [host1Row, host2Row])];

      // Filter to srv-1 only
      const filtered = buildSidebarAgentViewSections({
        groups,
        hostFilters: ["srv-1"],
        projectFilters: [],
        projectViewKeyByWorkspaceKey: emptyMapping,
        pinnedAgentOrder: [],
        search: null,
      });
      expect(filtered).toHaveLength(1);
      expect(filtered[0].rows).toEqual([host1Row]);

      // Empty hostFilters allows all hosts
      const all = buildSidebarAgentViewSections({
        groups,
        hostFilters: [],
        projectFilters: [],
        projectViewKeyByWorkspaceKey: emptyMapping,
        pinnedAgentOrder: [],
        search: null,
      });
      expect(all[0].rows).toEqual([host1Row, host2Row]);
    });

    it("filters rows by projectFilters and drops unmapped rows when filter is active", () => {
      const projectMapping = new Map<string, string>([
        [agentWorkspaceKey("srv-1", "ws-alpha"), "project-alpha"],
        [agentWorkspaceKey("srv-1", "ws-beta"), "project-beta"],
      ]);

      const matchingRow = makeRow({ id: "match", serverId: "srv-1", workspaceId: "ws-alpha" });
      const otherProjectRow = makeRow({ id: "other", serverId: "srv-1", workspaceId: "ws-beta" });
      const unknownWorkspaceRow = makeRow({
        id: "unmapped",
        serverId: "srv-1",
        workspaceId: "ws-unknown",
      });
      const noWorkspaceRow = makeRow({ id: "none", serverId: "srv-1", workspaceId: null });

      const groups = [
        makeGroup("running", [matchingRow, otherProjectRow, unknownWorkspaceRow, noWorkspaceRow]),
      ];

      // With projectFilter active, only matching mapped project is kept;
      // other projects, unknown workspaces, and null workspaceId rows are dropped.
      const filtered = buildSidebarAgentViewSections({
        groups,
        hostFilters: [],
        projectFilters: ["project-alpha"],
        projectViewKeyByWorkspaceKey: projectMapping,
        pinnedAgentOrder: [],
        search: null,
      });

      expect(filtered).toHaveLength(1);
      expect(filtered[0].rows).toEqual([matchingRow]);

      // Without projectFilter active, all rows are kept (even unmapped/null)
      const unfiltered = buildSidebarAgentViewSections({
        groups,
        hostFilters: [],
        projectFilters: [],
        projectViewKeyByWorkspaceKey: projectMapping,
        pinnedAgentOrder: [],
        search: null,
      });
      expect(unfiltered[0].rows).toEqual([
        matchingRow,
        otherProjectRow,
        unknownWorkspaceRow,
        noWorkspaceRow,
      ]);
    });

    it("preserves incoming row order within each bucket", () => {
      const row1 = makeRow({ id: "agent-z" });
      const row2 = makeRow({ id: "agent-a" });
      const row3 = makeRow({ id: "agent-m" });
      const groups = [makeGroup("running", [row1, row2, row3])];

      const sections = buildSidebarAgentViewSections({
        groups,
        hostFilters: [],
        projectFilters: [],
        projectViewKeyByWorkspaceKey: emptyMapping,
        pinnedAgentOrder: [],
        search: null,
      });

      expect(sections[0].rows).toEqual([row1, row2, row3]);
    });

    it("omits empty sections from the output", () => {
      const runningRow = makeRow({ id: "r1", serverId: "srv-1" });
      // Needs you has rows, but all belong to srv-2
      const needsYouRow = makeRow({ id: "ny1", serverId: "srv-2", bucket: "needs_you" });

      const groups = [
        makeGroup("needs_you", [needsYouRow]),
        makeGroup("running", [runningRow]),
        makeGroup("ready", []), // completely empty group
      ];

      const sections = buildSidebarAgentViewSections({
        groups,
        hostFilters: ["srv-1"],
        projectFilters: [],
        projectViewKeyByWorkspaceKey: emptyMapping,
        pinnedAgentOrder: [],
        search: null,
      });

      // Recent is omitted: its only row is on a filtered-out host, and the ready group is empty
      expect(keysOf(sections)).toEqual(["running"]);
      expect(sections[0].rows).toEqual([runningRow]);
    });

    it("a search keeps only matched agents from every bucket in one Results section", () => {
      const matchedRunning = makeRow({ id: "a", serverId: "srv-1", sortTime: 1 });
      const sameIdOtherHost = makeRow({ id: "a", serverId: "srv-2" });
      const unmatched = makeRow({ id: "b", serverId: "srv-1" });
      const matchedDone = makeRow({ id: "c", serverId: "srv-1", bucket: "done", sortTime: 2 });

      const sections = buildSidebarAgentViewSections({
        groups: [
          makeGroup("running", [matchedRunning, sameIdOtherHost, unmatched]),
          makeGroup("done", [matchedDone]),
        ],
        hostFilters: [],
        projectFilters: [],
        projectViewKeyByWorkspaceKey: emptyMapping,
        pinnedAgentOrder: [],
        search: searchFor("fix", ["srv-1:a", "srv-1:c"]),
      });

      expect(keysOf(sections)).toEqual(["results"]);
      expect(sections[0].rows).toEqual([matchedDone, matchedRunning]);
    });

    it("ranks the exact title first, then title words, then metadata, then transcript order", () => {
      const day = 86_400_000;
      const exact = makeRow({
        id: "exact",
        serverId: "macbook",
        bucket: "ready",
        title: "MacBook traffic flow: Zscaler vs Tailscale vs NetBird",
        sortTime: 3 * day,
      });
      const titleWords = makeRow({
        id: "words",
        bucket: "done",
        title: "Traffic workflow cleanup",
        sortTime: 1 * day,
      });
      const metadata = makeRow({
        id: "meta",
        bucket: "needs_you",
        title: "Wake host scripts",
        sortTime: 9 * day,
      });
      const bestTranscript = makeRow({
        id: "best",
        serverId: "blrofc3",
        bucket: "ready",
        title: "Room temperature voting design",
        sortTime: 2 * day,
      });
      const newerTranscript = makeRow({
        id: "newer",
        serverId: "blrofc3",
        bucket: "ready",
        title: "Research access intelligence opportunities",
        sortTime: 8 * day,
      });

      const sections = buildSidebarAgentViewSections({
        groups: [
          makeGroup("needs_you", [metadata]),
          makeGroup("ready", [newerTranscript, exact, bestTranscript]),
          makeGroup("done", [titleWords]),
        ],
        hostFilters: [],
        projectFilters: [],
        projectViewKeyByWorkspaceKey: emptyMapping,
        pinnedAgentOrder: [],
        search: searchFor(
          "traffic flow",
          ["macbook:exact", "server-1:words", "server-1:meta", "blrofc3:best", "blrofc3:newer"],
          { "blrofc3:best": 0, "blrofc3:newer": 1 },
        ),
      });

      expect(sections[0].rows).toEqual([
        exact,
        titleWords,
        metadata,
        bestTranscript,
        newerTranscript,
      ]);
    });
  });
});
