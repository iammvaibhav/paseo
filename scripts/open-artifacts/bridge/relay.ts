import type { Paseo } from "./paseo.ts";
import { parseToolResult, type RpcMessage, type Site } from "./site.ts";
import type { BridgeStore } from "./store.ts";

const AGENT_ID_ARG = "paseo_agent_id";
const AGENT_ID_SCHEMA = {
  type: "string",
  description:
    "Your Paseo agent id (`$PASEO_AGENT_ID`). Always pass it when you create an artifact: it puts the artifact in your workspace's Artifacts tab and brings Vaibhav's comments to you.",
};
/** Tools that make no sense for an agent in Paseo, which shows the artifact itself. */
const HIDDEN_TOOLS: Record<string, true> = { ShowArtifact: true };
const ARTIFACT_URL = /open-artifacts:\/\/artifact\/(art_[a-z0-9]+)/;

interface Tool {
  name: string;
  inputSchema: { properties?: Record<string, unknown> };
}

/**
 * The site's own MCP tools for agents, unchanged except for one extra argument that says which
 * Paseo agent is calling. The bridge holds the site's sign-in, so agents need only its token.
 */
export class Relay {
  private readonly site: Site;
  private readonly paseo: Paseo;
  private readonly store: BridgeStore;
  private readonly onReply: (threadId: string) => void;

  constructor(options: {
    site: Site;
    paseo: Paseo;
    store: BridgeStore;
    onReply: (threadId: string) => void;
  }) {
    this.site = options.site;
    this.paseo = options.paseo;
    this.store = options.store;
    this.onReply = options.onReply;
  }

  async handle(message: RpcMessage, protocolVersion?: string): Promise<unknown> {
    if (message.method === "tools/list") {
      const reply = (await this.site.mcp(message, protocolVersion)) as RpcMessage;
      const tools = (reply.result?.tools ?? []) as Tool[];
      return { ...reply, result: { ...reply.result, tools: tools.flatMap(describeTool) } };
    }
    if (message.method === "tools/call") return this.callTool(message, protocolVersion);
    return this.site.mcp(message, protocolVersion);
  }

  private async callTool(message: RpcMessage, protocolVersion?: string): Promise<unknown> {
    const { name, arguments: given = {} } = message.params as {
      name: string;
      arguments?: Record<string, unknown>;
    };
    const { [AGENT_ID_ARG]: agentId, ...args } = given;
    const sent = name === "Artifact" ? withComments(args) : args;
    const reply = (await this.site.mcp(
      { ...message, params: { ...message.params, arguments: sent } },
      protocolVersion,
    )) as RpcMessage;
    if (!reply.result || reply.result.isError) return reply;
    const result = parseToolResult(reply.result);
    if (name === "Artifact" && (args.action ?? "publish") === "publish" && !args.url) {
      const artifactId = ARTIFACT_URL.exec(String(result.url))?.[1];
      if (artifactId) return withNote(reply, await this.linkMaker(artifactId, agentId));
    }
    if (name === "ArtifactComments" && args.action === "reply" && result.replied === true) {
      this.onReply((result.thread as { id?: string } | undefined)?.id ?? String(args.thread_id));
    }
    return reply;
  }

  /** Records who made the artifact; the note tells the agent what did not work. */
  private async linkMaker(artifactId: string, agentId: unknown): Promise<string | null> {
    const missing = `Pass ${AGENT_ID_ARG} (your $PASEO_AGENT_ID) next time: this artifact is in no workspace, and comments on it reach nobody.`;
    if (typeof agentId !== "string" || !agentId) return missing;
    const agent = await this.paseo.findAgent(agentId).catch((error: unknown) => {
      console.error(`finding agent ${agentId} failed: ${String(error)}`);
      return null;
    });
    if (!agent) return `Paseo knows no agent ${agentId}. ${missing}`;
    this.store.addLink({
      artifactId,
      agentId: agent.id,
      agentName: agent.title ?? agent.name,
      serverId: agent.serverId,
      host: agent.host,
      workspaceId: agent.workspaceId,
    });
    return null;
  }
}

function describeTool(tool: Tool): Tool[] {
  if (HIDDEN_TOOLS[tool.name]) return [];
  const properties = { ...tool.inputSchema.properties, [AGENT_ID_ARG]: AGENT_ID_SCHEMA };
  return [{ ...tool, inputSchema: { ...tool.inputSchema, properties } }];
}

/** A page takes comments only when it declares them. Vaibhav must be able to comment on every one. */
function withComments(args: Record<string, unknown>): Record<string, unknown> {
  const { capabilities, type_url: typeUrl, url } = args;
  const createsPage = !url && typeof typeUrl === "string" && typeUrl.endsWith("/page");
  if (!createsPage && !capabilities) return args;
  return { ...args, capabilities: { comments: true, ...(capabilities as object | undefined) } };
}

function withNote(reply: RpcMessage, note: string | null): RpcMessage {
  if (!note) return reply;
  const content = (reply.result?.content ?? []) as unknown[];
  return {
    ...reply,
    result: { ...reply.result, content: [...content, { type: "text", text: note }] },
  };
}
