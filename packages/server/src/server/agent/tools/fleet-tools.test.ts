import { workspaceReadsFromListAll } from "../../test-utils/workspace-reads.js";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, test, vi } from "vitest";
import { createTestLogger } from "../../../test-utils/test-logger.js";
import {
  asAgentStorage,
  createAgentMessageDeliveryStub,
  createProviderSnapshotManagerStub,
} from "../../test-utils/session-stubs.js";
import { createTestAgentClients } from "../../test-utils/fake-agent-client.js";
import type { DaemonClient } from "@getpaseo/client/internal/daemon-client";
import { AgentManager } from "../agent-manager.js";
import type { AgentStorage } from "../agent-storage.js";
import { TestAgentStorage } from "../../test-utils/agent-storage.js";
import { ForegroundPromptStart } from "../agent-run-state.js";
import type { RoutingService } from "../../routing/routing-service.js";
import type { ProviderSnapshotManager } from "../provider-snapshot-manager.js";
import type { PeerManager } from "../../peers/peer-manager.js";
import type { MissionControlService } from "../../mission-control/service.js";
import {
  buildMcpSpawnPlan,
  createPaseoToolCatalog,
  dispatchLocalPromptMode,
} from "./paseo-tools.js";

/** UUID-shaped agent id for fleet_send_prompt tests (agentId is the UUID family). */
const SEND_AGENT_UUID = "5f3c0f4e-9b2a-4d6c-8e7a-1b2c3d4e5f6a";

/** Canned fetch_agent_timeline response payload. */
function peerTimelinePayload(): Record<string, unknown> {
  return {
    requestId: "req-1",
    agentId: "peer-agent-1",
    agent: { id: "peer-agent-1", currentModeId: "auto" },
    direction: "tail",
    projection: "projected",
    epoch: "e1",
    reset: false,
    staleCursor: false,
    gap: false,
    window: { minSeq: 0, maxSeq: 2, nextSeq: 3 },
    startCursor: null,
    endCursor: null,
    hasOlder: false,
    hasNewer: false,
    mergeWindow: false,
    entries: [
      {
        provider: "omp",
        item: { type: "assistant_message", text: "Did the thing" },
        timestamp: "2026-08-08T00:00:00.000Z",
        seqStart: 0,
        seqEnd: 0,
        sourceSeqRanges: [],
        collapsed: [],
      },
      {
        provider: "omp",
        item: {
          type: "tool_call",
          callId: "c1",
          name: "bash",
          status: "completed",
          error: null,
          detail: { type: "shell", command: "echo hi" },
        },
        timestamp: "2026-08-08T00:00:01.000Z",
        seqStart: 1,
        seqEnd: 1,
        sourceSeqRanges: [],
        collapsed: [],
      },
    ],
    error: null,
  };
}

/** A real file to attach: uploaded_file paths must exist on the sending host. */
function writeTempAttachment(fileName: string, content: string): string {
  const filePath = path.join(mkdtempSync(path.join(tmpdir(), "paseo-attachments-")), fileName);
  writeFileSync(filePath, content);
  return filePath;
}

/** A fetch_agents page with nothing after it. */
const LAST_PAGE = { nextCursor: null, prevCursor: null, hasMore: false };

/** Fake peer harness: a stub PeerManager over a stub DaemonClient. */
function createFakePeerHarness(
  overrides: {
    client?: Partial<DaemonClient>;
    statuses?: Array<{ name: string; state: "online" | "unreachable"; lastSeenAt: string | null }>;
  } = {},
) {
  const statuses = overrides.statuses ?? [
    { name: "macbook", state: "online" as const, lastSeenAt: null },
  ];
  // Each send starts a new turn on the peer, reported by its fleet_agent_status.
  let peerTurn = 0;
  const client = {
    fetchAgentTimeline: vi.fn(async () => peerTimelinePayload()),
    sendAgentMessage: vi.fn(async () => {
      peerTurn += 1;
      return {};
    }),
    missionControlToolsExecute: vi.fn(async (input: { name: string }) => ({
      ok: true,
      name: input.name,
      structuredContent: {
        running: peerTurn > 0 ? { activeTurnId: `peer-turn-${peerTurn}` } : null,
      },
    })),
    // Busy by default: sends to a running agent return without waiting for a run start.
    fetchAgent: vi.fn(async () => ({ agent: { status: "running" } })),
    ...overrides.client,
  } as unknown as DaemonClient;
  const peerManager = {
    getPeerStatus: (name: string) => statuses.find((s) => s.name === name) ?? null,
    getPeerStatuses: () =>
      statuses.map((s) => Object.assign({}, s, { name: s.name, url: `ws://${s.name}` })),
    getPeerClient: (name: string) => (name === "macbook" ? client : null),
  } as unknown as PeerManager;
  return { client, peerManager };
}

function createCatalog(
  peerManager: PeerManager,
  agentManager?: AgentManager,
  hostIdentity: { serverId?: string; hostAlias?: string | null } = {},
) {
  return createPaseoToolCatalog({
    agentManager: agentManager ?? ({} as unknown as AgentManager),
    agentStorage: asAgentStorage({
      get: async () => null,
      records: async () => [],
    }) as unknown as AgentStorage,
    providerSnapshotManager: createProviderSnapshotManagerStub()
      .manager as unknown as ProviderSnapshotManager,
    peerManager,
    serverId: hostIdentity.serverId,
    hostAlias: hostIdentity.hostAlias,
    logger: createTestLogger(),
  });
}

/** A session that takes the command, as the manager runs it: accepted first, then executed. */
function acceptOutOfBand() {
  return vi.fn(
    async (
      _agentId: string,
      _prompt: unknown,
      _options?: unknown,
      onAccepted?: () => Promise<void>,
    ) => {
      await onAccepted?.();
      return true;
    },
  );
}

describe("fleet_get_agent_activity tool", () => {
  test("proxies to the peer host via fetchAgentTimeline and curates the summary", async () => {
    const { client, peerManager } = createFakePeerHarness();
    const catalog = createCatalog(peerManager);

    const result = await catalog.executeTool("fleet_get_agent_activity", {
      host: "macbook",
      agentId: "peer-agent-1",
      limit: 10,
    });
    expect(client.fetchAgentTimeline).toHaveBeenCalledWith("peer-agent-1", {
      direction: "tail",
      limit: 10,
    });
    expect(result.structuredContent).toMatchObject({
      agentId: "peer-agent-1",
      updateCount: 2,
      currentModeId: "auto",
    });
    expect(String(result.structuredContent.content)).toContain("Did the thing");
  });

  test("falls back to the local get_agent_activity path when host is local", async () => {
    const { client, peerManager } = createFakePeerHarness();
    const catalog = createCatalog(peerManager, {
      getAgent: () => null,
      listAgents: () => [],
    } as unknown as AgentManager);

    // The local branch resolves through the catalog's own get_agent_activity,
    // which needs a loaded agent; the stub has none, so it fails with the
    // local "Agent not found" error — proving the peer proxy was not used.
    await expect(
      catalog.executeTool("fleet_get_agent_activity", {
        host: "local",
        agentId: "agent-1",
      }),
    ).rejects.toThrow(/not found/i);
    expect(client.fetchAgentTimeline).not.toHaveBeenCalled();
  });

  test("the daemon's own hostAlias resolves to the local branch, never the peer proxy", async () => {
    const { client, peerManager } = createFakePeerHarness();
    const catalog = createCatalog(
      peerManager,
      { getAgent: () => null, listAgents: () => [] } as unknown as AgentManager,
      { serverId: "srv__alpha", hostAlias: "alpha" },
    );

    // Own alias (the world snapshot teaches the Commander these) must route
    // to the local branch exactly like "local" — same shared resolver the
    // spawn and meta executors use.
    await expect(
      catalog.executeTool("fleet_get_agent_activity", {
        host: "alpha",
        agentId: "agent-1",
      }),
    ).rejects.toThrow(/not found/i);
    expect(client.fetchAgentTimeline).not.toHaveBeenCalled();
  });

  test("throws a peer-unreachable error when the host is not online", async () => {
    const { peerManager } = createFakePeerHarness({
      statuses: [{ name: "macbook", state: "unreachable", lastSeenAt: "2026-08-08T00:00:00.000Z" }],
    });
    const catalog = createCatalog(peerManager);
    await expect(
      catalog.executeTool("fleet_get_agent_activity", {
        host: "macbook",
        agentId: "peer-agent-1",
      }),
    ).rejects.toThrow(/unreachable/i);
  });

  test("throws when the host is not a configured peer", async () => {
    const { peerManager } = createFakePeerHarness();
    const catalog = createCatalog(peerManager);
    await expect(
      catalog.executeTool("fleet_get_agent_activity", {
        host: "unknown-host",
        agentId: "peer-agent-1",
      }),
    ).rejects.toThrow(/not a configured peer/i);
  });
});

