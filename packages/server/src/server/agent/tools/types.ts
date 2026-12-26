import type { z } from "zod";
import type { BuiltInToolGroup, DaemonPermission } from "@getpaseo/protocol/messages";
import type { ProviderPaseoToolsPolicy } from "@getpaseo/protocol/provider-config";
import type { PromptSender } from "@getpaseo/protocol/messages";

export type PaseoToolGroup = BuiltInToolGroup | "voice" | "plugin";
export type PaseoToolScope = "agent" | "top-level" | "both";

export class PaseoToolInputError extends Error {
  readonly status = 400;

  constructor(
    message: string,
    readonly issues?: z.ZodError["issues"],
  ) {
    super(message);
    this.name = "PaseoToolInputError";
  }
}

export interface PaseoToolExecutionContext {
  signal?: AbortSignal;
  sendUpdate?: (update: PaseoToolResult) => void;
  /**
   * Session-scoped tools (fleet_monitor) key their subscriptions on this.
   * The session RPC front passes the daemon session id; agent callers fall
   * back to their callerAgentId. Absent → the tool degrades gracefully.
   */
  sessionKey?: string;
  /** The remote MCP client making the call (/mcp/fleet clientName), for provenance. */
  callerClient?: string;
  /**
   * Who a fleet_create_agent / fleet_send_prompt prompt is from: the one notify target a
   * /mcp/fleet call named. Absent: the calling agent, if any.
   */
  promptSender?: PromptSender;
  /** Tells the caller the tool is still working. Absent when the caller did not ask for progress. */
  notifyProgress?: () => void;
}

export interface PaseoToolResult {
  content: Array<{ type: string; text?: string; [key: string]: unknown }>;
  structuredContent?: unknown;
  isError?: boolean;
}

export type PaseoToolOutputSchema = z.ZodRawShape | z.ZodType<Record<string, unknown>>;

export interface PaseoToolInlineImageOutput {
  /** Schema advertised to hosts whose script runtime reads only structuredContent. */
  outputSchema: PaseoToolOutputSchema;
  /** Returns structuredContent with image content block(s) projected; cannot alter content or isError. */
  projectStructuredContent(input: {
    readonly content: ReadonlyArray<PaseoToolResult["content"][number]>;
    readonly structuredContent: unknown;
  }): unknown;
}

export interface PaseoToolConfig {
  title?: string;
  description?: string;
  inputSchema?: z.ZodRawShape | z.ZodType;
  outputSchema?: PaseoToolOutputSchema;
  inlineImageOutput?: PaseoToolInlineImageOutput;
}

export interface PaseoToolDefinition extends PaseoToolConfig {
  name: string;
  description: string;
  group: PaseoToolGroup;
  scope: PaseoToolScope;
  permission: DaemonPermission;
  handler: (input: unknown, context: PaseoToolExecutionContext) => Promise<PaseoToolResult>;
}

export interface PaseoToolCatalog {
  tools: ReadonlyMap<string, PaseoToolDefinition>;
  getTool(name: string): PaseoToolDefinition | undefined;
  executeTool(
    name: string,
    input: unknown,
    context?: PaseoToolExecutionContext,
  ): Promise<PaseoToolResult>;
}

export interface PaseoToolRuntimeContext {
  callerAgentId?: string;
  /**
   * Labels of the caller when known at catalog-build time. Launch contexts
   * are built BEFORE the agent registers, so label-gated tools (verifier)
   * must read these instead of racing the registry lookup.
   */
  callerLabels?: Readonly<Record<string, string>>;
  paseoToolPolicy?: ProviderPaseoToolsPolicy;
  enableVoiceTools?: boolean;
  voiceOnly?: boolean;
}

export type PaseoToolCatalogFactory = (
  context: PaseoToolRuntimeContext,
) => PaseoToolCatalog | Promise<PaseoToolCatalog>;
