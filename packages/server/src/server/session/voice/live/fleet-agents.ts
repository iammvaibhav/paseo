import { randomUUID } from "node:crypto";
import type { DaemonClient } from "@getpaseo/client/internal/daemon-client";
import type { VoiceAgentLinkCall } from "@getpaseo/protocol/messages";
import type { AgentTimelineItem } from "../../../agent/agent-sdk-types.js";
import type { VoiceAgentEvent, VoiceAgents, VoiceAgentState } from "./agents.js";

/** A host that does not answer in this time counts as not reachable. */
const LINK_TIMEOUT_MS = 10_000;
/** A prompt can have to start the agent first. */
const SEND_TIMEOUT_MS = 30_000;

/** The standing connection this daemon has to another host. */
export type FleetLinkClient = Pick<
  DaemonClient,
  | "isConnected"
  | "getLastServerInfoMessage"
  | "subscribeConnectionStatus"
  | "on"
  | "openVoiceAgentLink"
  | "callVoiceAgentLink"
  | "closeVoiceAgentLink"
>;

export interface FleetAgentsDeps {
  local: VoiceAgents;
  /** The connection to the host with this server id; null when this daemon has none. */
  findHost(serverId: string): FleetLinkClient | null;
  ownServerId: string | undefined;
}

/** One agent on another host, for one call: what it does arrives here, what it is asked goes there. */
class RemoteAgent {
  private readonly linkId = randomUUID();
  private readonly listeners = new Set<(event: VoiceAgentEvent) => void>();
  private readonly stops: Array<() => void>;
  private isOpen = false;
  isReachable = true;
  state: VoiceAgentState | null = null;

  constructor(
    private readonly client: FleetLinkClient,
    private readonly agentId: string,
    private readonly onReachChange: (isReachable: boolean) => void,
  ) {
    this.stops = [
      client.on("voice.agent_link.event", ({ payload }) => {
        if (payload.linkId !== this.linkId) return;
        this.state = payload.state;
        // The two daemons share this shape; the protocol passes a row's item through.
        this.publish(payload.event as VoiceAgentEvent);
      }),
      client.subscribeConnectionStatus(({ status }) => {
        if (!this.isOpen) return;
        if (status === "connected") void this.reopen();
        else if (this.isReachable) {
          this.isReachable = false;
          this.onReachChange(false);
        }
      }),
    ];
  }

  async open(): Promise<VoiceAgentState> {
    this.requireConnection();
    if (this.client.getLastServerInfoMessage()?.features?.voiceAgentLink !== true) {
      throw new Error("Paseo on the agent's host is too old for a call from another host");
    }
    const { state } = await this.client.openVoiceAgentLink(
      this.linkId,
      this.agentId,
      LINK_TIMEOUT_MS,
    );
    if (!state) throw new Error("The agent's host did not open it for the call");
    this.isOpen = true;
    this.state = state;
    return state;
  }

  async call<T>(call: VoiceAgentLinkCall): Promise<T> {
    this.requireConnection();
    // The two daemons share the result's shape; the protocol passes it through.
    const timeoutMs = call.method === "send" ? SEND_TIMEOUT_MS : LINK_TIMEOUT_MS;
    return (await this.client.callVoiceAgentLink(this.linkId, call, timeoutMs)) as T;
  }

  subscribe(listener: (event: VoiceAgentEvent) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  close(): void {
    for (const stop of this.stops) stop();
    this.listeners.clear();
    if (this.isOpen && this.client.isConnected) this.client.closeVoiceAgentLink(this.linkId);
    this.isOpen = false;
  }

  /** The other host forgot the link with the connection. What was missed is in the agent's chat. */
  private async reopen(): Promise<void> {
    try {
      await this.open();
    } catch {
      return;
    }
    this.isReachable = true;
    this.onReachChange(true);
    this.publish({ type: "state" });
  }

  private publish(event: VoiceAgentEvent): void {
    for (const listener of this.listeners) listener(event);
  }

  private requireConnection(): void {
    if (!this.client.isConnected) throw new Error("The agent's host cannot be reached right now");
  }
}

/**
 * The agents of the whole fleet, for one call. The call stays on this host with its voice model;
 * an agent elsewhere is reached over the connection the daemons keep between each other.
 */
export class FleetAgents implements VoiceAgents {
  private readonly remotes = new Map<string, RemoteAgent>();
  onReachChange?: VoiceAgents["onReachChange"];

