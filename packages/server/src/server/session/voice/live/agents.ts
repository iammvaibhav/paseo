import type {
  AgentManager,
  AgentManagerEvent,
  ManagedAgent,
} from "../../../agent/agent-manager.js";
import type { AgentTimelineItem } from "../../../agent/agent-sdk-types.js";
import {
  type AgentHeaderInfo,
  type ConversationSearch,
  type PageReader,
  readScreen,
  readSystemTranscript,
  readTranscript,
  type ScreenRead,
  type ScreenView,
  searchConversation,
  type SystemTranscript,
  type TranscriptFrom,
  type TranscriptRead,
} from "./context.js";

/** How a prompt reached the agent: into its running turn, as a new turn, or queued behind it. */
export type RelayDelivery = "steered" | "started" | "queued";

export interface VoiceAgentState extends AgentHeaderInfo {
  /** It has a run in flight. */
  isRunning: boolean;
}

export type VoiceAgentEvent =
  /** Its state may have changed. */
  | { type: "state" }
  /** A row was written to its chat. */
  | { type: "row"; item: AgentTimelineItem }
  /** A message it wrote is complete, and all of it is in the chat. */
  | { type: "message_ended"; messageId: string }
  /** It waits for the user to approve this. */
  | { type: "needs_permission"; what: string };

export interface VoiceAgentRow {
  seq: number;
  item: AgentTimelineItem;
}

/**
 * The agents a call can be with. The voice session does not know which host an agent runs on:
 * `createLocalAgents` serves the ones here, `FleetAgents` adds the ones on other hosts.
 */
export interface VoiceAgents {
  /** Makes the agent ready for the call. `serverId` names its host when that is another one. */
  load(agentId: string, serverId?: string): Promise<VoiceAgentState>;
  /** How it stands now; null when it is not loaded. */
  stateOf(agentId: string): VoiceAgentState | null;
  isRunning(agentId: string): boolean;
  /** Its host answers; false while the connection to another host is down. */
  isReachable(agentId: string): boolean;
  subscribe(agentId: string, onEvent: (event: VoiceAgentEvent) => void): () => void;
  /** The latest rows of its chat, the newest last. Tool calls may come without their details. */
  readTail(agentId: string, limit: number): Promise<VoiceAgentRow[]>;
  readLastMessage(agentId: string): Promise<string | null>;
  append(agentId: string, item: AgentTimelineItem): Promise<void>;
  /** Sends a prompt the way a steer does: it joins a running turn or waits for it, never cancels it. */
  send(input: { agentId: string; prompt: string; messageId: string }): Promise<RelayDelivery>;
  readBrief(agentId: string, budget?: number): Promise<SystemTranscript>;
  readTranscript(
    agentId: string,
    request: { from: TranscriptFrom; pages: readonly number[] },
  ): Promise<TranscriptRead>;
  readScreen(agentId: string, view: ScreenView | null): Promise<ScreenRead>;
  search(
    agentId: string,
    request: { query: string; daysBack: number | null },
  ): Promise<ConversationSearch>;
  /** Set by the session: the host of an agent of this call was lost, or is back. */
  onReachChange?: (agentId: string, isReachable: boolean) => void;
  /** The call is over. */
  close?(): void;
}

export type LiveAgentManager = Pick<
  AgentManager,
  | "getAgent"
  | "fetchTimeline"
  | "appendTimelineItem"
  | "subscribe"
  | "hasInFlightRun"
  | "getLastAssistantMessage"
>;

export interface LocalAgentsDeps {
  agentManager: LiveAgentManager;
  /** The daemon's page store, so pages an agent showed from a file read as text; null without one. */
  pages?: PageReader | null;
  /** Loads the agent when it is not live. Never rewrites its system prompt or reloads its session. */
  loadAgent(agentId: string): Promise<ManagedAgent>;
  /** What the user calls the agent, as Paseo shows it. The running agent does not know: a title
   * given or changed later is only in its record. */
  readNames(agentId: string): Promise<AgentNames>;
  dispatchPrompt: VoiceAgents["send"];
}

export interface AgentNames {
  title: string | null;
  project: string | null;
}

function headerOf(agent: ManagedAgent, names: AgentNames | undefined): AgentHeaderInfo {
  let status: AgentHeaderInfo["status"] = "idle";
  if (agent.pendingPermissions.size > 0) status = "needs permission";
  else if (agent.lifecycle === "running") status = "running";
  return {
    title: names?.title?.trim() || agent.config.title?.trim() || null,
    project: names?.project?.trim() || null,
    provider: agent.provider,
    model: agent.config.model ?? agent.runtimeInfo?.model ?? null,
    cwd: agent.cwd,
    status,
  };
}

function eventOf(event: AgentManagerEvent): VoiceAgentEvent | null {
  if (event.type === "agent_state") return { type: "state" };
  if (event.type === "assistant_message_ended") {
    return event.isComplete ? { type: "message_ended", messageId: event.messageId } : null;
  }
  if (event.type !== "agent_stream") return null;
  const stream = event.event;
  if (stream.type === "timeline") return { type: "row", item: stream.item };
  if (stream.type === "permission_requested") {
    const { title, name } = stream.request;
    return { type: "needs_permission", what: title?.trim() || name };
  }
  return { type: "state" };
}

/** The agents of this host. */
export function createLocalAgents(deps: LocalAgentsDeps): VoiceAgents {
  const { agentManager, loadAgent } = deps;
  const pages = deps.pages ?? null;
  const namesById = new Map<string, AgentNames>();
  const isRunning = (agentId: string) => agentManager.hasInFlightRun(agentId);
  return {
    async load(agentId) {
      const [agent, names] = await Promise.all([loadAgent(agentId), deps.readNames(agentId)]);
      namesById.set(agentId, names);
      return { ...headerOf(agent, names), isRunning: isRunning(agentId) };
    },
    stateOf(agentId) {
      const agent = agentManager.getAgent(agentId);
      return agent
        ? { ...headerOf(agent, namesById.get(agentId)), isRunning: isRunning(agentId) }
        : null;
    },
    isRunning,
    isReachable: () => true,
    subscribe: (agentId, onEvent) =>
      agentManager.subscribe(
        (event) => {
          const own = eventOf(event);
          if (own) onEvent(own);
        },
        { agentId, replayState: false },
      ),
    readTail: async (agentId, limit) =>
      (await agentManager.fetchTimeline(agentId, { direction: "tail", limit })).rows,
    readLastMessage: (agentId) => agentManager.getLastAssistantMessage(agentId),
    async append(agentId, item) {
      // An idle agent can be unloaded during the call; its chat only takes rows while loaded.
      if (!agentManager.getAgent(agentId)) await loadAgent(agentId);
      await agentManager.appendTimelineItem(agentId, item);
    },
    send: (input) => deps.dispatchPrompt(input),
    readBrief: (agentId, budget) => readSystemTranscript(agentManager, pages, agentId, budget),
    readTranscript: (agentId, request) => readTranscript(agentManager, pages, agentId, request),
    readScreen: (agentId, view) => readScreen(agentManager, pages, agentId, view),
    search: (agentId, request) => searchConversation(agentManager, agentId, request),
  };
}