describe("fleet_list_agents roster enrichment", () => {
  function selfEvent(agentId: string, ts: string, headline: string) {
    return {
      id: `mce_${ts}`,
      ts,
      agentId,
      agentTitle: "Agent",
      kind: "milestone" as const,
      source: "self" as const,
      severity: "info" as const,
      headline,
    };
  }

  test("peer rows carry report_status headlines (cap 5, oldest to newest, self events only)", async () => {
    const { client, peerManager } = createFakePeerHarness();
    client.fetchAgents = vi.fn(async () => ({
      entries: [
        {
          agent: {
            id: "peer-agent-1",
            provider: "omp",
            cwd: "/tmp",
            createdAt: new Date().toISOString(),
            updatedAt: new Date().toISOString(),
            status: "idle",
            title: "Peer agent",
          },
        },
      ],
      pageInfo: LAST_PAGE,
    }));
    client.missionControlEventsFetch = vi.fn(async () => ({
      requestId: "req-events",
      events: [
        selfEvent("peer-agent-1", "2026-08-08T00:00:01.000Z", "Oldest headline"),
        selfEvent("peer-agent-1", "2026-08-08T00:00:02.000Z", "Newest headline"),
        {
          id: "mce_sys",
          ts: "2026-08-08T00:00:03.000Z",
          agentId: "peer-agent-1",
          agentTitle: "Agent",
          kind: "started",
          source: "system",
          severity: "info",
          headline: "Started running",
        },
      ],
    }));
    const catalog = createCatalog(peerManager, {
      listAgents: () => [],
      getRegisteredProviderIds: () => [],
      getAgentBackgroundWorkSummary: () => undefined,
      getAgentLocalWaitingOn: () => 0,
      getAgentWaitingOn: () => 0,
      resolveCapabilitiesFor: () => null,
      effectiveOptionsFor: (_provider: string, own?: Record<string, unknown>) => own ?? {},
      getTimeline: () => [],
    } as unknown as AgentManager);

    const result = await catalog.executeTool("fleet_list_agents", { limit: 50 });
    const agents = (result.structuredContent as { agents: Array<Record<string, unknown>> }).agents;
    expect(agents).toHaveLength(1);
    expect(agents[0]).toMatchObject({
      id: "peer-agent-1",
      host: "macbook",
    });
    expect(agents[0].reportStatus).toEqual(["Oldest headline", "Newest headline"]);
    expect(agents[0].lastUserMessage).toBeUndefined();
  });

  test("an agent caller sees every agent on its host, not only its own workspace's", async () => {
    const { peerManager } = createFakePeerHarness({ statuses: [] });
    const now = new Date().toISOString();
    const stored = ["/work/mine", "/work/other"].map((cwd, index) => ({
      id: `stored-${index}`,
      provider: "omp",
      workspaceId: `ws-${index}`,
      config: {},
      cwd,
      createdAt: now,
      updatedAt: now,
      title: `Agent ${index}`,
      labels: {},
      lastStatus: "idle",
    }));
    const catalog = createPaseoToolCatalog({
      agentManager: {
        listAgents: () => [],
        getAgent: (id: string) => (id === "caller" ? { id, cwd: "/work/mine" } : undefined),
        getRegisteredProviderIds: () => ["omp"],
        getAgentBackgroundWorkSummary: () => undefined,
        getAgentLocalWaitingOn: () => 0,
        getAgentWaitingOn: () => 0,
        resolveCapabilitiesFor: () => null,
        effectiveOptionsFor: (_provider: string, own?: Record<string, unknown>) => own ?? {},
        getTimeline: () => [],
        getPluginTools: () => [],
      } as unknown as AgentManager,
      agentStorage: asAgentStorage({
        get: async () => null,
        records: async () => stored,
      }) as unknown as AgentStorage,
      providerSnapshotManager: createProviderSnapshotManagerStub()
        .manager as unknown as ProviderSnapshotManager,
      peerManager,
      callerAgentId: "caller",
      logger: createTestLogger(),
    });

    const result = await catalog.executeTool("fleet_list_agents", { limit: 50 });
    const agents = (result.structuredContent as { agents: Array<{ id: string }> }).agents;
    expect(agents.map((agent) => agent.id).sort()).toEqual(["stored-0", "stored-1"]);
  });

  test("a down host is skipped with a warning; agents on reachable hosts still list", async () => {
    const { client, peerManager } = createFakePeerHarness({
      statuses: [
        { name: "macbook", state: "online", lastSeenAt: null },
        { name: "grok-bot", state: "unreachable", lastSeenAt: "2026-10-13T01:00:00.000Z" },
      ],
    });
    const now = new Date().toISOString();
    client.fetchAgents = vi.fn(async () => ({
      entries: [
        {
          agent: {
            id: "peer-agent-1",
            provider: "omp",
            cwd: "/tmp",
            createdAt: now,
            updatedAt: now,
            status: "idle",
            title: "Peer agent",
          },
        },
      ],
      pageInfo: LAST_PAGE,
    }));
    client.missionControlEventsFetch = vi.fn(async () => ({ requestId: "req", events: [] }));
    const catalog = createCatalog(peerManager, {
      listAgents: () => [],
      getRegisteredProviderIds: () => [],
      getAgentBackgroundWorkSummary: () => undefined,
      getAgentLocalWaitingOn: () => 0,
      getAgentWaitingOn: () => 0,
      resolveCapabilitiesFor: () => null,
      effectiveOptionsFor: (_provider: string, own?: Record<string, unknown>) => own ?? {},
      getTimeline: () => [],
    } as unknown as AgentManager);

    const result = await catalog.executeTool("fleet_list_agents", { limit: 50 });
    const payload = result.structuredContent as {
      agents: Array<Record<string, unknown>>;
      warnings?: string[];
    };
    expect(payload.agents.map((agent) => [agent.id, agent.host])).toEqual([
      ["peer-agent-1", "macbook"],
    ]);
    expect(payload.warnings).toEqual([
      expect.stringMatching(/^Host "grok-bot" unreachable since /),
    ]);
  });

  test("headlines are capped at 5, oldest to newest", async () => {
    const { client, peerManager } = createFakePeerHarness();
    client.fetchAgents = vi.fn(async () => ({
      entries: [
        {
          agent: {
            id: "peer-agent-1",
            provider: "omp",
            cwd: "/tmp",
            createdAt: new Date().toISOString(),
            updatedAt: new Date().toISOString(),
            status: "idle",
            title: "Peer agent",
          },
        },
      ],
      pageInfo: LAST_PAGE,
    }));
    const peerEvents = Array.from({ length: 7 }, (_, index) =>
      selfEvent("peer-agent-1", `2026-08-08T00:00:0${index}.000Z`, `Headline ${index + 1}`),
    );
    client.missionControlEventsFetch = vi.fn(async () => ({
      requestId: "req-events",
      events: peerEvents,
    }));
    const catalog = createCatalog(peerManager, {
      listAgents: () => [],
      getRegisteredProviderIds: () => [],
      getAgentBackgroundWorkSummary: () => undefined,
      getAgentLocalWaitingOn: () => 0,
      getAgentWaitingOn: () => 0,
      resolveCapabilitiesFor: () => null,
      effectiveOptionsFor: (_provider: string, own?: Record<string, unknown>) => own ?? {},
      getTimeline: () => [],
    } as unknown as AgentManager);

    const result = await catalog.executeTool("fleet_list_agents", { limit: 50 });
    const agents = (result.structuredContent as { agents: Array<Record<string, unknown>> }).agents;
    expect(agents[0].reportStatus).toEqual([
      "Headline 3",
      "Headline 4",
      "Headline 5",
      "Headline 6",
      "Headline 7",
    ]);
  });

  test("local roster rows carry the host alias instead of the literal local", async () => {
    const { peerManager } = createFakePeerHarness();
    const catalog = createPaseoToolCatalog({
      agentManager: {
        listAgents: () => [],
        getRegisteredProviderIds: () => ["omp"],
        getAgentBackgroundWorkSummary: () => undefined,
        getAgentLocalWaitingOn: () => 0,
        getAgentWaitingOn: () => 0,
        resolveCapabilitiesFor: () => null,
        effectiveOptionsFor: (_provider: string, own?: Record<string, unknown>) => own ?? {},
        getTimeline: () => [],
      } as unknown as AgentManager,
      agentStorage: asAgentStorage({
        get: async () => null,
        records: async () => [
          {
            id: "local-1",
            workspaceId: "ws-local",
            config: {},
            provider: "omp",
            cwd: "/tmp",
            labels: {},
            createdAt: new Date().toISOString(),
            updatedAt: new Date().toISOString(),
            lastStatus: "closed",
            title: "Local agent",
          },
        ],
      }) as unknown as AgentStorage,
      providerSnapshotManager: createProviderSnapshotManagerStub()
        .manager as unknown as ProviderSnapshotManager,
      peerManager,
      hostAlias: "work server",
      logger: createTestLogger(),
    });

    const result = await catalog.executeTool("fleet_list_agents", { limit: 50 });
    const agents = (result.structuredContent as { agents: Array<Record<string, unknown>> }).agents;
    expect(agents).toHaveLength(1);
    expect(agents[0]).toMatchObject({ id: "local-1", host: "work server" });
  });
});

