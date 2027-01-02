import type { ComposerDefaults } from "@getpaseo/protocol/composer-preferences";
import { createRealpathAwarePathMatcher } from "../utils/path.js";
import { unarchiveWorkspaceAgents } from "./workspace-archive-service.js";
import { createRestartRecovery, createResumeDispatch } from "./agent/restart-recovery/index.js";
import { createChangeRequestWatches } from "./agent/change-request-watches/index.js";
import { createIdleRuntimeCleanup } from "./agent/idle-runtime-cleanup/index.js";
import {
  agentSubscriptionsSchema,
  awaitResumedRun,
  createAgentSubscriptions,
  createSqliteAgentSubscriptionStore,
  createSubscriptionObservation,
} from "./agent/agent-subscriptions/index.js";
import {
  agentMessageQueueSchema,
  createSqliteAgentMessageQueueStore,
  type AgentMessageDelivery,
  type AgentMessageQueueStore,
} from "./agent/agent-messages/index.js";
import type { AgentQueueBackend } from "./session/agent-queue-source.js";
import {
  connectWorkspaceGitToRuntimeStore,
  createWorkspaceRuntimeStore,
} from "./workspace-runtime-store/index.js";
import type { PluginRegistries } from "@getpaseo/protocol/plugin-registry";
import {
  authenticateAndResolve,
  runAccessAdmission,
  sanitizeAccessHeaders,
} from "./plugins/access-policy.js";
import { resolvePluginActorAccount } from "./plugins/access-audit.js";
import { describeHookWorkspace } from "./plugins/lifecycle/index.js";
import express, { type RequestHandler } from "express";
import { createServer as createHTTPServer, type IncomingMessage, type ServerResponse } from "http";
import { constants, mkdirSync } from "fs";
import { mkdir, open, rm, stat } from "fs/promises";
import { buildProjectReadme, ensureGitRepository } from "./project-directory-service.js";
import { RoutingService } from "./routing/routing-service.js";
import { AgentSearchService } from "./agent-search/agent-search-service.js";
import {
  unarchiveAgentOnThisHost,
  type UnarchiveAgent,
} from "./agent/tools/fleet-unarchive-tools.js";
import { EventLoopFreezeLog } from "./event-loop-freeze-log.js";
import { fetchLaunchBrief } from "./mission-control/run-records.js";
import {
  getCachedHostMachineKind,
  primeHostMachineKind,
  type HostMachineKind,
} from "./host-machine-kind.js";
import { getHostName } from "./host-name.js";
import { applyWindowsNoDefaultCurrentDirectoryInExePath } from "./paseo-env.js";
import path from "node:path";
import { z } from "zod";
import type { Logger } from "pino";

import { networkInterfaces } from "node:os";
import { createItsaplanWebhookUrl } from "./itsaplan/webhook-url.js";
import {
  createDaemonListeners,
  parseListenString,
  formatListenTarget,
  splitListen,
  type ListenTarget,
  type TailscaleNetwork,
} from "./listeners.js";
export { parseListenString, formatListenTarget, type ListenTarget } from "./listeners.js";
import {
  createLoopbackAgentEndpoint,
  isLoopbackRemoteAddress,
  type LoopbackAgentEndpoint,
} from "./loopback-agent-endpoint.js";

function resolveBoundListenTarget(
  listenTarget: ListenTarget,
  httpServer: ReturnType<typeof createHTTPServer>,
): ListenTarget {
  if (listenTarget.type !== "tcp") {
    return listenTarget;
  }

  const address = httpServer.address();
  if (!address || typeof address === "string") {
    throw new Error("HTTP server did not expose a TCP address after listening");
  }

  return {
    type: "tcp",
    host: listenTarget.host,
    port: address.port,
  };
}

export async function fanOutReconciledWorkspaceUpdates(input: {
  sessions: Iterable<{
    syncWorkspaceGitObserversForExternalWorkspaceIds(workspaceIds: Iterable<string>): Promise<void>;
    emitWorkspaceUpdatesForExternalWorkspaceIds(workspaceIds: Iterable<string>): Promise<void>;
  }>;
  workspaceIds: readonly string[];
  logger: Pick<Logger, "warn">;
}): Promise<void> {
  await Promise.all(
    Array.from(input.sessions, async (session) => {
      try {
        await session.syncWorkspaceGitObserversForExternalWorkspaceIds(input.workspaceIds);
      } catch (error) {
        input.logger.warn(
          { err: error },
          "Failed to sync workspace Git observers after reconciliation",
        );
      }
      try {
        await session.emitWorkspaceUpdatesForExternalWorkspaceIds(input.workspaceIds);
      } catch (error) {
        input.logger.warn({ err: error }, "Failed to emit workspace updates after reconciliation");
      }
    }),
  );
}

import { VoiceAssistantWebSocketServer, isDaemonOriginAllowed } from "./websocket-server.js";
import { WorkspaceSetupRuntime } from "./workspace-setup-runtime.js";
import { createWorkspaceLabelService } from "./workspace-labels/index.js";
import { createChangeRequestRouter } from "../services/change-request-router.js";
import { createForgeService } from "../services/forge-registry.js";
import { createForgeResolver } from "../services/forge-resolver.js";
import { createGitHubService } from "../services/github-service.js";
import { createPaseoWorktree as createRegisteredPaseoWorktree } from "./paseo-worktree-service.js";
import { WarmWorktreePoolManager } from "./warm-worktree-pool.js";
import { createWorkspaceProvisioningService } from "./session/workspace-provisioning/workspace-provisioning-service.js";
import { createWorkspaceRecoveryService } from "./session/workspace-recovery/workspace-recovery-service.js";
import { createPaseoWorktreeWorkflow } from "./worktree-session.js";
import { DownloadTokenStore } from "./file-download/token-store.js";
import { streamDirectoryAsZip } from "./file-download/zip-directory.js";
import { formatAttachmentContentDisposition } from "./file-download/content-disposition.js";
import type { OpenAiSpeechProviderConfig } from "./speech/providers/openai/config.js";
import type { FishSpeechProviderConfig } from "./speech/providers/fish/config.js";
import type { LocalSpeechProviderConfig } from "./speech/providers/local/config.js";
import type { RequestedSpeechProviders } from "./speech/speech-types.js";
import { createSpeechService, type SpeechService } from "./speech/speech-runtime.js";
import { createSpeechSettingsOwner } from "./speech/speech-settings.js";
import { AgentManager } from "./agent/agent-manager.js";
import { createTranscriptSearchService } from "./search/service.js";
import { MemoryService } from "./memory/service.js";
import { AgentProjector } from "./agent/agent-projections.js";
import {
  createStoredAgentTimeline,
  timelineSchema,
  type AgentTimeline,
} from "./agent/timeline/index.js";
import { openDaemonDatabase, type DaemonDatabase } from "./database/index.js";
import { planUsageSchema } from "../services/quota-fetcher/history.js";
import { creationStoreSchema } from "./creation/index.js";
import { messageReceiptsSchema } from "./message-receipts/index.js";
import { AgentStorage, agentStorageSchema, type StoredAgentRecord } from "./agent/agent-storage.js";
import { createAgentMcpServer, createPaseoMcpServer } from "./agent/mcp-server.js";
import { AccessService, accessSchema } from "./access/index.js";
import { mcpServerSchema, PaseoMcpServer } from "./mcp-server/index.js";
import { OWNER_PERMISSIONS } from "./authorization/index.js";
import {
  createFleetMcpServer,
  createFleetMcpWaitForAgent,
  FleetMcpNotifyArmRequestSchema,
  type FleetMcpNotifyArmRequest,
  type FleetMcpNotifyArmResult,
} from "./mcp-fleet/fleet-mcp-server.js";
import { authenticateRemoteMcpClient } from "./mcp-fleet/auth.js";
import { createMcpJsonBodyParser } from "./mcp-fleet/json-body.js";
import { ChunkedUploadSessions, FileUploadStore } from "./file-upload/index.js";
import {
  createMcpFinishLocalAgents,
  createMcpFinishNotifier,
  type McpAgentDelivery,
  type McpNotifyTarget,
  type McpNotifyTargetRef,
  type McpWebhookTarget,
} from "./mcp-fleet/finish-notifier.js";
import {
  createPersistentNotify,
  PERSISTENT_NOTIFY_CLIENT,
  persistentTargetRef,
} from "./mcp-fleet/persistent-notify.js";
import { createAgentWatchService } from "./agent-watches/service.js";
import { TopicService } from "./topics/service.js";
import { topicsSchema } from "./topics/store.js";
import { executeFleetToolOnPeer } from "./agent/tools/fleet-wait.js";
import { resolveVaultSecret, warmVaultSecrets } from "./secrets/vault-secret.js";
import {
  createPaseoToolCatalog,
  createPaseoAgentToolManifest,
  type PaseoToolHostDependencies,
} from "./agent/tools/paseo-tools.js";
import { sendPromptToAgent, unarchiveAgentState } from "./agent/agent-prompt.js";
import type { PaseoToolCatalog, PaseoToolRuntimeContext } from "./agent/tools/types.js";
import { providerInstancesSchema } from "./agent/provider-instances/index.js";
import { createAgentProviderRuntime } from "./agent/provider-runtime.js";
import { PROVIDER_BACKGROUND_REFRESH_INTERVAL_MS } from "./agent/provider-refresh-schedule.js";
import { bootstrapWorkspaceRegistries } from "./workspace-registry-bootstrap.js";
import { SqliteWorkspaceRegistry, workspaceRegistrySchema } from "./sqlite-workspace-registry.js";
import { WorkspaceReconciliationService } from "./workspace-reconciliation-service.js";
import {
  FileBackedProjectRegistry,
  resolveProjectDisplayName,
  resolveWorkspaceDisplayName,
  type WorkspaceArchiveContext,
} from "./workspace-registry.js";
import { CheckoutDiffManager } from "./checkout-diff-manager.js";
import { BaseCheckoutSyncService } from "./base-checkout-sync.js";
import { IdleCloseOmpService } from "./idle-close/index.js";
import { KeepAwakeService } from "./keep-awake/index.js";
import { MissionControlService, NOTIFY_ARM_PEER_TOOL } from "./mission-control/service.js";
import { getItsaplanIssueIdFromLabels } from "./itsaplan/index.js";
import { buildFleetContextData } from "./mission-control/context.js";
import { resolveWorktreeDefaultBranch } from "./worktree-default-branch.js";
import { CentralMissionControlConfigStore } from "./mission-control/config.js";
import { AgentNamingService } from "./mission-control/naming.js";
import { runIdentityBackfill } from "./mission-control/backfill.js";
import {
  createDocThreadsJsonParser,
  createDocThreadsRouter,
  openDocThreads,
  type DocThreadsService,
} from "./doc-threads/index.js";
import { openFleetBrowser } from "./fleet-browser/index.js";
import {
  archiveOrphanedItsaplanBoards,
  attachItsaplanProjectSync,
  createItsaplanResyncRouteHandler,
  createItsaplanWebhookRouteHandler,
  ItsaplanBridge,
  ItsaplanProjectStore,
  ItsaplanReconcileService,
  resolveItsaplanConfig,
  runItsaplanProjectResync,
  type ItsaplanCentralConfig,
} from "./itsaplan/index.js";
import { PeerManager } from "./peers/peer-manager.js";
import { DaemonConfigStore, type MutableDaemonConfig } from "./daemon-config-store.js";
import {
  resolveDaemonToolsFromConfigOptions,
  resolveDaemonToolsFromMutableConfig,
  type ResolvedDaemonToolsConfig,
} from "./tools-config.js";
import { createOrchestrationSkills } from "./orchestration-skills/index.js";
import {
  resolveRelayLaunchSources,
  resolveReloadableConfig,
  resolveListenAddress,
  type ListenOverrideSource,
  type ResolvedDaemonSettings,
  type CliConfigOverrides,
} from "./config.js";
import { isPaseoToolPolicyEnabled, resolvePaseoToolPolicy } from "./agent/paseo-tool-policy.js";
import { BrowserToolsBroker } from "./browser-tools/broker.js";
import { DaemonConfigBrowserToolsPolicy } from "./browser-tools/policy.js";
import { PagePreviewBrowser } from "./page-tools/preview-browser.js";
import { PagePortProxy } from "./page-tools/port-proxy.js";
import { PageStore } from "./page-tools/page-store.js";
import { SecretCardService } from "./secret-card/secret-card-service.js";
import { resolveSecureInputRoot, SecureInputService } from "./secure-input/secure-input-service.js";
import { WorkspaceGitServiceImpl } from "./workspace-git-service.js";
import { findWorkspaceIdForPath } from "./resolve-workspace-id-for-path.js";
import {
  archivePersistedWorkspaceRecord,
  killTerminalsForWorkspace,
  type ActiveWorkspaceRef,
  type ArchiveDependencies,
} from "./workspace-archive-service.js";
import { WorkspaceArchiveOperations } from "./workspace-archive-operations.js";
import {
  createWorkspaceArchive,
  formatArchiveWarningsSummary,
  type WorkspaceArchive,
  type WorkspaceArchiveFactory,
} from "./workspace-archive/index.js";
import { setupAutoArchiveOnMerge } from "./auto-archive-on-merge/index.js";
import { wrapSessionMessage, type SessionOutboundMessage } from "./messages.js";
import type { TerminalManager } from "../terminal/terminal-manager.js";
import { startWorkerTerminalManager } from "../terminal/worker-terminal-manager.js";
import { withTerminalCreateHook } from "../terminal/terminal-create-hook.js";
import { cleanupLegacyTerminalAgentHooks } from "../terminal/agent-hooks/cleanup-legacy-hooks.js";
import { daemonKeyFingerprint, loadOrCreateDaemonKeyPair } from "./daemon-keypair.js";
import { createRelayControl } from "./relay-control.js";
import { createRelayRuntime } from "./relay-runtime.js";
import { resolveRelayLocks, resolveRelayRuntimeConfig } from "./relay-settings.js";
import { admitSecuredRelaySocket } from "./websocket/secure-relay-ingress.js";
import type { PushNotifications } from "./push/index.js";
import { getOrCreateServerId } from "./server-id.js";
import { resolveDaemonVersion } from "./daemon-version.js";
import type { AgentClient, AgentProvider } from "./agent/agent-sdk-types.js";
import type {
  AgentProfile,
  AgentSkillSelection,
  FirstAgentContext,
  PluginSource,
  TerminalProfile,
} from "@getpaseo/protocol/messages";
import type {
  AgentProviderRuntimeSettingsMap,
  ProviderOverride,
} from "./agent/provider-launch-config.js";
import {
  loadPersistedConfig,
  type PersistedConfig,
  type RemoteMcpClient,
} from "./persisted-config.js";
import { releaseWorkspaceServicePortPlan } from "./workspace-service-port-registry.js";
import { FileObserver } from "./file-explorer/observer.js";
import { ProjectConfigStore } from "../utils/paseo-config-file.js";
import { ScriptHealthMonitor } from "./script-health-monitor.js";
import { createScriptStatusEmitter } from "./script-status-projection.js";
import { WorkspaceScriptRuntimeStore } from "./workspace-script-runtime-store.js";
import { createWorkspaceScriptsService } from "./session/workspace-scripts/workspace-scripts-service.js";
import {
  assertWorkspaceAutomationAllowedForWorkspace,
  isCheckoutUntrusted,
} from "./workspace-automation-gate.js";
import { spawnWorkspaceScript } from "./worktree-bootstrap.js";
import {
  createManagedProcessRegistry,
  createSystemManagedProcessTable,
  type ManagedProcessRegistry,
} from "./managed-processes/managed-processes.js";
import { terminateWithTreeKill } from "../utils/tree-kill.js";
import { withTimeout } from "../utils/promise-timeout.js";
import { isHostnameAllowed, type HostnamesConfig } from "./hostnames.js";
import {
  createFleetHostResolver,
  fleetHostNamesFromConfig,
  LOCAL_FLEET_HOST,
} from "./peers/fleet-hosts.js";
import {
  createRequireBearerMiddleware,
  extractHttpBearerToken,
  passwordSourceKeyForHttpRequest,
  resolveAgentMcpCaller,
  type DaemonAuthConfig,
  type ResolvedDaemonAuthConfig,
} from "./auth.js";
import { AgentMcpTokenRegistry } from "./agent/mcp-token-registry.js";
import { resolveDaemonPasswordStore } from "./auth/daemon-password-store.js";
import {
  isOwnerSocket,
  isUnixOwnerEndpoint,
  removeStaleUnixSocket,
  startOwnerListener,
  type OwnerListener,
} from "./owner-ipc.js";
import { createWebUiMiddleware } from "./web-ui.js";
import { WorkspaceAutoName } from "./workspace-auto-name.js";
import { createGitMutationService } from "./session/git-mutation/git-mutation-service.js";
import { workspaceIdsOnCheckout } from "./workspace-directory.js";
import { configureGitProcessPolicy } from "../utils/run-git-command.js";
import { resolveGitProcessPolicy } from "../utils/git-process-scheduler.js";
import { acquireDaemonProcessLauncher } from "../utils/spawn.js";
import { resolveFirstAgentPromptTitle } from "./agent/create-agent-title.js";
import {
  createAgentCommand,
  type CreateAgentCommandDependencies,
} from "./agent/create-agent/create.js";
import { archiveAgentCommand, cancelAgentRunCommand } from "./agent/lifecycle-command.js";
import {
  applyMetaPlan,
  applyRoutedMetaPlan,
  type MetaActionsDependencies,
} from "./mission-control/meta-actions.js";
import { CreateAgentLifecycleDispatch } from "./agent/create-agent-lifecycle-dispatch.js";
import {
  HubRelationshipController,
  type HubRelationshipClock,
  type HubRelationshipRetryPolicy,
} from "./hub/relationship-controller.js";
import {
  DirectHubRelationshipRemote,
  type HubRelationshipRemote,
} from "./hub/relationship-remote.js";
import { DaemonExecutions } from "./hub/daemon-executions.js";
import { PluginService } from "./plugins/index.js";
import { createPluginWorkspaceArchiveCheck } from "./plugins/workspace-archive-check.js";
import {
  closeWorkspaceServiceTunnels,
  parseServiceTunnelExposureId,
  TunnelManager,
} from "./tunnels/index.js";
import { BuiltinPluginLoader, builtinPlugins } from "./plugins/builtin/index.js";
import { ManagedPluginSources } from "./plugins/managed-source.js";
import { ProjectIconStore } from "../utils/project-custom-icon.js";

const MCP_DEBUG_BATCH_LIMIT = 10;
const MCP_DEBUG_SECRET = "[redacted]";
const DOWNLOAD_OPEN_FLAGS =
  process.platform === "win32" ? constants.O_RDONLY : constants.O_RDONLY | constants.O_NOFOLLOW;

function applyHostAllowlist(
  app: express.Express,
  getHostnames: () => HostnamesConfig | undefined,
  logger: Logger,
): void {
  // Host allowlist / DNS rebinding protection (vite-like semantics).
  // Validated on the accepted connection (`localPort` is unset for unix sockets and pipes),
  // so extra TCP listeners enforce it too. The allowlist is read per request so
  // `daemon.hostnames` reloads apply live.
  app.use((req, res, next) => {
    if (req.socket.localPort !== undefined) {
      const hostHeader = typeof req.headers.host === "string" ? req.headers.host : undefined;
      if (!isHostnameAllowed(hostHeader, getHostnames())) {
        logger.warn(
          { host: hostHeader ?? null, path: req.path, remoteAddress: req.socket.remoteAddress },
          "Rejected HTTP request from disallowed host; add it to daemon.hostnames",
        );
        res.status(403).json({ error: "Invalid Host header" });
        return;
      }
    }
    next();
  });
}

function createCorsMiddleware(allowedOrigins: Set<string>): express.RequestHandler {
  return (req, res, next) => {
    const origin = req.headers.origin;
    if (origin && isDaemonOriginAllowed(origin, req.headers.host ?? null, allowedOrigins)) {
      res.setHeader("Access-Control-Allow-Origin", origin);
      res.setHeader("Access-Control-Allow-Methods", "GET, POST, DELETE, OPTIONS");
      res.setHeader("Access-Control-Allow-Headers", "Content-Type, Authorization");
      res.setHeader("Access-Control-Allow-Credentials", "true");
    }
    if (req.method === "OPTIONS") {
      res.status(204).end();
      return;
    }
    next();
  };
}

function describeMcpRequest(value: unknown): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return { shape: value === null ? "null" : typeof value };
  }
  const request = value as Record<string, unknown>;
  return {
    shape: "request",
    ...(typeof request.jsonrpc === "string" ? { jsonrpc: request.jsonrpc } : {}),
    ...(typeof request.method === "string" ? { method: request.method } : {}),
    hasId: "id" in request,
    hasParams: "params" in request,
  };
}

function describeMcpDebugPayload(value: unknown): Record<string, unknown> {
  if (!Array.isArray(value)) return describeMcpRequest(value);
  const sampled = value.slice(0, MCP_DEBUG_BATCH_LIMIT).map(describeMcpRequest);
  return {
    shape: "batch",
    count: value.length,
    sampled,
    ...(sampled.length < value.length ? { skipped: value.length - sampled.length } : {}),
  };
}

