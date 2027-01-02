import { readFileSync } from "node:fs";
import { DaemonClient } from "@getpaseo/client/internal/daemon-client";
import type { WebSocketLike } from "@getpaseo/client/internal/daemon-client-transport-types";
import { CLIENT_CAPS } from "@getpaseo/protocol/client-capabilities";
import type { MissionControlPeerStatus } from "@getpaseo/protocol/mission-control/types";
import {
  buildDaemonWebSocketUrl,
  normalizeHostPort,
  parseConnectionUri,
} from "@getpaseo/protocol/daemon-endpoints";
import { WebSocket } from "ws";
import type { Logger } from "pino";

import { writeJsonFileAtomic } from "../atomic-file.js";
import { fleetHostNamesFromConfig, type FleetPeerIdentity } from "./fleet-hosts.js";
import type { PeerConfig } from "./types.js";

const DEFAULT_CONNECT_TIMEOUT_MS = 15_000;
const DEFAULT_RECONNECT_BASE_DELAY_MS = 1_500;
const DEFAULT_RECONNECT_MAX_DELAY_MS = 30_000;

/**
 * WebSocket factory for Node.js, mirroring the CLI's peer connections
 * (packages/cli/src/utils/client.ts createNodeWebSocketFactory).
 */
function createNodeWebSocketFactory() {
  return (
    url: string,
    options?: { headers?: Record<string, string>; protocols?: string[]; socketPath?: string },
  ): WebSocketLike => {
    return new WebSocket(url, options?.protocols, {
      headers: options?.headers,
      ...(options?.socketPath ? { socketPath: options.socketPath } : {}),
    }) as unknown as WebSocketLike;
  };
}

/**
 * Convert a peer config URL (e.g. tcp://host:6767) into a ws:// URL the
 * DaemonClient can dial, mirroring resolveDaemonTarget in the CLI.
 */
function resolvePeerWebSocketUrl(rawUrl: string): string {
  const trimmed = rawUrl.trim();
  if (trimmed.startsWith("tcp://")) {
    const parsed = parseConnectionUri(trimmed);
    const endpoint = normalizeHostPort(
      parsed.isIpv6 ? `[${parsed.host}]:${parsed.port}` : `${parsed.host}:${parsed.port}`,
    );
    return buildDaemonWebSocketUrl(endpoint, { useTls: parsed.useTls });
  }
  if (trimmed.startsWith("ws://") || trimmed.startsWith("wss://")) {
    return trimmed;
  }
  return `ws://${trimmed}/ws`;
}

/**
 * "2026-10-12 23:12 UTC (6h ago)". Absolute UTC plus age reads the same on every
 * host and stays unambiguous across days, unlike a bare locale time.
 */
export function formatPeerLastSeen(lastSeenAt: string, now: number = Date.now()): string {
  const parsed = Date.parse(lastSeenAt);
  if (Number.isNaN(parsed)) {
    return lastSeenAt;
  }
  const absolute = `${new Date(parsed).toISOString().slice(0, 16).replace("T", " ")} UTC`;
  const minutes = Math.max(0, Math.round((now - parsed) / 60_000));
  let age: string;
  if (minutes < 60) {
    age = `${minutes}m`;
  } else if (minutes < 48 * 60) {
    age = `${Math.round(minutes / 60)}h`;
  } else {
    age = `${Math.round(minutes / (24 * 60))}d`;
  }
  return `${absolute} (${age} ago)`;
}

export function buildPeerUnreachableError(name: string, lastSeenAt: string | null): Error {
  if (!lastSeenAt) {
    return new Error(
      `Host "${name}" has never connected to this host (check that it is awake, its daemon ` +
        "is running, and its peer URL is right). Work queued for other hosts is unaffected.",
    );
  }
  return new Error(
    `Host "${name}" unreachable since ${formatPeerLastSeen(lastSeenAt)} (likely asleep). ` +
      "Work queued for other hosts is unaffected; retry after it wakes.",
  );
}