describe("fleet_send_prompt mode", () => {
  test("an omitted mode steers for every caller, and queue or unknown modes are rejected", async () => {
    const { client, peerManager } = createFakePeerHarness();
    const catalog = createPaseoToolCatalog({
      agentMessages: () => createAgentMessageDeliveryStub(),
      agentManager: {} as unknown as AgentManager,
      agentStorage: asAgentStorage({
        get: async () => null,
        records: async () => [],
      }) as unknown as AgentStorage,
      providerSnapshotManager: createProviderSnapshotManagerStub()
        .manager as unknown as ProviderSnapshotManager,
      peerManager,
      // A Commander host whose stored config still carries the retired
      // commanderToWorkerMode setting: it no longer picks the default.
      missionControlService: {
        getCentralConfig: () => ({ commanderToWorkerMode: "interrupt" }),
      } as unknown as MissionControlService,
      logger: createTestLogger(),
    });

    await expect(
      catalog.executeTool("fleet_send_prompt", {
        host: "macbook",
        agentId: SEND_AGENT_UUID,
        prompt: "follow up",
      }),
    ).resolves.toMatchObject({ structuredContent: { success: true, deliveryMode: "steer" } });
    expect(client.sendAgentMessage).toHaveBeenLastCalledWith(SEND_AGENT_UUID, "follow up", {
      dispatchMode: "steer",
    });
    // An explicit interrupt still goes through.
    await catalog.executeTool("fleet_send_prompt", {
      host: "macbook",
      agentId: SEND_AGENT_UUID,
      prompt: "stop and do this instead",
      mode: "interrupt",
    });
    expect(client.sendAgentMessage).toHaveBeenLastCalledWith(
      SEND_AGENT_UUID,
      "stop and do this instead",
      { dispatchMode: "interrupt" },
    );
    for (const mode of ["queue", "replace"]) {
      await expect(
        catalog.executeTool("fleet_send_prompt", {
          host: "macbook",
          agentId: SEND_AGENT_UUID,
          prompt: "hello",
          mode,
        }),
      ).rejects.toThrow();
    }
    expect(client.sendAgentMessage).toHaveBeenCalledTimes(2);
  });

  test("proxies the dispatch mode to the peer via sendAgentMessage", async () => {
    const { client, peerManager } = createFakePeerHarness();
    const catalog = createCatalog(peerManager);
    const result = await catalog.executeTool("fleet_send_prompt", {
      host: "macbook",
      agentId: SEND_AGENT_UUID,
      prompt: "steer the turn",
      mode: "steer",
    });
    expect(client.sendAgentMessage).toHaveBeenCalledWith(SEND_AGENT_UUID, "steer the turn", {
      dispatchMode: "steer",
    });
    expect(result.structuredContent).toEqual({
      success: true,
      deliveryMode: "steer",
      runStarted: false,
      turnId: "peer-turn-1",
    });
  });

  test("a named sender rides the peer send only when the peer can label it", async () => {
    let features: Record<string, boolean> = { promptSenders: true };
    const { client, peerManager } = createFakePeerHarness({
      client: { getLastServerInfoMessage: () => ({ features }) } as Partial<DaemonClient>,
    });
    const catalog = createCatalog(peerManager);
    const send = () =>
      catalog.executeTool(
        "fleet_send_prompt",
        { host: "macbook", agentId: SEND_AGENT_UUID, prompt: "review this" },
        { promptSender: { kind: "client", name: "n8n-reviews" } },
      );
    await send();
    expect(client.sendAgentMessage).toHaveBeenLastCalledWith(SEND_AGENT_UUID, "review this", {
      dispatchMode: "steer",
      sender: { kind: "client", name: "n8n-reviews" },
    });
    features = {};
    await send();
    expect(client.sendAgentMessage).toHaveBeenLastCalledWith(SEND_AGENT_UUID, "review this", {
      dispatchMode: "steer",
    });
  });

  test.each([
    ["interrupt", "closed"],
    ["interrupt", "archived"],
    ["steer", "closed"],
    ["steer", "archived"],
  ] as const)(
    "%s resumes a %s local agent instead of failing with Unknown agent",
    async (mode, state) => {
      const root = mkdtempSync(path.join(tmpdir(), "fleet-send-queue-stored-"));
      const logger = createTestLogger();
      const storage = new TestAgentStorage(path.join(root, "agents"), logger);
      const agentManager = new AgentManager({
        clients: createTestAgentClients(),
        registry: storage,
        logger,
      });
      const catalog = createPaseoToolCatalog({
        agentMessages: () => createAgentMessageDeliveryStub(),
        agentManager,
        agentStorage: storage,
        providerSnapshotManager: createProviderSnapshotManagerStub()
          .manager as unknown as ProviderSnapshotManager,
        hostAlias: "Personal",
        logger,
      });
      try {
        await agentManager.createAgent({ provider: "codex", cwd: root }, SEND_AGENT_UUID, {
          workspaceId: "workspace-a",
        });
        if (state === "archived") {
          await agentManager.archiveAgent(SEND_AGENT_UUID);
        }
        await agentManager.closeAgent(SEND_AGENT_UUID);
        expect(agentManager.getAgent(SEND_AGENT_UUID)).toBeNull();

        const result = await catalog.executeTool("fleet_send_prompt", {
          host: "Personal",
          agentId: SEND_AGENT_UUID,
          prompt: "pick this back up",
          mode,
        });

        expect(result.structuredContent).toMatchObject({
          success: true,
          deliveryMode: mode,
          runStarted: true,
        });
        expect(agentManager.getAgent(SEND_AGENT_UUID)).not.toBeNull();
        expect((await storage.get(SEND_AGENT_UUID))?.archivedAt ?? null).toBeNull();
      } finally {
        await Promise.all(
          agentManager.listAgents().map((agent) => agentManager.closeAgent(agent.id)),
        );
        await agentManager.flush().catch(() => undefined);
        await storage.flush().catch(() => undefined);
        rmSync(root, { recursive: true, force: true });
      }
    },
  );

  test("steers a busy omp agent locally through the out-of-band path without cancelling", async () => {
    const tryRunOutOfBand = acceptOutOfBand();
    const streamAgent = vi.fn();
    const appendTimelineItem = vi.fn(async () => undefined);
    const agentManager = {
      getAgent: vi.fn(() => ({ provider: "omp" })),
      hasInFlightRun: vi.fn(() => true),
      tryRunOutOfBand,
      streamAgent,
      // The native steer records the prompt as a timeline row (classify-at-
      // source); the mock must accept the append.
      appendTimelineItem,
    } as unknown as AgentManager;
    const catalog = createPaseoToolCatalog({
      agentMessages: () => createAgentMessageDeliveryStub(),
      agentManager,
      agentStorage: asAgentStorage({
        get: async () => null,
        records: async () => [],
      }) as unknown as AgentStorage,
      providerSnapshotManager: createProviderSnapshotManagerStub()
        .manager as unknown as ProviderSnapshotManager,
      logger: createTestLogger(),
    });

    const result = await catalog.executeTool("fleet_send_prompt", {
      host: "local",
      agentId: SEND_AGENT_UUID,
      prompt: "focus on tests",
      mode: "steer",
    });
    expect(tryRunOutOfBand).toHaveBeenCalledWith(
      SEND_AGENT_UUID,
      "/steer focus on tests",
      undefined,
      expect.any(Function),
    );
    expect(streamAgent).not.toHaveBeenCalled();
    expect(appendTimelineItem).toHaveBeenCalledWith(
      SEND_AGENT_UUID,
      expect.objectContaining({ type: "user_message", text: "focus on tests" }),
    );
    expect(result.structuredContent).toEqual({
      success: true,
      deliveryMode: "steer",
      runStarted: false,
      turnId: null,
    });
  });

  test("an instruction steer records a visible user row so the agent's chat is never missing a direction", async () => {
    const tryRunOutOfBand = acceptOutOfBand();
    const appendTimelineItem = vi.fn(async () => undefined);
    const agentManager = {
      getAgent: vi.fn(() => ({ provider: "omp" })),
      hasInFlightRun: vi.fn(() => true),
      tryRunOutOfBand,
      appendTimelineItem,
      expectPromptClassification: vi.fn(),
    } as unknown as AgentManager;

    const catalog = createPaseoToolCatalog({
      agentMessages: () => createAgentMessageDeliveryStub(),
      agentManager,
      agentStorage: asAgentStorage({
        get: async () => null,
        records: async () => [],
      }) as unknown as AgentStorage,
      providerSnapshotManager: createProviderSnapshotManagerStub()
        .manager as unknown as ProviderSnapshotManager,
      logger: createTestLogger(),
    });

    const result = await catalog.executeTool("fleet_send_prompt", {
      host: "local",
      agentId: SEND_AGENT_UUID,
      prompt: "add a note about the fix",
      mode: "steer",
    });
    // The instruction is recorded as a classified, submitted user row; the
    // runtime's later echo reconciles into it by text (absent = instruction).
    expect(appendTimelineItem).toHaveBeenCalledWith(SEND_AGENT_UUID, {
      type: "user_message",
      text: "add a note about the fix",
      classification: "instruction",
      clientMessageId: expect.any(String),
    });
    expect(result.structuredContent).toEqual({
      success: true,
      deliveryMode: "steer",
      runStarted: false,
      turnId: null,
    });
  });

  test("a machinery steer records a machinery-classified row (status asks render as a placeholder)", async () => {
    const tryRunOutOfBand = acceptOutOfBand();
    const appendTimelineItem = vi.fn(async () => undefined);
    const agentManager = {
      getAgent: vi.fn(() => ({ provider: "omp" })),
      hasInFlightRun: vi.fn(() => true),
      tryRunOutOfBand,
      appendTimelineItem,
    } as unknown as AgentManager;

    // Machinery prompts (status asks) reach dispatchLocalPromptMode
    // from the mission-control approval path with an explicit classification.
    const result = await dispatchLocalPromptMode({
      agentManager,
      agentMessages: createAgentMessageDeliveryStub(),
      agentStorage: asAgentStorage({
        get: async () => null,
        records: async () => [],
      }) as unknown as AgentStorage,
      agentId: "agent-1",
      prompt: "You've been quiet for a while. Post a one-line report_status.",
      mode: "steer",
      classification: "machinery",
      logger: createTestLogger(),
    });
    expect(result).toBe("steer");
    expect(appendTimelineItem).toHaveBeenCalledWith("agent-1", {
      type: "user_message",
      text: "You've been quiet for a while. Post a one-line report_status.",
      classification: "machinery",
      clientMessageId: expect.any(String),
    });
  });

  test("an interrupt machinery dispatch registers an expectation instead of appending a row", async () => {
    const expectPromptClassification = vi.fn();
    const streamAgent = vi.fn(async function* () {});
    const appendTimelineItem = vi.fn(async () => undefined);
    const agentManager = {
      getAgent: vi.fn(() => ({ provider: "omp" })),
      ensureAgentInitialized: vi.fn(async () => ({ provider: "omp" })),
      ensureInteractiveSession: vi.fn(async () => ({ provider: "omp" })),
      hasInFlightRun: vi.fn(() => false),
      tryRunOutOfBand: vi.fn(() => false),
      streamAgent,
      appendTimelineItem,
      expectPromptClassification,
      reloadStalePluginSession: vi.fn(async () => undefined),
    } as unknown as AgentManager;

    // The interrupt path echoes the submitted prompt as a natural user row;
    // the machinery classification rides an expectation that stamps that echo.
    await dispatchLocalPromptMode({
      agentManager,
      agentMessages: createAgentMessageDeliveryStub(),
      agentStorage: asAgentStorage({
        get: async () => null,
        records: async () => [],
      }) as unknown as AgentStorage,
      agentId: "agent-1",
      prompt: "status please",
      mode: "interrupt",
      classification: "machinery",
      logger: createTestLogger(),
    });
    expect(expectPromptClassification).toHaveBeenCalledWith(
      "agent-1",
      "status please",
      "machinery",
    );
    expect(appendTimelineItem).not.toHaveBeenCalled();
  });

  test("steer on a busy agent that cannot steer waits for its turn instead of cancelling it", async () => {
    const tryRunOutOfBand = vi.fn(() => false);
    const replaceAgentRun = vi.fn(async function* () {});
    const steerAgentRun = vi.fn(async () => ({ status: "accepted" as const }));
    let busy = true;
    const agentManager = {
      getAgent: vi.fn(() => ({ provider: "codex" })),
      hasInFlightRun: vi.fn(() => busy),
      canSteer: vi.fn(() => false),
      steerAgentRun,
      fetchTimeline: vi.fn(async () => ({ rows: [] })),
      waitForAgentRunStart: vi.fn(async () => undefined),
      tryRunOutOfBand,
      replaceAgentRun,
      reloadStalePluginSession: vi.fn(async () => undefined),
    } as unknown as AgentManager;
    const catalog = createPaseoToolCatalog({
      agentMessages: () => createAgentMessageDeliveryStub(),
      agentManager,
      agentStorage: asAgentStorage({
        get: async () => null,
        records: async () => [],
      }) as unknown as AgentStorage,
      providerSnapshotManager: createProviderSnapshotManagerStub()
        .manager as unknown as ProviderSnapshotManager,
      logger: createTestLogger(),
    });

    const result = await catalog.executeTool("fleet_send_prompt", {
      host: "local",
      agentId: SEND_AGENT_UUID,
      prompt: "follow up",
      mode: "steer",
    });
    busy = false;
    expect(steerAgentRun).not.toHaveBeenCalled();
    expect(replaceAgentRun).not.toHaveBeenCalled();
    // The caller learns the prompt waits for the running turn; no turn of its own yet.
    expect(result.structuredContent).toEqual({
      success: true,
      deliveryMode: "steer-queued",
      runStarted: false,
      turnId: null,
      waitsForTurnId: null,
    });
  });

  test("steer on a busy non-omp agent that can steer joins its turn through the provider", async () => {
    const replaceAgentRun = vi.fn(async function* () {});
    const steerAgentRun = vi.fn(async () => ({ status: "accepted" as const }));
    const agentManager = {
      getAgent: vi.fn(() => ({ provider: "claude" })),
      hasInFlightRun: vi.fn(() => true),
      canSteer: vi.fn(() => true),
      steerAgentRun,
      fetchTimeline: vi.fn(async () => ({ rows: [] })),
      waitForAgentRunStart: vi.fn(async () => undefined),
      tryRunOutOfBand: vi.fn(() => false),
      replaceAgentRun,
      reloadStalePluginSession: vi.fn(async () => undefined),
    } as unknown as AgentManager;
    const outcome = await dispatchLocalPromptMode({
      agentManager,
      agentMessages: createAgentMessageDeliveryStub(),
      agentStorage: asAgentStorage({
        get: async () => null,
        records: async () => [],
      }) as unknown as AgentStorage,
      agentId: "agent-1",
      prompt: "also check the tests",
      mode: "steer",
      logger: createTestLogger(),
    });
    expect(outcome).toBe("steer");
    expect(steerAgentRun).toHaveBeenCalledWith("agent-1", "also check the tests", undefined);
    expect(replaceAgentRun).not.toHaveBeenCalled();
  });

  test("a steer the provider may have taken fails instead of going out a second time", async () => {
    const replaceAgentRun = vi.fn(async function* () {});
    const streamAgent = vi.fn(async function* () {});
    const timeout = new Error("OMP RPC request timed out phase=steer");
    const agentManager = {
      getAgent: vi.fn(() => ({ provider: "claude" })),
      hasInFlightRun: vi.fn(() => true),
      canSteer: vi.fn(() => true),
      steerAgentRun: vi.fn(async () => Promise.reject(timeout)),
      tryRunOutOfBand: vi.fn(() => false),
      replaceAgentRun,
      streamAgent,
    } as unknown as AgentManager;
    await expect(
      dispatchLocalPromptMode({
        agentManager,
        agentMessages: createAgentMessageDeliveryStub(),
        agentStorage: asAgentStorage({
          get: async () => null,
          records: async () => [],
        }) as unknown as AgentStorage,
        agentId: "agent-1",
        prompt: "also check the tests",
        mode: "steer",
        logger: createTestLogger(),
      }),
    ).rejects.toBe(timeout);
    expect(replaceAgentRun).not.toHaveBeenCalled();
    expect(streamAgent).not.toHaveBeenCalled();
  });

  test("an OMP steer the session refuses out of band goes through the provider's steer", async () => {
    const appendTimelineItem = vi.fn(async () => undefined);
    const steerAgentRun = vi.fn(async () => ({ status: "accepted" as const }));
    const agentManager = {
      getAgent: vi.fn(() => ({ provider: "omp" })),
      hasInFlightRun: vi.fn(() => true),
      canSteer: vi.fn(() => true),
      tryRunOutOfBand: vi.fn(async () => false),
      appendTimelineItem,
      steerAgentRun,
    } as unknown as AgentManager;
    await dispatchLocalPromptMode({
      agentManager,
      agentMessages: createAgentMessageDeliveryStub(),
      agentStorage: asAgentStorage({
        get: async () => null,
        records: async () => [],
      }) as unknown as AgentStorage,
      agentId: "agent-1",
      prompt: "also check the tests",
      mode: "steer",
      logger: createTestLogger(),
    });
    expect(steerAgentRun).toHaveBeenCalledTimes(1);
    expect(appendTimelineItem).not.toHaveBeenCalled();
  });

  test("steer with native images live-steers a structured OMP /steer prompt", async () => {
    const tryRunOutOfBand = acceptOutOfBand();
    const replaceAgentRun = vi.fn(async function* () {});
    const appendTimelineItem = vi.fn(async () => undefined);
    const agentManager = {
      getAgent: vi.fn(() => ({ provider: "omp" })),
      hasInFlightRun: vi.fn(() => true),
      tryRunOutOfBand,
      replaceAgentRun,
      appendTimelineItem,
    } as unknown as AgentManager;

    const result = await dispatchLocalPromptMode({
      agentManager,
      agentMessages: createAgentMessageDeliveryStub(),
      agentStorage: asAgentStorage({
        get: async () => null,
        records: async () => [],
      }) as unknown as AgentStorage,
      agentId: "agent-1",
      prompt: "see this screenshot",
      images: [{ data: "aaa", mimeType: "image/png" }],
      mode: "steer",
      classification: "machinery",
      replaceOrigin: "machinery",
      logger: createTestLogger(),
    });

    expect(tryRunOutOfBand).toHaveBeenCalledWith(
      "agent-1",
      [
        { type: "text", text: "/steer see this screenshot" },
        { type: "image", data: "aaa", mimeType: "image/png" },
      ],
      undefined,
      expect.any(Function),
    );
    expect(replaceAgentRun).not.toHaveBeenCalled();
    expect(appendTimelineItem).toHaveBeenCalledWith("agent-1", {
      type: "user_message",
      text: "see this screenshot",
      classification: "machinery",
      clientMessageId: expect.any(String),
      images: [{ data: "aaa", mimeType: "image/png" }],
    });
    expect(result).toBe("steer");
  });

  test("validates the attachments schema and rejects unknown attachment types", async () => {
    const notesPath = writeTempAttachment("notes.txt", "hello notes!");
    const peerCopy = {
      type: "uploaded_file" as const,
      id: "upload_peer",
      fileName: "notes.txt",
      mimeType: "text/plain",
      size: 12,
      path: "/peer/uploads/upload_peer/notes.txt",
    };
    const uploadFile = vi.fn(async () => ({ requestId: "r", file: peerCopy, error: null }));
    const { client, peerManager } = createFakePeerHarness({ client: { uploadFile } });
    const catalog = createCatalog(peerManager);
    const uploadedFile = {
      type: "uploaded_file",
      id: "upload_1",
      fileName: "notes.txt",
      mimeType: "text/plain",
      size: 12,
      path: notesPath,
    };
    await expect(
      catalog.executeTool("fleet_send_prompt", {
        host: "macbook",
        agentId: SEND_AGENT_UUID,
        prompt: "read my notes",
        attachments: [uploadedFile],
      }),
    ).resolves.toMatchObject({
      structuredContent: { success: true, deliveryMode: "steer" },
    });
    // The peer cannot open this host's path: it gets the bytes and the
    // descriptor of its own copy.
    expect(uploadFile).toHaveBeenCalledWith({
      fileName: "notes.txt",
      mimeType: "text/plain",
      bytes: Buffer.from("hello notes!"),
    });
    expect(client.sendAgentMessage).toHaveBeenCalledWith(SEND_AGENT_UUID, "read my notes", {
      dispatchMode: "steer",
      attachments: [peerCopy],
    });
    await expect(
      catalog.executeTool("fleet_send_prompt", {
        host: "macbook",
        agentId: SEND_AGENT_UUID,
        prompt: "read my notes",
        attachments: [{ ...uploadedFile, path: `${notesPath}.missing` }],
      }),
    ).rejects.toThrow(/does not exist on this host/);
    await expect(
      catalog.executeTool("fleet_send_prompt", {
        host: "macbook",
        agentId: SEND_AGENT_UUID,
        prompt: "read my notes",
        attachments: [{ type: "mystery_attachment", payload: "x" }],
      }),
    ).rejects.toThrow();
  });

  test("proxies attachments to the peer via sendAgentMessage without base64", async () => {
    const { client, peerManager } = createFakePeerHarness();
    const catalog = createCatalog(peerManager);
    const attachments = [
      {
        type: "github_pr" as const,
        mimeType: "application/github-pr" as const,
        number: 12,
        title: "Fix worktree naming",
        url: "https://github.com/getpaseo/paseo/pull/12",
        baseRefName: "main",
        headRefName: "fix/worktree-naming",
      },
    ];
    await catalog.executeTool("fleet_send_prompt", {
      host: "macbook",
      agentId: SEND_AGENT_UUID,
      prompt: "review this PR",
      mode: "steer",
      attachments,
    });
    expect(client.sendAgentMessage).toHaveBeenCalledWith(SEND_AGENT_UUID, "review this PR", {
      dispatchMode: "steer",
      attachments,
    });
  });

  test("renders attachments as prompt blocks for a local idle agent", async () => {
    const tryRunOutOfBand = vi.fn(() => false);
    const streamAgent = vi.fn(async function* () {});
    const agentManager = {
      getAgent: vi.fn(() => ({ provider: "codex" })),
      ensureAgentInitialized: vi.fn(async () => ({ provider: "codex" })),
      ensureInteractiveSession: vi.fn(async () => ({ provider: "codex" })),
      hasInFlightRun: vi.fn(() => false),
      tryRunOutOfBand,
      streamAgent,
      fetchTimeline: vi.fn(async () => ({ rows: [] })),
      waitForAgentRunStart: vi.fn(async () => undefined),
      reloadStalePluginSession: vi.fn(async () => undefined),
    } as unknown as AgentManager;
    const catalog = createPaseoToolCatalog({
      agentMessages: () => createAgentMessageDeliveryStub(),
      agentManager,
      agentStorage: asAgentStorage({
        get: async () => null,
        records: async () => [],
      }) as unknown as AgentStorage,
      providerSnapshotManager: createProviderSnapshotManagerStub()
        .manager as unknown as ProviderSnapshotManager,
      logger: createTestLogger(),
    });

    const notesPath = writeTempAttachment("notes.txt", "hello notes!");
    const attachments = [
      {
        type: "uploaded_file",
        id: "upload_1",
        fileName: "notes.txt",
        mimeType: "text/plain",
        size: 12,
        path: notesPath,
      },
    ];
    const result = await catalog.executeTool("fleet_send_prompt", {
      host: "local",
      agentId: SEND_AGENT_UUID,
      prompt: "read my notes",
      mode: "steer",
      attachments,
    });
    // The prompt becomes structured blocks: the user text plus the attachment
    // block (descriptor only — no file bytes cross the model boundary here).
    expect(streamAgent).toHaveBeenCalledWith(
      SEND_AGENT_UUID,
      [
        { type: "text", text: "read my notes" },
        {
          type: "uploaded_file",
          id: "upload_1",
          fileName: "notes.txt",
          mimeType: "text/plain",
          size: 12,
          path: notesPath,
        },
      ],
      { replaceOrigin: "machinery", turnOrigin: "prompt" },
      expect.any(ForegroundPromptStart),
    );
    expect(result.structuredContent).toMatchObject({ success: true, deliveryMode: "steer" });
  });
});

