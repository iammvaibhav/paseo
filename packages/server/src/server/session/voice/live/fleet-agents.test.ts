import { EventEmitter } from "node:events";
import { afterEach, describe, expect, test, vi } from "vitest";
import type { VoiceAgentLinkCall } from "@getpaseo/protocol/messages";
import type { AgentTimelineItem } from "../../../agent/agent-sdk-types.js";
import type { SessionInboundMessage, SessionOutboundMessage } from "../../../messages.js";
import type { SessionDelivery } from "../../owned-subscriptions/index.js";
import { VoiceAgentLinks } from "./agent-links.js";
import type { VoiceAgentEvent, VoiceAgents, VoiceAgentState } from "./agents.js";
import { FleetAgents, type FleetLinkClient } from "./fleet-agents.js";

const PROD = "srv_prod";

/** The agents of one host: one agent, `wren`, whose chat and state the test sets. */
class HostAgents {
  readonly state: VoiceAgentState = {
    title: "Wren",
    project: "Home",
    provider: "omp",
    model: "opus",
    cwd: "/work",
    status: "idle",
    isRunning: false,
  };
  readonly rows: AgentTimelineItem[] = [];
  readonly sent: string[] = [];
  readonly listeners = new Set<(event: VoiceAgentEvent) => void>();
  readonly api: VoiceAgents;

  constructor(readonly host: string) {
    this.api = {
      load: async (agentId) => {
        if (agentId !== "wren") throw new Error(`Agent not found on ${host}: ${agentId}`);
        return { ...this.state };
      },
      stateOf: () => ({ ...this.state }),
      isRunning: () => this.state.isRunning,
      isReachable: () => true,
      subscribe: (_agentId, listener) => {
        this.listeners.add(listener);
        return () => this.listeners.delete(listener);
      },
      readTail: async () => this.rows.map((item, index) => ({ seq: index + 1, item })),
      readLastMessage: async () => `last words on ${host}`,
      append: async (_agentId, item) => {
        this.rows.push(item);
      },
      send: async ({ prompt }) => {
        this.sent.push(prompt);
        return "started";
      },
      readBrief: async () => ({ opening: null, latest: `chat on ${host}` }),
      readTranscript: async () => {
        throw new Error("not in this test");
      },
      readScreen: async () => {
        throw new Error("not in this test");
      },
      search: async () => {
        throw new Error("not in this test");
      },
    };
  }

  emit(event: VoiceAgentEvent): void {
    for (const listener of this.listeners) listener(event);
  }
}

/** The connection between two daemons: every message crosses as JSON, and it can drop. */
class Wire {
  private readonly events = new EventEmitter();
  private readonly releases = new Set<() => void | Promise<void>>();
  private readonly replies = new Map<string, (message: SessionOutboundMessage) => void>();
  private readonly links: VoiceAgentLinks;
  private nextId = 0;
  isConnected = true;
  features: Record<string, boolean> = { voiceAgentLink: true };

  constructor(host: HostAgents) {
    const deliver = (message: SessionOutboundMessage) => {
      if (!this.isConnected) return;
      const received = JSON.parse(JSON.stringify(message)) as SessionOutboundMessage;
      const id = "requestId" in received.payload! ? (received.payload.requestId as string) : null;
      if (id && this.replies.has(id)) this.replies.get(id)!(received);
      else this.events.emit(received.type, received);
    };
    const delivery = {
      operation: (_accepts: unknown, stop: () => void | Promise<void>) => {
        this.releases.add(stop);
        const release = async () => {
          if (this.releases.delete(stop)) await stop();
        };
        return { emit: deliver, release };
      },
    } as unknown as SessionDelivery;
    this.links = new VoiceAgentLinks(host.api, delivery, deliver);
  }

  readonly client = {
    getLastServerInfoMessage: () => ({ features: this.features }),
    subscribeConnectionStatus: (listener: (state: { status: string }) => void) => {
      this.events.on("status", listener);
      return () => this.events.off("status", listener);
    },
    on: (type: string, listener: (message: unknown) => void) => {
      this.events.on(type, listener);
      return () => this.events.off(type, listener);
    },
    openVoiceAgentLink: (linkId: string, agentId: string) =>
      this.request({ type: "voice.agent_link.open.request", linkId, agentId }),
    callVoiceAgentLink: async (linkId: string, call: VoiceAgentLinkCall) =>
      (await this.request({ type: "voice.agent_link.call.request", linkId, call })).result,
    closeVoiceAgentLink: (linkId: string) => {
      void this.request({ type: "voice.agent_link.close.request", linkId });
    },
  };

  get linkClient(): FleetLinkClient {
    const isConnected = () => this.isConnected;
    return Object.defineProperty({ ...this.client }, "isConnected", {
      get: isConnected,
    }) as unknown as FleetLinkClient;
  }

  async drop(): Promise<void> {
    this.isConnected = false;
    for (const stop of this.releases) await stop();
    this.releases.clear();
    this.events.emit("status", { status: "disconnected" });
    this.events.emit("status", { status: "connecting" });
  }

  restore(): void {
    this.isConnected = true;
    this.events.emit("status", { status: "connected" });
  }

