import type { ChildProcessWithoutNullStreams } from "node:child_process";
import type { Logger } from "pino";
import { z } from "zod";

import { createProviderEnv, type ProviderRuntimeSettings } from "../../provider-launch-config.js";
import {
  JSONL_RPC_NO_TIMEOUT,
  JsonlRpcProcess,
  type JsonlRpcLaunch,
} from "../jsonl-rpc-process.js";
import {
  createOmpIntegrationExtensionFile,
  type OmpIntegrationExtensionFile,
} from "./integration-extension.js";
import { establishOmpProtocol } from "./protocol-session.js";
import {
  buildOmpLaunch,
  type OmpRuntime,
  type OmpRuntimeLaunch,
  type OmpRuntimeSession,
  type OmpPromptInput,
  type OmpStartSessionInput,
} from "./runtime.js";
import {
  OmpBranchMessagesResultSchema,
  OmpBranchResultSchema,
  OmpCommandsResultSchema,
  OmpEventFilterResultSchema,
  type OmpEventFilter,
  type OmpEventFilterResult,
  type OmpExtensionUiResponse,
  OmpHostToolsResultSchema,
  OmpMessagesResultSchema,
  OmpModelSchema,
  OmpModelsResultSchema,
  OmpPromptAckSchema,
  OmpRpcCommandSchema,
  OmpRuntimeEventSchema,
  parseOmpRuntimeEvent,
  OmpSessionStateSchema,
  OmpSessionStatsSchema,
  OmpSwitchSessionResultSchema,
  type OmpThinkingLevel,
  type OmpAgentMessage,
  type OmpModel,
  type OmpPromptAck,
  type OmpRpcCommand,
  type OmpRpcHostToolDefinition,
  type OmpRpcHostToolResult,
  type OmpRpcHostToolUpdate,
  type OmpRpcSlashCommand,
  type OmpRuntimeEvent,
  type OmpSessionState,
  type OmpSessionStats,
  type OmpSubagentSubscriptionLevel,
} from "./rpc-types.js";

const DEFAULT_OMP_COMMAND: [string, ...string[]] = [process.env.OMP_COMMAND ?? "omp"];
const DEFAULT_COMMANDS_RPC_NAME = "get_available_commands";

/**
 * OMP RPC timeout policy:
 * - Control-plane / accept-and-stream (`prompt`, `get_state`, `abort`, …): default 30s
 * - Blocking LLM jobs (`compact`, `handoff`): no wall-clock timeout — they finish on
 *   response, process death, or session close (`JsonlRpcProcess.failAll` / `close`).
 */
const OMP_BLOCKING_JOB_TIMEOUT_MS = JSONL_RPC_NO_TIMEOUT;

export interface OmpCliRuntimeOptions {
  logger: Logger;
  runtimeSettings?: ProviderRuntimeSettings;
  command?: [string, ...string[]];
  commandsRpcName?: "get_available_commands";
  readyTimeoutMs?: number;
  requestTimeoutMs?: number;
  spawnProcess?: (launch: OmpRuntimeLaunch) => ChildProcessWithoutNullStreams;
}

export class OmpCliRuntime implements OmpRuntime {
  private readonly command: [string, ...string[]];
  private readonly commandsRpcName: "get_available_commands";
  private readonly spawnProcess?: (launch: OmpRuntimeLaunch) => ChildProcessWithoutNullStreams;

  constructor(private readonly options: OmpCliRuntimeOptions) {
    this.command = options.command ?? DEFAULT_OMP_COMMAND;
    this.commandsRpcName = options.commandsRpcName ?? DEFAULT_COMMANDS_RPC_NAME;
    this.spawnProcess = options.spawnProcess;
  }

