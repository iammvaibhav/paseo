import { linkToAgent } from "./maker.ts";
import type { Paseo } from "./paseo.ts";
import { parseToolResult, type RpcMessage, type Site } from "./site.ts";
import type { SiteLink } from "./site-link.ts";
import type { BridgeStore } from "./store.ts";

const AGENT_ID_ARG = "paseo_agent_id";
const AGENT_ID_SCHEMA = {
  type: "string",
  description:
    "Your Paseo agent id (`$PASEO_AGENT_ID`). Always pass it when you create an artifact: it puts the artifact in your workspace's Artifacts tab and brings Vaibhav's comments to you.",
};
/** Tools that make no sense for an agent in Paseo, which shows the artifact itself. */
const HIDDEN_TOOLS: Record<string, true> = { ShowArtifact: true };
const ARTIFACT_ID = /art_[a-z0-9]+/;
/** The site's own limit for a reply. */
const REPLY_MAX_BYTES = 4096;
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
  private readonly link: SiteLink;
  private readonly paseo: Paseo;
  private readonly store: BridgeStore;
  private readonly onReply: (threadId: string) => void;
  /** "agent type" pairs whose instructions went out already. */
  private readonly instructed = new Set<string>();

  constructor(options: {
    site: Site;
    link: SiteLink;
    paseo: Paseo;
    store: BridgeStore;
    onReply: (threadId: string) => void;
  }) {
    this.site = options.site;
    this.link = options.link;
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
    if (name === "ArtifactComments" && args.action === "reply") {
      const answered = await this.answerRequest(args);
      if (answered) return { jsonrpc: "2.0", id: message.id, result: toolResult(answered) };
    }
    const sent = name === "Artifact" ? withComments(args) : args;
    const reply = (await this.site.mcp(
      { ...message, params: { ...message.params, arguments: sent } },
      protocolVersion,
    )) as RpcMessage;
    if (!reply.result || reply.result.isError) return reply;
    const result = parseToolResult(reply.result);
    if (name === "Artifact" && (args.action ?? "publish") === "publish" && !args.url) {
      const artifactId = ARTIFACT_URL.exec(String(result.url))?.[1];
      if (artifactId) {
        const note = await this.linkMaker(artifactId, agentId);
        return withNote(this.instructOnce(reply, result, agentId), note);
      }
    }
    if (name === "ArtifactComments" && args.action === "reply" && result.replied === true) {
      this.onReply((result.thread as { id?: string } | undefined)?.id ?? String(args.thread_id));
    }
    return reply;
  }

  /** A message from the Ask panel is no thread, and the site's own tool refuses a reply to it. */
  private async answerRequest(args: Record<string, unknown>): Promise<object | null> {
    const { url, thread_id: id, text } = args;
    const artifactId = ARTIFACT_ID.exec(String(url))?.[0];
    if (!artifactId || typeof id !== "string" || typeof text !== "string") return null;
    if (!text.trim() || Buffer.byteLength(text) > REPLY_MAX_BYTES) return null;
    if (!(await this.link.answer(artifactId, id, text, "done"))) return null;
    this.onReply(id);
    return { url, thread_id: id, replied: true };
  }

  /** Creating returns how to write the type, about 4,000 tokens. An agent needs that once. */
  private instructOnce(
    reply: RpcMessage,
    result: Record<string, unknown>,
    agentId: unknown,
  ): RpcMessage {
    if (typeof agentId !== "string" || typeof result.instructions !== "string") return reply;
    const pair = `${agentId} ${String(result.type_url)}`;
    if (!this.instructed.has(pair)) {
      this.instructed.add(pair);
      return reply;
    }
    const again = JSON.stringify({ action: "read", type_url: result.type_url });
    const instructions = `You have the instructions for this type from the last time you made one. To read them again: Artifact ${again}`;
    const text = JSON.stringify({ ...result, instructions });
    return { ...reply, result: { ...reply.result, content: [{ type: "text", text }] } };
  }

  /** Records who made the artifact; the note tells the agent what did not work. */
  private async linkMaker(artifactId: string, agentId: unknown): Promise<string | null> {
    const missing = `Pass ${AGENT_ID_ARG} (your $PASEO_AGENT_ID) next time: this artifact is in no workspace, and comments on it reach nobody.`;
    if (typeof agentId !== "string" || !agentId) return missing;
    const agent = await linkToAgent(
      { paseo: this.paseo, store: this.store },
      artifactId,
      agentId,
    ).catch((error: unknown) => {
      console.error(`finding agent ${agentId} failed: ${String(error)}`);
      return null;
    });
    if (!agent) return `Paseo knows no agent ${agentId}. ${missing}`;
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

function toolResult(value: object): Record<string, unknown> {
  return { content: [{ type: "text", text: JSON.stringify(value) }] };
}

function withNote(reply: RpcMessage, note: string | null): RpcMessage {
  if (!note) return reply;
  const content = (reply.result?.content ?? []) as unknown[];
  return {
    ...reply,
    result: { ...reply.result, content: [...content, { type: "text", text: note }] },
  };
}