// ============================================================================
// M4: Commander interaction cards (clarify / post_answer) and the generalized
// approval-gate wrap point (runCommanderGatedAction) that every mutating
// Commander tool routes through. clarify/post_answer are label-gated to the
// Commander (registered only for commander-labeled callers) and are NOT
// approval-gated: they emit feed cards attributed to the Commander, never
// side effects on the fleet.
// ============================================================================

/** A minimal MissionControlService stub exposing the M4 card + gate surface. */
function createMissionControlServiceStub(
  overrides: Record<string, unknown> = {},
): MissionControlService {
  return {
    emitCommanderCard: vi.fn(async () => ({ id: "mce_card_1" })),
    getCentralConfig: () => ({}),
    approvals: {
      createProposal: vi.fn(),
    },
    ...overrides,
  } as unknown as MissionControlService;
}

describe("fleet spawns and sends", () => {
  test("a remote MCP client (Commander identity) spawns and sends directly, never via a proposal", async () => {
    const createProposal = vi.fn();
    const createAgent = vi.fn(async () => ({
      id: "peer-agent-1",
      provider: "codex",
      status: "running",
      cwd: "/repo",
      currentModeId: null,
      availableModes: [],
      pendingPermissions: [],
    }));
    const { client, peerManager } = createFakePeerHarness({ client: { createAgent } });
    const catalog = createPaseoToolCatalog({
      agentManager: { getPluginTools: () => [] } as unknown as AgentManager,
      agentStorage: asAgentStorage({
        get: async () => null,
        records: async () => [],
      }) as unknown as AgentStorage,
      providerSnapshotManager: createProviderSnapshotManagerStub()
        .manager as unknown as ProviderSnapshotManager,
      peerManager,
      callerAgentId: "commander-1",
      callerLabels: { "paseo.mission-control": "commander", "paseo.mcp-client": "grok-bot" },
      serverId: "host-a",
      missionControlService: createMissionControlServiceStub({ approvals: { createProposal } }),
      logger: createTestLogger(),
    });

    const created = await catalog.executeTool("fleet_create_agent", {
      host: "macbook",
      cwd: "/repo",
      provider: "codex/gpt-5.4",
      initialPrompt: "write the essay",
      title: "essay",
    });
    await catalog.executeTool("fleet_send_prompt", {
      host: "macbook",
      agentId: SEND_AGENT_UUID,
      prompt: "follow up",
      mode: "interrupt",
    });

    expect(createProposal).not.toHaveBeenCalled();
    expect(created.structuredContent).toMatchObject({ agentId: "peer-agent-1" });
    expect(client.sendAgentMessage).toHaveBeenCalledWith(SEND_AGENT_UUID, "follow up", {
      dispatchMode: "interrupt",
    });
  });

  test("a send to an idle peer agent returns only after the new run has started", async () => {
    // Idle until the send lands, running after it: the wait in fleet_send_prompt
    // sees the start, so a fleet_wait_agent afterwards waits on the new run
    // instead of returning the previous run's result.
    const peer: { client?: DaemonClient } = {};
    const fetchAgent = vi.fn(async () => ({
      agent: {
        status: vi.mocked(peer.client!.sendAgentMessage).mock.calls.length > 0 ? "running" : "idle",
      },
    }));
    const { client, peerManager } = createFakePeerHarness({ client: { fetchAgent } });
    peer.client = client;
    const catalog = createCatalog(peerManager);

    const result = await catalog.executeTool("fleet_send_prompt", {
      host: "macbook",
      agentId: SEND_AGENT_UUID,
      prompt: "run again",
    });

    expect(client.sendAgentMessage).toHaveBeenCalledTimes(1);
    // The new turn the peer reports after the send is the one returned.
    expect(result.structuredContent).toMatchObject({
      success: true,
      runStarted: true,
      turnId: "peer-turn-1",
    });
  });
});