/** Peer name → ISO lastSeenAt. A missing or unreadable file means no history. */
function readPeerLastSeen(path: string | undefined): Record<string, string> {
  if (!path) {
    return {};
  }
  try {
    const parsed: unknown = JSON.parse(readFileSync(path, "utf8"));
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return {};
    }
    return Object.fromEntries(
      Object.entries(parsed).filter(
        (entry): entry is [string, string] => typeof entry[1] === "string",
      ),
    );
  } catch {
    return {};
  }
}

export interface PeerManagerOptions {
  peers: PeerConfig[];
  logger: Logger;
  appVersion?: string;
  /**
   * JSON file holding each peer's lastSeenAt, so a restart (every deploy) does
   * not forget when a sleeping host was last reachable. Omitted → in-memory only.
   */
  lastSeenPath?: string;
  /**
   * Called whenever a peer connection transitions to online (hello complete).
   * Used for central-config sync-on-connect: the commander host pushes its
   * current snapshot to the peer that just connected so a fresh or
   * restarted peer never serves stale fleet policy. The callback receives
   * the peer's configured name.
   */
  onPeerOnline?: (peerName: string) => void;
}

interface PeerConnection {
  config: PeerConfig;
  client: DaemonClient;
  status: MissionControlPeerStatus;
  serverId: string | null;
  /** Peer daemon's own hostname (server_info), captured at setPeerOnline. */
  hostname: string | null;
  /** Peer daemon's missionControl.hostAlias (server_info), captured at setPeerOnline. */
  missionControlHostAlias: string | null;
  /** DNS names the peer serves (server_info.hostNames), captured at setPeerOnline. */
  hostNames: string[];
}

/**
 * Pure peer-identity matcher (exported for unit tests): resolves a
 * commanderHost-style designation to the peer's configured name. Mirrors
 * isDesignatedCommanderHost semantics — trimmed, case-sensitive, alias only
 * when non-null — and matches (in order): configured name, serverId,
 * hostname, missionControl hostAlias. Runtime-only: a stored designation
 * that names a peer's hostname/alias (e.g. "vaibhav-dev" naming the peer
 * iammvaibhav) resolves without rewriting central config.
 */
export function resolvePeerIdentityName(
  peers: readonly PeerIdentity[],
  name: string,
): string | null {
  const trimmed = name.trim();
  if (trimmed === "") {
    return null;
  }
  const peer =
    peers.find((p) => p.config.name === trimmed) ??
    peers.find((p) => p.serverId === trimmed) ??
    peers.find((p) => p.hostname === trimmed) ??
    peers.find(
      (p) => p.missionControlHostAlias !== null && p.missionControlHostAlias === trimmed,
    ) ??
    null;
  return peer?.config.name ?? null;
}

export interface PeerIdentity {
  config: { name: string };
  serverId: string | null;
  hostname: string | null;
  missionControlHostAlias: string | null;
}

export class PeerManager {
  private peers: PeerConnection[] = [];
  private readonly logger: Logger;
  private readonly appVersion: string | undefined;
  private readonly onPeerOnline: ((peerName: string) => void) | undefined;
  private readonly lastSeenPath: string | undefined;
  private readonly lastSeen: Record<string, string>;

  constructor(options: PeerManagerOptions) {
    this.logger = options.logger.child({ module: "peers" });
    this.appVersion = options.appVersion;
    this.onPeerOnline = options.onPeerOnline;
    this.lastSeenPath = options.lastSeenPath;
    this.lastSeen = readPeerLastSeen(options.lastSeenPath);
    for (const config of options.peers) {
      this.peers.push(this.createPeer(config));
    }
    for (const peer of this.peers) {
      peer.client.connect().catch((error) => {
        this.logger.warn({ err: error, peer: peer.config.name }, "Peer connection closed");
      });
    }
  }