  async startSession(input: OmpStartSessionInput): Promise<OmpRuntimeSession> {
    // A replacing prompt goes on the command line (buildOmpLaunch); an appended one rides the
    // extension, after OMP resolves its own prompt files.
    const integrationExtension = await createOmpIntegrationExtensionFile(
      input.systemPromptMode === "replace" ? undefined : input.systemPrompt?.trim(),
    );
    let env: Record<string, string>;
    let process: JsonlRpcProcess;
    try {
      input.signal?.throwIfAborted();
      ({ env, process } = this.spawnOmp(input, integrationExtension.path));
    } catch (error) {
      await integrationExtension.cleanup();
      throw error;
    }
    const handleAbort = () => void process.close(input.signal?.reason).catch(() => undefined);
    input.signal?.addEventListener("abort", handleAbort, { once: true });
    try {
      await establishOmpProtocol(process, this.options.logger, {
        readyTimeoutMs: this.options.readyTimeoutMs,
        requestTimeoutMs: this.options.requestTimeoutMs,
      });
      input.signal?.throwIfAborted();
      return new OmpCliRuntimeSession(
        process,
        this.commandsRpcName,
        env,
        integrationExtension,
        this.options.logger,
      );
    } catch (error) {
      const startupError = error instanceof Error ? error : new Error(String(error));
      await process.close(startupError);
      await integrationExtension.cleanup();
      throw startupError;
    } finally {
      input.signal?.removeEventListener("abort", handleAbort);
    }
  }

  private spawnOmp(
    input: OmpStartSessionInput,
    extensionPath: string,
  ): { env: Record<string, string>; process: JsonlRpcProcess } {
    const launch = buildOmpLaunch({
      command: this.command,
      runtimeSettings: this.options.runtimeSettings,
      session: {
        ...input,
        extraArgs: [...(input.extraArgs ?? []), "--extension", extensionPath],
      },
    });
    const env = createProviderEnv({
      baseEnv: globalThis.process.env,
      overlays: [launch.env],
    });
    launch.env = env;
    const [command, ...args] = launch.argv;
    const processLaunch: JsonlRpcLaunch = {
      command,
      args,
      cwd: launch.cwd,
      env: launch.env,
      wrap: launch.wrap,
    };
    const spawn = this.spawnProcess;
    const process = new JsonlRpcProcess({
      launch: processLaunch,
      logger: this.options.logger,
      diagnosticName: "OMP RPC",
      defaultRequestTimeoutMs: this.options.requestTimeoutMs,
      // OMP shares a per-user daemon with every other OMP session. Signal only
      // this session's process on a graceful close; tree-signaling descendants
      // takes the daemon down and latches the other sessions' lease clients.
      // A launch wrap makes the direct child a wrapper, so a process-only signal
      // can leave the wrapped OMP alive on platforms without signal forwarding.
      // Keep the tree scope for wrapped launches; the force path still kills the
      // tree if OMP does not exit.
      gracefulSignalScope: launch.wrap ? "tree" : "process",
      ...(spawn ? { spawn: () => spawn(launch) } : {}),
    });
    return { env, process };
  }
}

class OmpCliRuntimeSession implements OmpRuntimeSession {
  private readonly subscribers = new Set<(event: OmpRuntimeEvent) => void>();
  activeBranchEntryId?: string;

  constructor(
    private readonly process: JsonlRpcProcess,
    private readonly commandsRpcName: "get_available_commands",
    private readonly launchEnvironment: Record<string, string>,
    private readonly integrationExtension: OmpIntegrationExtensionFile,
    private readonly logger: Logger,
  ) {
    process.onMessage((message) => {
      const event = parseOmpRuntimeEvent(message);
      if (event) {
        this.emit(event);
        return;
      }
      // A frame the daemon's schema rejects is dropped here with no other
      // trace. If OMP emits an event type or field shape this daemon version
      // does not know, an `agent_end` (or the whole tail of a turn) can vanish
      // and leave the agent lifecycle stuck at running. Surface it.
      this.logger.warn(
        {
          frameType: typeof message.type === "string" ? message.type : "<non-string type>",
          frameKeys: Object.keys(message).slice(0, 12),
          issue: OmpRuntimeEventSchema.safeParse(message)
            .error?.issues?.slice(0, 3)
            .map((issue) => `${issue.path.join(".")}: ${issue.message}`),
        },
        "omp.rpc.schema_drop",
      );
    });
    process.onExit(({ error, stopTimedOut }) => {
      this.emit({
        type: "process_exit",
        error: error.message,
        ...(stopTimedOut ? { stopTimedOut } : {}),
      });
    });
  }

