import { parseRelayConnectionUri, serializeRelayConnectionUri } from "@/utils/daemon-endpoints";
import type { DaemonClient } from "@getpaseo/client/internal/daemon-client";
import { isLoopbackEndpoint } from "@/hosts/connection-display";
import { hostConnectionUri, type HostConnection, type HostProfile } from "@/types/host-connection";
import { listedDirectHost, listedRelayHost, type ListedHost } from "./format";

/** As short as the invites of Pair or invite, for the same reason: the list is a credential. */
export const EXPORTED_INVITE_EXPIRES_IN_MS = 10 * 60_000;

/** `none` leaves only the address, so the other device has to sign in by itself. */
export type ExportedLogin = "password" | "invite" | "none";

export interface ExportedHost {
  name: string;
  address: string;
  login: ExportedLogin;
}

export interface HostExport {
  /** What to paste or scan on the other device. It holds the logins. */
  text: string;
  hosts: ExportedHost[];
  /** Hosts with no address another device could dial, such as one reached over a local socket. */
  leftOut: string[];
}

type InviteClient = Pick<DaemonClient, "getLastServerInfoMessage" | "createAccessInvitation">;

/**
 * Lists the saved hosts for another device. A host with accounts may have no password on this device
 * (docs/permissions.md), so its line carries a single-use invite to the account signed in here.
 */
export async function exportHosts(input: {
  hosts: readonly HostProfile[];
  waiting: readonly ListedHost[];
  /** The connected client of a host, or null while it is offline. */
  getClient(serverId: string): InviteClient | null;
}): Promise<HostExport> {
  const leftOut: string[] = [];
  const listed = await Promise.all(
    input.hosts.map(async (host) => {
      const connection = portableConnection(host);
      if (!connection) {
        // A host known only through another one comes back by itself with that one.
        if (host.connections.some(({ type }) => type !== "routed")) leftOut.push(host.label);
        return [];
      }
      // Password sign-in now persists even on account hosts. Prefer a single-use login
      // over copying the owner's reusable password to another device.
      const client = input.getClient(host.serverId);
      const info = client?.getLastServerInfoMessage();
      const accounts = info?.features?.daemonAccounts === true;
      const accountId = info?.currentAccount?.id;
      const invite = client && accounts && accountId ? await createInvite(client, accountId) : null;
      const password = accounts ? undefined : host.password;
      const entry = listHost(host, connection, invite, password);
      return [{ entry, login: loginOf(password, invite) }];
    }),
  );
  const waiting = input.waiting.map((entry) => ({ entry, login: waitingLogin(entry) }));
  const all = [...listed.flat(), ...waiting];
  return {
    text: all.map(({ entry }) => entry.line).join("\n"),
    hosts: all.map(({ entry, login }) => ({
      name: entry.name ?? entry.address,
      address: entry.address,
      login,
    })),
    leftOut,
  };
}

function loginOf(password: string | undefined, invite: string | null): ExportedLogin {
  if (password) return "password";
  return invite ? "invite" : "none";
}

function waitingLogin({ target }: ListedHost): ExportedLogin {
  if (target.kind === "relay") return "none";
  return loginOf(target.password, target.invite ?? null);
}

type PortableConnection = Extract<HostConnection, { type: "directTcp" | "relay" }>;

/** The address to hand on: the one this device prefers, and a direct one before a relay. */
function portableConnection(host: HostProfile): PortableConnection | null {
  const portable = host.connections.filter(
    (connection): connection is PortableConnection =>
      connection.type === "relay" ||
      (connection.type === "directTcp" && !isLoopbackEndpoint(connection.endpoint)),
  );
  const direct = portable.filter(({ type }) => type === "directTcp");
  const candidates = direct.length > 0 ? direct : portable;
  return candidates.find(({ id }) => id === host.preferredConnectionId) ?? candidates[0] ?? null;
}

function listHost(
  host: HostProfile,
  connection: PortableConnection,
  invite: string | null,
  password: string | undefined,
): ListedHost {
  const { label, serverId } = host;
  if (connection.type === "directTcp") {
    return listedDirectHost(label, {
      endpoint: connection.endpoint,
      useTls: connection.useTls ?? false,
      ...(password ? { password } : {}),
      ...(invite ? { invite } : {}),
    });
  }
  const { offer } = parseRelayConnectionUri(hostConnectionUri(connection, serverId) ?? "");
  return listedRelayHost(
    label,
    serializeRelayConnectionUri({ offer: invite ? { ...offer, invite } : offer, password }),
  );
}

async function createInvite(client: InviteClient, targetAccountId: string): Promise<string | null> {
  try {
    const { token } = await client.createAccessInvitation({
      targetKind: "existing_account",
      targetAccountId,
      expiresInMs: EXPORTED_INVITE_EXPIRES_IN_MS,
    });
    return token;
  } catch {
    // An account that may not invite devices, or a host that just went away: the list says so.
    return null;
  }
}
