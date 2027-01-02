import type { Logger } from "pino";

import {
  addModelVisibleStructuredContent,
  serializePaseoToolInputParameters,
} from "../../tools/paseo-tool-serialization.js";
import type { PaseoToolCatalog, PaseoToolResult } from "../../tools/types.js";
import type { OmpRuntimeSession } from "./runtime.js";
import type { OmpMcpBridge } from "./mcp-bridge.js";
import {
  OmpRpcHostToolCallRequestSchema,
  OmpRpcHostToolCancelRequestSchema,
  OmpRpcHostToolUpdateSchema,
  type OmpAgentToolResult,
  type OmpRpcHostToolCallRequest,
  type OmpRpcHostToolDefinition,
  type OmpRpcHostToolResult,
  type OmpRpcHostToolUpdate,
} from "./rpc-types.js";

interface PendingOmpHostToolCall {
  controller: AbortController;
  canceled: boolean;
}

interface OmpHostToolRouterInput {
  runtimeSession: OmpRuntimeSession;
  catalog?: PaseoToolCatalog;
  bridge?: OmpMcpBridge;
  logger: Logger;
}

/**
 * Paseo tools every agent reaches for, kept as full top-level definitions.
 * Fleet memory belongs here: agents are told to search it before non-trivial
 * work and to record decisions, and a tool listed only by name rarely gets
 * called. The rest (browser, terminals, workspace scripts, permissions,
 * workspaces…) are rare, so omp lists them by name under `xd://` and an agent
 * reads a definition only when it needs one, which keeps their schemas out of
 * every prompt. This only sets how a tool loads: the provider's `paseoTools`
 * policy still decides whether it is in the catalog at all.
 */
const ESSENTIAL_PASEO_TOOLS: Record<string, true> = {
  report_status: true,
  topic: true,
  show_page: true,
  preview_page: true,
  fleet_move_agent: true,
  memory_search: true,
  memory_get: true,
  memory_write: true,
  request_secure_input: true,
  release_secure_input: true,
  show_secret: true,
  revoke_secret: true,
  // The user waits in a thread for this call, and its text is shown while the model writes it.
  reply_to_thread: true,
};

export function serializeOmpHostTools(catalog: PaseoToolCatalog): OmpRpcHostToolDefinition[] {
  return [...catalog.tools.values()].map((tool) => {
    const definition: OmpRpcHostToolDefinition = {
      name: tool.name,
      description: tool.description,
      loadMode: Object.hasOwn(ESSENTIAL_PASEO_TOOLS, tool.name) ? "essential" : "discoverable",
      parameters: serializePaseoToolInputParameters(tool),
    };
    if (tool.title) {
      definition.label = tool.title;
    }
    return definition;
  });
}

export async function setOmpHostTools(
  runtimeSession: OmpRuntimeSession,
  catalog: PaseoToolCatalog,
): Promise<string[]> {
  return await runtimeSession.setHostTools(serializeOmpHostTools(catalog));
}

/**
 * True when `registered` already contains exactly the tool names `catalog`
 * would serialize (order-independent). Lets a pool-eligible create skip
 * re-registering a pooled process's host tools when the pool seeded it with
 * the same (always-unfiltered) catalog at fill time.
 */
export function paseoToolNamesMatch(
  registered: ReadonlySet<string> | null,
  catalog: PaseoToolCatalog | undefined,
): boolean {
  if (!registered) {
    return !catalog;
  }
  if (!catalog) {
    return registered.size === 0;
  }
  if (registered.size !== catalog.tools.size) {
    return false;
  }
  for (const name of catalog.tools.keys()) {
    if (!registered.has(name)) {
      return false;
    }
  }
  return true;
}