  get environment(): Record<string, string> {
    return this.launchEnvironment;
  }

  onEvent(callback: (event: OmpRuntimeEvent) => void): () => void {
    this.subscribers.add(callback);
    return () => {
      this.subscribers.delete(callback);
    };
  }

  async prompt({ message, images, streamingBehavior }: OmpPromptInput): Promise<OmpPromptAck> {
    const { id: requestId, promise } = this.process.startRequest({
      type: "prompt",
      message,
      ...(images?.length ? { images } : {}),
      ...(streamingBehavior ? { streamingBehavior: streamingBehavior } : {}),
    });
    const ack = OmpPromptAckSchema.parse(await promise) ?? {};
    return { requestId, ...ack };
  }

  async compact(customInstructions?: string): Promise<void> {
    await this.request(
      {
        type: "compact",
        ...(customInstructions ? { customInstructions } : {}),
      },
      OMP_BLOCKING_JOB_TIMEOUT_MS,
    );
  }

  async setAutoCompaction(enabled: boolean): Promise<void> {
    await this.request({ type: "set_auto_compaction", enabled });
  }

  async abort(canRetire?: () => boolean): Promise<void> {
    await this.requestStopWork({ type: "abort" }, canRetire);
  }

  async getState(): Promise<OmpSessionState> {
    return OmpSessionStateSchema.parse(await this.request({ type: "get_state" }));
  }

  async setFastMode(enabled: boolean): Promise<{ enabled: boolean; active: boolean }> {
    const result = await this.request({ type: "set_fast_mode", enabled });
    return z.object({ enabled: z.boolean(), active: z.boolean() }).parse(result);
  }

  async getMessages(): Promise<OmpAgentMessage[]> {
    const data = OmpMessagesResultSchema.parse(await this.request({ type: "get_messages" }));
    return data.messages ?? [];
  }

  async getAvailableModels(timeoutMs?: number | null): Promise<OmpModel[]> {
    const data = OmpModelsResultSchema.parse(
      await this.request({ type: "get_available_models" }, timeoutMs),
    );
    return data.models ?? [];
  }

  async setModel(provider: string, modelId: string): Promise<OmpModel> {
    return OmpModelSchema.parse(await this.request({ type: "set_model", provider, modelId }));
  }

  async setThinkingLevel(level: OmpThinkingLevel): Promise<void> {
    await this.request({ type: "set_thinking_level", level });
  }

  async newSession(): Promise<void> {
    await this.request({ type: "new_session" });
  }

  async switchSession(sessionPath: string): Promise<void> {
    const data = OmpSwitchSessionResultSchema.parse(
      await this.request({ type: "switch_session", sessionPath }),
    );
    if (data?.cancelled === true) {
      throw new Error("OMP switch_session was cancelled");
    }
  }

  async getSessionStats(): Promise<OmpSessionStats> {
    // COMPAT(ompGetStateFallback): added in v0.1.105 — older OMP binaries
    // lack the `get_session_stats` RPC command; fall back to extracting
    // context window usage from `get_state`. Remove after 2027-01-10 once the
    // supported OMP floor includes `get_session_stats`.
    let stats: OmpSessionStats | undefined;
    try {
      stats = OmpSessionStatsSchema.parse(await this.request({ type: "get_session_stats" }));
    } catch {
      // get_session_stats not supported by this binary — will try get_state below
    }
    if (stats?.tokens == null && stats?.cost == null && stats?.contextUsage == null) {
      try {
        const state = OmpSessionStateSchema.parse(await this.request({ type: "get_state" }));
        const ctx = state.contextUsage;
        if (ctx) {
          return {
            contextUsage: {
              tokens: typeof ctx.tokens === "number" ? ctx.tokens : undefined,
              contextWindow: typeof ctx.contextWindow === "number" ? ctx.contextWindow : undefined,
            },
          };
        }
      } catch {
        // get_state also failed — nothing we can do
      }
    }
    return stats ?? {};
  }

  async getCommands(): Promise<OmpRpcSlashCommand[]> {
    const data = OmpCommandsResultSchema.parse(await this.request({ type: this.commandsRpcName }));
    return data.commands ?? [];
  }