export type PaseoOpenAIConfig = OpenAiSpeechProviderConfig;
export type PaseoLocalSpeechConfig = LocalSpeechProviderConfig;
export type PaseoFishSpeechConfig = FishSpeechProviderConfig;

export interface PaseoSpeechSttLanguages {
  dictation: string | undefined;
  voice: string;
}

export interface PaseoSpeechConfig {
  providers: RequestedSpeechProviders;
  // Where local models live, whether or not a feature currently uses the local provider.
  localModelsDir: string;
  sttLanguages?: PaseoSpeechSttLanguages;
  local?: PaseoLocalSpeechConfig;
}

export type DaemonLifecycleIntent =
  | {
      type: "shutdown";
      clientId: string;
      requestId: string;
      reason: string;
      keepTerminals: boolean;
    }
  | {
      type: "restart";
      clientId: string;
      requestId: string;
      reason: string;
      keepTerminals: boolean;
    }
  | {
      type: "fatal";
      reason: string;
      keepTerminals: false;
    };

export interface PaseoDaemonConfig {
  listen: string;
  paseoHome: string;
  daemonVersion?: string;
  desktopManaged?: boolean;
  worktreesRoot?: string;
  corsAllowedOrigins: string[];
  allowedHosts?: HostnamesConfig;
  hostnames?: HostnamesConfig;
  trustedProxies?: true | string[];
  tools?: ResolvedDaemonToolsConfig;
  mcpEnabled?: boolean;
  mcpInjectIntoAgents?: boolean;
  usageEnabled?: boolean;
  browserToolsEnabled?: boolean;
  git?: {
    maxProcessesPerSecond: number;
    maxProcessConcurrency: number;
  };
  autoArchiveAfterMerge?: boolean;
  // Ensure this host's scratch project (~/experiments) at boot. Default on;
  // test daemons turn it off so they never touch the real home directory.
  ensureScratchProjectOnBoot?: boolean;
  // Close idle OMP processes after this many seconds; 0 turns the sweep off.
  ompIdleCloseAfterSeconds?: number;
  // macOS: keep the host awake while agents run. Default "idle".
  keepAwakeWhileAgentsRun?: "off" | "idle" | "lid-closed";
  // Minutes to keep holding after the last agent stops. Default 5.
  keepAwakeReleaseGraceMinutes?: number;
  // "lid-closed" on battery: release SleepDisabled at or below this charge. Default 10.
  keepAwakeBatteryFloorPercent?: number;
  enableTerminalAgentHooks?: boolean;
  appendSystemPrompt?: string;
  defaultSystemPrompt?: boolean;
  terminalProfiles?: TerminalProfile[];
  agentProfiles?: AgentProfile[];
  visibleModels?: string[];
  composerDefaults?: ComposerDefaults;
  skillSelection?: AgentSkillSelection;
  pluginsEnabled?: boolean;
  plugins?: Record<string, PluginSource>;
  pluginRegistries?: PluginRegistries;
  pluginRegistryUrl?: string;
  mcpDebug: boolean;
  isDev?: boolean;
  agentClients: Partial<Record<AgentProvider, AgentClient>>;
  agentStoragePath: string;
  relayEnabled?: boolean;
  relayRequireProtectedSecurity?: boolean;
  relayEndpoint?: string;
  relayPublicEndpoint?: string;
  relayUseTls?: boolean;
  relayPublicUseTls?: boolean;
  deprecatedConfigWarnings?: string[];
  webUi?: {
    enabled: boolean;
    distDir: string | null;
  };
  appBaseUrl?: string;
  auth?: DaemonAuthConfig;
  openai?: PaseoOpenAIConfig;
  fish?: PaseoFishSpeechConfig;
  speech?: PaseoSpeechConfig;
  voiceLlmProvider?: AgentProvider | null;
  voiceLlmProviderExplicit?: boolean;
  voiceLlmModel?: string | null;
  dictationFinalTimeoutMs?: number;
  downloadTokenTtlMs?: number;
  agentProviderSettings?: AgentProviderRuntimeSettingsMap;
  idleRuntimeCleanup?: boolean;
  resumeOnStartup?: boolean;
  resumePrompt?: string;
  providerCatalogRefreshTimeoutMs?: number;
  metadataGeneration?: {
    providers?: Array<{
      provider: string;
      model?: string;
      thinkingOptionId?: string;
    }>;
    instructions?: string;
  };
  missionControl?: PersistedConfig["missionControl"];
  aiReviewer?: PersistedConfig["aiReviewer"];
  providerOverrides?: Record<string, ProviderOverride>;
  log?: PersistedConfig["log"];
  onLifecycleIntent?: (intent: DaemonLifecycleIntent) => void;
  pushNotifications?: PushNotifications;
  managedProcesses?: ManagedProcessRegistry;
  configReload?: {
    env: NodeJS.ProcessEnv;
    cli?: CliConfigOverrides;
    overrideControlledPaths: string[];
    listenOverrideSource?: ListenOverrideSource;
    relayEnabledFallback: boolean;
    startupPersisted: PersistedConfig;
  };
}

export interface PaseoDaemon {
  config: PaseoDaemonConfig;
  agentManager: AgentManager;
  agentStorage: AgentStorage;
  terminalManager: TerminalManager;
  tunnelManager: TunnelManager;
  scriptRuntimeStore: WorkspaceScriptRuntimeStore;
  browserToolsBroker: BrowserToolsBroker;
  missionControlService?: MissionControlService;
  docThreadsService: DocThreadsService | null;
  start(): Promise<void>;
  /** Stops the daemon. Terminals keep running for the next daemon only with keepTerminals. */
  stop(options?: { keepTerminals?: boolean }): Promise<void>;
  getListenTarget(): ListenTarget | null;
  getOwnerEndpoint(): string | undefined;
  getServerId(): string;
}

export interface PaseoDaemonDependencies {
  authenticationOptions?: ConstructorParameters<
    typeof import("./authentication/index.js").AuthenticationService
  >[0];
  builtinPlugins?: BuiltinPluginLoader;
  lazyTerminalWorker?: boolean;
  speechService?: SpeechService;
  /** Where workspace reconciliation reads checkouts. Defaults to the daemon's Git service. */
  reconciliationCheckouts?: Pick<WorkspaceGitServiceImpl, "getCheckout">;
  getTailscaleNetwork?: () => TailscaleNetwork;
  hubRelationshipRemote?: HubRelationshipRemote;
  hubRelationshipClock?: HubRelationshipClock;
  hubRelationshipRetryPolicy?: HubRelationshipRetryPolicy;
  createHubDaemonId?: () => string;
  startOwnerListener?: typeof startOwnerListener;
  serverFeatureOverrides?: {
    daemonStatusRpc?: boolean;
    relayConfig?: boolean;
  };
}

function resolveBuiltinPluginLoader(dependencies: PaseoDaemonDependencies): BuiltinPluginLoader {
  // These upstream sources bypass Plan usage: even OMP discovery runs an unscoped
  // `omp usage`, and the Claude source has its own polling and retry loop.
  return (
    dependencies.builtinPlugins ??
    new BuiltinPluginLoader(
      undefined,
      builtinPlugins.filter((id) => id !== "omp-usage-source" && id !== "claude-usage-source"),
    )
  );
}

function createBootstrapManagedProcessRegistry(
  config: Pick<PaseoDaemonConfig, "paseoHome" | "managedProcesses">,
  logger: Logger,
): ManagedProcessRegistry {
  if (config.managedProcesses) {
    return config.managedProcesses;
  }

  return createManagedProcessRegistry({
    paseoHome: config.paseoHome,
    processTable: createSystemManagedProcessTable(),
    terminateProcess: terminateWithTreeKill,
    logger,
  });
}

async function reconcileManagedProcessLedger(
  managedProcesses: ManagedProcessRegistry,
  logger: Logger,
): Promise<void> {
  const reapResult = await managedProcesses.reapStale();
  if (reapResult.checked > 0 || reapResult.errors.length > 0) {
    logger.info(reapResult, "Managed helper process ledger reconciled");
  }
}

function mountWebUi(app: express.Application, config: PaseoDaemonConfig, logger: Logger): void {
  app.use(
    createWebUiMiddleware({
      enabled: config.webUi?.enabled ?? false,
      distDir: config.webUi?.distDir ?? null,
      label: getHostName(),
      logger,
    }),
  );
}

function resolveExpressTrustProxySetting(config: PaseoDaemonConfig): true | string[] {
  return config.trustedProxies ?? ["loopback"];
}

function createInitialRelayConfig(config: ResolvedDaemonSettings): MutableDaemonConfig["relay"] {
  return {
    ...resolveRelayRuntimeConfig({
      enabled: config.relayEnabled,
      endpoint: config.relayEndpoint,
      publicEndpoint: config.relayPublicEndpoint,
      useTls: config.relayUseTls,
      publicUseTls: config.relayPublicUseTls,
    }),
    requireProtectedSecurity: config.relayRequireProtectedSecurity ?? true,
  };
}

function createInitialMetadataGenerationConfig(
  config: ResolvedDaemonSettings,
): MutableDaemonConfig["metadataGeneration"] {
  const instructions = config.metadataGeneration?.instructions?.trim();
  return {
    providers: config.metadataGeneration?.providers ?? [],
    ...(instructions ? { instructions } : {}),
  };
}

function resolveReloadEnv(config: PaseoDaemonConfig): NodeJS.ProcessEnv {
  return config.configReload?.env ?? process.env;
}

function isListenOverridden(config: PaseoDaemonConfig): boolean {
  return config.configReload?.overrideControlledPaths.includes("daemon.listen") === true;
}

// eslint-disable-next-line complexity -- large config field projection
function createInitialMutableDaemonConfig(config: ResolvedDaemonSettings): MutableDaemonConfig {
  const providers = config.providerOverrides ?? {};
  const tools = resolveDaemonToolsFromConfigOptions({
    tools: config.tools,
    mcpEnabled: config.mcpEnabled,
    mcpInjectIntoAgents: config.mcpInjectIntoAgents,
    browserToolsEnabled: config.browserToolsEnabled,
  });

  const initialConfig: MutableDaemonConfig = {
    relay: createInitialRelayConfig(config),
    tools: {
      enabled: tools.enabled,
      groups: { ...tools.groups },
    },
    // COMPAT(legacyToolsConfig): added in v0.18.2, keep legacy fields synced for older clients.
    mcp: {
      enabled: config.mcpEnabled ?? true,
      injectIntoAgents: tools.enabled,
    },
    ...(config.hostnames !== undefined ? { hostnames: config.hostnames } : {}),
    cors: { allowedOrigins: config.corsAllowedOrigins },
    trustedProxies: config.trustedProxies ?? ["loopback"],
    git: config.git ?? resolveGitProcessPolicy({ env: process.env }),
    app: { baseUrl: config.appBaseUrl ?? "https://app.paseo.sh" },
    ...(config.providerCatalogRefreshTimeoutMs !== undefined
      ? { catalogRefreshTimeoutMs: config.providerCatalogRefreshTimeoutMs }
      : {}),
    usage: { enabled: config.usageEnabled !== false },
    // COMPAT(legacyToolsConfig): added in v0.18.2, keep legacy field synced for older clients.
    browserTools: { enabled: tools.groups.browser },
    providers,
    metadataGeneration: createInitialMetadataGenerationConfig(config),
    autoArchiveAfterMerge: config.autoArchiveAfterMerge ?? false,
    ompIdleCloseAfterSeconds: config.ompIdleCloseAfterSeconds ?? 1800,
    keepAwakeWhileAgentsRun: config.keepAwakeWhileAgentsRun ?? "idle",
    keepAwakeReleaseGraceMinutes: config.keepAwakeReleaseGraceMinutes ?? 5,
    keepAwakeBatteryFloorPercent: config.keepAwakeBatteryFloorPercent ?? 10,
    // COMPAT(terminalAgentHooksRemoved): keep on the wire as false for older clients; OSC 7501 is now native.
    enableTerminalAgentHooks: false,
    idleRuntimeCleanup: config.idleRuntimeCleanup !== false,
    resumeOnStartup: config.resumeOnStartup === true,
    resumePrompt: config.resumePrompt ?? "Resume working.",
    appendSystemPrompt: config.appendSystemPrompt ?? "",
    ...(config.missionControl ? { missionControl: config.missionControl } : {}),
    ...(config.aiReviewer ? { aiReviewer: config.aiReviewer } : {}),
    defaultSystemPrompt: config.defaultSystemPrompt ?? false,
    pluginsEnabled: config.pluginsEnabled ?? false,
    plugins: config.plugins ?? {},
    skills: { selection: config.skillSelection },
  };

  if (config.terminalProfiles !== undefined) {
    initialConfig.terminalProfiles = config.terminalProfiles;
  }

  if (config.agentProfiles !== undefined) {
    initialConfig.agentProfiles = config.agentProfiles;
  }

  if (config.visibleModels !== undefined) {
    initialConfig.visibleModels = config.visibleModels;
  }

  if (config.composerDefaults !== undefined) {
    initialConfig.composerDefaults = config.composerDefaults;
  }

  return initialConfig;
}

/**
 * Token-gated file download endpoint handler. Directory entries stream as a
 * zip; files stream directly. Token is single-use (consumeToken).
 */
async function handleFileDownload(input: {
  req: express.Request;
  res: express.Response;
  downloadTokenStore: DownloadTokenStore;
  logger: Logger;
}): Promise<void> {
  const { req, res, downloadTokenStore, logger } = input;
  const token =
    typeof req.query.token === "string" && req.query.token.trim().length > 0
      ? req.query.token.trim()
      : null;

  if (!token) {
    res.status(400).json({ error: "Missing download token" });
    return;
  }

  const entry = downloadTokenStore.consumeToken(token);
  if (!entry) {
    res.status(403).json({ error: "Invalid or expired token" });
    return;
  }
  if (entry.isAllowed && !entry.isAllowed()) {
    res.status(403).json({ error: "File download is no longer within session scope" });
    return;
  }

  const contentDisposition = formatAttachmentContentDisposition(entry.fileName);

  // Directory downloads are streamed as a zip of the sandboxed folder.
  if (entry.kind === "directory") {
    try {
      res.setHeader("Content-Type", entry.mimeType || "application/zip");
      res.setHeader("Content-Disposition", contentDisposition);
      // No Content-Length: zip size is unknown until the archive is finished.
      await streamDirectoryAsZip(entry.absolutePath, res);
    } catch (err) {
      logger.error({ err }, "Failed to stream directory zip download");
      if (!res.headersSent) {
        res.status(500).json({ error: "Failed to zip directory" });
      } else {
        res.end();
      }
    }
    return;
  }

  let fileHandle: Awaited<ReturnType<typeof open>> | null = null;
  try {
    fileHandle = await open(entry.absolutePath, DOWNLOAD_OPEN_FLAGS);
    const fileStats = await fileHandle.stat();
    if (res.destroyed) {
      return;
    }
    if (!fileStats.isFile()) {
      res.status(404).json({ error: "File not found" });
      return;
    }

    res.setHeader("Content-Type", entry.mimeType);
    res.setHeader("Content-Disposition", contentDisposition);
    res.setHeader("Content-Length", fileStats.size.toString());

    const stream = fileHandle.createReadStream();
    fileHandle = null;
    res.once("close", () => stream.destroy());
    stream.on("error", (err) => {
      logger.error({ err }, "Failed to stream download");
      if (!res.headersSent) {
        res.status(500).json({ error: "Failed to read file" });
      } else {
        res.end();
      }
    });
    stream.pipe(res);
  } catch (err) {
    logger.error({ err }, "Failed to download file");
    if (!res.headersSent) {
      res.status(404).json({ error: "File not found" });
    }
  } finally {
    await fileHandle?.close().catch(() => undefined);
  }
}

/** Itsaplan POSTs are small JSON events; cap the raw body read for HMAC. */
const MAX_ITSAPLAN_WEBHOOK_BODY_BYTES = 1_000_000;

/**
 * Public itsaplan webhook ingress on /api/itsaplan/webhook (ADR 0002). Auth
 * is the HMAC signature itself (verified inside ItsaplanBridge), so this is
 * pre-auth: mounted before the Host allowlist, bearer auth, and express.json()
 * so itsaplan reaches it and HMAC can read the exact raw body. The handler is
 * assigned once the bridge exists; requests before that get a 503.
 */
function createItsaplanWebhookIngress(app: express.Express): {
  setHandler: (handler: RequestHandler) => void;
} {
  let handler: RequestHandler | null = null;
  app.post(
    "/api/itsaplan/webhook",
    express.raw({ type: () => true, limit: MAX_ITSAPLAN_WEBHOOK_BODY_BYTES }),
    (req, res, next) => {
      if (!handler) {
        res.status(503).json({ ok: false, error: "itsaplan bridge not ready" });
        return;
      }
      handler(req, res, next);
    },
  );
  return {
    setHandler: (next) => {
      handler = next;
    },
  };
}

// eslint-disable-next-line complexity -- daemon bootstrap orchestration
export async function createPaseoDaemon(
  config: PaseoDaemonConfig,
  rootLogger: Logger,
  dependencies: PaseoDaemonDependencies = {},
): Promise<PaseoDaemon> {
  applyWindowsNoDefaultCurrentDirectoryInExePath(process.env);
  const logger = rootLogger.child({ module: "bootstrap" });
  // Start the tiny Linux process-launcher helper before loading SQLite, registries,
  // or workspaces while daemon RSS is small so the one-time helper fork() stays cheap.
  const releaseProcessLauncher = await acquireDaemonProcessLauncher({
    socketBaseDir: path.join(config.paseoHome, "run"),
    logger: rootLogger.child({ module: "process-launcher" }),
  });
  let database: DaemonDatabase | null = null;
  let timeline: AgentTimeline | null = null;
  try {
    // Start hardware detection at the beginning of bootstrap so it overlaps with disk/registry init
    // and does not hold up the listener when probes are slow.
    const hostMachineKindReady = primeHostMachineKind();
    configureGitProcessPolicy(config.git ?? resolveGitProcessPolicy({ env: process.env }));
    for (const warning of config.deprecatedConfigWarnings ?? []) {
      logger.warn(warning);
    }
    const obsoleteTimelineDirectory = path.join(config.paseoHome, "agent-timelines");
    await rm(obsoleteTimelineDirectory, { recursive: true, force: true }).catch((error) => {
      logger.warn(
        { err: error, path: obsoleteTimelineDirectory },
        "Failed to remove obsolete agent timeline data",
      );
    });
    await mkdir(config.paseoHome, { recursive: true });
    database = openDaemonDatabase({
      path: path.join(config.paseoHome, "paseo.db"),
      modules: [
        timelineSchema,
        agentMessageQueueSchema,
        agentSubscriptionsSchema,
        mcpServerSchema,
        planUsageSchema,
        accessSchema,
        workspaceRegistrySchema,
        creationStoreSchema,
        messageReceiptsSchema,
        agentStorageSchema,
        providerInstancesSchema,
        topicsSchema,
      ],
      logger: rootLogger.child({ module: "database" }),
    });
    timeline = createStoredAgentTimeline(database);
    const agentMessageQueueStore = createSqliteAgentMessageQueueStore(database);
    return await assemblePaseoDaemon({
      config,
      logger,
      dependencies,
      hostMachineKindReady,
      database,
      timeline,
      agentMessageQueueStore,
      releaseProcessLauncher,
    });
  } catch (error) {
    try {
      if (timeline) {
        await timeline.close();
      }
      database?.close();
    } finally {
      await releaseProcessLauncher().catch(() => undefined);
    }
    throw error;
  }
}

/** What `createPaseoDaemon` opens before assembling the daemon around it. */
interface PaseoDaemonAssembly {
  config: PaseoDaemonConfig;
  logger: Logger;
  dependencies: PaseoDaemonDependencies;
  hostMachineKindReady: Promise<HostMachineKind | null>;
  database: DaemonDatabase;
  timeline: AgentTimeline;
  agentMessageQueueStore: AgentMessageQueueStore;
  releaseProcessLauncher: () => Promise<void>;
}