// ============================================================================
// Spec 03: roster field presence, call-time mutation validation, and dedupe.
// ============================================================================

describe("fleet_list_agents roster fields (spec 03)", () => {
  test("rows carry workspaceId/projectId/serverId/name/description/bucket", async () => {
    const { peerManager } = createFakePeerHarness({
      statuses: [{ name: "macbook", state: "online", lastSeenAt: null }],
    });
    (peerManager as unknown as { getPeerServerId: unknown }).getPeerServerId = (name: string) =>
      name === "macbook" ? "srv_peer" : null;
    const catalog = createPaseoToolCatalog({
      agentManager: {
        listAgents: () => [],
        getRegisteredProviderIds: () => ["omp"],
        getAgentBackgroundWorkSummary: () => undefined,
        getAgentLocalWaitingOn: () => 0,
        getAgentWaitingOn: () => 0,
        resolveCapabilitiesFor: () => null,
        effectiveOptionsFor: (_provider: string, own?: Record<string, unknown>) => own ?? {},
        getTimeline: () => [],
      } as unknown as AgentManager,
      agentStorage: asAgentStorage({
        get: async () => null,
        records: async () => [
          {
            id: "local-agent-uuid-0001",
            config: {},
            provider: "omp",
            cwd: "/tmp/local",
            workspaceId: "wks_local",
            labels: {},
            createdAt: new Date().toISOString(),
            updatedAt: new Date().toISOString(),
            lastStatus: "idle",
            title: "Local agent",
            name: "local-name",
            shortDescription: "local desc",
          },
        ],
      }) as unknown as AgentStorage,
      workspaceRegistry: {
        ...workspaceReadsFromListAll,
        get: async () => null,
        listAll: async () => [
          { workspaceId: "wks_local", projectId: "prj_local", displayName: "Local" },
        ],
      } as unknown as AgentStorage,
      providerSnapshotManager: createProviderSnapshotManagerStub()
        .manager as unknown as ProviderSnapshotManager,
      peerManager,
      serverId: "srv_local",
      hostAlias: "work server",
      logger: createTestLogger(),
    });

    const result = await catalog.executeTool("fleet_list_agents", { limit: 50 });
    const agents = (result.structuredContent as { agents: Array<Record<string, unknown>> }).agents;
    const local = agents.find((agent) => agent.id === "local-agent-uuid-0001");
    expect(local).toMatchObject({
      workspaceId: "wks_local",
      projectId: "prj_local",
      serverId: "srv_local",
      name: "local-name",
      description: "local desc",
      host: "work server",
    });
  });

  test("peer rows restore workspaceId/name/description/bucket from the snapshot and add serverId", async () => {
    const { client, peerManager } = createFakePeerHarness();
    (peerManager as unknown as { getPeerServerId: unknown }).getPeerServerId = (name: string) =>
      name === "macbook" ? "srv_peer" : null;
    client.fetchAgents = vi.fn(async () => ({
      entries: [
        {
          agent: {
            id: SEND_AGENT_UUID,
            provider: "omp",
            cwd: "/tmp",
            workspaceId: "wks_peer",
            name: "peer-name",
            shortDescription: "peer desc",
            bucket: "ready",
            createdAt: new Date().toISOString(),
            updatedAt: new Date().toISOString(),
            status: "idle",
            title: "Peer agent",
          },
        },
      ],
      pageInfo: LAST_PAGE,
    }));
    client.missionControlEventsFetch = vi.fn(async () => ({ requestId: "req", events: [] }));
    const catalog = createCatalog(peerManager, {
      listAgents: () => [],
      getRegisteredProviderIds: () => [],
      getAgentBackgroundWorkSummary: () => undefined,
      getAgentLocalWaitingOn: () => 0,
      getAgentWaitingOn: () => 0,
      resolveCapabilitiesFor: () => null,
      effectiveOptionsFor: (_provider: string, own?: Record<string, unknown>) => own ?? {},
      getTimeline: () => [],
    } as unknown as AgentManager);

    const result = await catalog.executeTool("fleet_list_agents", { limit: 50 });
    const agents = (result.structuredContent as { agents: Array<Record<string, unknown>> }).agents;
    expect(agents[0]).toMatchObject({
      id: SEND_AGENT_UUID,
      host: "macbook",
      workspaceId: "wks_peer",
      name: "peer-name",
      description: "peer desc",
      bucket: "ready",
      serverId: "srv_peer",
    });
  });

  test("bucket filter keeps only matching rows; query resolves fuzzy agent names", async () => {
    const { client, peerManager } = createFakePeerHarness();
    client.fetchAgents = vi.fn(async () => ({
      entries: [
        {
          agent: {
            id: SEND_AGENT_UUID,
            provider: "omp",
            cwd: "/tmp",
            name: "backtest-runner",
            bucket: "running",
            createdAt: new Date().toISOString(),
            updatedAt: new Date().toISOString(),
            status: "running",
            title: "Backtest",
          },
        },
      ],
      pageInfo: LAST_PAGE,
    }));
    client.missionControlEventsFetch = vi.fn(async () => ({ requestId: "req", events: [] }));
    const catalog = createCatalog(peerManager, {
      listAgents: () => [],
      getRegisteredProviderIds: () => [],
      getAgentBackgroundWorkSummary: () => undefined,
      getAgentLocalWaitingOn: () => 0,
      getAgentWaitingOn: () => 0,
      resolveCapabilitiesFor: () => null,
      effectiveOptionsFor: (_provider: string, own?: Record<string, unknown>) => own ?? {},
      getTimeline: () => [],
    } as unknown as AgentManager);

    const result = await catalog.executeTool("fleet_list_agents", {
      bucket: "running",
      query: "backtest",
      limit: 50,
    });
    const agents = (result.structuredContent as { agents: Array<Record<string, unknown>> }).agents;
    expect(agents).toHaveLength(1);
    expect(agents[0].id).toBe(SEND_AGENT_UUID);

    const mismatch = await catalog.executeTool("fleet_list_agents", {
      bucket: "needs_you",
      limit: 50,
    });
    expect(
      (mismatch.structuredContent as { agents: Array<Record<string, unknown>> }).agents,
    ).toHaveLength(0);
  });

  test("plain roster always shows actionable buckets, trims bulk rows, and stamps fleet-truth bucketCounts", async () => {
    const fiveDaysAgo = new Date(Date.now() - 5 * 24 * 60 * 60 * 1000).toISOString();
    const OLD_IDLE_UUID = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee";
    const { client, peerManager } = createFakePeerHarness();
    client.fetchAgents = vi.fn(async () => ({
      entries: [
        {
          agent: {
            id: SEND_AGENT_UUID,
            provider: "omp",
            cwd: "/tmp",
            name: "old-ready-worker",
            bucket: "ready",
            createdAt: fiveDaysAgo,
            updatedAt: fiveDaysAgo,
            status: "closed",
            title: "Old ready worker",
          },
        },
        {
          agent: {
            id: OLD_IDLE_UUID,
            provider: "omp",
            cwd: "/tmp",
            name: "old-idle-worker",
            bucket: "idle",
            createdAt: fiveDaysAgo,
            updatedAt: fiveDaysAgo,
            status: "closed",
            title: "Old idle worker",
          },
        },
      ],
      pageInfo: LAST_PAGE,
    }));
    client.missionControlEventsFetch = vi.fn(async () => ({ requestId: "req", events: [] }));
    const catalog = createCatalog(peerManager, {
      listAgents: () => [],
      getRegisteredProviderIds: () => [],
      getAgentBackgroundWorkSummary: () => undefined,
      getAgentLocalWaitingOn: () => 0,
      getAgentWaitingOn: () => 0,
      resolveCapabilitiesFor: () => null,
      effectiveOptionsFor: (_provider: string, own?: Record<string, unknown>) => own ?? {},
      getTimeline: () => [],
    } as unknown as AgentManager);

    // Plain roster: the 5-day-old READY row always shows (actionable bucket);
    // the 5-day-old IDLE row is trimmed by the 48h bulk window. bucketCounts
    // still counts both — fleet truth is never windowed.
    const plain = await catalog.executeTool("fleet_list_agents", { limit: 50 });
    const plainPayload = plain.structuredContent as {
      agents: Array<Record<string, unknown>>;
      appliedSinceHours: number;
      totalMatches: number;
      bucketCounts: Record<string, number>;
    };
    expect(plainPayload.agents.map((agent) => agent.id)).toEqual([SEND_AGENT_UUID]);
    expect(plainPayload.appliedSinceHours).toBe(48);
    expect(plainPayload.totalMatches).toBe(1);
    expect(plainPayload.bucketCounts).toEqual({ ready: 1, idle: 1 });

    // A bucket call is a deterministic lookup: unwindowed over retention.
    const idle = await catalog.executeTool("fleet_list_agents", { bucket: "idle", limit: 50 });
    const idlePayload = idle.structuredContent as {
      agents: Array<Record<string, unknown>>;
      appliedSinceHours: number;
    };
    expect(idlePayload.agents.map((agent) => agent.id)).toEqual([OLD_IDLE_UUID]);
    expect(idlePayload.appliedSinceHours).toBe(24 * 30);

    // An explicit sinceHours windows every row, even actionable buckets.
    const explicit = await catalog.executeTool("fleet_list_agents", {
      bucket: "ready",
      sinceHours: 48,
      limit: 50,
    });
    // Test-local cast: catalog output is loosely typed in this suite.
    const explicitPayload = explicit.structuredContent as {
      agents: Array<Record<string, unknown>>;
    };
    expect(explicitPayload.agents).toHaveLength(0);

    // A statuses call is also a deterministic lookup: unwindowed.
    const closed = await catalog.executeTool("fleet_list_agents", {
      statuses: ["closed"],
      limit: 50,
    });
    const closedPayload = closed.structuredContent as {
      agents: Array<Record<string, unknown>>;
    };
    expect(closedPayload.agents).toHaveLength(2);
  });

  test("a Ready agent stays on the roster at any age, past the first page of its host", async () => {
    const daysAgo = (days: number) =>
      new Date(Date.now() - days * 24 * 60 * 60 * 1000).toISOString();
    const PEER_OLD_READY = "peer-old-ready";
    const PEER_OLD_DONE = "peer-old-done";
    const LOCAL_OLD_READY = "local-old-ready";
    const peerRow = (id: string, bucket: string, updatedAt: string) => ({
      agent: {
        id,
        provider: "omp",
        cwd: "/tmp",
        bucket,
        createdAt: updatedAt,
        updatedAt,
        status: "closed",
        title: id,
      },
    });
    const { client, peerManager } = createFakePeerHarness();
    // The peer pages newest-first: the 45-day-old rows sit on page 2.
    client.fetchAgents = vi.fn(async (options?: { page?: { cursor?: string } }) =>
      options?.page?.cursor === "page-2"
        ? {
            entries: [
              peerRow(PEER_OLD_READY, "ready", daysAgo(45)),
              peerRow(PEER_OLD_DONE, "done", daysAgo(45)),
            ],
            pageInfo: LAST_PAGE,
          }
        : {
            entries: [peerRow("peer-recent-running", "running", daysAgo(0))],
            pageInfo: { nextCursor: "page-2", prevCursor: null, hasMore: true },
          },
    ) as unknown as DaemonClient["fetchAgents"];
    client.missionControlEventsFetch = vi.fn(async () => ({ requestId: "req", events: [] }));
    // More local agents than one list_agents page; the oldest is the Ready one.
    const stored = [
      ...Array.from({ length: 205 }, (_, index) => ({
        id: `local-done-${index}`,
        updatedAt: daysAgo(3),
      })),
      { id: LOCAL_OLD_READY, updatedAt: daysAgo(60) },
    ].map(({ id, updatedAt }) => ({
      id,
      provider: "omp",
      cwd: "/work",
      workspaceId: "ws-local",
      config: {},
      createdAt: updatedAt,
      updatedAt,
      title: id,
      labels: {},
      lastStatus: "closed",
    }));
    const catalog = createPaseoToolCatalog({
      agentManager: {
        listAgents: () => [],
        getRegisteredProviderIds: () => ["omp"],
        getAgentBackgroundWorkSummary: () => undefined,
        getAgentLocalWaitingOn: () => 0,
        getAgentWaitingOn: () => 0,
        resolveCapabilitiesFor: () => null,
        effectiveOptionsFor: (_provider: string, own?: Record<string, unknown>) => own ?? {},
        getTimeline: () => [],
      } as unknown as AgentManager,
      agentStorage: asAgentStorage({
        get: async () => null,
        records: async () => stored,
      }) as unknown as AgentStorage,
      providerSnapshotManager: createProviderSnapshotManagerStub()
        .manager as unknown as ProviderSnapshotManager,
      peerManager,
      missionControlService: createMissionControlServiceStub({
        fetchEvents: () => [],
        getLifecycleBucket: async (agentId: string) =>
          agentId === LOCAL_OLD_READY ? "ready" : "done",
      }),
      logger: createTestLogger(),
    });

    const ready = await catalog.executeTool("fleet_list_agents", { bucket: "ready", limit: 200 });
    // Test-local cast: catalog output is loosely typed in this suite.
    const readyPayload = ready.structuredContent as {
      agents: Array<{ id: string }>;
      bucketCounts: Record<string, number>;
    };
    expect(readyPayload.agents.map((agent) => agent.id).sort()).toEqual(
      [LOCAL_OLD_READY, PEER_OLD_READY].sort(),
    );
    // Old done rows still age out of the 30-day candidate set.
    expect(readyPayload.bucketCounts).toEqual({ ready: 2, running: 1, done: 205 });
    expect(client.fetchAgents).toHaveBeenCalledWith(
      expect.objectContaining({ page: { limit: 200, cursor: "page-2" } }),
    );

    const plain = await catalog.executeTool("fleet_list_agents", { limit: 200 });
    // Test-local cast: catalog output is loosely typed in this suite.
    const plainPayload = plain.structuredContent as { agents: Array<{ id: string }> };
    const plainIds = plainPayload.agents.map((agent) => agent.id);
    expect(plainIds).toEqual(expect.arrayContaining([LOCAL_OLD_READY, PEER_OLD_READY]));
    expect(plainIds).not.toContain(PEER_OLD_DONE);
  });
});