  async setSubagentSubscription(level: OmpSubagentSubscriptionLevel): Promise<void> {
    await this.request({ type: "set_subagent_subscription", level });
  }

  async setEventFilter(filter: OmpEventFilter): Promise<OmpEventFilterResult> {
    return OmpEventFilterResultSchema.parse(
      (await this.request({ type: "set_event_filter", ...filter })) ?? {},
    );
  }

  async setHostTools(tools: OmpRpcHostToolDefinition[]): Promise<string[]> {
    const requestedNames = tools.map((tool) => tool.name);
    if (requestedNames.length === 0) {
      return await this.requestSetHostTools(tools);
    }
    let registered = await this.requestSetHostTools(tools);
    let missing = requestedNames.filter((name) => !new Set(registered).has(name));
    if (missing.length === 0) {
      return registered;
    }
    // A non-empty catalog must never register zero (or fewer) tools silently:
    // the session would run without Paseo host tools while nothing logs why.
    // Retry once — set_host_tools is idempotent (replaces the tool set) — then
    // surface what is still missing so the failure stays loud either way.
    this.logger.error(
      { requested: requestedNames, registered, missing },
      "OMP set_host_tools registered fewer tools than requested; retrying once",
    );
    registered = await this.requestSetHostTools(tools);
    missing = requestedNames.filter((name) => !new Set(registered).has(name));
    if (missing.length > 0) {
      this.logger.error(
        { requested: requestedNames, registered, stillMissing: missing },
        "OMP set_host_tools still missing tools after retry",
      );
    }
    return registered;
  }

  private async requestSetHostTools(tools: OmpRpcHostToolDefinition[]): Promise<string[]> {
    const data = OmpHostToolsResultSchema.parse(
      await this.request({ type: "set_host_tools", tools }),
    );
    return data.toolNames ?? [];
  }

  sendHostToolResult(result: OmpRpcHostToolResult): void {
    this.process.send({ ...result });
  }

  sendHostToolUpdate(update: OmpRpcHostToolUpdate): void {
    this.process.send({ ...update });
  }

  async branch(entryId: string): Promise<{ text: string }> {
    const data = OmpBranchResultSchema.parse(await this.request({ type: "branch", entryId }));
    if (data.cancelled === true) {
      throw new Error("OMP branch was cancelled");
    }
    if (typeof data.text !== "string") {
      throw new Error("OMP branch response did not include restored prompt text");
    }
    this.activeBranchEntryId = entryId;
    return { text: data.text };
  }

  async getBranchMessages(): Promise<Array<{ entryId: string; text: string }>> {
    const data = OmpBranchMessagesResultSchema.parse(
      await this.request({ type: "get_branch_messages" }),
    );
    return data.messages ?? [];
  }

  async steer(
    message: string,
    images?: Array<{ type: "image"; data: string; mimeType: string }>,
  ): Promise<void> {
    await this.request({ type: "steer", message, ...(images?.length ? { images } : {}) });
  }

  async handoff(customInstructions?: string): Promise<void> {
    await this.request(
      {
        type: "handoff",
        ...(customInstructions ? { customInstructions } : {}),
      },
      OMP_BLOCKING_JOB_TIMEOUT_MS,
    );
  }

  respondToExtensionUiRequest(id: string, response: OmpExtensionUiResponse): void {
    this.process.send({ type: "extension_ui_response", id, ...response });
  }

  cancelExtensionUiRequest(id: string): void {
    this.respondToExtensionUiRequest(id, { cancelled: true });
  }

  async close(): Promise<void> {
    try {
      await this.process.close(new Error("OMP RPC session is closed"));
    } finally {
      await this.integrationExtension.cleanup();
    }
  }

  private request(command: OmpRpcCommand, timeoutMs?: number | null): Promise<unknown> {
    return this.process.request(OmpRpcCommandSchema.parse(command), timeoutMs);
  }

  private requestStopWork(command: OmpRpcCommand, canRetire?: () => boolean): Promise<void> {
    return this.process.requestStopWork(OmpRpcCommandSchema.parse(command), { canRetire });
  }

  private emit(event: OmpRuntimeEvent): void {
    for (const subscriber of this.subscribers) {
      subscriber(event);
    }
  }
}