export function handleOmpHostToolRuntimeEvent(
  event: unknown,
  router: OmpHostToolRouter | undefined,
  runtimeSession: OmpRuntimeSession,
  logger: Logger,
): boolean {
  if (!isRecord(event) || typeof event.type !== "string" || !isOmpHostToolEventType(event.type)) {
    return false;
  }

  const call = OmpRpcHostToolCallRequestSchema.safeParse(event);
  if (call.success) {
    if (!router) {
      sendMissingCatalogResult(runtimeSession, call.data);
      return true;
    }
    router.handleCall(call.data);
    return true;
  }

  const cancel = OmpRpcHostToolCancelRequestSchema.safeParse(event);
  if (cancel.success) {
    router?.handleCancel(cancel.data.targetId);
    return true;
  }

  const update = OmpRpcHostToolUpdateSchema.safeParse(event);
  if (update.success) {
    logger.debug({ id: update.data.id }, "Ignoring unexpected inbound OMP host tool update");
    return true;
  }

  logger.debug({ event }, "Dropped malformed OMP host tool frame");
  return true;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function sendMissingCatalogResult(
  runtimeSession: OmpRuntimeSession,
  request: OmpRpcHostToolCallRequest,
): void {
  runtimeSession.sendHostToolResult(
    toOmpHostToolErrorResult(
      request.id,
      `Host tool "${request.toolName}" was called before Paseo tools were registered`,
    ),
  );
}

function isOmpHostToolEventType(type: string): boolean {
  return type === "host_tool_call" || type === "host_tool_cancel" || type === "host_tool_update";
}

export class OmpHostToolRouter {
  private readonly runtimeSession: OmpRuntimeSession;
  private readonly catalog?: PaseoToolCatalog;
  readonly bridge?: OmpMcpBridge;
  private readonly logger: Logger;
  private readonly pendingCalls = new Map<string, PendingOmpHostToolCall>();
  private readonly idleWaiters = new Set<() => void>();

  constructor(input: OmpHostToolRouterInput) {
    this.runtimeSession = input.runtimeSession;
    this.catalog = input.catalog;
    this.bridge = input.bridge;
    this.logger = input.logger;
  }

  async register(): Promise<string[]> {
    return await this.runtimeSession.setHostTools([
      ...(this.catalog ? serializeOmpHostTools(this.catalog) : []),
      ...(this.bridge?.definitions ?? []),
    ]);
  }

  handleCall(request: OmpRpcHostToolCallRequest): void {
    const entry: PendingOmpHostToolCall = {
      controller: new AbortController(),
      canceled: false,
    };
    this.pendingCalls.set(request.id, entry);
    void this.executeCall(request, entry).catch((error: unknown) => {
      this.logger.warn({ err: error, toolName: request.toolName }, "OMP host tool call failed");
    });
  }

  handleCancel(targetId: string): void {
    const pending = this.pendingCalls.get(targetId);
    if (!pending) {
      return;
    }
    pending.canceled = true;
    pending.controller.abort(new Error(`OMP host tool call ${targetId} cancelled`));
  }

  clear(): void {
    for (const pending of this.pendingCalls.values()) {
      pending.canceled = true;
      pending.controller.abort(new Error("OMP session closed"));
    }
    this.pendingCalls.clear();
    this.resolveIdleWaiters();
  }

  async close(): Promise<void> {
    this.clear();
    await this.bridge?.close();
  }

  waitForIdle(): Promise<void> {
    if (this.pendingCalls.size === 0) return Promise.resolve();
    return new Promise((resolve) => this.idleWaiters.add(resolve));
  }

  private async executeCall(
    request: OmpRpcHostToolCallRequest,
    entry: PendingOmpHostToolCall,
  ): Promise<void> {
    try {
      const result = this.bridge?.tool(request.toolName)
        ? await this.bridge.execute(request.toolName, request.arguments, entry.controller.signal)
        : ((await this.catalog?.executeTool(request.toolName, request.arguments, {
            signal: entry.controller.signal,
            sendUpdate: (update) => {
              if (entry.canceled || entry.controller.signal.aborted) {
                return;
              }
              this.sendUpdate(request.id, update);
            },
          })) ?? {
            content: [{ type: "text", text: `Unknown host tool: ${request.toolName}` }],
            isError: true,
          });
      if (entry.canceled || entry.controller.signal.aborted) {
        return;
      }
      this.runtimeSession.sendHostToolResult(toOmpHostToolResult(request.id, result));
    } catch (error) {
      if (entry.canceled || entry.controller.signal.aborted) {
        return;
      }
      this.runtimeSession.sendHostToolResult(toOmpHostToolErrorResult(request.id, error));
    } finally {
      this.pendingCalls.delete(request.id);
      this.resolveIdleWaiters();
    }
  }

  private resolveIdleWaiters(): void {
    if (this.pendingCalls.size > 0) return;
    for (const resolve of this.idleWaiters) resolve();
    this.idleWaiters.clear();
  }

  private sendUpdate(callId: string, result: PaseoToolResult): void {
    const update: OmpRpcHostToolUpdate = {
      type: "host_tool_update",
      id: callId,
      partialResult: toOmpAgentToolResult(addModelVisibleStructuredContent(result)),
    };
    this.runtimeSession.sendHostToolUpdate(update);
  }
}

function toOmpHostToolResult(id: string, result: PaseoToolResult): OmpRpcHostToolResult {
  const modelVisibleResult = addModelVisibleStructuredContent(result);
  const mappedResult = toOmpAgentToolResult(modelVisibleResult);
  return {
    type: "host_tool_result",
    id,
    result: mappedResult,
    ...(modelVisibleResult.isError !== undefined ? { isError: modelVisibleResult.isError } : {}),
  };
}

function toOmpHostToolErrorResult(id: string, error: unknown): OmpRpcHostToolResult {
  return {
    type: "host_tool_result",
    id,
    result: {
      content: [{ type: "text", text: error instanceof Error ? error.message : String(error) }],
      details: {},
      isError: true,
    },
    isError: true,
  };
}

function toOmpAgentToolResult(result: PaseoToolResult): OmpAgentToolResult {
  const mapped: OmpAgentToolResult = {
    content: result.content.map((item) => ({ ...item })),
  };
  if (result.structuredContent !== undefined) {
    mapped.details = result.structuredContent;
  }
  if (result.isError !== undefined) {
    mapped.isError = result.isError;
  }
  return mapped;
}