  constructor(private readonly deps: FleetAgentsDeps) {}

  async load(agentId: string, serverId?: string): Promise<VoiceAgentState> {
    const known = this.remotes.get(agentId);
    if (known) return known.open();
    if (!serverId || serverId === this.deps.ownServerId) return this.deps.local.load(agentId);
    const client = this.deps.findHost(serverId);
    if (!client) throw new Error("The agent's host cannot be reached from the host of the call");
    const remote = new RemoteAgent(client, agentId, (isReachable) =>
      this.onReachChange?.(agentId, isReachable),
    );
    try {
      const state = await remote.open();
      this.remotes.set(agentId, remote);
      return state;
    } catch (error) {
      remote.close();
      throw error;
    }
  }

  stateOf(agentId: string): VoiceAgentState | null {
    const remote = this.remotes.get(agentId);
    return remote ? remote.state : this.deps.local.stateOf(agentId);
  }

  isRunning(agentId: string): boolean {
    const remote = this.remotes.get(agentId);
    return remote ? remote.state?.isRunning === true : this.deps.local.isRunning(agentId);
  }

  isReachable(agentId: string): boolean {
    return this.remotes.get(agentId)?.isReachable ?? true;
  }

  subscribe(agentId: string, onEvent: (event: VoiceAgentEvent) => void): () => void {
    const remote = this.remotes.get(agentId);
    return remote ? remote.subscribe(onEvent) : this.deps.local.subscribe(agentId, onEvent);
  }

  readTail: VoiceAgents["readTail"] = (agentId, limit) =>
    this.ask(
      agentId,
      (local) => local.readTail(agentId, limit),
      () => ({ method: "read_tail", limit }),
    );

  readLastMessage: VoiceAgents["readLastMessage"] = (agentId) =>
    this.ask(
      agentId,
      (local) => local.readLastMessage(agentId),
      () => ({ method: "read_last_message" }),
    );

  append(agentId: string, item: AgentTimelineItem): Promise<void> {
    return this.ask(
      agentId,
      (local) => local.append(agentId, item),
      () => ({ method: "append", item }),
    );
  }

  send: VoiceAgents["send"] = (input) =>
    this.ask(
      input.agentId,
      (local) => local.send(input),
      () => ({ method: "send", prompt: input.prompt, messageId: input.messageId }),
    );

  readBrief: VoiceAgents["readBrief"] = (agentId, budget) =>
    this.ask(
      agentId,
      (local) => local.readBrief(agentId, budget),
      () => ({ method: "read_brief", ...(budget === undefined ? {} : { budget }) }),
    );

  readTranscript: VoiceAgents["readTranscript"] = (agentId, request) =>
    this.ask(
      agentId,
      (local) => local.readTranscript(agentId, request),
      () => ({ method: "read_transcript", from: request.from, pages: [...request.pages] }),
    );

  readScreen: VoiceAgents["readScreen"] = (agentId, view) =>
    this.ask(
      agentId,
      (local) => local.readScreen(agentId, view),
      () => ({ method: "read_screen", view }),
    );

  search: VoiceAgents["search"] = (agentId, request) =>
    this.ask(
      agentId,
      (local) => local.search(agentId, request),
      () => ({ method: "search", ...request }),
    );

  close(): void {
    for (const remote of this.remotes.values()) remote.close();
    this.remotes.clear();
  }

  private ask<T>(
    agentId: string,
    here: (local: VoiceAgents) => Promise<T>,
    there: () => VoiceAgentLinkCall,
  ): Promise<T> {
    const remote = this.remotes.get(agentId);
    return remote ? remote.call<T>(there()) : here(this.deps.local);
  }
}
