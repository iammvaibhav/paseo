import type { VoiceAgentLinkCall } from "@getpaseo/protocol/messages";
import type { AgentTimelineItem } from "../../../agent/agent-sdk-types.js";
import type { SessionInboundMessage, SessionOutboundMessage } from "../../../messages.js";
import type { OwnedOperation, SessionDelivery } from "../../owned-subscriptions/index.js";
import type { VoiceAgentEvent, VoiceAgents } from "./agents.js";

type LinkRequest = Extract<
  SessionInboundMessage,
  {
    type:
      | "voice.agent_link.open.request"
      | "voice.agent_link.call.request"
      | "voice.agent_link.close.request";
  }
>;

interface AgentLink {
  agentId: string;
  owner: OwnedOperation;
}

/** What a call elsewhere needs of a row: words whole, of a step only what kind it is. */
function slim(item: AgentTimelineItem): AgentTimelineItem {
  if (item.type === "reasoning") return { type: "reasoning", text: "" };
  if (item.type !== "tool_call") return item;
  return { ...item, detail: { type: "unknown", input: null, output: null }, metadata: undefined };
}

/**
 * This host's end of `FleetAgents`: another daemon has a voice call with an agent that runs here.
 * A link ends with the call, or with the connection between the daemons.
 */
export class VoiceAgentLinks {
  private readonly links = new Map<string, AgentLink>();

  constructor(
    private readonly agents: VoiceAgents,
    private readonly delivery: SessionDelivery,
    private readonly emit: (message: SessionOutboundMessage) => void,
  ) {}

  async handle(request: LinkRequest): Promise<void> {
    const { requestId, linkId } = request;
    switch (request.type) {
      case "voice.agent_link.open.request": {
        const link = this.links.get(linkId) ?? this.start(linkId, request.agentId);
        const payload = await this.agents.load(link.agentId).then(
          (state) => ({ state, error: null }),
          (error: unknown) => ({ state: null, error: messageOf(error) }),
        );
        if (payload.error !== null) await link.owner.release();
        this.emit({ type: "voice.agent_link.open.response", payload: { requestId, ...payload } });
        return;
      }
      case "voice.agent_link.call.request": {
        const payload = await this.call(linkId, request.call).then(
          (result) => ({ result: result ?? null, error: null }),
          (error: unknown) => ({ result: null, error: messageOf(error) }),
        );
        this.emit({ type: "voice.agent_link.call.response", payload: { requestId, ...payload } });
        return;
      }
      case "voice.agent_link.close.request":
        await this.links.get(linkId)?.owner.release();
        this.emit({ type: "voice.agent_link.close.response", payload: { requestId } });
    }
  }

  private start(linkId: string, agentId: string): AgentLink {
    let sent = "";
    const stop = this.agents.subscribe(agentId, (event) => {
      const state = this.agents.stateOf(agentId);
      if (!state || !isNeeded(event)) return;
      const stamp = JSON.stringify(state);
      if (event.type === "state" && stamp === sent) return;
      sent = stamp;
      link.owner.emit({
        type: "voice.agent_link.event",
        payload: {
          linkId,
          state,
          event: event.type === "row" ? { ...event, item: slim(event.item) } : event,
        },
      });
    });
    const link: AgentLink = {
      agentId,
      owner: this.delivery.operation(
        (message) => message.type === "voice.agent_link.event",
        () => {
          stop();
          if (this.links.get(linkId) === link) this.links.delete(linkId);
        },
      ),
    };
    this.links.set(linkId, link);
    return link;
  }

  private async call(linkId: string, call: VoiceAgentLinkCall): Promise<unknown> {
    const agentId = this.links.get(linkId)?.agentId;
    if (!agentId) throw new Error("The voice call has no open link to this agent");
    const { agents } = this;
    switch (call.method) {
      case "read_tail":
        return (await agents.readTail(agentId, call.limit)).map(({ seq, item }) => ({
          seq,
          item: slim(item),
        }));
      case "read_last_message":
        return agents.readLastMessage(agentId);
      case "append":
        // The two daemons share the item's shape; the protocol passes it through.
        return agents.append(agentId, call.item as AgentTimelineItem);
      case "send":
        return agents.send({ agentId, prompt: call.prompt, messageId: call.messageId });
      case "read_brief":
        return agents.readBrief(agentId, call.budget);
      case "read_transcript":
        return agents.readTranscript(agentId, call);
      case "read_screen":
        return agents.readScreen(agentId, call.view);
      case "search":
        return agents.search(agentId, call);
    }
  }
}

/** The agent's own words come with `message_ended` and are read then, not piece by piece. */
function isNeeded(event: VoiceAgentEvent): boolean {
  return event.type !== "row" || event.item.type !== "assistant_message";
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