// eslint-disable-next-line complexity -- assembles the fork's services (mission control, fleet MCP, peering, memory) beside upstream's
async function assemblePaseoDaemon({
  config,
  logger,
  dependencies,
  hostMachineKindReady,
  database,
  timeline,
  agentMessageQueueStore,
  releaseProcessLauncher,
}: PaseoDaemonAssembly): Promise<PaseoDaemon> {
  const bootstrapStart = performance.now();
  const elapsed = () => `${(performance.now() - bootstrapStart).toFixed(0)}ms`;
  const daemonVersion = config.daemonVersion ?? resolveDaemonVersion(import.meta.url);
  const initialMutableConfig = createInitialMutableDaemonConfig(config);
  const speechService =
    dependencies.speechService ??
    createSpeechService({
      logger,
      openaiConfig: config.openai,
      fishConfig: config.fish,
      speechConfig: config.speech,
    });
  logger.info({ elapsed: elapsed() }, "Speech service created");
  const relayLocks = resolveRelayLocks(
    resolveRelayLaunchSources(resolveReloadEnv(config), config.configReload?.cli),
  );
  const daemonConfigStore = new DaemonConfigStore(config.paseoHome, initialMutableConfig, logger, {
    relayLocks,
    startupPersisted: config.configReload?.startupPersisted,
    speech: createSpeechSettingsOwner({
      paseoHome: config.paseoHome,
      env: resolveReloadEnv(config),
      speechService,
    }),
    reloadSource: {
      resolve: (persisted) => {
        const reloaded = resolveReloadableConfig(persisted, {
          env: resolveReloadEnv(config),
          cli: config.configReload?.cli,
          relayEnabledFallback: config.configReload?.relayEnabledFallback,
        });
        return {
          mutable: createInitialMutableDaemonConfig(reloaded),
          listen: config.configReload
            ? resolveListenAddress(resolveReloadEnv(config), config.configReload.cli, persisted)
            : persisted.daemon?.listen,
          overrideControlledPaths: reloaded.overrideControlledPaths,
        };
      },
    },
  });
  const orchestrationSkills = createOrchestrationSkills(daemonConfigStore);
  void orchestrationSkills.autoUpdate().catch((error) => {
    logger.error({ err: error }, "Failed to maintain orchestration skills at startup");
  });
  const browserToolsPolicy = new DaemonConfigBrowserToolsPolicy(daemonConfigStore);
  const browserToolsBroker = new BrowserToolsBroker({});
  const tunnelManager = new TunnelManager({ logger });
  const pagePreviewBrowser = new PagePreviewBrowser(logger.child({ module: "page-preview" }));
  const pageStore = new PageStore(config.paseoHome);
  const pagePortProxy = new PagePortProxy({
    logger: logger.child({ module: "page-proxy" }),
    getBindHost: () => (listenTarget.type === "tcp" ? listenTarget.host : "127.0.0.1"),
  });
  const pluginRuntime: PluginService = new PluginService(logger, daemonConfigStore, daemonVersion, {
    tunnelManager,
    authenticationOptions: dependencies.authenticationOptions,
    usageAgents: {
      hasAgent: (id) => agentManager.getAgent(id) !== null,
      hasStoredAgent: async (id) => (await agentStorage.get(id)) !== null,
      usageSession: (id) => agentManager.usageSession(id),
      usageProviders: () => providerSnapshotManager.listUsageProviders(),
      resolveLaunch: (provider) => providerSnapshotManager.resolveUsageLaunch(provider),
      isProviderActive: (provider, options) =>
        providerSnapshotManager.isProviderActiveForUsage(provider, options),
    },
    managedSources: new ManagedPluginSources(config.paseoHome, {
      registries: config.pluginRegistries,
      defaultUrl: config.pluginRegistryUrl,
    }),
    builtinPlugins: resolveBuiltinPluginLoader(dependencies),
    settingsDirectory: path.join(config.paseoHome, "plugin-settings"),
    dataDirectory: path.join(config.paseoHome, "plugin-data"),
    onRequiredPluginFailure: ({ pluginId, reason }) => {
      const message = `Required plugin "${pluginId}" stopped unexpectedly (${reason}). Stopping daemon to fail closed. Fix the plugin, or clear the required flag with "paseo plugin unrequire ${pluginId} --offline" or in config.json.`;
      logger.fatal({ pluginId, reason }, message);
      if (config.onLifecycleIntent) {
        config.onLifecycleIntent({
          type: "fatal",
          reason: message,
          keepTerminals: false,
        });
        return;
      }
      void stop({ keepTerminals: false }).catch((stopError) => {
        logger.error({ err: stopError }, "Failed to stop daemon after required plugin failure");
      });
    },
  });

  const serverId = getOrCreateServerId(config.paseoHome, { logger });
  const daemonKeyPair = await loadOrCreateDaemonKeyPair(config.paseoHome, logger);
  const managedProcesses = createBootstrapManagedProcessRegistry(config, logger);
  // Reconcile the helper-process ledger in the background so it never blocks the
  // daemon from coming up; terminating a live leftover can take a few seconds.
  // Best-effort, so a failure is logged here rather than crashing startup.
  void reconcileManagedProcessLedger(managedProcesses, logger).catch((error) => {
    logger.warn({ err: error }, "Failed to reconcile managed helper process ledger");
  });
  const relaySecurityLogger = logger.child({ module: "relay-security" });
  const relayRuntime = createRelayRuntime({
    config: resolveRelayRuntimeConfig(daemonConfigStore.get().relay ?? {}),
    logger,
    attachSocket: (ws, metadata) =>
      admitSecuredRelaySocket(
        ws,
        {
          daemonKeyPair: daemonKeyPair.keyPair,
          logger: relaySecurityLogger,
          requireProtectedMode: () => relayControl.settings().requireProtectedSecurity,
        },
        async (secured) => {
          if (!wsServer) throw new Error("WebSocket server is not ready");
          await wsServer.attachExternalSocket(secured.socket, {
            ...metadata,
            transport: "relay",
            securityMode: secured.securityMode,
          });
        },
      ),
    clients: {
      count: () => wsServer?.countRelayClients() ?? 0,
      disconnect: () => wsServer?.disconnectRelayClients(),
    },
    serverId,
  });
  daemonConfigStore.onFieldChange("relay", (relay) => {
    relayRuntime.reconfigure(
      resolveRelayRuntimeConfig(relay as NonNullable<MutableDaemonConfig["relay"]>),
    );
  });
  const relayControl = createRelayControl({
    store: daemonConfigStore,
    runtime: relayRuntime,
    locks: relayLocks,
  });

  const downloadTokenTtlMs = config.downloadTokenTtlMs ?? 60000;

  const downloadTokenStore = new DownloadTokenStore({
    ttlMs: downloadTokenTtlMs,
  });

  // Per-agent capability tokens authenticating local agent processes to the
  // Agent MCP endpoint (/_internal/mcp/agents). Random 256-bit tokens kept strictly in
  // memory and revoked on close, archive, delete, or daemon shutdown.
  const agentMcpTokens = new AgentMcpTokenRegistry();

  const listenTarget = parseListenString(splitListen(config.listen)[0]);

  const app = express();
  app.set("trust proxy", resolveExpressTrustProxySetting(config));
  daemonConfigStore.onFieldChange("trustedProxies", (value) => {
    app.set("trust proxy", value ?? ["loopback"]);
  });
  let boundListenTarget: ListenTarget | null = null;
  let loopbackAgentEndpoint: LoopbackAgentEndpoint | null = null;
  let workspaceRegistry: SqliteWorkspaceRegistry | null = null;
  // Adopts the workers already running, so terminals kept across a restart are there before the
  // daemon listens. A new worker is launched only after that.
  const terminalWorkers = await startWorkerTerminalManager({
    paseoHome: config.paseoHome,
    paseoVersion: daemonVersion,
    logger,
  });
  const terminalManager = withTerminalCreateHook(terminalWorkers, pluginRuntime);
  await cleanupLegacyTerminalAgentHooks({ logger });

  const scriptRuntimeStore = new WorkspaceScriptRuntimeStore();
  const workspaceFileObserver = new FileObserver();
  const projectConfigStore = new ProjectConfigStore({
    fileObserver: workspaceFileObserver,
    logger: logger.child({ module: "project-config" }),
  });
  const workspaceSetupRuntime = new WorkspaceSetupRuntime();
  const workspaceArchiveOperations = new WorkspaceArchiveOperations();
  let configuredHostnames = config.hostnames ?? config.allowedHosts;
  let appBaseUrl = config.appBaseUrl ?? "https://app.paseo.sh";
  daemonConfigStore.onFieldChange("hostnames", (value) => {
    configuredHostnames = value as HostnamesConfig | undefined;
  });
  daemonConfigStore.onFieldChange("app.baseUrl", (value) => {
    appBaseUrl = typeof value === "string" ? value : "https://app.paseo.sh";
  });
  let wsServer: VoiceAssistantWebSocketServer | null = null;
  let scriptHealthMonitor!: ScriptHealthMonitor;
  const emitScriptStatus = createScriptStatusEmitter({
    sessions: () =>
      wsServer?.listSessions().map((session) => ({
        emit: (message) => session.emitServerMessage(message),
      })) ?? [],
    runtimeStore: scriptRuntimeStore,
    projectConfigStore,
    tunnelManager,
    resolveWorkspaceDirectory: async (workspaceId) =>
      (await workspaceRegistry?.get(workspaceId))?.cwd ?? null,
    resolveHealth: (workspaceId, scriptName) =>
      scriptHealthMonitor.getHealthForScript(workspaceId, scriptName),
    logger,
  });
  scriptHealthMonitor = new ScriptHealthMonitor({
    runtimeStore: scriptRuntimeStore,
    onChange: emitScriptStatus,
  });
  const unsubscribeServiceTunnelStatus = tunnelManager.subscribe((event) => {
    if (event.type !== "exposure.changed") return;
    const parsed = parseServiceTunnelExposureId(event.exposure.id);
    if (parsed) {
      void emitScriptStatus(parsed.workspaceId);
    }
  });

  // Itsaplan bridge ingress (ADR 0002). Mounted before the Host allowlist,
  // CORS, bearer auth, and express.json() so itsaplan reaches it and HMAC can
  // read the raw body.
  const itsaplanWebhookIngress = createItsaplanWebhookIngress(app);

  // Host allowlist / DNS rebinding protection (vite-like semantics).
  applyHostAllowlist(app, () => configuredHostnames, logger);

  // MCP Server routes (/mcp with its /mcp/agents alias, OAuth discovery, /oauth/*): mounted after
  // the Host allowlist (DNS-rebinding check) and before global CORS, Web UI, and daemon bearer
  // auth, so browser requests carrying Origin to /mcp are refused with 403 and the MCP Server uses
  // its own auth independent of daemon credentials. Other paths fall through.
  let mcpServerRoutes: express.RequestHandler | null = null;
  app.use((req, res, next) => {
    if (!mcpServerRoutes) {
      next();
      return;
    }
    mcpServerRoutes(req, res, next);
  });

  // CORS - allow same-origin + configured origins
  const fixedAllowedOrigins = [
    // Packaged desktop renderers use the custom paseo:// protocol scheme.
    "paseo://app",
    // For TCP, add localhost variants
    ...(listenTarget.type === "tcp"
      ? [
          `http://${listenTarget.host}:${listenTarget.port}`,
          `http://localhost:${listenTarget.port}`,
          `http://127.0.0.1:${listenTarget.port}`,
        ]
      : []),
  ];
  const allowedOrigins = new Set([...config.corsAllowedOrigins, ...fixedAllowedOrigins]);
  daemonConfigStore.onFieldChange("cors.allowedOrigins", (value) => {
    allowedOrigins.clear();
    for (const origin of [...((value as string[] | undefined) ?? []), ...fixedAllowedOrigins]) {
      allowedOrigins.add(origin);
    }
  });

  app.use(createCorsMiddleware(allowedOrigins));

  // Serve the bundled browser web UI when enabled. Mounted after host/CORS
  // handling, but before daemon bearer auth, so static app files load without
  // the daemon password while API/WebSocket calls remain protected.
  mountWebUi(app, config, logger);

  let ownerListener: OwnerListener | null = null;
  const passwordStore = resolveDaemonPasswordStore(config.auth, (hash) =>
    daemonConfigStore.persistAuthPasswordHash(hash),
  );
  daemonConfigStore.attachPasswordOwner(passwordStore);
  const accessService = new AccessService({
    database,
    paseoHome: config.paseoHome,
    serverId,
    daemonPublicKeyB64: daemonKeyPair.publicKeyB64,
    passwordStore,
    logger: logger.child({ module: "access" }),
  });
  const daemonAuth: ResolvedDaemonAuthConfig = {
    getPasswordHash: () => passwordStore.getPasswordHash(),
    verifyPassword: (token, options) => passwordStore.verify(token, options),
    managedByEnv: passwordStore.getStatus().managedByEnv,
    passwordStore,
    accessService,
    authorizeHttpWithPlugins: async ({ headers, remoteAddress, peer }) => {
      const sanitizedHeaders = sanitizeAccessHeaders(headers);
      const auth = await authenticateAndResolve({
        connection: {
          transport: "http",
          peer,
          ...(remoteAddress ? { remoteAddress } : {}),
          ...(typeof headers.host === "string" ? { host: headers.host } : {}),
          ...(typeof headers.origin === "string" ? { origin: headers.origin } : {}),
          ...(typeof headers["user-agent"] === "string"
            ? { userAgent: headers["user-agent"] }
            : {}),
          ...(sanitizedHeaders ? { headers: sanitizedHeaders } : {}),
        },
        authenticate: pluginRuntime.accessAuthenticators.authenticate,
        resolveIdentity: (identity) => accessService.resolvePluginAuthenticatedAccount(identity),
      });
      if (auth.kind === "abstain") return auth;
      if (auth.kind === "rejected") {
        return {
          kind: "rejected",
          status: auth.status,
          message: auth.message ?? auth.reason,
          ...(auth.action ? { action: auth.action } : {}),
        };
      }
      const accountId = auth.admission.accountId ?? auth.admission.principalId;
      return {
        kind: "admitted",
        accountId,
        permissions: auth.admission.permissions,
        ...(auth.admission.permissionCeiling !== undefined
          ? { permissionCeiling: auth.admission.permissionCeiling }
          : {}),
        ...(auth.admission.scope !== undefined ? { scope: auth.admission.scope } : {}),
        ...(auth.admission.expiresAt !== undefined ? { expiresAt: auth.admission.expiresAt } : {}),
        ...(auth.admission.sessionMetadata !== undefined
          ? { sessionMetadata: auth.admission.sessionMetadata }
          : {}),
      };
    },
    checkHttpAdmitWithPlugins: async ({
      accountId,
      authMethod,
      permissions,
      permissionCeiling,
      scope,
      expiresAt,
      sessionMetadata,
    }) => {
      const finalized = await runAccessAdmission({
        authMethod,
        transport: "http",
        originTransport: "direct",
        resumed: false,
        accountId,
        permissions: permissions ?? accessService.resolveAccount(accountId)?.permissions ?? [],
        permissionCeiling,
        scope,
        expiresAt,
        sessionMetadata,
        checkAccessAdmitBefore: (request, context) =>
          pluginRuntime.checkAccessAdmitBefore(request, context),
        resolveActorAccount: (id) => resolvePluginActorAccount(accessService, id),
        refresh: (params) => accessService.refreshAdmission(params),
      });
      if (!finalized || finalized.kind === "rejected") {
        return {
          allowed: false as const,
          message: finalized ? (finalized.message ?? finalized.reason) : "Access denied",
          ...(finalized?.action ? { action: finalized.action } : {}),
        };
      }
      return {
        allowed: true as const,
        ...(finalized.scope !== undefined ? { scope: finalized.scope } : {}),
      };
    },
  };
  app.use(
    createRequireBearerMiddleware(daemonAuth, (context) => {
      logger.warn(context, "Rejected HTTP request with invalid daemon password");
    }),
  );

  // MCP tool calls carry base64 images; they get a larger body cap and
  // JSON-RPC parser errors. The global parser below skips an already-parsed body.
  app.use(["/_internal/mcp/agents", "/mcp/fleet"], createMcpJsonBodyParser());
  app.use("/api/doc-threads", createDocThreadsJsonParser());
  app.use(express.json());

  // Health check endpoint
  app.get("/api/health", (_req, res) => {
    res.json({ status: "ok", timestamp: new Date().toISOString() });
  });

  app.get("/api/status", (_req, res) => {
    const machineKind = getCachedHostMachineKind();
    const passwordStatus = passwordStore.getStatus();
    res.json({
      status: "server_info",
      serverId,
      hostname: getHostName(),
      // Additive (v0.1.X); missionControlHostAlias is hoisted before the
      // verifier dispatcher (~1741) and initialized before the server starts
      // listening (see httpServer.listen below), so this request-time closure
      // read is safe.
      missionControlHostAlias: missionControlHostAlias || undefined,
      version: daemonVersion,
      ...(machineKind ? { machineKind } : {}),
      listen: formatListenTarget(boundListenTarget ?? listenTarget),
      passwordConfigured: passwordStatus.configured,
      passwordManagedByEnv: passwordStatus.managedByEnv,
    });
  });

  app.get("/api/files/download", (req, res) => {
    void handleFileDownload({
      req,
      res,
      downloadTokenStore,
      logger,
    });
  });

  const httpServer = createHTTPServer(app);

  const listeners = createDaemonListeners({
    http: httpServer,
    listen: config.listen,
    overridden: isListenOverridden(config),
    overrideSource: config.configReload?.listenOverrideSource,
    getMain: () => boundListenTarget,
    getTailscaleNetwork: dependencies.getTailscaleNetwork,
  });
  daemonConfigStore.attachListeners(listeners);

  const agentStorage = new AgentStorage(config.agentStoragePath, logger, { database });
  const projectRegistry = new FileBackedProjectRegistry(
    path.join(config.paseoHome, "projects", "projects.json"),
    logger,
  );
  const itsaplanProjectStore = new ItsaplanProjectStore({ paseoHome: config.paseoHome, logger });
  await itsaplanProjectStore.initialize();
  const projectIconStore = new ProjectIconStore({
    paseoHome: config.paseoHome,
    worktreesRoot: config.worktreesRoot,
  });
  workspaceRegistry = new SqliteWorkspaceRegistry({
    database,
    paseoHome: config.paseoHome,
    logger,
  });
  const workspaceLabelService = createWorkspaceLabelService({
    paseoHome: config.paseoHome,
    workspaceRegistry,
  });
  const github = createGitHubService();
  const forgeResolver = createForgeResolver({
    createService: (forge) => (forge === "github" ? github : createForgeService(forge)),
  });
  const workspaceGitService = new WorkspaceGitServiceImpl({
    logger,
    paseoHome: config.paseoHome,
    worktreesRoot: config.worktreesRoot,
    deps: {
      forgeResolver,
    },
  });
  const workspaceRuntimeStore = createWorkspaceRuntimeStore();
  connectWorkspaceGitToRuntimeStore(workspaceGitService, workspaceRuntimeStore);
  workspaceRegistry.subscribeToMutations(async (mutation) => {
    if (mutation.kind === "remove" && mutation.workspace) {
      const cwd = path.resolve(mutation.workspace.cwd);
      const workspaces = await workspaceRegistry.listActive();
      const hasActiveWorkspace = workspaces.some(
        (workspace) => !workspace.archivedAt && path.resolve(workspace.cwd) === cwd,
      );
      if (!hasActiveWorkspace) workspaceRuntimeStore.remove(cwd);
    }
    if (mutation.kind === "archive" && mutation.workspace) {
      pluginRuntime.emit(
        "workspace.archive.after",
        {
          workspace: describeHookWorkspace(mutation.workspace),
        },
        mutation.caller,
      );
    }
  });
  const workspaceProvisioning = createWorkspaceProvisioningService({
    getArchivingAt: (id) => workspaceArchiveOperations.getArchivingAt(id),
    unarchiveWorkspaceAgents: (request) =>
      unarchiveWorkspaceAgents({
        ...request,
        agentStorage,
        unarchiveAgent: (id) => unarchiveAgentState(agentStorage, agentManager, id),
        sessionLogger: logger,
      }),
    lifecycle: pluginRuntime,
    serverId,
    projectRegistry,
    workspaceRegistry,
    workspaceGitService,
    isDirectory: async (target) => (await stat(target).catch(() => null))?.isDirectory() ?? false,
    logger,
    paseoHome: config.paseoHome,
    getScratchProject: async () => (await routingService.ensureScratchWorkspace()).project,
  });
  const warmWorktreePool = new WarmWorktreePoolManager({
    paseoHome: config.paseoHome,
    worktreesRoot: config.worktreesRoot,
    workspaceGitService,
    projectRegistry,
    projectConfigStore,
    logger,
  });
  const agentProviderRuntime = await createAgentProviderRuntime({
    paseoHome: config.paseoHome,
    database,
    logger,
    daemonVersion,
    snapshotManager: {
      refreshTimeoutMs: config.providerCatalogRefreshTimeoutMs,
      runtimeSettings: config.agentProviderSettings,
      providerOverrides: config.providerOverrides,
      workspaceGitService,
      managedProcesses,
      isDev: config.isDev === true,
      extraClients: config.agentClients,
      backgroundRefresh: { intervalMs: PROVIDER_BACKGROUND_REFRESH_INTERVAL_MS },
    },
  });
  const providerSnapshotManager = agentProviderRuntime.snapshotManager;
  daemonConfigStore.onFieldChange("catalogRefreshTimeoutMs", (value) => {
    providerSnapshotManager.setRefreshTimeoutMs(typeof value === "number" ? value : undefined);
  });
  daemonConfigStore.onFieldChange("git.maxProcessesPerSecond", () => {
    const git = daemonConfigStore.get().git;
    if (git) configureGitProcessPolicy(git);
  });
  daemonConfigStore.onFieldChange("git.maxProcessConcurrency", () => {
    const git = daemonConfigStore.get().git;
    if (git) configureGitProcessPolicy(git);
  });
  const hasActiveVoiceTools = (agentId: string): boolean =>
    wsServer?.resolveVoiceCallerContext(agentId)?.enableVoiceTools === true;
  const initialAgentManagerState = providerSnapshotManager.getAgentManagerProviderState();
  // Central mission-control config (fleet policy, stored on the commander
  // host). ONE shared instance for the whole daemon: naming reads the theme
  // from it, MissionControlService writes patches through it, and
  // resetCommander/commander-boot read it — so any patch is immediately
  // visible to every consumer. No per-consumer copies, no second read path.
  const centralMissionControlConfig = new CentralMissionControlConfigStore({
    paseoHome: config.paseoHome,
    logger,
  });
  await centralMissionControlConfig.initialize();
  // Use the existing central host designation; isolated fleets can name their own hub.
  const topicsHub =
    process.env.PASEO_TOPICS_HUB ?? centralMissionControlConfig.get().agentWatches?.hubHost;
  // The one read path for the itsaplan connection: fleet policy from central
  // config with this machine's own web origin layered on (resolveItsaplanConfig
  // explains why the per-host value cannot live centrally). Resolved here so
  // the bridge, the reconcile sweep, the chat runner, and project sync all see
  // the same connection.
  const getItsaplanConfig = (): ItsaplanCentralConfig | null =>
    resolveItsaplanConfig(
      centralMissionControlConfig.get().itsaplan,
      daemonConfigStore.get().missionControl?.itsaplanWebBaseUrl,
    );
  // Mission Control naming: assigns a fleet-wide name to every created agent
  // (except paseo.mission-control=* labeled agents). Constructed before
  // AgentManager so its onAgentCreated hook can reference it; the manager is
  // accessed lazily via the accessor.
  const agentNamingService: AgentNamingService = new AgentNamingService({
    agentStorage,
    getAgentManager: () => agentManager,
    readTheme: () => centralMissionControlConfig.get().namingTheme,
    logger,
  });
  const aiReviewerCwd = path.join(config.paseoHome, "ai-reviewer");
  mkdirSync(aiReviewerCwd, { recursive: true });
  // Assigned once itsaplan config is read (below); the AgentManager hooks reach it lazily.
  let itsaplanBridge: ItsaplanBridge | null = null;
  const agentManager: AgentManager = new AgentManager({
    pluginLifecycle: pluginRuntime,
    pluginSessions: pluginRuntime,
    clients: initialAgentManagerState.clients,
    providerDefinitions: initialAgentManagerState.providerDefinitions,
    registry: agentStorage,
    timeline,
    appendSystemPrompt: config.appendSystemPrompt,
    resolveDefaultModel: (input) => providerSnapshotManager.resolveDefaultModel(input),
    onAgentCreated: (params) => agentNamingService.assignNameForCreatedAgent(params),
    defaultSystemPromptEnabled: config.defaultSystemPrompt,
    topicsEnabled: Boolean(topicsHub),
    resolvePaseoToolsConfig: () => resolveDaemonToolsFromMutableConfig(daemonConfigStore.get()),
    onWorkspaceStateMayHaveChanged: ({ cwd }) => {
      workspaceGitService.onWorkspaceStateMayHaveChanged(cwd);
    },
    // A revived agent takes its closed itsaplan ticket back to In Progress.
    onAgentUnarchived: ({ agentId, labels }) =>
      itsaplanBridge?.handleAgentUnarchived(agentId, labels),
    mcpTokenRegistry: agentMcpTokens,
    hasActiveVoiceTools,
    resolvePaseoToolPolicy: (provider) =>
      resolvePaseoToolPolicy(provider, daemonConfigStore.get().providers),
    aiReviewerCapability: true,
    getAiReviewerConfig: () => daemonConfigStore.get().aiReviewer,
    aiReviewerCwd,
    aiReviewerReadOnlyModeId: "plan",
    resolveWorkspaceProjectResourceApproval: async (workspaceId, cwd) => {
      const workspace = await workspaceRegistry.get(workspaceId);
      return (
        workspace !== null &&
        workspace.archivedAt === null &&
        workspace.untrustedSource === undefined &&
        createRealpathAwarePathMatcher(workspace.cwd)(cwd)
      );
    },
    logger,
  });
  const agentProjector = new AgentProjector({
    agentManager,
    providerSnapshotManager,
  });
  const runningAgentCwdById = new Map<string, string>();
  const unsubscribeRunningAgentInvalidation = agentManager.subscribe((event) => {
    if (event.type === "agent_removed") {
      const previousCwd = runningAgentCwdById.get(event.agentId);
      runningAgentCwdById.delete(event.agentId);
      if (previousCwd) {
        workspaceGitService.markUnwatchedStateStale(previousCwd);
      }
      return;
    }
    if (event.type !== "agent_state" || event.agent.internal) {
      return;
    }
    const previousCwd = runningAgentCwdById.get(event.agent.id);
    if (event.agent.lifecycle === "running") {
      runningAgentCwdById.set(event.agent.id, event.agent.cwd);
      return;
    }
    if (previousCwd) {
      runningAgentCwdById.delete(event.agent.id);
      workspaceGitService.markUnwatchedStateStale(previousCwd);
    }
  });
  const syncPluginProviders = () => {
    agentManager.updateProviderRegistry(
      providerSnapshotManager.replacePluginProviders(pluginRuntime.getProviderRegistrations()),
    );
  };
  const forgetWhatCredentialsProduced = (providers: readonly AgentProvider[]) => {
    for (const provider of providers) agentManager.invalidateProviderAvailability(provider);
    pluginRuntime.invalidateUsageForProviders(providers);
  };
  const unsubscribeInstanceSecrets = providerSnapshotManager.onInstanceSecretsChanged(
    forgetWhatCredentialsProduced,
  );
  const unsubscribeAuthenticationProviders =
    pluginRuntime.authentication?.subscribe((sourceId) => {
      forgetWhatCredentialsProduced(
        providerSnapshotManager.invalidateAuthenticationSource(sourceId),
      );
    }) ?? (() => {});
  const unsubscribePluginProviders =
    pluginRuntime.subscribeProviderRegistrations(syncPluginProviders);
  const unsubscribeObservedUsage = agentManager.onUsageObserved((agentId, observation) =>
    pluginRuntime.observeUsage(agentId, observation),
  );

  const secureInput = new SecureInputService({
    permissions: agentManager,
    rootDir: await resolveSecureInputRoot(config.paseoHome),
    logger: logger.child({ module: "secure-input" }),
  });
  await secureInput.start();
  const secretCards = new SecretCardService({
    timeline: agentManager,
    logger: logger.child({ module: "secret-card" }),
  });
  secretCards.onChange((status) => {
    wsServer?.broadcast(wrapSessionMessage({ type: "secret_card.changed", status }));
  });
  await agentStorage.initialize();
  const restartRecovery = createRestartRecovery({
    storage: agentStorage,
    dispatch: createResumeDispatch({
      agentManager,
      agentStorage,
      agentMessages: () => wsServer?.agentMessages,
      logger,
    }),
    report: (agentId, err) => logger.error({ agentId, err }, "Agent restart recovery failed"),
    settings: () => ({
      enabled: daemonConfigStore.get().resumeOnStartup === true,
      prompt: daemonConfigStore.get().resumePrompt ?? "Resume working.",
    }),
    eligible: async (record) =>
      !record.workspaceId || !(await workspaceRegistry?.get(record.workspaceId))?.archivedAt,
  });
  agentManager.setPendingResumes(restartRecovery);
  await restartRecovery.prepareStartup();
  logger.info({ elapsed: elapsed() }, "Agent storage initialized");
  // fleet-memory: turns, run records and learnings are queued to the memory host in
  // the background (durable outbox, retried until it answers). config.json memory.url
  // is re-read every 30 s, so Flotilla can point a host at memory without a restart.
  let memoryUrlRead: { at: number; url: string | null } = { at: 0, url: null };
  const memoryService = new MemoryService({
    paseoHome: config.paseoHome,
    logger,
    getMemoryUrl: () => {
      if (Date.now() - memoryUrlRead.at > 30_000) {
        let url: string | null = null;
        try {
          url = loadPersistedConfig(config.paseoHome).memory?.url ?? null;
        } catch (error) {
          logger.warn({ err: error }, "memory.config_read_failed");
        }
        memoryUrlRead = { at: Date.now(), url };
      }
      return memoryUrlRead.url;
    },
    hostLabel: () => daemonConfigStore.get().missionControl?.hostAlias?.trim() || getHostName(),
  });
  await memoryService.start();
  const freezeLog = new EventLoopFreezeLog(logger);
  const transcriptSearch = await createTranscriptSearchService({
    paseoHome: config.paseoHome,
    agentStorage,
    logger,
    listener: {
      describe: async (record) => {
        if (
          !memoryService.isCollecting() ||
          record.internal ||
          Object.keys(record.labels).some(
            (key) => key.startsWith("paseo.mission-control") || key.startsWith("paseo.history-ask"),
          )
        ) {
          return null;
        }
        const workspace = record.workspaceId
          ? await workspaceRegistry.get(record.workspaceId)
          : null;
        const project = workspace?.projectId
          ? await projectRegistry.get(workspace.projectId)
          : null;
        return {
          agentId: record.id,
          agentTitle: record.title || record.name || record.id,
          agentName: record.name ?? null,
          project: project ? (project.customName ?? project.displayName) : null,
        };
      },
      receive: (source, chunks) => memoryService.pushTurns(source, chunks),
    },
  });
  transcriptSearch?.start();
  await bootstrapWorkspaceRegistries({
    serverId,
    paseoHome: config.paseoHome,
    agentStorage,
    projectRegistry,
    workspaceRegistry,
    workspaceGitService,
    logger,
  });
  await workspaceLabelService.initialize();
  logger.info({ elapsed: elapsed() }, "Workspace registries bootstrapped");
  const teardownArchivedWorkspaceRuntime = (workspaceId: string): void => {
    void closeWorkspaceServiceTunnels(tunnelManager, workspaceId);
    scriptRuntimeStore.removeForWorkspace(workspaceId);
    releaseWorkspaceServicePortPlan(workspaceId);
  };
  const workspaceReconciliation = new WorkspaceReconciliationService({
    serverId,
    paseoHome: config.paseoHome,
    projectRegistry,
    workspaceRegistry,
    logger,
    workspaceGitService: dependencies.reconciliationCheckouts ?? workspaceGitService,
    workspaceProvisioning,
    onProjectUpdate: (update) => wsServer?.publishProjectUpdate(update),
    onWorkspaceArchived: teardownArchivedWorkspaceRuntime,
    onWorkspacesChanged: async (workspaceIds) => {
      await fanOutReconciledWorkspaceUpdates({
        sessions: wsServer?.listSessions() ?? [],
        workspaceIds,
        logger,
      });
    },
  });
  // Its pass runs Git in project directories and writes the registries, so both teardown paths
  // wait for it before they close the database and hand those directories back.
  let reconciliationDisposal: Promise<void> | null = null;
  const disposeWorkspaceReconciliation = () =>
    (reconciliationDisposal ??= withTimeout({
      promise: workspaceReconciliation.dispose(),
      timeoutMs: AGENT_CLOSE_TIMEOUT_MS,
      label: "finish workspace reconciliation",
    }).catch((error) =>
      logger.warn({ err: error }, "Workspace reconciliation did not finish before shutdown"),
    ));
  await workspaceReconciliation.start();
  // Boot-time registry writers run in the background; stop() waits for them so nothing writes
  // into the daemon home after the daemon has stopped.
  const bootRegistryTasks: Promise<unknown>[] = [
    workspaceReconciliation.reconcileNow().catch((error) => {
      logger.warn({ err: error }, "Initial workspace reconciliation failed");
    }),
  ];
  const checkoutDiffManager = new CheckoutDiffManager({
    logger,
    paseoHome: config.paseoHome,
    workspaceGitService,
    workspaceRuntimeStore,
  });
  const archiveWorkspaceRecordExternal = async (
    workspaceId: string,
    context?: WorkspaceArchiveContext,
    archivedAt?: string,
  ) => {
    const { newlyArchived, workspace: existingWorkspace } = await archivePersistedWorkspaceRecord({
      workspaceId,
      workspaceRegistry,
      context,
      archivedAt,
    });
    if (!newlyArchived || !existingWorkspace) return;
    teardownArchivedWorkspaceRuntime(workspaceId);
    if (itsaplanBridge) {
      void itsaplanBridge.handleWorkspaceArchived(workspaceId).catch((error) => {
        logger.error({ err: error, workspaceId }, "itsaplan.bridge.workspace_archive_failed");
      });
    }
  };
  // external path→workspace adapter, not ownership: archive-by-path requests that
  // arrive with a worktree path and no workspaceId (old clients / CLI).
  const findWorkspaceIdForCwdExternal = async (cwd: string): Promise<string | null> => {
    // Explicit archive administration must prefer an archived exact match to an active ancestor.
    return findWorkspaceIdForPath(workspaceRegistry, cwd);
  };
  const ensureWorkspaceForCreateExternal = async (
    cwd: string,
    firstAgentContext?: FirstAgentContext,
    context?: { background?: boolean; callerWorkspaceId?: string },
  ): Promise<string> => {
    const workspace = await workspaceProvisioning.createWorkspaceForDirectory(
      cwd,
      resolveFirstAgentPromptTitle(firstAgentContext),
      undefined,
      context,
    );
    if (firstAgentContext) {
      workspaceAutoName.scheduleForDirectory({
        workspaceId: workspace.workspaceId,
        cwd: workspace.cwd,
        firstAgentContext,
      });
    }
    return workspace.workspaceId;
  };
  const listActiveWorkspacesExternal = async (): Promise<ActiveWorkspaceRef[]> => {
    const workspaces = await workspaceRegistry.listActive();
    return workspaces
      .filter((workspace) => !workspace.archivedAt)
      .map((workspace) => ({
        workspaceId: workspace.workspaceId,
        cwd: workspace.cwd,
        kind: workspace.kind,
        worktreeRoot: workspace.worktreeRoot,
        isPaseoOwnedWorktree: workspace.isPaseoOwnedWorktree,
        isPaseoOwnedDirectory: workspace.isPaseoOwnedDirectory,
        mainRepoRoot: workspace.mainRepoRoot,
        worktreeManagerPluginId: workspace.worktreeManagerPluginId,
        untrustedSource: workspace.untrustedSource,
      }));
  };
  const markWorkspaceArchiving = (workspaceIds: Iterable<string>, archivingAt: string) =>
    workspaceArchiveOperations.markArchiving(workspaceIds, archivingAt);
  const clearWorkspaceArchiving = (workspaceIds: Iterable<string>) =>
    workspaceArchiveOperations.clearArchiving(workspaceIds);
  const emitWorkspaceUpdatesExternal = async (workspaceIds: Iterable<string>) => {
    await wsServer?.publishWorkspaceUpdates(workspaceIds);
  };
  const emitAgentRemovedExternal = async (agentId: string) => {
    await Promise.all(
      (wsServer?.listSessions() ?? []).map((session) =>
        session.emitAgentRemovedForExternalMutation(agentId),
      ),
    );
  };
  const emitStoredAgentUpdateExternal = async (record: StoredAgentRecord) => {
    await Promise.all(
      (wsServer?.listSessions() ?? []).map((session) =>
        session.emitAgentUpdateForExternalMutation(record),
      ),
    );
  };
  // The app's Restore workspace, run by daemon machinery (fleet_unarchive_*)
  // instead of one client session: the same recovery service, then every
  // session refreshes the restored workspace. Unlike the app's, it restores the
  // workspace alone; its callers unarchive the agents they mean and report them.
  const workspaceRecoveryExternal = createWorkspaceRecoveryService({
    paseoHome: config.paseoHome,
    worktreesRoot: config.worktreesRoot,
    getWorkspace: (workspaceId) => workspaceRegistry.get(workspaceId),
    getProject: (projectId) => projectRegistry.get(projectId),
    isDirectory: async (target) => (await stat(target).catch(() => null))?.isDirectory() ?? false,
    unarchiveWorkspace: async (workspace) => {
      await workspaceProvisioning.ensureWorkspaceRecordUnarchived(workspace, null);
    },
  });
  const restoreWorkspaceExternal = async (workspaceId: string) => {
    await workspaceRecoveryExternal.restore(workspaceId);
    const workspace = await workspaceRegistry.get(workspaceId);
    if (!workspace) {
      throw new Error(`Restored workspace record not found: ${workspaceId}`);
    }
    await Promise.all(
      (wsServer?.listSessions() ?? []).map((session) =>
        session.refreshRecoveredWorkspaceForExternalMutation(workspace),
      ),
    );
  };
  const ensureWorkspaceForCreateAndBroadcastExternal = async (
    cwd: string,
    firstAgentContext?: FirstAgentContext,
    context?: { background?: boolean; callerWorkspaceId?: string },
  ): Promise<string> => {
    const workspaceId = await ensureWorkspaceForCreateExternal(cwd, firstAgentContext, context);
    await emitWorkspaceUpdatesExternal([workspaceId]);
    return workspaceId;
  };
  const emitWorkspaceUpdateForCwdExternal = async (cwd: string) => {
    const workspaceIds = workspaceIdsOnCheckout(await workspaceRegistry.listActive(), cwd);
    await emitWorkspaceUpdatesExternal(workspaceIds);
  };
  const emitExternalSessionMessage = (message: SessionOutboundMessage) => {
    wsServer?.broadcast(wrapSessionMessage(message));
  };
  const workspaceAutoName = new WorkspaceAutoName({
    agentManager,
    workspaceRegistry,
    workspaceGitService,
    projectConfigStore,
    readDaemonConfig: () => ({ metadataGeneration: daemonConfigStore.get().metadataGeneration }),
    gitMutation: createGitMutationService({
      workspaceGitService,
      logger,
    }),
    emitWorkspaceUpdateForCwd: emitWorkspaceUpdateForCwdExternal,
    emitWorkspaceUpdateForWorkspaceId: async (workspaceId) => {
      await emitWorkspaceUpdatesExternal([workspaceId]);
    },
    logger,
  });

  // Every daemon and session archive caller builds its WorkspaceArchive here, so plugin
  // `workspace.archive.before` checks apply to the app, CLI, MCP, schedules and auto-archive alike.
  const pluginWorkspaceArchiveCheck = createPluginWorkspaceArchiveCheck({
    plugins: pluginRuntime,
    getWorkspace: (workspaceIdToCheck) => workspaceRegistry.get(workspaceIdToCheck),
  });
  const workspaceArchiveFactory: WorkspaceArchiveFactory = (archiveDeps) =>
    createWorkspaceArchive(archiveDeps, { extraChecks: [pluginWorkspaceArchiveCheck] });
  const buildDaemonWorkspaceArchiveDependencies = (
    overrides: Partial<ArchiveDependencies> = {},
  ): ArchiveDependencies => ({
    lifecycle: pluginRuntime,
    paseoHome: config.paseoHome,
    paseoWorktreesBaseRoot: config.worktreesRoot,
    worktreeManagers: pluginRuntime,
    workspaceArchiveOperations,
    github,
    workspaceGitService,
    projectConfigStore,
    agentManager,
    agentStorage,
    findWorkspaceIdForCwd: findWorkspaceIdForCwdExternal,
    listActiveWorkspaces: listActiveWorkspacesExternal,
    getWorkspace: (workspaceIdToGet) => workspaceRegistry.get(workspaceIdToGet),
    projectRegistry,
    archiveWorkspaceRecord: (workspaceIdToArchive, archivedAt, context) =>
      archiveWorkspaceRecordExternal(workspaceIdToArchive, context, archivedAt),
    emitWorkspaceUpdatesForWorkspaceIds: emitWorkspaceUpdatesExternal,
    markWorkspaceArchiving,
    clearWorkspaceArchiving,
    killTerminalsForWorkspace: (workspaceIdToKill) =>
      killTerminalsForWorkspace(
        { terminalManager, sessionLogger: overrides.sessionLogger ?? logger },
        workspaceIdToKill,
      ),
    stopWorkspaceSetup: (workspaceIdToStop) => workspaceSetupRuntime.stop(workspaceIdToStop),
    assertWorkspaceAutomationAllowed: (guardedWorkspaceId) =>
      assertWorkspaceAutomationAllowedForWorkspace(workspaceRegistry, guardedWorkspaceId),
    isCheckoutUntrusted: (checkoutPath) => isCheckoutUntrusted(workspaceRegistry, checkoutPath),
    sessionLogger: logger,
    ...overrides,
  });
  const createDaemonWorkspaceArchive = (
    overrides?: Partial<ArchiveDependencies>,
  ): WorkspaceArchive =>
    workspaceArchiveFactory(buildDaemonWorkspaceArchiveDependencies(overrides));

  setupAutoArchiveOnMerge({
    lifecycle: pluginRuntime,
    paseoHome: config.paseoHome,
    paseoWorktreesBaseRoot: config.worktreesRoot,
    worktreeManagers: pluginRuntime,
    workspaceArchiveOperations,
    daemonConfigStore,
    workspaceGitService,
    projectConfigStore,
    github,
    agentManager,
    agentStorage,
    terminalManager,
    logger,
    findWorkspaceIdForCwd: findWorkspaceIdForCwdExternal,
    getWorkspace: (workspaceId) => workspaceRegistry.get(workspaceId),
    assertWorkspaceAutomationAllowed: (guardedWorkspaceId) =>
      assertWorkspaceAutomationAllowedForWorkspace(workspaceRegistry, guardedWorkspaceId),
    isCheckoutUntrusted: (checkoutPath) => isCheckoutUntrusted(workspaceRegistry, checkoutPath),
    listActiveWorkspaces: listActiveWorkspacesExternal,
    getAutoArchivedChangeRequestUrl: async (workspaceId) =>
      (await workspaceRegistry.get(workspaceId))?.autoArchivedChangeRequestUrl ?? null,
    archiveWorkspaceRecord: archiveWorkspaceRecordExternal,
    markWorkspaceArchiving,
    clearWorkspaceArchiving,
    emitWorkspaceUpdatesForWorkspaceIds: emitWorkspaceUpdatesExternal,
    createWorkspaceArchive: createDaemonWorkspaceArchive,
  });

  const createPaseoWorktreeForTools = async (
    input: Parameters<typeof createPaseoWorktreeWorkflow>[1],
  ) => {
    return createPaseoWorktreeWorkflow(
      {
        lifecycle: pluginRuntime,
        paseoHome: config.paseoHome,
        worktreesRoot: config.worktreesRoot,
        createPaseoWorktree: async (workflowInput) => {
          return createRegisteredPaseoWorktree(workflowInput, {
            lifecycle: pluginRuntime,
            worktreeManagers: pluginRuntime,
            github,
            resolveDefaultBranch: (repoRoot: string) =>
              resolveWorktreeDefaultBranch(repoRoot, {
                daemonConfigStore,
                projectRegistry,
                workspaceGitService,
                projectConfigStore,
              }),
            workspaceGitService,
            workspaceProvisioning,
            warmWorktreePool,
            // Hint pooled agent providers to move an idle process to this cwd
            // ahead of the agent create. Resolved per call: provider clients
            // are replaced when provider config changes.
            prewarmAgentCwd: (cwd: string) => providerSnapshotManager.prewarmAgentCwd(cwd),
          });
        },
        warmWorkspaceGitData: async (workspace) => {
          await Promise.all(
            wsServer
              ?.listSessions()
              .map((session) => session.warmWorkspaceGitDataForWorkspace(workspace)) ?? [],
          );
        },
        autoNameWorkspaceBranchForFirstAgent: (autoNameInput) =>
          workspaceAutoName.scheduleForWorktree(autoNameInput),
        emitWorkspaceUpdateForWorkspaceId: async (workspaceId) => {
          await emitWorkspaceUpdatesExternal([workspaceId]);
        },
        cacheWorkspaceSetupSnapshot: () => {},
        startWorkspaceSetup: (workspaceId, operation) =>
          workspaceSetupRuntime.start(workspaceId, operation),
        assertWorkspaceAutomationAllowed: (guardedWorkspaceId) =>
          assertWorkspaceAutomationAllowedForWorkspace(workspaceRegistry, guardedWorkspaceId),
        emit: emitExternalSessionMessage,
        sessionLogger: logger,
        terminalManager,
        scriptRuntimeStore,
        projectConfigStore,
        getDaemonTcpPort: () => (boundListenTarget?.type === "tcp" ? boundListenTarget.port : null),
        getDaemonTcpHost: () => (boundListenTarget?.type === "tcp" ? boundListenTarget.host : null),
        onScriptsChanged: null,
      },
      input,
    );
  };

  const createAgentCommandDependencies: CreateAgentCommandDependencies = {
    agentManager,
    agentStorage,
    logger,
    paseoHome: config.paseoHome,
    worktreesRoot: config.worktreesRoot,
    terminalManager,
    providerSnapshotManager,
    createPaseoWorktree: createPaseoWorktreeForTools,
    ensureWorkspaceForCreate: ensureWorkspaceForCreateAndBroadcastExternal,
    getWorkspace: async (workspaceId) => {
      const record = await workspaceRegistry?.get(workspaceId);
      return record ? { cwd: record.cwd, archivedAt: record.archivedAt } : null;
    },
  };
  const createAgent = (input: Parameters<typeof createAgentCommand>[1]) =>
    createAgentCommand(createAgentCommandDependencies, input);
  const requestWorkspaceArchive = (
    workspaceId: string,
    requestId: string,
    options?: { actorAgentId?: string },
  ) =>
    createDaemonWorkspaceArchive().archive({
      scope: { kind: "workspace", workspaceId },
      ...(options?.actorAgentId ? { actorAgentId: options.actorAgentId } : {}),
      requestId,
    });
  const archiveWorkspaceByIdExternal = async (
    ...input: Parameters<typeof requestWorkspaceArchive>
  ) => {
    const result = await requestWorkspaceArchive(...input);
    if (result.status === "blocked") {
      throw new Error(formatArchiveWarningsSummary(result.warnings));
    }
    return result;
  };
  const hubAgentLifecycle = new CreateAgentLifecycleDispatch({
    paseoHome: config.paseoHome,
    worktreesRoot: config.worktreesRoot,
    agentManager,
    workspaceArchive: createDaemonWorkspaceArchive(),
    createPaseoWorktreeWorkflow: createPaseoWorktreeForTools,
    archiveAgentForClose: (agentId) =>
      archiveAgentCommand({ agentManager, agentStorage, logger }, agentId),
    emit: emitExternalSessionMessage,
    emitAgentRemove: async () => undefined,
    logger,
  });
  const hubRelationships = new HubRelationshipController({
    paseoHome: config.paseoHome,
    hostname: getHostName(),
    serverId,
    daemonKeyFingerprint: daemonKeyFingerprint(daemonKeyPair.publicKeyB64),
    logger,
    remote: dependencies.hubRelationshipRemote ?? new DirectHubRelationshipRemote(),
    clock: dependencies.hubRelationshipClock,
    retryPolicy: dependencies.hubRelationshipRetryPolicy,
    createDaemonId: dependencies.createHubDaemonId,
    attachSocket: async (socket, options) => {
      if (!wsServer) throw new Error("WebSocket server is not running");
      await wsServer.attachExternalSocket(
        socket,
        { transport: "hub", hubDaemonId: options.daemonId },
        {
          principalId: options.principalId,
          permissions: options.permissions,
          authMethod: "hub",
          hubExecutionAgents: options.agents,
        },
        options.sessionProtocol === "legacy"
          ? {
              type: "hello",
              clientId: `hub:${options.daemonId}`,
              clientType: "hub",
              protocolVersion: 1,
            }
          : undefined,
      );
    },
    updateAttachedPermissions: (principalId, permissions) => {
      if (!wsServer) throw new Error("WebSocket server is not running");
      wsServer.updatePrincipalPermissions(principalId, permissions);
    },
    createExecutionAgents: (daemonId) =>
      new DaemonExecutions({
        daemonId,
        agentManager,
        agentStorage,
        agentProjector,
        createAgent,
        // agentStorage is required for phantom-run reconciliation on cancel
        // (fork: dead "running" records must go to error, not stay zombies).
        interruptAgent: (agentId) =>
          cancelAgentRunCommand({ agentManager, agentStorage, logger }, agentId),
        archiveWorkspace: archiveWorkspaceByIdExternal,
        cleanupFailedCreate: (input) =>
          hubAgentLifecycle.cleanupCreatedWorktreeAfterFailedAgentCreate(input),
      }),
  });

  const baseCheckoutSyncService = new BaseCheckoutSyncService({
    logger,
    projectRegistry,
    workspaceRegistry,
    workspaceGitService,
    agentStorage,
    agentManager,
  });
  baseCheckoutSyncService.start();
  const idleCloseOmpService = new IdleCloseOmpService({
    agentManager,
    daemonConfigStore,
    logger,
  });
  idleCloseOmpService.start();
  const keepAwakeService = new KeepAwakeService({
    agentManager,
    daemonConfigStore,
    logger,
    paseoHome: config.paseoHome,
  });
  keepAwakeService.start();

  // Hoisted: closures below capture the service and run only after boot.
  let missionControlService: MissionControlService;
  const missionControlHostAlias = daemonConfigStore.get().missionControl?.hostAlias?.trim() || null;

  // The meta-actions executor deps, shared by the commander-host hook
  // (metaFromProposal — local apply + peer routing) and the peer hook
  // (metaApplyRemote — applies a forwarded plan against THIS daemon's
  // registries). hostAlias + peerManager feed resolveMetaTargetHost so the
  // plan's serverId resolves through the same fleet map the fleet tools use.
  // Built lazily (a factory): the peer manager is constructed AFTER the
  // service in bootstrap, so the fleet map must resolve at apply time, not at
  // service construction.
  const metaActionsDeps = (): MetaActionsDependencies => ({
    serverId,
    hostName: getHostName(),
    hostAlias: missionControlHostAlias,
    hostNames: () => fleetHostNamesFromConfig(configuredHostnames),
    hostAliases: () => centralMissionControlConfig.get().routing.hostAliases,
    logger,
    agentManager,
    agentStorage,
    workspaceRegistry,
    projectRegistry,
    archiveWorkspace: requestWorkspaceArchive,
    archiveProjectWorkspaces: (request) => createDaemonWorkspaceArchive().archiveSet(request),
    // fleet_archive_agent: archiving a workspace's last active agent archives the workspace too.
    archiveAgent: async (agentId: string) => {
      const result = await archiveAgentCommand({ agentManager, agentStorage, logger }, agentId);
      await missionControlService.archiveWorkspaceIfLastAgentArchived(agentId);
      return result;
    },
    mkdirp: async (dirPath: string) => {
      await mkdir(dirPath, { recursive: true });
    },
    ensureGitRepository: (dirPath: string, title: string) =>
      ensureGitRepository(dirPath, buildProjectReadme(title)),
    resolveScratchRoot: () =>
      centralMissionControlConfig.get().routing.scratchRootByHost?.[serverId] ?? null,
    emitStoredAgentUpdate: emitStoredAgentUpdateExternal,
    peerManager: peerManager ?? null,
  });

  // Hoisted peer-manager slot: constructed later in bootstrap (after the
  // MissionControlService), but the service's central-config routing needs a
  // lazy reference to it (forward patches to the commander host, push
  // replicas to peers, sync-on-connect). The closure reads the slot at call
  // time, so the eventual assignment below is always visible.
  let peerManager: PeerManager | null = null;
  missionControlService = new MissionControlService({
    paseoHome: config.paseoHome,
    onRunRecordFinalized: (record) => memoryService.pushRunRecord(record),
    logger,
    agentManager,
    agentStorage,
    daemonConfigStore,
    serverId,
    hostName: getHostName(),
    // The peer manager is constructed after the service: resolve it lazily.
    peerManager: () => peerManager,
    agentMessages: () => {
      if (!wsServer) throw new Error("Daemon is not accepting agent messages");
      return wsServer.agentMessages;
    },
    broadcast: (message) => wsServer?.broadcast(wrapSessionMessage(message)),
    centralConfig: centralMissionControlConfig,
    workspaceRegistry,
    projectRegistry,
    onWorkspaceUpdated: async (workspaceId) => {
      await emitWorkspaceUpdatesExternal([workspaceId]);
    },
    archiveWorkspace: archiveWorkspaceByIdExternal,
    // Meta tools apply directly, routed to the plan's host.
    metaApplyDirect: (metaPlan) => applyRoutedMetaPlan(metaActionsDeps(), metaPlan, "mcp-direct"),
    // Peer branch of the meta apply: another host forwards a plan whose
    // metaPlan.serverId names THIS host (mission_control.meta.apply).
    // Re-validate against this daemon's own registries and apply here.
    metaApplyRemote: (metaPlan) => applyMetaPlan(metaActionsDeps(), metaPlan),
    // M6 run records: resolve the workspace/project attribution frozen into a
    // run record at assembly time (live registries; falls back to the cwd →
    // workspace path when the agent carries no workspaceId).
    resolveRunPlacement: async ({ workspaceId, cwd }) => {
      let resolvedWorkspaceId = workspaceId ?? null;
      if (!resolvedWorkspaceId && cwd) {
        resolvedWorkspaceId = await findWorkspaceIdForCwdExternal(cwd);
      }
      if (!resolvedWorkspaceId) {
        return { workspaceId: null, workspaceTitle: null, projectId: null, projectName: null };
      }
      const workspace = await workspaceRegistry.get(resolvedWorkspaceId);
      if (!workspace) {
        return {
          workspaceId: resolvedWorkspaceId,
          workspaceTitle: null,
          projectId: null,
          projectName: null,
        };
      }
      const project = workspace.projectId
        ? await projectRegistry.get(workspace.projectId).catch(() => null)
        : null;
      return {
        workspaceId: resolvedWorkspaceId,
        workspaceTitle: resolveWorkspaceDisplayName(workspace),
        projectId: workspace.projectId ?? null,
        projectName: project ? resolveProjectDisplayName(project) : null,
      };
    },
    // F2: a reviewState change (verdict / mark-done / clear / reopen /
    // aged-out sweep / completed report) re-buckets the agent but produces
    // no lifecycle mutation. Live agents re-emit state inside the service
    // (agent_state → every session's agent_update subscription); a
    // CLOSED/STORED agent has no live state, so fan the stored-record
    // upsert out to every trusted session here — the same external-mutation
    // path meta-actions use, with the recomputed bucket attached at the
    // session's wire boundary (enrichStoredPayload).
    onReviewStateChanged: (agentId) => {
      void (async () => {
        const record = await agentStorage.get(agentId).catch(() => null);
        if (!record) {
          return;
        }
        await Promise.all(
          (wsServer?.listSessions() ?? []).map((session) =>
            session.emitAgentUpdateForExternalMutation(record),
          ),
        );
      })().catch((error) => {
        logger.warn({ err: error, agentId }, "mission_control.review_state_stored_push_failed");
      });
    },
  });
  await missionControlService.start();
  logger.info({ elapsed: elapsed() }, "Mission control service initialized");

  // ADR 0002 itsaplan bridge: fully inert while central config `itsaplan`
  // is absent (every entry point checks getConfig() first). Machinery
  // delivery reuses the exact primitive Mission Control's own machinery
  // turns use (service.ts dispatchMachineryTurn) rather than the per-agent
  // event pipeline — a new-ticket dispatch prompt has no agentId yet.
  itsaplanBridge = new ItsaplanBridge({
    logger,
    serverId,
    agentManager,
    agentStorage,
    missionControl: missionControlService,
    // Webhook ingress terminates on this host, but a ticket's agent commonly
    // runs on a peer, so the inbound projection needs fleet reach. Queried on
    // demand rather than from the fleet index snapshot: a ticket can be moved
    // seconds after dispatch, and that snapshot refreshes periodically.
    fleet: {
      findAgentByIssue: async (issueId) => {
        if (!peerManager) {
          return null;
        }
        for (const status of peerManager.getPeerStatuses()) {
          if (status.state !== "online") {
            continue;
          }
          const client = peerManager.getPeerClient(status.name);
          if (!client || typeof client.fetchAgents !== "function") {
            continue;
          }
          try {
            const payload = await client.fetchAgents({
              filter: { includeArchived: false },
              page: { limit: 200 },
            });
            for (const entry of payload?.entries ?? []) {
              if (getItsaplanIssueIdFromLabels(entry?.agent?.labels) === issueId) {
                return { agentId: entry.agent.id, host: status.name };
              }
            }
          } catch (error) {
            logger.warn(
              { err: error, peer: status.name, issueId },
              "itsaplan.bridge.peer_agent_lookup_failed",
            );
          }
        }
        return null;
      },
      setLifecycle: async ({ host, agentId, action }) => {
        const client = peerManager?.getPeerClient(host) ?? null;
        const peerServerId = peerManager?.getPeerServerId(host) ?? null;
        if (!client || !peerServerId) {
          return { ok: false, error: `peer ${host} is not reachable` };
        }
        try {
          const payload = await client.missionControlLifecycleSet({
            serverId: peerServerId,
            agentId,
            action,
          });
          return payload.ok ? { ok: true } : { ok: false, error: payload.error ?? "rejected" };
        } catch (error) {
          return { ok: false, error: error instanceof Error ? error.message : String(error) };
        }
      },
      getLifecycleBucket: async ({ host, agentId }) => {
        const client = peerManager?.getPeerClient(host) ?? null;
        if (!client || typeof client.fetchAgent !== "function") {
          return null;
        }
        try {
          const payload = await client.fetchAgent({ agentId });
          return payload?.agent?.bucket ?? null;
        } catch (error) {
          logger.warn(
            { err: error, peer: host, agentId },
            "itsaplan.bridge.peer_agent_bucket_lookup_failed",
          );
          return null;
        }
      },
      steerWorkerPrompt: async ({ host, agentId, prompt }) => {
        const client = peerManager?.getPeerClient(host) ?? null;
        if (!client || typeof client.sendAgentMessage !== "function") {
          return { ok: false, error: `peer ${host} is not reachable` };
        }
        try {
          await client.sendAgentMessage(agentId, prompt, { dispatchMode: "steer" });
          return { ok: true };
        } catch (error) {
          return { ok: false, error: error instanceof Error ? error.message : String(error) };
        }
      },
    },
    projectStore: itsaplanProjectStore,
    getConfig: getItsaplanConfig,
    // A ticket moved to Done/Canceled archives its agents and, unless another
    // live agent shares it, their workspace (same commands as the app's archive).
    workspaceRegistry,
    projectRegistry,
    archiveWorkspace: archiveWorkspaceByIdExternal,
    archiveAgent: (agentId: string) =>
      archiveAgentCommand({ agentManager, agentStorage, logger }, agentId),
    getWebhookUrl: () => createItsaplanWebhookUrl(boundListenTarget, networkInterfaces()),
    resolvePaseoProjectKey: async (agentId) => {
      const live = agentManager.getAgent(agentId);
      const workspaceId = live?.workspaceId;
      const cwd = live?.cwd;
      const workspaces = await workspaceRegistry.listAll();
      let match = workspaceId ? workspaces.find((w) => w.workspaceId === workspaceId) : undefined;
      if (!match && cwd) {
        match = workspaces.find((w) => w.cwd === cwd);
      }
      if (!match) {
        const stored = await agentStorage.get(agentId);
        if (stored?.workspaceId) {
          match = workspaces.find((w) => w.workspaceId === stored.workspaceId);
        } else if (stored?.cwd) {
          match = workspaces.find((w) => w.cwd === stored.cwd);
        }
      }
      if (!match?.projectId) {
        return null;
      }
      const project = await projectRegistry.get(match.projectId);
      return project?.projectKey ?? null;
    },
    // Todo tickets start their worker directly: fleet_create_agent places it
    // from the brief (named host/project/model first, then the fleet rules).
    dispatchWorker: async ({ title, brief, images, labels }) => {
      const { catalog } = await getFleetMcpCatalog("itsaplan-bridge");
      const result = await catalog.executeTool("fleet_create_agent", {
        title,
        initialPrompt: brief,
        labels,
        ...(images && images.length > 0 ? { images } : {}),
      });
      const created = z.object({ agentId: z.string() }).safeParse(result.structuredContent);
      return created.success ? created.data.agentId : null;
    },
    steerWorkerPrompt: async (agentId, prompt) => {
      // Same path a user message takes for a blocked worker (session.ts
      // dispatchAgentMessageRun): a mid-run steer with the pending
      // permission prompts cleared so the answer can actually land.
      if (!wsServer) throw new Error("Daemon is not accepting agent messages");
      await sendPromptToAgent({
        agentMessages: wsServer.agentMessages,
        agentManager,
        agentStorage,
        agentId,
        prompt,
        activeTurnBehavior: "steer",
        replaceOrigin: "user",
        clearPendingPermissions: true,
        logger,
      });
    },
  });
  itsaplanBridge.start();
  itsaplanWebhookIngress.setHandler(createItsaplanWebhookRouteHandler(itsaplanBridge, logger));
  // Placement routing (routing.suggest.* + fleet_create_agent's placement) and
  // metadataModel text generation. Reads central config live (replicated to
  // every host), so every daemon can route.
  const routingService = new RoutingService({
    serverId,
    logger,
    getCentralConfig: () => centralMissionControlConfig.get(),
    loadFleet: () =>
      buildFleetContextData({
        agentManager,
        agentStorage,
        workspaceRegistry,
        projectRegistry,
        projectConfigStore,
        providerSnapshotManager,
        peerManager: () => peerManager,
        daemonConfigStore,
        centralConfig: centralMissionControlConfig.get(),
        serverId,
        hostName: getHostName(),
        logger,
        inventoryOnly: false,
      }),
    scratch: {
      registerProject: (directoryPath) =>
        workspaceProvisioning.findOrCreateProjectForDirectory(directoryPath),
      setDescriptionIfMissing: async (projectId, description) => {
        await projectRegistry.update(projectId, (record) =>
          record.description
            ? record
            : { ...record, description, updatedAt: new Date().toISOString() },
        );
      },
      ensureBaseWorkspace: async (projectId) => {
        const workspaceId = await workspaceReconciliation.ensureProjectBaseWorkspace(projectId);
        const workspace = workspaceId ? await workspaceRegistry.get(workspaceId) : null;
        return workspace && !workspace.archivedAt ? workspace : null;
      },
    },
  });
  agentManager.setMetadataCompletion((prompt) => routingService.completeMetadata(prompt));
  // Once per host: offer the whole history (indexed transcripts and run records) to
  // fleet-memory, so a host that was asleep, new, or only just pointed at memory
  // catches up by itself. Checked every 5 minutes; unchanged items the memory
  // already has are dropped by the outbox.
  let offeringHistory = false;
  const offerHistoryToMemory = async () => {
    if (offeringHistory || !memoryService.needsInitialBackfill()) return;
    offeringHistory = true;
    try {
      const agents = (await transcriptSearch?.handOverAll()) ?? 0;
      const runs = missionControlService.getRunRecords();
      for (const record of runs) memoryService.pushRunRecord(record);
      memoryService.markInitialBackfill();
      logger.info({ agents, runs: runs.length }, "memory.initial_backfill_queued");
    } catch (error) {
      logger.warn({ err: error }, "memory.initial_backfill_failed");
    } finally {
      offeringHistory = false;
    }
  };
  setTimeout(() => void offerHistoryToMemory(), 60_000).unref();
  setInterval(() => void offerHistoryToMemory(), 5 * 60_000).unref();
  // Every host gets its scratch ("experiments") project and base workspace
  // without waiting for the first scratch placement: History Ask agents and
  // one-off work land there.
  if (config.ensureScratchProjectOnBoot !== false) {
    bootRegistryTasks.push(
      routingService.ensureScratchWorkspace().catch((error) => {
        logger.warn({ err: error }, "Failed to ensure the scratch project");
      }),
    );
  }
  // Sidebar search (agent.search.*): plain full-text search over this host's agents.
  const agentSearchService = new AgentSearchService({
    listAgents: () => agentStorage.readFleetInventory(),
    getRunRecords: () => missionControlService.getRunRecords(),
    readLiveBrief: async (agentId) =>
      agentManager.getAgent(agentId) ? fetchLaunchBrief(agentManager, agentId) : null,
    searchTranscripts: (query) => transcriptSearch?.search(query) ?? [],
    getArchivedWorkspaces: async () =>
      new Map(
        (await workspaceRegistry.listAll()).flatMap((workspace) =>
          workspace.archivedAt ? [[workspace.workspaceId, workspace.archivedAt] as const] : [],
        ),
      ),
  });
  // The app's agent.unarchive RPC runs the same restore as fleet_unarchive_agent.
  const unarchiveAgent: UnarchiveAgent = (agentId) =>
    unarchiveAgentOnThisHost(
      {
        agentManager,
        agentStorage,
        workspaceRegistry,
        restoreWorkspace: restoreWorkspaceExternal,
        emitStoredAgentUpdate: emitStoredAgentUpdateExternal,
      },
      agentId,
    );
  // Callback targets agents keep for every turn (fleet_set_agent_notify): each turn an agent
  // starts here arms a watch for its entries, next to the targets of the call that started it.
  const persistentNotify = createPersistentNotify({
    agentManager,
    agentStorage,
    isConfigured: (name) => loadNamedNotifyTargets().has(name),
    arm: (agentId, turnId, entry) => {
      const targetRef = persistentTargetRef(entry);
      const target = bindNotifyTarget(targetRef, loadNamedNotifyTargets());
      if (!target) {
        logger.warn({ agentId, turnId, targetRef }, "persistent notify target is not configured");
        return;
      }
      void getFleetMcpCatalog(PERSISTENT_NOTIFY_CLIENT)
        .then(({ catalog }) =>
          mcpFinishNotifier.arm({
            client: PERSISTENT_NOTIFY_CLIENT,
            tool: "persistentNotify",
            agentId,
            turnId,
            context: entry.context ?? null,
            targetRef,
            target,
            waitForAgent: createFleetMcpWaitForAgent(catalog),
            persistent: true,
            ...(entry.messages ? { messages: entry.messages } : {}),
          }),
        )
        .catch((error: unknown) => {
          logger.warn({ err: error, agentId, turnId }, "persistent notify watch failed");
        });
    },
    logger,
  });
  let stopPersistentNotify: (() => void) | null = null;
  // n8n runs every watch; the hub host reads them there and the other hosts ask it.
  const fleetHosts = createFleetHostResolver({
    selfLabel: missionControlHostAlias ?? LOCAL_FLEET_HOST,
    serverId,
    hostname: getHostName(),
    hostAlias: missionControlHostAlias,
    hostNames: () => fleetHostNamesFromConfig(configuredHostnames),
    hostAliases: () => centralMissionControlConfig.get().routing.hostAliases,
    peerManager: {
      getPeerStatuses: () => peerManager?.getPeerStatuses() ?? [],
      getPeerIdentities: () => peerManager?.getPeerIdentities() ?? [],
    },
  });
  const agentWatches = createAgentWatchService({
    filePath: path.join(config.paseoHome, "agent-watches.json"),
    logger,
    getConfig: () => centralMissionControlConfig.get().agentWatches,
    resolveSecret: resolveVaultSecret,
    isThisHost: (host) => {
      const resolution = fleetHosts.resolve(host);
      return resolution.ok && resolution.kind === "local";
    },
    peerClient: (host) => {
      const resolution = fleetHosts.resolve(host);
      return resolution.ok && resolution.kind === "peer"
        ? (peerManager?.getPeerClient(resolution.peerName) ?? null)
        : null;
    },
    runOnHub: async (client, args) => {
      // Setting a watch may try its check there first.
      const outcome = await executeFleetToolOnPeer(client, "fleet_watch", args, 200_000);
      if (!outcome.ok) throw new Error(outcome.error);
      return outcome.structuredContent;
    },
    onChange: (agentId) => {
      if (agentManager.getAgent(agentId)) {
        agentManager.republishAgentState(agentId);
        return;
      }
      void agentStorage
        .get(agentId)
        .then((record) => (record ? emitStoredAgentUpdateExternal(record) : undefined))
        .catch((error: unknown) => {
          logger.warn({ err: error, agentId }, "agent watch push failed");
        });
    },
  });
  // Vault-backed secrets are read once per daemon run: load every aside://
  // reference the config names now (routing keys, MCP client webhooks) so the
  // first request does not pay for the vault. Values are never logged.
  void warmVaultSecrets([
    ...Object.values(centralMissionControlConfig.get().routingSecrets ?? {}),
    ...(loadPersistedConfig(config.paseoHome).daemon?.mcp?.notifyTargets ?? []).flatMap((target) =>
      Object.values(target.headers ?? {}).concat(target.signingSecret ?? []),
    ),
  ]).then((counts) => logger.info(counts, "vault secrets loaded"));
  const itsaplanProjectSyncDeps = {
    store: itsaplanProjectStore,
    getConfig: getItsaplanConfig,
    // null (unix-socket-only daemons, or before the listener binds) defers
    // project mapping until a TCP target exists.
    getWebhookUrl: () => createItsaplanWebhookUrl(boundListenTarget, networkInterfaces()),
    paseoHome: config.paseoHome,
    serverId,
    logger,
  };
  const resyncItsaplanProjects = async () =>
    runItsaplanProjectResync(await projectRegistry.list(), itsaplanProjectSyncDeps);
  app.post(
    "/api/itsaplan/resync",
    createItsaplanResyncRouteHandler(resyncItsaplanProjects, logger),
  );
  const unsubscribeItsaplanProjectSync = attachItsaplanProjectSync(
    projectRegistry,
    itsaplanProjectSyncDeps,
  );
  const itsaplanReconcileService = new ItsaplanReconcileService({
    agentStorage,
    missionControl: missionControlService,
    projectStore: itsaplanProjectStore,
    getConfig: getItsaplanConfig,
    closeTicket: (issueId) =>
      itsaplanBridge?.handleTicketCompletedOrCanceled(issueId) ?? Promise.resolve(),
    reconcileOwnedBoards: () => itsaplanBridge?.reconcileOwnedBoards() ?? Promise.resolve(),
    archiveOrphanedBoards: async () =>
      archiveOrphanedItsaplanBoards(await projectRegistry.list(), itsaplanProjectSyncDeps),
    logger,
  });
  itsaplanReconcileService.start();

  // Spec 01 change 1: clean running→idle transitions notify Mission Control
  // directly — finishes no longer latch a "finished" attention, so this
  // setter is the ONLY clean-finish signal. The manager is constructed
  // before the service; the setter is safe to call any time after both exist
  // (the service dedupes per run and excludes untracked classes itself).
  agentManager.setAgentFinishedCallback(({ agentId }) => {
    missionControlService.handleAgentFinished({ agentId });
    transcriptSearch?.scheduleReindex(agentId);
  });

  // Identity backfill: names for agents missing one (free), descriptions for
  // closed agents and titles for untitled workspaces via the metadataModel
  // only, capped to avoid a first-boot stampede. Fire-and-forget: boot must
  // not block on LLM calls; new agents are named by the onAgentCreated hook
  // regardless.
  void runIdentityBackfill({
    agentManager,
    agentStorage,
    naming: agentNamingService,
    workspaceRegistry,
    workspaceGitService,
    projectConfigStore,
    readDaemonConfig: () => ({
      metadataGeneration: daemonConfigStore.get().metadataGeneration,
    }),
    logger,
  }).catch((error) => {
    logger.warn({ err: error }, "Identity backfill failed");
  });

  peerManager = new PeerManager({
    peers: loadPersistedConfig(config.paseoHome).peers ?? [],
    logger,
    appVersion: daemonVersion,
    lastSeenPath: path.join(config.paseoHome, "peer-last-seen.json"),
  });

  const docThreadsRuntime = await openDocThreads({
    paseoHome: config.paseoHome,
    logger,
    agentStorage,
    agentManager,
    // Held messages wait too, but are not pending.
    hasQueuedMessages: (agentId) =>
      wsServer !== null &&
      (wsServer.agentMessages.hasPending(agentId) ||
        wsServer.agentMessages.pendingMessageIds(agentId).length > 0),
  });
  const docThreadsService = docThreadsRuntime?.service ?? null;
  const hubResolution = fleetHosts.resolve(topicsHub);
  const topics = topicsHub
    ? new TopicService({
        database,
        serverId,
        host: missionControlHostAlias || getHostName(),
        logger,
        hub: hubResolution.ok && hubResolution.kind === "local",
        manager: agentManager,
        storage: agentStorage,
        async project(workspaceId) {
          const workspace = await workspaceRegistry.get(workspaceId);
          const project = workspace?.projectId
            ? await projectRegistry.get(workspace.projectId)
            : null;
          return project?.customName || project?.displayName || null;
        },
        threads: docThreadsRuntime?.store ?? null,
        threadService: docThreadsService,
        queue: () => {
          if (!wsServer) throw new Error("Daemon is not accepting messages");
          return wsServer.agentMessages;
        },
        peer: (target) => {
          const peer = fleetHosts.resolve(target ?? topicsHub);
          return peer.ok && peer.kind === "peer"
            ? (peerManager?.getPeerClient(peer.peerName) ?? null)
            : null;
        },
        index: (item) => memoryService.pushTopic(item),
      })
    : null;
  if (docThreadsService) {
    docThreadsService.onChange((change) => {
      wsServer?.broadcast(wrapSessionMessage({ type: "doc_threads.changed", ...change }));
    });
    docThreadsService.onAnswering((piece) => {
      wsServer?.broadcast(wrapSessionMessage({ type: "doc_threads.answering", ...piece }));
    });
    app.use("/api/doc-threads", createDocThreadsRouter(docThreadsService, logger));
  }
  const fleetBrowser = await openFleetBrowser({
    paseoHome: config.paseoHome,
    logger,
    agentStorage,
    agentManager,
  });
  fleetBrowser.onChange((change) => {
    wsServer?.broadcast(wrapSessionMessage({ type: "fleet_browser.changed", ...change }));
  });

  const changeRequestWatches = createChangeRequestWatches({
    router: createChangeRequestRouter({ forgeResolver }),
    backgroundWork: agentManager,
    paseoHome: config.paseoHome,
    logger,
    isActive: async (agentId) => {
      const record = await agentStorage.get(agentId);
      return record ? !record.archivedAt : Boolean(agentManager.getAgent(agentId));
    },
    messages: () => {
      if (!wsServer) throw new Error("Daemon is not accepting agent messages");
      return wsServer.agentMessages;
    },
    receipts: () => {
      if (!wsServer) throw new Error("Daemon is not accepting agent messages");
      return wsServer.messageReceipts;
    },
  });

  agentManager.setArchivedQueueBoundary({
    pendingIds: (agentId) => wsServer?.agentMessages.pendingMessageIds(agentId) ?? [],
    pendingSources: (agentId) => wsServer?.agentMessages.pendingMessageSources(agentId) ?? [],
    clearArchived: async (agentId, options) => {
      if (!wsServer) return { cleared: false, unclearedIds: [] };
      try {
        await wsServer.agentMessages.clearRecipient(agentId, "archived", options);
        return { cleared: true };
      } catch (err) {
        logger.warn({ err, agentId }, "Could not clear archived agent's queue");
        return {
          cleared: false,
          unclearedIds: wsServer.agentMessages.unclearedMessageIds(agentId),
        };
      }
    },
  });

  const agentSubscriptions = createAgentSubscriptions({
    store: createSqliteAgentSubscriptionStore(database),
    serverId,
    paseoHome: config.paseoHome,
    logger,
    messages: () => {
      if (!wsServer) throw new Error("Daemon is not accepting agent messages");
      return wsServer.agentMessages;
    },
    callerIsActive: async (agentId) => {
      const record = await agentStorage.get(agentId);
      return record ? !record.archivedAt : Boolean(agentManager.getAgent(agentId));
    },
    awaitResumedRun: (agentId, signal) =>
      awaitResumedRun({ agentManager, agentStorage, agentId, signal }),
    ...createSubscriptionObservation({
      agentManager,
      agentStorage,
      agentProjector,
      waitForResume: restartRecovery.waitForResume,
      serverId,
      logger,
      holdPermissionNotices: () => pluginRuntime.hasHook("agent.permission.before"),
      messages: () => {
        if (!wsServer) throw new Error("Daemon is not accepting agent messages");
        return wsServer.agentMessages;
      },
      hosts: () => {
        if (!wsServer) throw new Error("Daemon is not accepting host operations");
        return wsServer.toolHosts(OWNER_PERMISSIONS);
      },
    }),
  });

  agentManager.setAwaitedAgents(agentSubscriptions);
  agentManager.setAgentDetachedCallback(async (agentId) => {
    await agentSubscriptions
      .onAgentDetached(agentId)
      .catch((err) =>
        logger.warn({ err, agentId }, "Could not remove parent-bound subscriptions on detach"),
      );
  });

  agentManager.setAgentArchivedCallback(async (agentId, context) => {
    wsServer?.agentQueue.evict({ agentId });
    wsServer?.evictAgentNotificationState(agentId);
    docThreadsService?.removeForks(agentId);
    await agentSubscriptions
      .onAgentClosed({
        agentId,
        reason: "archived",
        actorAgentId: context?.actorAgentId,
        title: context?.title,
        wasActive: context?.wasActive ?? false,
        hasQueuedMessageFrom: context?.hasQueuedMessageFrom,
      })
      .catch((err) =>
        logger.warn({ err, agentId }, "Could not update agent subscriptions on archive"),
      );
    await changeRequestWatches
      .archive(agentId)
      .catch((err) =>
        logger.warn({ err, agentId }, "Could not remove archived agent's change request watches"),
      );
  });
  logger.info({ elapsed: elapsed() }, "Loading persisted agent registry");
  // Startup loads persisted agent history once before restoring the registry.
  const persistedRecordCount = await agentStorage.countAll();
  logger.info(
    { elapsed: elapsed() },
    `Agent registry loaded (${persistedRecordCount} record${persistedRecordCount === 1 ? "" : "s"}); agents will initialize on demand`,
  );
  logger.info(
    "Voice mode configured for agent-scoped resume flow (no dedicated voice assistant provider)",
  );
  logger.info({ elapsed: elapsed() }, "Preparing voice and MCP runtime");
  // One store for every MCP catalog: catalogs are rebuilt on a TTL, and a
  // chunked upload must outlive that.
  const chunkedUploads = new ChunkedUploadSessions(
    new FileUploadStore({ paseoHome: config.paseoHome }),
  );

  /** A deleted agent's queue and subscriptions go with it, awaited before delete teardown releases its guard. */
  function connectAgentMessageLifecycle(
    agentMessages: AgentMessageDelivery,
    agentQueue: AgentQueueBackend,
    onAgentRemoved?: (agentId: string) => void,
  ): void {
    agentManager.setAgentRemovedCallback(async (agentId, context) => {
      await agentMessages
        .clearRecipient(
          agentId,
          "deleted",
          context?.title !== undefined ? { recipientTitle: context.title } : undefined,
        )
        .catch((err) => logger.warn({ err, agentId }, "Could not clear deleted agent's queue"));
      await agentSubscriptions
        .onAgentClosed({
          agentId,
          reason: "deleted",
          title: context?.title,
          wasActive: context?.wasActive ?? false,
          hasQueuedMessageFrom: context?.hasQueuedMessageFrom,
        })
        .catch((err) =>
          logger.warn({ err, agentId }, "Could not update agent subscriptions on delete"),
        );
      agentQueue.evict({ agentId });
      docThreadsService?.removeForks(agentId);
      onAgentRemoved?.(agentId);
    });
    agentMessages.onWithdrawn(
      ({ recipientId, recipientTitle, id, reason, source, actorAgentId, alreadyAnnounced }) => {
        if (reason === "withdrawn" || alreadyAnnounced) return;
        return agentSubscriptions.onQueuedMessageDropped({
          recipientId,
          ...(recipientTitle !== undefined ? { title: recipientTitle } : {}),
          messageId: id,
          reason,
          source,
          actorAgentId,
        });
      },
    );
  }

  const idleRuntimeCleanup = createIdleRuntimeCleanup({
    enabled: daemonConfigStore.get().idleRuntimeCleanup !== false,
    runtimes: () => agentManager.getRuntimeCleanupCandidates(),
    isProtected: (agentId) =>
      agentSubscriptions.hasPendingForCaller(agentId) ||
      (wsServer?.agentMessages.hasPending(agentId) ?? false),
    logger,
  });

  const unsubscribeIdleRuntimeCleanup = connectIdleRuntimeCleanupConfig(
    daemonConfigStore,
    idleRuntimeCleanup,
  );

  const createAgentToolHostDependencies = (
    runtime: PaseoToolRuntimeContext,
  ): PaseoToolHostDependencies => ({
    changeRequestWatches,
    agentSubscriptions: () => agentSubscriptions,
    agentMessages: () => {
      if (!wsServer) throw new Error("Daemon is not accepting agent messages");
      return wsServer.agentMessages;
    },
    serverId,
    hosts: () => {
      if (!wsServer) throw new Error("Daemon is not accepting host operations");
      return wsServer.toolHosts(OWNER_PERMISSIONS);
    },
    agentManager,
    agentStorage,
    terminalManager,
    getDaemonTcpPort: () => (boundListenTarget?.type === "tcp" ? boundListenTarget.port : null),
    providerSnapshotManager,
    daemonConfigStore,
    resolveTargetUsageReports: async (targets) => {
      if (daemonConfigStore.get().usage?.enabled === false) return targets.map(() => []);
      const scopes = targets.map((target) =>
        providerSnapshotManager.resolveTargetUsageScope(target).catch((err) => {
          logger.warn({ err, provider: target.provider }, "Failed to resolve target usage scope");
          return null;
        }),
      );
      return pluginRuntime.resolveTargetUsageReports(scopes, { maxWaitMs: 1500 });
    },
    github,
    workspaceGitService,
    projectConfigStore,
    worktreeManagers: pluginRuntime,
    workspaceArchiveOperations,
    createWorkspaceArchive: createDaemonWorkspaceArchive,
    assertWorkspaceAutomationAllowed: (guardedWorkspaceId) =>
      assertWorkspaceAutomationAllowedForWorkspace(workspaceRegistry, guardedWorkspaceId),
    isCheckoutUntrusted: (checkoutPath) => isCheckoutUntrusted(workspaceRegistry, checkoutPath),
    findWorkspaceIdForCwd: findWorkspaceIdForCwdExternal,
    listActiveWorkspaces: listActiveWorkspacesExternal,
    archiveWorkspaceRecord: (workspaceId, archivedAt, context) =>
      archiveWorkspaceRecordExternal(workspaceId, context, archivedAt),
    lifecycle: pluginRuntime,
    emitWorkspaceUpdatesForWorkspaceIds: emitWorkspaceUpdatesExternal,
    emitAgentRemoved: emitAgentRemovedExternal,
    restoreWorkspace: restoreWorkspaceExternal,
    emitStoredAgentUpdate: emitStoredAgentUpdateExternal,
    agentWatches,
    topics,
    messageReceipts: () => wsServer?.messageReceipts ?? null,
    persistentNotify,
    workspaceRegistry,
    projectRegistry,
    workspaceRuntimeStore,
    getArchivingAt: (workspaceId) => workspaceArchiveOperations.getArchivingAt(workspaceId),
    createDirectoryWorkspace: async (cwd, title, projectId, context) => {
      const workspace = await workspaceProvisioning.createWorkspaceForDirectory(
        cwd,
        title,
        projectId,
        context,
      );
      await emitWorkspaceUpdatesExternal([workspace.workspaceId]);
      return workspace;
    },
    createManagedDirectoryWorkspace: async (input) => {
      const workspace = await workspaceProvisioning.createWorkspaceForManagedDirectory(input);
      await emitWorkspaceUpdatesExternal([workspace.workspaceId]);
      return workspace;
    },
    workspaceScripts: createWorkspaceScriptsService({
      scriptRuntimeStore,
      terminalManager,
      tunnelManager,
      projectConfigStore,
      workspaceRegistry,
      workspaceRuntimeStore,
      getDaemonTcpHost: () => (boundListenTarget?.type === "tcp" ? boundListenTarget.host : null),
      resolveScriptHealth: (workspaceId, scriptName) =>
        scriptHealthMonitor.getHealthForScript(workspaceId, scriptName),
      logger,
      emit: (message) => wsServer?.broadcast(wrapSessionMessage(message)),
      publishStatusUpdate: (message) => wsServer?.publishScriptStatusUpdate(message),
      spawnWorkspaceScript,
      assertAutomationAllowed: (workspaceId) =>
        assertWorkspaceAutomationAllowedForWorkspace(workspaceRegistry, workspaceId),
      getGlobalServicePorts: () => daemonConfigStore.readServicePorts(),
      lifecycle: pluginRuntime,
    }),
    markWorkspaceArchiving,
    clearWorkspaceArchiving,
    ensureWorkspaceForCreate: createAgentCommandDependencies.ensureWorkspaceForCreate,
    createPaseoWorktree: createAgentCommandDependencies.createPaseoWorktree,
    toolsConfig: getCurrentToolsConfig(),
    browserToolsEnabled: browserToolsPolicy.isEnabled(),
    browserToolsBroker,
    pagePreviewBrowser,
    pageStore,
    peerManager,
    missionControlService,
    itsaplanTicketize: {
      ticketizeAgent: (agentId, ticketOptions) =>
        itsaplanBridge.ticketizeAgent(agentId, ticketOptions),
    },
    routingService,
    memoryService,
    readPlanUsage: () => {
      if (!wsServer) throw new Error("The daemon is still starting. Try again in a moment.");
      return wsServer.readPlanUsage();
    },
    secureInput,
    secretCards,
    resolveDocThreads: docThreadsService ? () => docThreadsService : null,
    fleetBrowser,
    hostAlias: missionControlHostAlias,
    hostName: getHostName(),
    fleetHostNames: () => fleetHostNamesFromConfig(configuredHostnames),
    fleetHostAliases: () => centralMissionControlConfig.get().routing.hostAliases,
    paseoToolPolicy:
      runtime.paseoToolPolicy ??
      (runtime.callerAgentId ? agentManager.getPaseoToolPolicy(runtime.callerAgentId) : undefined),
    paseoHome: config.paseoHome,
    chunkedUploads,
    worktreesRoot: config.worktreesRoot,
    callerAgentId: runtime.callerAgentId,
    callerLabels: runtime.callerLabels,
    enableVoiceTools: runtime.enableVoiceTools,
    voiceOnly: runtime.voiceOnly,
    resolveSpeakHandler: (agentId) => wsServer?.resolveVoiceSpeakHandler(agentId) ?? null,
    resolveCallerContext: (agentId) => wsServer?.resolveVoiceCallerContext(agentId) ?? null,
    logger,
  });
  const createAgentToolCatalog = (runtime: PaseoToolRuntimeContext) =>
    createPaseoToolCatalog(createAgentToolHostDependencies(runtime));
  const getCurrentToolsConfig = () => resolveDaemonToolsFromMutableConfig(daemonConfigStore.get());
  const mcpServer = new PaseoMcpServer({
    database,
    config: {
      read: () => daemonConfigStore.readMcpServer(),
      update: (change) => daemonConfigStore.updateMcpServer(change),
    },
    getDaemonAddress: () =>
      boundListenTarget?.type === "tcp"
        ? { host: boundListenTarget.host, port: boundListenTarget.port }
        : null,
    tunnels: tunnelManager,
    createMcpServer: (permissions) =>
      createPaseoMcpServer(
        createPaseoToolCatalog({
          ...createAgentToolHostDependencies({}),
          toolsConfig: undefined,
          allowedPermissions: new Set(permissions),
          hosts: () => {
            if (!wsServer) throw new Error("Daemon is not accepting host operations");
            return wsServer.toolHosts(permissions);
          },
        }),
        { name: "paseo", version: daemonVersion },
      ),
    logger: logger.child({ module: "mcp-server" }),
  });
  mcpServerRoutes = mcpServer.routes;
  let mcpEnabled = config.mcpEnabled ?? true;
  const setAgentProviderToolsEnabled = (enabled: boolean) => {
    agentProviderRuntime.setPaseoToolCatalogFactory(
      enabled ? () => createPaseoAgentToolManifest(createAgentToolHostDependencies({})) : null,
    );
  };
  agentManager.setPaseoToolCatalogFactory(createAgentToolCatalog);
  // Native host tools (fleet_*, report_status) are independent of MCP inject.
  // injectIntoAgents only controls the HTTP MCP server URL in the session
  // config. Gating native tools on inject left Commander sessions with
  // --no-tools and an empty catalog (live: ox wrote fleet_create_agent as
  // prose; workers had no report_status).
  agentManager.setPaseoToolsEnabled(true);
  setAgentProviderToolsEnabled(mcpEnabled && getCurrentToolsConfig().enabled);

  {
    const agentMcpRoute = "/_internal/mcp/agents";

    // Stateless serving: createMcpHandler builds a fresh server per request and
    // serves both protocol eras — modern 2026-07-28 (per-request envelope) and
    // 2025-era clients through its stateless legacy fallback. No per-session
    // state is retained between requests, matching the previous
    // `sessionIdGenerator: undefined` transport.
    const createAgentMcpSession = async (
      callerAgentId?: string,
      options?: { voiceOnly?: boolean },
    ) => {
      if (callerAgentId && !options?.voiceOnly) {
        await agentManager.refreshPluginTools(callerAgentId);
      }
      const agentMcpServer = await createAgentMcpServer(
        createAgentToolHostDependencies({
          callerAgentId,
          callerLabels: callerAgentId ? agentManager.getAgent(callerAgentId)?.labels : undefined,
          paseoToolPolicy: callerAgentId
            ? agentManager.getPaseoToolPolicy(callerAgentId)
            : undefined,
          voiceOnly: options?.voiceOnly,
        }),
      );

      const { createMcpHandler } = await import("@modelcontextprotocol/server");
      const handler = createMcpHandler(() => agentMcpServer, {
        legacy: "stateless",
        onerror: (err: Error) => {
          logger.error({ err }, "Agent MCP transport error");
        },
      });
      return { handler };
    };

    const parseQueryCallerAgentId = (raw: unknown): string | undefined => {
      if (typeof raw === "string") return raw;
      if (Array.isArray(raw)) {
        const strings = raw.filter((value): value is string => typeof value === "string");
        if (strings.length === 0) return undefined;
        return new Set(strings).size === 1 ? strings[0] : strings.join(",");
      }
      return undefined;
    };

    const runAgentMcpRequest = async (
      req: express.Request,
      res: express.Response,
    ): Promise<void> => {
      // Authenticate before inspecting endpoint enablement or voice state so
      // unauthenticated requests cannot probe daemon state or drop credentials
      // to become owner callers.
      const caller = await resolveAgentMcpCaller({
        authorizationHeader: req.header("authorization"),
        queryCallerAgentId: parseQueryCallerAgentId(req.query.callerAgentId),
        resolveAgentToken: (token) => agentMcpTokens.resolve(token),
        localIpc: isOwnerSocket(req.socket),
        sourceKey: passwordSourceKeyForHttpRequest(req),
        accessService,
      });
      if (caller.kind === "unauthorized") {
        res.status(401).json({ error: "Unauthorized" });
        return;
      }
      if (caller.kind === "forbidden") {
        res.status(403).json({ error: caller.reason });
        return;
      }
      if (caller.kind === "throttled") {
        res.status(429).json({ error: "Too many authentication attempts" });
        return;
      }
      if (caller.kind === "agent" && !agentManager.isAgentMcpCallerActive(caller.agentId)) {
        res.status(401).json({ error: "Unauthorized" });
        return;
      }

      const callerAgentId = caller.kind === "agent" ? caller.agentId : caller.callerAgentId;
      const voiceActive = Boolean(callerAgentId && hasActiveVoiceTools(callerAgentId));
      const isActiveLoopbackVoiceRequest =
        voiceActive && isLoopbackRemoteAddress(req.socket.remoteAddress);
      if (!mcpEnabled && !isActiveLoopbackVoiceRequest) {
        res.status(404).json({ error: "Agent MCP endpoint disabled" });
        return;
      }
      if (config.mcpDebug) {
        logger.debug(
          {
            method: req.method,
            url: req.originalUrl,
            sessionId: req.header("mcp-session-id"),
            authorization: req.header("authorization") ? MCP_DEBUG_SECRET : undefined,
            body: describeMcpDebugPayload(req.body),
          },
          "Agent MCP request",
        );
      }
      try {
        // Stateless: GET (standalone SSE) and DELETE (session termination) have no
        // meaning without sessions. The MCP client tolerates 405 on the GET stream
        // and never issues a DELETE because it is never handed a session id.
        if (req.method !== "POST") {
          res.status(405).json({
            jsonrpc: "2.0",
            error: {
              code: -32000,
              message: "Method not allowed",
            },
            id: null,
          });
          return;
        }
        const policy = callerAgentId ? agentManager.getPaseoToolPolicy(callerAgentId) : undefined;
        const generalPaseoToolsEnabled =
          mcpEnabled && agentManager.isPaseoToolsEnabled() && isPaseoToolPolicyEnabled(policy);
        const voiceOnly = voiceActive && !generalPaseoToolsEnabled;
        const { toNodeHandler } = await import("@modelcontextprotocol/node");
        const { handler } = await createAgentMcpSession(callerAgentId, { voiceOnly });
        try {
          // express.json() already consumed the stream, so hand the parsed body over.
          await toNodeHandler(handler)(
            req as unknown as IncomingMessage,
            res as unknown as ServerResponse,
            req.body,
          );
        } finally {
          await handler.close();
        }
      } catch (err) {
        logger.error({ err }, "Failed to handle Agent MCP request");
        if (!res.headersSent) {
          res.status(500).json({
            jsonrpc: "2.0",
            error: {
              code: -32603,
              message: "Internal MCP server error",
            },
            id: null,
          });
        }
      }
    };

    const handleAgentMcpRequest: express.RequestHandler = (req, res) => {
      void runAgentMcpRequest(req, res);
    };

    app.post(agentMcpRoute, handleAgentMcpRequest);
    app.get(agentMcpRoute, handleAgentMcpRequest);
    app.delete(agentMcpRoute, handleAgentMcpRequest);
    logger.info({ route: agentMcpRoute, enabled: mcpEnabled }, "Agent MCP route mounted");

    loopbackAgentEndpoint = createLoopbackAgentEndpoint({
      handleAgentMcpRequest,
    });
  }

  // The /mcp/fleet catalog cache and finish notifier sit outside the route
  // block: start() restores journaled finish watches through them, and stop()
  // suspends the watches before agents close.
  //
  // The MCP endpoint is stateless (one HTTP request per tool call). Building
  // the full catalog each time dominated latency, so each client reuses its
  // catalog; it closes over live services, as the Voice and agent catalogs
  // do. Rebuilt after the TTL.
  const FLEET_MCP_CATALOG_TTL_MS = 5 * 60_000;
  const fleetMcpCatalogs = new Map<
    string,
    { at: number; hostDeps: PaseoToolHostDependencies; catalog: PaseoToolCatalog }
  >();
  const getFleetMcpCatalog = async (clientName: string) => {
    let cached = fleetMcpCatalogs.get(clientName);
    if (!cached || Date.now() - cached.at > FLEET_MCP_CATALOG_TTL_MS) {
      const hostDeps = createAgentToolHostDependencies({
        callerLabels: { "paseo.mcp-client": clientName },
        enableVoiceTools: false,
        voiceOnly: false,
      });
      cached = {
        at: Date.now(),
        hostDeps,
        catalog: await createPaseoToolCatalog(hostDeps),
      };
      fleetMcpCatalogs.set(clientName, cached);
    }
    return cached;
  };
  const loadNamedNotifyTargets = (): Map<string, McpWebhookTarget> =>
    new Map(
      (loadPersistedConfig(config.paseoHome).daemon?.mcp?.notifyTargets ?? []).map(
        ({ name, ...target }) => [name, target],
      ),
    );
  // An agent target gets each event as a message: it joins the agent's running
  // turn when the agent can live-steer, else it waits for that turn to end
  // (AgentMessageDelivery). An agent on a peer gets it through that peer.
  const deliverToAgent = async (delivery: McpAgentDelivery): Promise<void> => {
    if (await mcpFinishLocalAgents.hosts(delivery.agentId)) {
      if (!wsServer) throw new Error("Daemon is not accepting agent messages");
      await wsServer.agentMessages.enqueue({
        recipientId: delivery.agentId,
        text: delivery.prompt,
        source: {
          kind: "agent-notification",
          agentId: delivery.aboutAgentId,
          ...(delivery.aboutTitle ? { title: delivery.aboutTitle } : {}),
          event: delivery.event,
        },
        activeTurnBehavior: "steer",
      });
      return;
    }
    for (const peer of peerManager?.getPeerStatuses() ?? []) {
      const client = peer.state === "online" ? peerManager?.getPeerClient(peer.name) : null;
      const hosted = await client?.fetchAgent(delivery.agentId).catch(() => null);
      if (!client || !hosted) continue;
      // A peer that predates promptSenders shows the report as a message from the agent.
      const labelled = client.getLastServerInfoMessage()?.features?.promptSenders === true;
      await client.sendAgentMessage(delivery.agentId, delivery.prompt, {
        sourceAgentId: delivery.aboutAgentId,
        sourceAgentServerId: serverId,
        ...(labelled
          ? {
              sourceAgentEvent: delivery.event,
              ...(delivery.aboutTitle ? { sourceAgentTitle: delivery.aboutTitle } : {}),
            }
          : {}),
        activeTurnBehavior: "steer",
      });
      return;
    }
    throw new Error(`agent ${delivery.agentId} is not on this host or any online peer`);
  };
  const mcpFinishLocalAgents = createMcpFinishLocalAgents({ agentManager, agentStorage });
  const mcpFinishNotifier = createMcpFinishNotifier({
    resolveSecret: resolveVaultSecret,
    logger,
    journalPath: path.join(config.paseoHome, "mcp-fleet", "finish-watches.jsonl"),
    deliveryLogPath: path.join(config.paseoHome, "mcp-fleet", "webhook-deliveries.jsonl"),
    localAgents: mcpFinishLocalAgents,
    deliverToAgent,
  });
  /** Where a target ref delivers from this host; null when the name is not configured here. */
  const bindNotifyTarget = (
    ref: McpNotifyTargetRef,
    named: ReadonlyMap<string, McpWebhookTarget>,
  ): McpNotifyTarget | null =>
    "name" in ref ? (named.get(ref.name) ?? null) : { kind: "agent", agentId: ref.agent };
  // Arms a call's watches on this host, which runs the agent.
  const armNotifyHere = async (
    request: FleetMcpNotifyArmRequest,
  ): Promise<FleetMcpNotifyArmResult> => {
    const named = loadNamedNotifyTargets();
    const bindings = request.targets.map((ref) => ({ ref, target: bindNotifyTarget(ref, named) }));
    const missing = bindings.filter(({ target }) => !target).map(({ ref }) => ref);
    if (missing.length > 0) {
      return {
        error: `notify target ${missing.map((ref) => ("name" in ref ? ref.name : ref.agent)).join(", ")} is not configured on ${serverId}.`,
      };
    }
    const { catalog } = await getFleetMcpCatalog(request.client);
    const waitForAgent = createFleetMcpWaitForAgent(catalog);
    for (const { ref, target } of bindings) {
      void mcpFinishNotifier.arm({
        client: request.client,
        tool: request.tool,
        agentId: request.agentId,
        turnId: request.turnId,
        nextTurnAfter: request.nextTurnAfter,
        context: request.context,
        targetRef: ref,
        target: target!,
        waitForAgent,
      });
    }
    return { armedOn: "local" };
  };
  // The agent's own host runs its watch: here when this host runs the agent,
  // else on the peer that does (NOTIFY_ARM_PEER_TOOL).
  const armNotify = async (request: FleetMcpNotifyArmRequest): Promise<FleetMcpNotifyArmResult> => {
    if (await mcpFinishLocalAgents.hosts(request.agentId)) return armNotifyHere(request);
    const { catalog } = await getFleetMcpCatalog(request.client);
    const status = await catalog.executeTool("fleet_agent_status", {
      agentId: request.agentId,
      ...(request.host ? { host: request.host } : {}),
    });
    const host = (status.structuredContent as { host?: unknown } | undefined)?.host;
    if (status.isError || typeof host !== "string") {
      return { error: `could not find the host of agent ${request.agentId}.` };
    }
    const client = peerManager?.getPeerClient(host);
    if (!client) return { error: `host ${host} is not connected.` };
    const response = await client
      .missionControlToolsExecute({ name: NOTIFY_ARM_PEER_TOOL, args: request, timeoutMs: 15_000 })
      .catch((error: unknown) => ({
        ok: false,
        error: error instanceof Error ? error.message : String(error),
      }));
    if (response.ok) return { armedOn: host };
    const error = response.error ?? "the peer refused";
    return { error: `${host}: ${error}` };
  };
  missionControlService.setNotifyArmHandler(async (args) => {
    const request = FleetMcpNotifyArmRequestSchema.safeParse(args);
    if (!request.success) return { error: `invalid ${NOTIFY_ARM_PEER_TOOL} request` };
    if (!(await mcpFinishLocalAgents.hosts(request.data.agentId))) {
      return { error: `agent ${request.data.agentId} is not on ${serverId}` };
    }
    return armNotifyHere(request.data);
  });
  // Turns Vaibhav starts from the app: the agent's ticket gets his words.
  const unsubscribeUserPrompts = missionControlService.subscribeUserPrompts((prompt) => {
    void itsaplanBridge.mirrorUserPrompt(prompt.agentId, prompt.text).catch((error: unknown) => {
      logger.warn(
        { err: error, agentId: prompt.agentId },
        "itsaplan.bridge.user_prompt_mirror_failed",
      );
    });
  });
  const restoreMcpFinishWatches = async () => {
    const { restored } = await mcpFinishNotifier.restore(async (clientName, ref) => {
      const target = bindNotifyTarget(ref, loadNamedNotifyTargets());
      if (!target) return null;
      const { catalog } = await getFleetMcpCatalog(clientName);
      return { target, waitForAgent: createFleetMcpWaitForAgent(catalog) };
    });
    if (restored > 0) logger.info({ restored }, "mcp finish watches restored");
  };

  {
    const fleetMcpRoute = "/mcp/fleet";

    const createFleetMcpSession = async (client: RemoteMcpClient) => {
      // The fleet transport pulls in Ajv. Keep it off the daemon's startup path.
      const { StreamableHTTPServerTransport } =
        await import("@modelcontextprotocol/sdk/server/streamableHttp.js");
      const clientName = client.name;
      const cached = await getFleetMcpCatalog(clientName);
      const fleetMcpServer = await createFleetMcpServer({
        hostDependencies: cached.hostDeps,
        catalog: cached.catalog,
        clientName,
        finishNotifier: mcpFinishNotifier,
        namedNotifyTargets: loadNamedNotifyTargets(),
        armNotify,
      });

      const transport = new StreamableHTTPServerTransport({
        sessionIdGenerator: undefined,
        enableDnsRebindingProtection: false,
      });
      Object.assign(transport, {
        onerror: (err: Error) => {
          logger.error({ err }, "Fleet MCP transport error");
        },
      });

      await fleetMcpServer.connect(transport);
      return { server: fleetMcpServer, transport };
    };

    const runFleetMcpRequest = async (
      req: express.Request,
      res: express.Response,
    ): Promise<void> => {
      if (!mcpEnabled) {
        res.status(404).json({ error: "Fleet MCP endpoint disabled" });
        return;
      }
      const persisted = loadPersistedConfig(config.paseoHome);
      const remoteClients = persisted.daemon?.mcp?.remoteClients;
      if (!remoteClients || remoteClients.length === 0) {
        res.status(404).json({ error: "No remote MCP clients configured" });
        return;
      }
      if (req.method !== "POST") {
        res.status(405).json({
          jsonrpc: "2.0",
          error: {
            code: -32000,
            message: "Method not allowed",
          },
          id: null,
        });
        return;
      }
      const token = extractHttpBearerToken(req.header("authorization"));
      const authenticatedClient = await authenticateRemoteMcpClient(token, remoteClients);
      if (!authenticatedClient) {
        res.status(401).json({ error: "Unauthorized" });
        return;
      }
      logger.info({ client: authenticatedClient.name }, "Fleet MCP request authorized");
      try {
        const { server, transport } = await createFleetMcpSession(authenticatedClient);
        res.on("close", () => {
          void transport.close();
          void server.close();
        });

        await transport.handleRequest(
          req as unknown as IncomingMessage,
          res as unknown as ServerResponse,
          req.body,
        );
      } catch (err) {
        logger.error({ err }, "Failed to handle Fleet MCP request");
        if (!res.headersSent) {
          res.status(500).json({
            jsonrpc: "2.0",
            error: {
              code: -32603,
              message: "Internal MCP server error",
            },
            id: null,
          });
        }
      }
    };

    const handleFleetMcpRequest: express.RequestHandler = (req, res) => {
      void runFleetMcpRequest(req, res);
    };

    app.post(fleetMcpRoute, handleFleetMcpRequest);
    app.get(fleetMcpRoute, handleFleetMcpRequest);
    app.delete(fleetMcpRoute, handleFleetMcpRequest);
    logger.info({ route: fleetMcpRoute, enabled: mcpEnabled }, "Fleet MCP route mounted");
  }

  logger.info({ elapsed: elapsed() }, "Bootstrap complete, ready to start listening");

  const start = async () => {
    let mainStarted = false;
    try {
      let machineKindTimeout: ReturnType<typeof setTimeout> | null = null;
      await Promise.race([
        hostMachineKindReady,
        new Promise<void>((resolve) => {
          machineKindTimeout = setTimeout(resolve, 150);
          machineKindTimeout.unref();
        }),
      ]).finally(() => {
        if (machineKindTimeout) clearTimeout(machineKindTimeout);
      });
      const startOwner = dependencies.startOwnerListener ?? startOwnerListener;
      const ownerIsSoleListener =
        listenTarget.type === "socket" && isUnixOwnerEndpoint(config.paseoHome, listenTarget.path);
      try {
        ownerListener = await startOwner(config.paseoHome, httpServer);
      } catch (error) {
        if (ownerIsSoleListener) {
          throw error;
        }
        logger.warn(
          { err: error },
          "Failed to start local owner IPC listener; continuing without local owner IPC",
        );
        ownerListener = null;
      }
      if (!ownerListener && ownerIsSoleListener) {
        throw new Error(
          "Local owner IPC listener is unavailable and no network listener is configured",
        );
      }

      // Before the server accepts prompts, so a restored watch sees its agent's resumed run start.
      await restoreMcpFinishWatches().catch((error) => {
        logger.error({ err: error }, "Failed to restore mcp finish watches");
      });
      try {
        await agentWatches.start();
      } catch (error) {
        logger.error({ err: error }, "Failed to start agent watches");
      }
      // Before the server accepts prompts, so the first turns arm their persistent callbacks.
      stopPersistentNotify = persistentNotify.start();

      const sharedEndpoint =
        listenTarget.type === "socket" &&
        ownerListener !== null &&
        path.resolve(listenTarget.path) === path.resolve(ownerListener.endpoint);
      if (listenTarget.type === "socket" && !sharedEndpoint) {
        await removeStaleUnixSocket(listenTarget.path);
      }
      // Start main HTTP server
      await new Promise<void>((resolve, reject) => {
        const onError = (err: Error) => {
          httpServer.off("listening", onListening);
          reject(err);
        };
        const onListening = () => {
          httpServer.off("error", onError);
          mainStarted = true;
          const logAndResolve = async () => {
            boundListenTarget = resolveBoundListenTarget(listenTarget, httpServer);
            // Only resolvable once bound — the itsaplan webhook URL needs
            // the real TCP target. Fire-and-forget: itsaplan API round
            // trips must never block daemon startup.
            void resyncItsaplanProjects().catch((error: unknown) => {
              logger.error({ err: error }, "itsaplan.project.boot_backfill_failed");
            });
            if (!loopbackAgentEndpoint) {
              throw new Error("Loopback agent endpoint was not initialized");
            }
            const startedAgentEndpoint = await loopbackAgentEndpoint.start(boundListenTarget);
            if (startedAgentEndpoint.dedicated) {
              logger.info(
                {
                  host: startedAgentEndpoint.target.host,
                  port: startedAgentEndpoint.target.port,
                  elapsed: elapsed(),
                },
                `Internal loopback agent endpoint listening on http://${startedAgentEndpoint.target.host}:${startedAgentEndpoint.target.port}`,
              );
            }
            const mcpBaseUrl = loopbackAgentEndpoint.getMcpBaseUrl();
            // Native tools stay on regardless of MCP inject (see above); inject only
            // controls the HTTP MCP server URL and the provider tool catalog.
            const syncAgentToolsState = () => {
              const inject = mcpEnabled && getCurrentToolsConfig().enabled;
              agentManager.setMcpBaseUrl(inject ? mcpBaseUrl : null);
              setAgentProviderToolsEnabled(inject);
            };
            syncAgentToolsState();
            daemonConfigStore.onFieldChange("mcp.enabled", (value) => {
              mcpEnabled = value !== false;
              syncAgentToolsState();
            });
            daemonConfigStore.onFieldChange("tools", () => {
              syncAgentToolsState();
            });
            // COMPAT(legacyToolsConfig): added in v0.18.2, keep older config watchers in sync.
            daemonConfigStore.onFieldChange("mcp.injectIntoAgents", () => {
              syncAgentToolsState();
            });
            daemonConfigStore.onFieldChange("browserTools.enabled", () => {
              syncAgentToolsState();
            });
            daemonConfigStore.onFieldChange("appendSystemPrompt", (value) => {
              agentManager.setAppendSystemPrompt(typeof value === "string" ? value : "");
            });
            daemonConfigStore.onFieldChange("defaultSystemPrompt", (value) => {
              agentManager.setDefaultSystemPromptEnabled(value === true);
            });
            await warmWorktreePool.start();
            if (boundListenTarget.type === "tcp") {
              logger.info(
                {
                  host: boundListenTarget.host,
                  port: boundListenTarget.port,
                  authRequired: !!config.auth?.password,
                  elapsed: elapsed(),
                },
                `Server listening on http://${boundListenTarget.host}:${boundListenTarget.port}`,
              );
            } else {
              logger.info(
                {
                  path: boundListenTarget.path,
                  authRequired: !!config.auth?.password,
                  elapsed: elapsed(),
                },
                `Server listening on ${boundListenTarget.path}`,
              );
            }
            if (config.auth?.password) {
              logger.info("Daemon password authentication enabled");
            }
            // Not awaited: boot does not wait for the worker, a terminal creation does.
            if (!dependencies.lazyTerminalWorker) {
              void terminalWorkers.launchWorker();
            }

            wsServer = new VoiceAssistantWebSocketServer(
              httpServer,
              logger,
              serverId,
              agentManager,
              agentStorage,
              downloadTokenStore,
              config.paseoHome,
              daemonConfigStore,
              mcpBaseUrl,
              {
                getAllowedOrigins: () => allowedOrigins,
                getHostnames: () => configuredHostnames,
                daemonStatusRpc: dependencies.serverFeatureOverrides?.daemonStatusRpc,
                relayConfig: dependencies.serverFeatureOverrides?.relayConfig,
                startPaused: true,
                workspaceFileObserver,
                projectConfigStore,
                database,
              },
              workspaceAutoName,
              workspaceRuntimeStore,
              daemonAuth,
              speechService,
              terminalManager,
              {
                finalTimeoutMs: config.dictationFinalTimeoutMs,
              },
              daemonVersion,
              (intent) => {
                try {
                  config.onLifecycleIntent?.(intent);
                } catch (error) {
                  logger.error({ err: error, intent }, "Failed to handle daemon lifecycle intent");
                }
              },
              projectRegistry,
              workspaceRegistry,
              checkoutDiffManager,
              scriptRuntimeStore,
              undefined,
              () => (boundListenTarget?.type === "tcp" ? boundListenTarget.port : null),
              () => (boundListenTarget?.type === "tcp" ? boundListenTarget.host : null),
              (workspaceId, scriptName) =>
                scriptHealthMonitor.getHealthForScript(workspaceId, scriptName),
              workspaceGitService,
              github,
              providerSnapshotManager,
              {
                listen: formatListenTarget(boundListenTarget ?? listenTarget),
                getListenStatus: listeners.refreshStatus,
                isTailscaleEndpoint: listeners.isTailscaleEndpoint,
                setTailscaleEnabled: (enabled, localEndpoint, confirmed) =>
                  daemonConfigStore.setTailscaleEnabled(enabled, localEndpoint, confirmed),
                worktreesRoot: config.worktreesRoot,
                get appBaseUrl() {
                  return appBaseUrl;
                },
                desktopManaged: config.desktopManaged === true,
                relay: relayControl,
              },
              browserToolsBroker,
              hubRelationships,
              peerManager,
              missionControlService,
              workspaceSetupRuntime,
              pluginRuntime,
              orchestrationSkills,
              workspaceLabelService,
              (workspaceId) => itsaplanBridge?.handleWorkspaceArchived(workspaceId),
              warmWorktreePool,
              docThreadsService,
              {
                pagePortProxy,
                pageStore,
                routingService,
                agentSearchService,
                unarchiveAgent,
                agentWatches,
                topics,
                fleetBrowser,
                secureInput,
                secretCards,
              },
              workspaceArchiveOperations,
              config.pushNotifications,
              tunnelManager,
              agentMessageQueueStore,
              mcpServer,
              workspaceArchiveFactory,
              projectIconStore,
            );
            await wsServer.initializeReceiptStores();
            pluginRuntime.bindPaseoSessionHost(wsServer);
            await pluginRuntime.start();
            providerSnapshotManager.settlePluginProviders();
            connectAgentMessageLifecycle(wsServer.agentMessages, wsServer.agentQueue, (agentId) =>
              wsServer?.evictAgentNotificationState(agentId),
            );
            // Queues are restored before anything can prompt an agent or observe it as finished.
            await wsServer.agentMessages.start({
              waitForResume: (agentId) =>
                restartRecovery.waitForResume(agentId, new AbortController().signal),
            });
            restartRecovery.resumePending();
            topics?.start();
            // Restore PR watches before subscriptions evaluate whether targets have settled.
            await changeRequestWatches.start();
            await agentSubscriptions.start();
            await mcpServer.start().catch((error) => {
              logger.error({ err: error }, "MCP Server failed to start");
            });
            await listeners.apply(config.listen);
            wsServer.beginAcceptingConnections();
            relayRuntime.start();
            await hubRelationships.start();
          };

          logAndResolve().then(resolve, reject);
        };
        if (sharedEndpoint) {
          onListening();
          return;
        }
        httpServer.once("error", onError);
        httpServer.once("listening", onListening);

        if (listenTarget.type === "tcp") {
          httpServer.listen(listenTarget.port, listenTarget.host);
        } else {
          httpServer.listen(listenTarget.path);
        }
      });

      // Start speech service after listening so synchronous Sherpa native
      // model loading doesn't block the server from accepting connections.
      speechService.start();
      scriptHealthMonitor.start();
    } catch (error) {
      // First, as in stop(): the resumes not yet started stay owed to the next start.
      restartRecovery.close();
      await disposeWorkspaceReconciliation();
      await Promise.allSettled(bootRegistryTasks);
      agentMcpTokens.clear();
      await transcriptSearch?.stop();
      await freezeLog.stop();
      memoryService.stop();
      await ownerListener?.close().catch(() => undefined);
      ownerListener = null;
      unsubscribeAuthenticationProviders();
      unsubscribeInstanceSecrets();
      unsubscribePluginProviders();
      unsubscribeServiceTunnelStatus();
      await mcpServer.stop().catch(() => undefined);
      await tunnelManager.closeAll().catch(() => undefined);
      unsubscribeObservedUsage();
      unsubscribeRunningAgentInvalidation();
      runningAgentCwdById.clear();
      await pluginRuntime.stopAllPlugins().catch(() => undefined);
      await agentProviderRuntime.shutdown().catch(() => undefined);
      await listeners.stop();
      await loopbackAgentEndpoint?.stop().catch(() => undefined);
      if (mainStarted) {
        httpServer.closeAllConnections();
        await new Promise<void>((resolve) => httpServer.close(() => resolve()));
      }
      await wsServer?.agentMessages.close().catch(() => undefined);
      wsServer?.closeReceiptStores();
      projectConfigStore.dispose();
      workspaceFileObserver.dispose();
      try {
        await timeline.close();
        database.close();
      } finally {
        await releaseProcessLauncher().catch(() => undefined);
      }
      throw error;
    }
  };

  const stop = async (options?: { keepTerminals?: boolean }) => {
    try {
      // First, so nothing below starts another resume or releases messages waiting for one.
      restartRecovery.close();
      const keepTerminals = options?.keepTerminals === true;
      let terminalShutdownError: unknown = null;
      agentMcpTokens.clear();
      // Stop tracking plugin provider registrations before anything tears plugins
      // down, so plugin shutdown cannot withdraw a provider from under an agent
      // that is still open. Plugins themselves are stopped once every session
      // they serve has been closed, further down.
      unsubscribeAuthenticationProviders();
      unsubscribeInstanceSecrets();
      unsubscribePluginProviders();
      unsubscribeObservedUsage();
      unsubscribeRunningAgentInvalidation();
      runningAgentCwdById.clear();
      unsubscribeServiceTunnelStatus();
      // Stop outside apps before agents close, so no tool call starts work mid-shutdown.
      await mcpServer
        .stop()
        .catch((error) => logger.warn({ err: error }, "Failed to stop MCP Server"));
      await hubRelationships.stop();
      // Starts no more Git work from here on. The boot-time registry writers (the first
      // reconciliation pass, the scratch project) finish before anything below tears down
      // what they write through, so nothing writes into the daemon home after stop.
      void disposeWorkspaceReconciliation();
      await Promise.allSettled(bootRegistryTasks);
      itsaplanReconcileService.stop();
      itsaplanBridge.stop();
      unsubscribeItsaplanProjectSync();
      unsubscribeUserPrompts();
      scriptHealthMonitor.stop();
      idleCloseOmpService.stop();
      await keepAwakeService.stop();
      unsubscribeIdleRuntimeCleanup();
      await idleRuntimeCleanup.close();
      // Freeze both ingress and registration before taking the agent closure snapshot.
      wsServer?.prepareForShutdown();
      await changeRequestWatches.close();
      await agentSubscriptions.close();
      // Queued messages stay saved. Only a dispatch already in flight is given time to commit.
      await withTimeout({
        promise: wsServer?.agentMessages.close() ?? Promise.resolve(),
        timeoutMs: AGENT_CLOSE_TIMEOUT_MS,
        label: "finish agent message dispatches",
      }).catch((error) =>
        logger.warn({ err: error }, "Agent message dispatches did not finish before shutdown"),
      );
      agentManager.prepareForShutdown();
      topics?.stop();
      agentWatches.stop();
      stopPersistentNotify?.();
      // Before agents close: the shutdown's "closed" state is not the end of a watched run.
      await mcpFinishNotifier.suspend();
      await restartRecovery.captureRunningAgents();
      await closeAllAgents(logger, agentManager);
      await withTimeout({
        promise: pluginRuntime.drainEvents(),
        timeoutMs: AGENT_CLOSE_TIMEOUT_MS,
        label: "drain plugin lifecycle events",
      }).catch((error) => logger.warn({ err: error }, "Plugin lifecycle events did not finish"));
      let shutdownFlushTimedOut = false;
      await withTimeout({
        promise: agentManager.flushForShutdown(),
        timeoutMs: AGENT_CLOSE_TIMEOUT_MS,
        label: "flush agent shutdown tasks",
      }).catch((error) => {
        shutdownFlushTimedOut = true;
        logger.warn({ err: error }, "Agent shutdown tasks did not finish before provider shutdown");
      });
      await agentStorage.flush().catch(() => undefined);
      await agentProviderRuntime.shutdown();
      if (shutdownFlushTimedOut) {
        await withTimeout({
          promise: agentManager.flushForShutdown(),
          timeoutMs: AGENT_CLOSE_TIMEOUT_MS,
          label: "flush agent shutdown tasks after provider shutdown",
        }).catch((error) =>
          logger.warn(
            { err: error },
            "Agent shutdown tasks did not finish after provider shutdown",
          ),
        );
        await agentStorage.flush().catch(() => undefined);
      }
      await withTimeout({
        promise: tunnelManager.closeAll(),
        timeoutMs: AGENT_CLOSE_TIMEOUT_MS,
        label: "close active tunnels",
      }).catch((error) => logger.warn({ err: error }, "Failed to close active tunnels"));
      await pluginRuntime.stopAllPlugins();
      try {
        if (keepTerminals) {
          await terminalManager.detach();
          logger.info("Terminals left running for the next daemon");
        } else {
          await terminalManager.closeTerminals();
        }
      } catch (error) {
        // Finish the rest of the shutdown, then report it: the supervisor and `daemon stop`
        // retry the cleanup from the record the reaper kept.
        terminalShutdownError = error;
        logger.error({ err: error }, "Terminal shutdown failed");
      }
      await speechService.stop();
      await missionControlService.stop().catch(() => undefined);

      await warmWorktreePool.stop().catch(() => undefined);
      baseCheckoutSyncService.stop();
      await peerManager?.close().catch(() => undefined);
      await pagePreviewBrowser.close();
      await secureInput.close().catch(() => undefined);
      secretCards.close();
      await pagePortProxy.close();
      await relayRuntime?.stop().catch(() => undefined);
      await listeners.stop();
      if (wsServer) {
        await wsServer.close();
      }
      await transcriptSearch?.stop();
      await freezeLog.stop();
      memoryService.stop();
      forgeResolver.dispose();
      await loopbackAgentEndpoint?.stop();
      // Force-drop remaining sockets so httpServer.close() resolves promptly.
      // We've already closed wsServer (which sent ws-layer close frames) and
      // stopped every other service, so anything still attached is a TCP
      // socket whose higher-level shutdown hasn't fully released it (e.g.
      // upgraded WS sockets in the closing handshake, or HTTP keep-alive
      // sockets in CLOSE_WAIT). closeIdleConnections() does not catch
      // upgraded sockets, so we use closeAllConnections() here.
      httpServer.closeAllConnections();
      await new Promise<void>((resolve) => {
        httpServer.close(() => resolve());
      });
      await ownerListener?.close();
      ownerListener = null;
      if (terminalShutdownError) {
        throw terminalShutdownError;
      }
    } finally {
      await ownerListener?.close().catch(() => undefined);
      ownerListener = null;
      projectConfigStore.dispose();
      workspaceFileObserver.dispose();
      wsServer?.closeReceiptStores();
      await disposeWorkspaceReconciliation();
      // A failed shutdown step must not leave paseo.db open or leak the launcher lease.
      try {
        await timeline.close();
        database.close();
      } finally {
        await releaseProcessLauncher().catch(() => undefined);
      }
    }
  };

  return {
    config,
    agentManager,
    agentStorage,
    terminalManager,
    tunnelManager,
    scriptRuntimeStore,
    browserToolsBroker,
    missionControlService,
    docThreadsService,
    start,
    stop,
    getListenTarget: () => boundListenTarget,
    getOwnerEndpoint: () => ownerListener?.endpoint,
    getServerId: () => serverId,
  };
}