  /**
   * Reconcile current peer connections against the desired peer configurations.
   * Diffs by peer name:
   * - Unchanged peers (same name, url, password) are kept untouched.
   * - Changed peers (same name, different url or password) are closed and recreated.
   * - Removed peers are closed and removed.
   * - New peers are created and connected.
   * Status, getPeerClient, and resolvePeerName reflect the new set immediately.
   */
  reconcile(nextConfigs: PeerConfig[]): void {
    const currentByName = new Map<string, PeerConnection>();
    for (const peer of this.peers) {
      currentByName.set(peer.config.name, peer);
    }

    const seenNames = new Set<string>();
    const uniqueNextConfigs: PeerConfig[] = [];
    for (const config of nextConfigs) {
      if (!seenNames.has(config.name)) {
        seenNames.add(config.name);
        uniqueNextConfigs.push(config);
      }
    }

    const nextByName = new Map<string, PeerConfig>();
    for (const config of uniqueNextConfigs) {
      nextByName.set(config.name, config);
    }

    const updatedPeers: PeerConnection[] = [];
    const newlyCreatedPeers: PeerConnection[] = [];

    for (const nextConfig of uniqueNextConfigs) {
      const existing = currentByName.get(nextConfig.name);
      if (existing) {
        const unchanged =
          existing.config.url === nextConfig.url &&
          (existing.config.password ?? undefined) === (nextConfig.password ?? undefined);
        if (unchanged) {
          updatedPeers.push(existing);
        } else {
          existing.client.close().catch(() => undefined);
          const newPeer = this.createPeer(nextConfig);
          updatedPeers.push(newPeer);
          newlyCreatedPeers.push(newPeer);
        }
      } else {
        const newPeer = this.createPeer(nextConfig);
        updatedPeers.push(newPeer);
        newlyCreatedPeers.push(newPeer);
      }
    }

    for (const existing of this.peers) {
      if (!nextByName.has(existing.config.name)) {
        existing.client.close().catch(() => undefined);
      }
    }

    this.peers = updatedPeers;

    for (const peer of newlyCreatedPeers) {
      peer.client.connect().catch((error) => {
        this.logger.warn({ err: error, peer: peer.config.name }, "Peer connection closed");
      });
    }
  }

  getPeerStatuses(): MissionControlPeerStatus[] {
    return this.peers.map((peer) => ({ ...peer.status }));
  }

  /**
   * Resolve a commanderHost-style designation (peer name, serverId, peer
   * hostname, or missionControl hostAlias) to the peer's configured name, or
   * null when nothing matches. Runtime-only: a stored designation naming a
   * peer's hostname/alias resolves without rewriting central config.
   */
  resolvePeerName(name: string): string | null {
    return resolvePeerIdentityName(this.peers, name);
  }

  /**
   * Every configured peer with the identity it declared in its last
   * server_info, for fleet host resolution (fleet-hosts.ts). A peer that
   * never connected has only its config name.
   */
  getPeerIdentities(): FleetPeerIdentity[] {
    return this.peers.map((peer) => ({
      name: peer.config.name,
      serverId: peer.serverId,
      hostname: peer.hostname,
      missionControlHostAlias: peer.missionControlHostAlias,
      hostNames: peer.hostNames,
    }));
  }

  /**
   * The configured name of the peer at a host name or address, as another service's URL gives
   * it: the peer's own address, a DNS name it serves, or its short name.
   */
  findPeerNameByHost(host: string): string | null {
    const wanted = host.toLowerCase();
    const peer = this.peers.find(
      ({ config, hostNames }) =>
        URL.parse(resolvePeerWebSocketUrl(config.url))?.hostname === wanted ||
        hostNames.includes(wanted) ||
        config.name.toLowerCase() === wanted.split(".")[0],
    );
    return peer?.config.name ?? null;
  }

  getPeerStatus(name: string): MissionControlPeerStatus | null {
    return this.findPeer(name)?.status ?? null;
  }

  getPeerClient(name: string): DaemonClient | null {
    return this.findPeer(name)?.client ?? null;
  }