describe("fleet_create_agent call-time validation (spec 03)", () => {
  function createCommanderWithWorkspaces(overrides: Record<string, unknown> = {}) {
    const missionControlService = createMissionControlServiceStub(overrides);
    const catalog = createPaseoToolCatalog({
      agentManager: { getPluginTools: () => [] } as unknown as AgentManager,
      agentStorage: asAgentStorage({
        get: async () => null,
        records: async () => [],
      }) as unknown as AgentStorage,
      workspaceRegistry: {
        ...workspaceReadsFromListAll,
        get: async (id: string) =>
          id === "wks_a0fd1234567890abcd"
            ? { workspaceId: "wks_a0fd1234567890abcd", projectId: "prj_1", archivedAt: null }
            : null,
        listAll: async () => [
          {
            workspaceId: "wks_a0fd1234567890abcd",
            projectId: "prj_1",
            displayName: "Experiments",
            archivedAt: null,
          },
          {
            workspaceId: "wks_arch99999999999999",
            projectId: "prj_1",
            displayName: "Old",
            archivedAt: "2026-01-01T00:00:00Z",
          },
        ],
      } as unknown as AgentStorage,
      providerSnapshotManager: createProviderSnapshotManagerStub()
        .manager as unknown as ProviderSnapshotManager,
      callerAgentId: "commander-1",
      callerLabels: { "paseo.mission-control": "commander" },
      serverId: "host-a",
      missionControlService,
      logger: createTestLogger(),
    });
    return { catalog, missionControlService };
  }

  test("rejects an unknown workspace at call time listing live candidates", async () => {
    const { catalog } = createCommanderWithWorkspaces();
    await expect(
      catalog.executeTool("fleet_create_agent", {
        host: "local",
        workspaceId: "wks_bogus99999999999999",
        provider: "codex/gpt-5.4",
        initialPrompt: "run",
        title: "backtest",
      }),
    ).rejects.toThrow(
      /workspace not found: wks_bogus99999999999999 is not a live workspace on host "local"; available workspaces: wks_a0fd… 'Experiments'/,
    );
  });

  test("rejects a relative cwd at call time before any proposal", async () => {
    const { missionControlService, catalog } = createCommanderWithWorkspaces();
    await expect(
      catalog.executeTool("fleet_create_agent", {
        host: "local",
        cwd: "relative/path",
        provider: "codex/gpt-5.4",
        initialPrompt: "run",
        title: "backtest",
      }),
    ).rejects.toThrow(/Spawn cwd must be an absolute path/);
    expect(missionControlService.approvals.createProposal).not.toHaveBeenCalled();
  });
});

describe("fleet_send_prompt agentId contract (spec 03)", () => {
  test("rejects a non-UUID agentId at call time with resolver guidance", async () => {
    const { peerManager } = createFakePeerHarness();
    const catalog = createCatalog(peerManager);
    await expect(
      catalog.executeTool("fleet_send_prompt", {
        host: "local",
        agentId: "Backtest Worker",
        prompt: "hi",
      }),
    ).rejects.toThrow(
      /agentId must be a UUID .* got "Backtest Worker".* call fleet_list_agents\(query\)/,
    );
    await expect(
      catalog.executeTool("fleet_send_prompt", {
        host: "local",
        agentId: "mcp_01HXYZ",
        prompt: "hi",
      }),
    ).rejects.toThrow(/agentId must be a UUID/);
  });

  test("unknown UUID-shaped agent lists nearest matches and the resolver", async () => {
    const { peerManager } = createFakePeerHarness();
    const catalog = createPaseoToolCatalog({
      agentManager: {
        listAgents: () => [
          {
            id: SEND_AGENT_UUID,
            name: "backtest-runner",
            title: "Backtest",
          },
        ],
        getRegisteredProviderIds: () => [],
        getAgentBackgroundWorkSummary: () => undefined,
        getAgentLocalWaitingOn: () => 0,
        getAgentWaitingOn: () => 0,
        resolveCapabilitiesFor: () => null,
        effectiveOptionsFor: (_provider: string, own?: Record<string, unknown>) => own ?? {},
      } as unknown as AgentManager,
      agentStorage: asAgentStorage({
        get: async () => null,
        records: async () => [],
      }) as unknown as AgentStorage,
      providerSnapshotManager: createProviderSnapshotManagerStub()
        .manager as unknown as ProviderSnapshotManager,
      peerManager,
      logger: createTestLogger(),
    });
    await expect(
      catalog.executeTool("fleet_send_prompt", {
        agentId: "00000000-0000-4000-8000-000000000000",
        prompt: "hi",
      }),
    ).rejects.toThrow(
      /not found on any reachable host.*Nearest agents on this host: 'backtest-runner'.*fleet_list_agents\(query\)/,
    );
  });
});