  private async request(
    message: Record<string, unknown>,
  ): Promise<{ state?: VoiceAgentState; result?: unknown }> {
    const requestId = `r${this.nextId++}`;
    const { promise, resolve } = Promise.withResolvers<SessionOutboundMessage>();
    this.replies.set(requestId, resolve);
    const sent = JSON.parse(JSON.stringify({ ...message, requestId })) as SessionInboundMessage;
    void this.links.handle(sent as Parameters<VoiceAgentLinks["handle"]>[0]);
    const reply = (await promise) as { payload: { error?: string | null } };
    this.replies.delete(requestId);
    if (reply.payload.error) throw new Error(reply.payload.error);
    return reply.payload as { state?: VoiceAgentState; result?: unknown };
  }
}

const opened: FleetAgents[] = [];
afterEach(() => {
  for (const agents of opened.splice(0)) agents.close();
});

function fleet() {
  const here = new HostAgents("dev");
  const there = new HostAgents("prod");
  const wire = new Wire(there);
  const { linkClient } = wire;
  const agents = new FleetAgents({
    local: here.api,
    ownServerId: "srv_dev",
    findHost: (serverId) => (serverId === PROD ? linkClient : null),
  });
  opened.push(agents);
  return { here, there, wire, agents };
}

describe("FleetAgents", () => {
  test("an agent on another host is read, sent to and written to there, and one without a host here", async () => {
    const { here, there, agents } = fleet();
    expect(await agents.load("wren", PROD)).toMatchObject({ title: "Wren", isRunning: false });
    expect(await agents.readBrief("wren", 6_000)).toEqual({
      opening: null,
      latest: "chat on prod",
    });
    expect(await agents.send({ agentId: "wren", prompt: "Hi", messageId: "m1" })).toBe("started");
    await agents.append("wren", { type: "assistant_message", text: "spoken" });
    expect(there.sent).toEqual(["Hi"]);
    expect(await agents.readTail("wren", 40)).toEqual([
      { seq: 1, item: { type: "assistant_message", text: "spoken" } },
    ]);
    expect(here.sent).toEqual([]);

    const own = fleet();
    await own.agents.load("wren", "srv_dev");
    expect(await own.agents.readLastMessage("wren")).toBe("last words on dev");
  });

  test("what the agent does arrives with its state, a tool call without its details", async () => {
    const { there, agents } = fleet();
    await agents.load("wren", PROD);
    const events: Array<[VoiceAgentEvent, boolean]> = [];
    agents.subscribe("wren", (event) => events.push([event, agents.isRunning("wren")]));
    there.state.isRunning = true;
    there.state.status = "running";
    there.emit({ type: "state" });
    there.emit({ type: "state" });
    there.emit({
      type: "row",
      item: {
        type: "tool_call",
        callId: "c1",
        name: "Bash",
        status: "running",
        error: null,
        detail: { type: "shell", command: "ls", output: "x".repeat(50_000) },
      },
    });
    there.emit({ type: "message_ended", messageId: "a1" });
    expect(events.map(([event, isRunning]) => [event.type, isRunning])).toEqual([
      ["state", true],
      ["row", true],
      ["message_ended", true],
    ]);
    expect(JSON.stringify(events[1])).not.toContain("xxx");
    expect(JSON.stringify(events[1])).toContain("Bash");
  });

  test("a lost host is said once, refuses at once, and picks the agent up again when it is back", async () => {
    const { there, wire, agents } = fleet();
    const reach = vi.fn();
    agents.onReachChange = reach;
    await agents.load("wren", PROD);
    const events: VoiceAgentEvent[] = [];
    agents.subscribe("wren", (event) => events.push(event));
    there.state.isRunning = true;
    there.emit({ type: "state" });

    await wire.drop();
    expect(reach.mock.calls).toEqual([["wren", false]]);
    expect(agents.isReachable("wren")).toBe(false);
    expect(there.listeners.size).toBe(0);
    await expect(agents.readLastMessage("wren")).rejects.toThrow("cannot be reached");
    await expect(agents.load("wren", PROD)).rejects.toThrow("cannot be reached");

    // It finished while nobody could see it.
    there.state.isRunning = false;
    events.length = 0;
    wire.restore();
    await vi.waitFor(() => expect(events).toEqual([{ type: "state" }]));
    expect(agents.isRunning("wren")).toBe(false);
    expect(agents.isReachable("wren")).toBe(true);
    expect(reach.mock.calls.at(-1)).toEqual(["wren", true]);
    there.emit({ type: "message_ended", messageId: "a2" });
    expect(events.at(-1)).toEqual({ type: "message_ended", messageId: "a2" });
  });

  test("a host without a connection, one that is too old, and an unknown agent are refused", async () => {
    const { there, wire, agents } = fleet();
    await expect(agents.load("wren", "srv_unknown")).rejects.toThrow("cannot be reached");
    await expect(agents.load("nobody", PROD)).rejects.toThrow("Agent not found on prod");
    expect(there.listeners.size).toBe(0);
    wire.features = {};
    await expect(agents.load("wren", PROD)).rejects.toThrow("too old");
  });

  test("the links end with the call", async () => {
    const { there, agents } = fleet();
    await agents.load("wren", PROD);
    expect(there.listeners.size).toBe(1);
    agents.close();
    await vi.waitFor(() => expect(there.listeners.size).toBe(0));
  });
});