  /**
   * The peer daemon's own serverId (captured from its server_info at hello),
   * or null when the peer has never completed the hello handshake. Mission
   * Control uses it to record WHERE a peer-routed spawn actually ran
   * (spawnedOnServerId on the proposal), so the app can open the spawned
   * agent against the executing host, never the Commander's.
   */
  getPeerServerId(name: string): string | null {
    return this.findPeer(name)?.serverId ?? null;
  }

  private findPeer(name: string): PeerConnection | null {
    const resolved = this.resolvePeerName(name);
    if (resolved === null) {
      return null;
    }
    return this.peers.find((peer) => peer.config.name === resolved) ?? null;
  }

  async close(): Promise<void> {
    await Promise.all(this.peers.map((peer) => peer.client.close().catch(() => undefined)));
  }

  private createPeer(config: PeerConfig): PeerConnection {
    const client = new DaemonClient({
      url: resolvePeerWebSocketUrl(config.url),
      clientId: `paseo-peer:${config.name}`,
      clientType: "cli",
      // Without it a peer leaves out its workspaces with no project, and the agents in them.
      capabilities: { [CLIENT_CAPS.projectlessWorkspaces]: true },
      ...(this.appVersion ? { appVersion: this.appVersion } : {}),
      ...(config.password ? { password: config.password } : {}),
      connectTimeoutMs: DEFAULT_CONNECT_TIMEOUT_MS,
      webSocketFactory: createNodeWebSocketFactory(),
      reconnect: {
        enabled: true,
        baseDelayMs: DEFAULT_RECONNECT_BASE_DELAY_MS,
        maxDelayMs: DEFAULT_RECONNECT_MAX_DELAY_MS,
      },
    });
    const peer: PeerConnection = {
      config,
      client,
      status: {
        name: config.name,
        url: config.url,
        state: "unreachable",
        lastSeenAt: this.lastSeen[config.name] ?? null,
      },
      serverId: null,
      hostname: null,
      missionControlHostAlias: null,
      hostNames: [],
    };

    client.subscribeConnectionStatus((state) => {
      if (state.status === "connected") {
        this.setPeerOnline(peer);
      } else if (peer.status.state === "online") {
        // The drop is the last moment this host saw the peer.
        const lastSeenAt = new Date().toISOString();
        peer.status = { ...peer.status, state: "unreachable", lastSeenAt };
        this.recordLastSeen(config.name, lastSeenAt);
        this.logger.info({ peer: config.name }, "Peer unreachable");
      }
    });

    return peer;
  }

  private recordLastSeen(name: string, lastSeenAt: string): void {
    this.lastSeen[name] = lastSeenAt;
    if (!this.lastSeenPath) {
      return;
    }
    void writeJsonFileAtomic(this.lastSeenPath, this.lastSeen).catch((error) =>
      this.logger.warn({ err: error, peer: name }, "Peer lastSeen persist failed"),
    );
  }

  private setPeerOnline(peer: PeerConnection): void {
    const serverInfo = peer.client.getLastServerInfoMessage();
    const serverId = serverInfo?.serverId ?? null;
    peer.serverId = serverId;
    peer.hostname = serverInfo?.hostname ?? null;
    peer.missionControlHostAlias = serverInfo?.missionControlHostAlias ?? null;
    peer.hostNames = fleetHostNamesFromConfig(serverInfo?.hostNames);
    const lastSeenAt = new Date().toISOString();
    peer.status = {
      name: peer.config.name,
      url: peer.config.url,
      state: "online",
      lastSeenAt,
    };
    this.recordLastSeen(peer.config.name, lastSeenAt);
    this.logger.info({ peer: peer.config.name, serverId }, "Peer online");
    try {
      this.onPeerOnline?.(peer.config.name);
    } catch (error) {
      this.logger.warn({ err: error, peer: peer.config.name }, "Peer online hook failed");
    }
  }
}