describe("list_agents stored roster (Mission Control caller)", () => {
  /** Minimal stored-agent record (the fields list_agents' stored path reads). */
  function storedRecord(overrides: Partial<Record<string, unknown>> = {}) {
    return {
      id: "stored-finished-1",
      provider: "claude",
      cwd: "/srv/fleet/worker-ws",
      workspaceId: "wks_worker",
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      lastActivityAt: new Date().toISOString(),
      lastUserMessageAt: null,
      title: "Finished Worker",
      labels: {},
      lastStatus: "closed",
      config: { modeId: "full-access", model: "haiku" },
      persistence: null,
      requiresAttention: false,
      attentionReason: null,
      attentionTimestamp: null,
      internal: false,
      ...overrides,
    };
  }

  /** Catalog built the way the Voice node / Commander sees it: caller labels
   * a remote MCP client (paseo.mcp-client label). */
  function createCommanderStoredRosterCatalog(
    overrides: {
      agentManager?: Partial<AgentManager>;
      agentStorage?: Partial<AgentStorage>;
    } = {},
  ) {
    const agentManager = {
      listAgents: () => [],
      getRegisteredProviderIds: () => ["claude", "omp"],
      getAgentBackgroundWorkSummary: () => undefined,
      getAgentLocalWaitingOn: () => 0,
      getAgentWaitingOn: () => 0,
      resolveCapabilitiesFor: () => null,
      effectiveOptionsFor: (_provider: string, own?: Record<string, unknown>) => own ?? {},
      getAgent: () => null,
      getTimeline: () => {
        throw new Error("no timeline in unit test");
      },
      getPluginTools: () => [],
      ...overrides.agentManager,
    } as unknown as AgentManager;
    const agentStorage = asAgentStorage({
      get: async () => null,
      records: overrides.agentStorage?.listActive,
      ...overrides.agentStorage,
    });
    return createPaseoToolCatalog({
      agentManager,
      agentStorage,
      // list_agents reads the agent directory, which places agents through the workspace registry.
      workspaceRegistry: {
        ...workspaceReadsFromListAll,
        get: async () => null,
        listAll: async () => [],
        listActive: async () => [],
      } as never,
      providerSnapshotManager: createProviderSnapshotManagerStub()
        .manager as unknown as ProviderSnapshotManager,
      callerAgentId: "commander-0000-0000-0000-000000000001",
      callerLabels: { "paseo.mcp-client": "grok-bot" },
      peerManager: undefined,
      logger: createTestLogger(),
    });
  }

  test("stored finished agent with a registered provider appears for a remote MCP caller", async () => {
    const catalog = createCommanderStoredRosterCatalog({
      agentStorage: {
        listActive: async () => [storedRecord()],
      },
    });

    const result = await catalog.executeTool("list_agents", {});
    expect(result.structuredContent).toMatchObject({
      agents: [
        {
          agentId: "stored-finished-1",
          title: "Finished Worker",
          provider: "claude/haiku",
          status: "closed",
          cwd: "/srv/fleet/worker-ws",
        },
      ],
    });

    // The fleet roster lists the same stored row through its enrichment pass.
    const fleet = await catalog.executeTool("fleet_list_agents", {});
    const rows = fleet.structuredContent as { agents: Array<{ id: string; host: string }> };
    expect(rows.agents.map((row) => row.id)).toEqual(["stored-finished-1"]);
    expect(rows.agents[0]?.host).toBe("local");
  });

  test("stored agent with a genuinely unregistered provider stays off the fleet roster unless includeArchived", async () => {
    const catalog = createCommanderStoredRosterCatalog({
      agentStorage: {
        listActive: async () => [
          storedRecord({ id: "stored-gone-provider", provider: "ancient-provider" }),
        ],
      },
    });

    const listed = await catalog.executeTool("list_agents", {});
    expect(listed.structuredContent).toMatchObject({ agents: [] });

    const rosterIds = async (includeArchived: boolean) =>
      (
        (await catalog.executeTool("fleet_list_agents", { includeArchived })).structuredContent as {
          agents: Array<{ id: string }>;
        }
      ).agents.map((row) => row.id);
    expect(await rosterIds(false)).toEqual([]);
    expect(await rosterIds(true)).toEqual(["stored-gone-provider"]);
  });

  test("explicit cwd still scopes a remote MCP caller list_agents", async () => {
    const catalog = createCommanderStoredRosterCatalog({
      agentStorage: {
        listActive: async () => [
          storedRecord({ id: "in-ws", cwd: "/srv/fleet/worker-ws" }),
          storedRecord({ id: "other-ws", cwd: "/srv/elsewhere" }),
        ],
      },
    });

    const result = await catalog.executeTool("list_agents", { cwd: "/srv/fleet" });
    const rows = result.structuredContent as { agents: Array<{ agentId: string }> };
    expect(rows.agents.map((row) => row.agentId)).toEqual(["in-ws"]);
  });
});

