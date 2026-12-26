import { parseToolResult, type RpcMessage } from "./site.ts";
import { sseData } from "./sse.ts";

export interface PaseoAgent {
  id: string;
  name: string | null;
  title: string | null;
  host: string;
  serverId: string;
  workspaceId: string | null;
  status: string;
  archivedAt: string | null;
  updatedAt: string;
}

export interface SentPrompt {
  turnId: string | null;
  /** False: the prompt joined a turn that was already running. */
  startedTurn: boolean;
}

/** The threads a prompt comes from. The chat shows a row for them instead of the prompt. */
export interface PromptThread {
  ids: string[];
  label: string;
  artifact: { id: string; comment?: string };
}

export interface FinishedTurn {
  finished: boolean;
  lastMessage: string | null;
}

export interface Paseo {
  /** The agent with this id on any host, archived ones included. */
  findAgent(agentId: string): Promise<PaseoAgent | null>;
  /** Agents that are not archived, most recently active first. */
  activeAgents(): Promise<PaseoAgent[]>;
  sendPrompt(agentId: string, prompt: string, thread: PromptThread): Promise<SentPrompt>;
  waitForTurn(agentId: string, turnId: string): Promise<FinishedTurn>;
}

const WAIT_SECONDS = 1800;

/**
 * All the bridge may do in Paseo. A client's token opens every fleet tool and Paseo has no way to
 * narrow it, so nothing that comes from the site or an agent may choose the tool.
 */
type FleetTool = "fleet_list_agents" | "fleet_send_prompt" | "fleet_wait_agent";

/** Paseo's fleet tools on `/mcp/fleet`: the same door every bot uses, so nothing is added to the daemon. */
export class PaseoFleet implements Paseo {
  private readonly url: string;
  private readonly token: string;

  constructor(options: { url: string; token: string }) {
    this.url = options.url;
    this.token = options.token;
  }

  async findAgent(agentId: string): Promise<PaseoAgent | null> {
    const agents = await this.listAgents({ query: agentId, includeArchived: true });
    return agents.find((agent) => agent.id === agentId) ?? null;
  }

  async activeAgents(): Promise<PaseoAgent[]> {
    const agents = await this.listAgents({ limit: 200 });
    return agents
      .filter((agent) => agent.archivedAt === null)
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  }

  async sendPrompt(agentId: string, prompt: string, thread: PromptThread): Promise<SentPrompt> {
    // Not an argument: a daemon that does not know it yet shows the prompt as before.
    const meta = { "paseo/thread": thread };
    const result = await this.call("fleet_send_prompt", { agentId, prompt }, meta);
    if (result.success !== true) {
      throw new Error(`Paseo did not take the prompt: ${JSON.stringify(result).slice(0, 300)}`);
    }
    return {
      turnId: typeof result.turnId === "string" ? result.turnId : null,
      startedTurn: result.runStarted === true,
    };
  }

  async waitForTurn(agentId: string, turnId: string): Promise<FinishedTurn> {
    const result = await this.call("fleet_wait_agent", {
      agentId,
      turnId,
      timeoutSeconds: WAIT_SECONDS,
    });
    return {
      finished: result.timedOut !== true,
      lastMessage: typeof result.lastMessage === "string" ? result.lastMessage : null,
    };
  }

  private async listAgents(args: Record<string, unknown>): Promise<PaseoAgent[]> {
    const { agents } = await this.call("fleet_list_agents", args);
    return (agents ?? []) as PaseoAgent[];
  }

  private async call(
    name: FleetTool,
    args: Record<string, unknown>,
    meta?: Record<string, unknown>,
  ): Promise<Record<string, unknown>> {
    const response = await fetch(this.url, {
      method: "POST",
      headers: {
        authorization: `Bearer ${this.token}`,
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name, arguments: args, ...(meta ? { _meta: meta } : {}) },
      }),
      signal: AbortSignal.timeout((WAIT_SECONDS + 30) * 1000),
    });
    if (!response.ok || !response.body) throw new Error(`Paseo answered ${response.status}.`);
    const reply = await readReply(response, response.body);
    if (reply.error) throw new Error(reply.error.message);
    const result = reply.result as { isError?: boolean; content?: { text?: string }[] };
    if (result.isError) throw new Error(result.content?.[0]?.text ?? `${name} failed`);
    return parseToolResult(result);
  }
}

async function readReply(
  response: Response,
  body: ReadableStream<Uint8Array>,
): Promise<RpcMessage> {
  if (!response.headers.get("content-type")?.startsWith("text/event-stream")) {
    return (await response.json()) as RpcMessage;
  }
  for await (const data of sseData(body)) {
    const message = JSON.parse(data) as RpcMessage;
    if (message.id === 1) return message;
  }
  throw new Error("Paseo closed the connection without an answer.");
}
