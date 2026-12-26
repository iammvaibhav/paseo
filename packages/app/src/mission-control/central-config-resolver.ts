import type { MissionControlCentralConfig } from "@getpaseo/protocol/mission-control/types";
import type { RoutingConfig, RoutingSecretKey } from "@getpaseo/protocol/routing";

export function missionControlCentralConfigQueryKey(serverId: string | null) {
  return ["mission-control-central-config", serverId] as const;
}

/**
 * Every key present, defaults filled — mirrors what the daemon resolves
 * server-side (ResolvedMissionControlCentralConfig). The wire type keeps all
 * keys optional, so the app narrows at the RPC boundary.
 */
export interface ResolvedMissionControlCentralConfig {
  evaluationScope: "commander" | "all";
  retentionDays: number;
  namingTheme: string;
  hideAgentNames: boolean;
  defaultDispatchHost: string | null;
  // Whether agents spawned by other agents emit Mission Control lifecycle events.
  trackSubagents: boolean;
  // Placement routing (New workspace auto-selection, fleet_create_agent fill-in).
  routing: RoutingConfig;
  // Which routing API keys this host holds; values never reach clients.
  routingSecretsSet: readonly RoutingSecretKey[];
}

const RESOLVED_DEFAULTS: ResolvedMissionControlCentralConfig = {
  evaluationScope: "commander",
  retentionDays: 30,
  namingTheme: "mixed",
  hideAgentNames: false,
  defaultDispatchHost: null,
  trackSubagents: true,
  routing: {},
  routingSecretsSet: [],
};

export function resolveMissionControlCentralConfig(
  config: MissionControlCentralConfig | null | undefined,
): ResolvedMissionControlCentralConfig {
  if (!config) {
    return RESOLVED_DEFAULTS;
  }
  return {
    evaluationScope: config.evaluationScope ?? "commander",
    retentionDays: config.retentionDays ?? 30,
    namingTheme: config.namingTheme ?? "mixed",
    hideAgentNames: config.hideAgentNames ?? false,
    defaultDispatchHost: config.defaultDispatchHost ?? null,
    trackSubagents: config.trackSubagents ?? true,
    routing: config.routing ?? {},
    routingSecretsSet: config.routingSecretsSet ?? [],
  };
}