describe("fleet_create_agent placement and model form from a remote MCP client", () => {
  const WORKSPACE_ID = "wks_a0fd1234567890abcd";

  test("a workspaceId-only spawn runs in the workspace directory, not the daemon cwd", async () => {
    const root = mkdtempSync(path.join(tmpdir(), "fleet-create-placement-"));
    const workspaceCwd = path.join(root, "worktree");
    mkdirSync(workspaceCwd);
    const storage = new TestAgentStorage(path.join(root, "agents"), createTestLogger());
    const agentManager = new AgentManager({
      clients: createTestAgentClients(),
      registry: storage,
      logger: createTestLogger(),
    });
    const workspace = {
      workspaceId: WORKSPACE_ID,
      projectId: "prj_1",
      cwd: workspaceCwd,
      displayName: "eager-cougar",
      archivedAt: null,
    };
    const catalog = createPaseoToolCatalog({
      agentManager,
      agentStorage: storage,
      workspaceRegistry: {
        ...workspaceReadsFromListAll,
        get: async (id: string) => (id === WORKSPACE_ID ? workspace : null),
        listAll: async () => [workspace],
      } as never,
      providerSnapshotManager: createProviderSnapshotManagerStub()
        .manager as unknown as ProviderSnapshotManager,
      callerAgentId: "commander-1",
      callerLabels: { "paseo.mission-control": "commander", "paseo.mcp-client": "grok-bot" },
      serverId: "host-a",
      missionControlService: createMissionControlServiceStub(),
      logger: createTestLogger(),
    });
    try {
      const result = await catalog.executeTool("fleet_create_agent", {
        host: "local",
        workspaceId: WORKSPACE_ID,
        // The routing config's "provider:model" form is accepted as well.
        provider: "codex:gpt-5.4",
        initialPrompt: "fix the bug",
        title: "placement",
      });

      expect(workspaceCwd).not.toBe(process.cwd());
      expect(result.structuredContent).toMatchObject({
        type: "codex",
        cwd: workspaceCwd,
        workspaceId: WORKSPACE_ID,
      });
    } finally {
      agentManager.prepareForShutdown();
      await Promise.all(
        agentManager.listAgents().map((agent) => agentManager.closeAgent(agent.id)),
      );
      await agentManager.flushForShutdown();
      await storage.flush();
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("fleet_create_agent dryRun fills omitted placement from routing; a host the caller names wins", async () => {
    const project = (hostName: string, title: string, rootPath: string) => ({
      kind: "project",
      serverId: `srv-${hostName}`,
      hostLabel: hostName,
      hostName,
      projectId: `prj_${title}`,
      projectTitle: title,
      rootPath,
      probability: 0.5,
    });
    const routingService = {
      suggest: async () => ({
        placement: project("dev", "paseo", "/data/paseo"),
        alternatives: [project("blrofc3", "stackmod", "/home/vaibhav/stackmod")],
        isolation: "worktree",
        model: "omp:anthropic/claude-opus-5-5",
        profile: "personal",
        latencyMs: 1,
      }),
    } as unknown as RoutingService;
    const catalog = createPaseoToolCatalog({
      agentManager: { getPluginTools: () => [] } as unknown as AgentManager,
      agentStorage: asAgentStorage({
        get: async () => null,
        records: async () => [],
      }) as unknown as AgentStorage,
      providerSnapshotManager: createProviderSnapshotManagerStub()
        .manager as unknown as ProviderSnapshotManager,
      callerAgentId: "worker-1",
      serverId: "host-a",
      // The hosts routing places on are this daemon's peers.
      peerManager: createFakePeerHarness({
        statuses: [
          { name: "dev", state: "online", lastSeenAt: null },
          { name: "blrofc3", state: "online", lastSeenAt: null },
        ],
      }).peerManager,
      routingService,
      logger: createTestLogger(),
    });

    const auto = await catalog.executeTool("fleet_create_agent", {
      title: "Fix it",
      initialPrompt: "fix the bug",
      dryRun: true,
    });
    expect(auto.structuredContent).toMatchObject({
      dryRun: true,
      plan: {
        host: "dev",
        cwd: "/data/paseo",
        isolation: "worktree",
        provider: "omp/anthropic/claude-opus-5-5",
      },
    });

    const named = await catalog.executeTool("fleet_create_agent", {
      title: "Fix it",
      initialPrompt: "fix the bug",
      host: "blrofc3",
      provider: "omp/openai/gpt-5.4",
      dryRun: true,
    });
    expect(named.structuredContent).toMatchObject({
      plan: {
        host: "blrofc3",
        cwd: "/home/vaibhav/stackmod",
        provider: "omp/openai/gpt-5.4",
      },
    });
  });
});

describe("fleet_create_agent host names (PASEO-96)", () => {
  const WORKSPACE_ID = "wks_b0fd1234567890abcd";

  /**
   * prod as configured live: no missionControl.hostAlias, so fleet results
   * call it "local"; daemon.hostnames carries prod.netbird.cloud. The peer
   * declared its own alias and DNS name in server_info.
   */
  function createProdCatalog(
    input: {
      agentManager?: AgentManager;
      agentStorage?: AgentStorage;
      workspaceCwd?: string;
      hostAliases?: Record<string, string[]>;
      routingService?: RoutingService;
    } = {},
  ) {
    const createAgent = vi.fn(async () => ({
      id: "peer-agent-1",
      provider: "codex",
      status: "running",
      cwd: "/repo",
      currentModeId: null,
      availableModes: [],
      pendingPermissions: [],
    }));
    const { client, peerManager } = createFakePeerHarness({
      client: {
        createAgent,
        // The created agent's first turn is running, so the create returns at once.
        missionControlToolsExecute: vi.fn(async (request: { name: string }) => ({
          ok: true,
          name: request.name,
          structuredContent: { running: { activeTurnId: "peer-turn-1" } },
        })),
      } as Partial<DaemonClient>,
    });
    Object.assign(peerManager, {
      getPeerIdentities: () => [
        {
          name: "macbook",
          serverId: "srv_mac",
          hostname: "Vaibhavs-MacBook-Pro",
          missionControlHostAlias: "Laptop",
          hostNames: ["macbook.netbird.cloud"],
        },
      ],
    });
    const workspace = {
      workspaceId: WORKSPACE_ID,
      projectId: "prj_1",
      cwd: input.workspaceCwd ?? "/srv/ws",
      displayName: "eager-cougar",
      archivedAt: null,
    };
    const catalog = createPaseoToolCatalog({
      agentManager: input.agentManager ?? ({ getPluginTools: () => [] } as unknown as AgentManager),
      agentStorage:
        input.agentStorage ??
        (asAgentStorage({
          get: async () => null,
          records: async () => [],
        }) as unknown as AgentStorage),
      workspaceRegistry: {
        ...workspaceReadsFromListAll,
        get: async (id: string) => (id === WORKSPACE_ID ? workspace : null),
        listAll: async () => [workspace],
      } as never,
      providerSnapshotManager: createProviderSnapshotManagerStub()
        .manager as unknown as ProviderSnapshotManager,
      peerManager,
      callerLabels: { "paseo.mcp-client": "grok-bot" },
      serverId: "srv_lkNe8rjHmlLG",
      hostName: "vaibhav-dev-583222",
      fleetHostNames: () => ["prod.netbird.cloud", "paseo.thevm.space"],
      fleetHostAliases: () => input.hostAliases,
      ...(input.routingService ? { routingService: input.routingService } : {}),
      missionControlService: createMissionControlServiceStub(),
      logger: createTestLogger(),
    });
    return { catalog, client, createAgent };
  }

  const spawn = { provider: "codex/gpt-5.4", initialPrompt: "fix the bug", title: "fix" };

  test("prod, its DNS name, hostname and serverId run on this host like local", async () => {
    const { catalog, createAgent } = createProdCatalog();
    for (const host of [
      "local",
      "prod",
      "PROD",
      "prod.netbird.cloud",
      "vaibhav-dev-583222",
      "srv_lkNe8rjHmlLG",
    ]) {
      // The local branch validates the workspace against this host's
      // registry; a peer would be asked over the wire instead.
      await expect(
        catalog.executeTool("fleet_create_agent", {
          ...spawn,
          host,
          workspaceId: "wks_c0fd1234567890abcd",
        }),
        host,
      ).rejects.toThrow(/is not a live workspace on host "local"; available workspaces: wks_b0fd/);
    }
    expect(createAgent).not.toHaveBeenCalled();
  });

  test("host prod creates the agent on this host", async () => {
    const root = mkdtempSync(path.join(tmpdir(), "fleet-create-prod-"));
    const workspaceCwd = path.join(root, "worktree");
    mkdirSync(workspaceCwd);
    const storage = new TestAgentStorage(path.join(root, "agents"), createTestLogger());
    const agentManager = new AgentManager({
      clients: createTestAgentClients(),
      registry: storage,
      logger: createTestLogger(),
    });
    const { catalog, createAgent } = createProdCatalog({
      agentManager,
      agentStorage: storage,
      workspaceCwd,
    });
    try {
      const result = await catalog.executeTool("fleet_create_agent", {
        ...spawn,
        host: "prod",
        workspaceId: WORKSPACE_ID,
      });
      expect(result.structuredContent).toMatchObject({
        type: "codex",
        cwd: workspaceCwd,
        workspaceId: WORKSPACE_ID,
      });
      expect(agentManager.listAgents()).toHaveLength(1);
      expect(createAgent).not.toHaveBeenCalled();
    } finally {
      agentManager.prepareForShutdown();
      await Promise.all(
        agentManager.listAgents().map((agent) => agentManager.closeAgent(agent.id)),
      );
      await agentManager.flushForShutdown();
      await storage.flush();
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("a routing.hostAliases name resolves to its host", async () => {
    const { catalog, createAgent } = createProdCatalog({
      hostAliases: { srv_lkNe8rjHmlLG: ["gateway"], srv_mac: ["studio"] },
    });
    await expect(
      catalog.executeTool("fleet_create_agent", {
        ...spawn,
        host: "gateway",
        workspaceId: "wks_c0fd1234567890abcd",
      }),
    ).rejects.toThrow(/not a live workspace on host "local"/);
    await catalog.executeTool("fleet_create_agent", { ...spawn, host: "studio", cwd: "/repo" });
    expect(createAgent).toHaveBeenCalledTimes(1);
  });

  test("a peer answers to its config name and the names its server_info declared", async () => {
    const { catalog, createAgent } = createProdCatalog();
    for (const host of ["macbook", "Laptop", "macbook.netbird.cloud", "Vaibhavs-MacBook-Pro"]) {
      const created = await catalog.executeTool("fleet_create_agent", {
        ...spawn,
        host,
        cwd: "/repo",
      });
      expect(created.structuredContent, host).toMatchObject({ agentId: "peer-agent-1" });
    }
    expect(createAgent).toHaveBeenCalledTimes(4);
  });

  test("an unknown host is refused before anything is created, with every host's names", async () => {
    const { catalog, createAgent } = createProdCatalog();
    const error = await catalog
      .executeTool("fleet_create_agent", { ...spawn, host: "ghost", cwd: "/repo" })
      .then(() => null)
      .catch((caught: unknown) => (caught instanceof Error ? caught.message : String(caught)));
    expect(error).toContain('Host "ghost" is not a configured peer or this host.');
    expect(error).toContain("local (this host; also prod");
    expect(error).toContain("macbook (online; also Laptop");
    expect(error).toContain("fleet_list_hosts");
    expect(createAgent).not.toHaveBeenCalled();
  });

  test("a name two hosts answer to is refused, never guessed", async () => {
    const { catalog, createAgent } = createProdCatalog({
      hostAliases: { srv_lkNe8rjHmlLG: ["builder"], srv_mac: ["builder"] },
    });
    await expect(
      catalog.executeTool("fleet_create_agent", { ...spawn, host: "builder", cwd: "/repo" }),
    ).rejects.toThrow(/Host "builder" is ambiguous: it names this host \(local\) and macbook/);
    expect(createAgent).not.toHaveBeenCalled();
  });

  test("workspaceId decides the host: a matching name passes, another host is refused", async () => {
    const { catalog, createAgent } = createProdCatalog();
    // A peer named for a workspace on this host.
    await expect(
      catalog.executeTool("fleet_create_agent", {
        ...spawn,
        host: "Laptop",
        workspaceId: WORKSPACE_ID,
      }),
    ).rejects.toThrow(`Workspace "${WORKSPACE_ID}" is on host "local", not "macbook"`);
    expect(createAgent).not.toHaveBeenCalled();
  });

  test("cwd needs host; a peer needs cwd or workspaceId", async () => {
    const { catalog, createAgent } = createProdCatalog();
    await expect(
      catalog.executeTool("fleet_create_agent", { ...spawn, cwd: "/home/ubuntu/experiments" }),
    ).rejects.toThrow(/cwd "\/home\/ubuntu\/experiments" needs host: .*fleet_list_hosts/);
    await expect(
      catalog.executeTool("fleet_create_agent", { ...spawn, host: "macbook" }),
    ).rejects.toThrow('cwd or workspaceId is required to place the agent on host "macbook"');
    expect(createAgent).not.toHaveBeenCalled();
  });

  test("omitted host without workspaceId is placed; a named prod pins placement to this host", async () => {
    const placement = (hostName: string, rootPath: string) => ({
      kind: "project",
      serverId: `srv-${hostName}`,
      hostLabel: hostName,
      hostName,
      projectId: `prj_${hostName}`,
      projectTitle: hostName,
      rootPath,
      probability: 0.5,
    });
    const routingService = {
      describeCwd: async () => ({ isolation: "local", scratch: false }),
      suggest: async () => ({
        placement: placement("macbook", "/Users/vaibhav/projects/app"),
        alternatives: [placement("local", "/home/ubuntu/experiments")],
        isolation: "worktree",
        model: "omp:anthropic/claude-opus-5-5",
        profile: "personal",
        latencyMs: 1,
      }),
    } as unknown as RoutingService;
    const { catalog } = createProdCatalog({ routingService });

    const auto = await catalog.executeTool("fleet_create_agent", { ...spawn, dryRun: true });
    expect(auto.structuredContent).toMatchObject({
      plan: { host: "macbook", cwd: "/Users/vaibhav/projects/app" },
    });
    const pinned = await catalog.executeTool("fleet_create_agent", {
      ...spawn,
      host: "prod",
      dryRun: true,
    });
    expect(pinned.structuredContent).toMatchObject({
      plan: { host: "local", cwd: "/home/ubuntu/experiments" },
    });
  });
});

describe("buildMcpSpawnPlan", () => {
  const base = {
    serverId: "host-a",
    host: "local",
    provider: "codex/gpt-5.4",
    initialPrompt: "have a look at the flaky watcher test",
    title: "Fix the login bug",
  };

  test("a new task gets its own worktree, branch named after the ask", () => {
    expect(buildMcpSpawnPlan(base)).toMatchObject({
      provider: "codex",
      model: "gpt-5.4",
      worktree: { action: "branch-off", branchName: "fix-the-login-bug" },
    });
  });

  test("no usable title falls back to a generic branch name", () => {
    expect(buildMcpSpawnPlan({ ...base, initialPrompt: "!!!", title: "???" })).toMatchObject({
      worktree: { action: "branch-off", branchName: "dispatch" },
    });
  });

  test("isolation local and an existing workspace opt out of the worktree", () => {
    expect(buildMcpSpawnPlan({ ...base, isolation: "local" }).worktree).toBeUndefined();
    expect(
      buildMcpSpawnPlan({ ...base, workspaceId: "wks_0123456789abcdef" }).worktree,
    ).toBeUndefined();
  });

  test("native images ride the plan", () => {
    const images = [{ data: "aaa", mimeType: "image/png" }];
    expect(buildMcpSpawnPlan({ ...base, images })).toMatchObject({ images });
  });
});