/**
 * Closing an agent asks its provider to close the session and waits for the
 * answer. A provider that never answers must not hold the daemon open, so a
 * close that outlives this deadline is abandoned; `agentProviderRuntime`
 * shutdown runs next and rejects the request that was still pending.
 */
const AGENT_CLOSE_TIMEOUT_MS = 5_000;

async function closeAllAgents(logger: Logger, agentManager: AgentManager): Promise<void> {
  const agents = agentManager.listAgents({ includeInternal: true });
  await Promise.all(
    agents.map(async (agent) => {
      try {
        await withTimeout({
          promise: agentManager.closeAgent(agent.id),
          timeoutMs: AGENT_CLOSE_TIMEOUT_MS,
          label: `close agent ${agent.id}`,
        });
      } catch (err) {
        logger.error({ err, agentId: agent.id }, "Failed to close agent");
      }
    }),
  );
}

export function connectIdleRuntimeCleanupConfig(
  store: DaemonConfigStore,
  cleanup: Pick<ReturnType<typeof createIdleRuntimeCleanup>, "setEnabled">,
): () => void {
  cleanup.setEnabled(store.get().idleRuntimeCleanup !== false);
  return store.onFieldChange("idleRuntimeCleanup", (value) => cleanup.setEnabled(value !== false));
}
