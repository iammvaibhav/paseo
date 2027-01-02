import { describe, expect, it } from "vitest";
import { defaultHostAppearance } from "@/hosts/appearance";
import type { HostConnection, HostProfile } from "@/types/host-connection";
import { exportHosts } from "./export-hosts";
import { parseHostList } from "./format";

type Input = Parameters<typeof exportHosts>[0];
type InviteClient = NonNullable<ReturnType<Input["getClient"]>>;

function host(
  serverId: string,
  connections: HostConnection[],
  extra: Partial<HostProfile> = {},
): HostProfile {
  return {
    serverId,
    label: `Host ${serverId}`,
    appearance: defaultHostAppearance(),
    lifecycle: {},
    connections,
    preferredConnectionId: connections[0]!.id,
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
    ...extra,
  };
}

function direct(endpoint: string): HostConnection {
  return { id: `direct:${endpoint}`, type: "directTcp", endpoint, useTls: false };
}

const relay: HostConnection = {
  id: "relay:wss:relay.paseo.test:443",
  type: "relay",
  relayEndpoint: "relay.paseo.test:443",
  useTls: true,
  daemonPublicKeyB64: "daemon-key",
};

/** A connected host with accounts, signed in as its owner. */
function accountClient(createInvite: () => Promise<{ token: string }>): InviteClient {
  return {
    getLastServerInfoMessage: () => ({
      features: { daemonAccounts: true },
      currentAccount: { id: "owner" },
    }),
    createAccessInvitation: createInvite,
  } as unknown as InviteClient;
}

function run(hosts: HostProfile[], clients: Record<string, InviteClient> = {}) {
  return exportHosts({ hosts, waiting: [], getClient: (id) => clients[id] ?? null });
}

describe("exporting hosts", () => {
  it("prefers single-use invites even when an account host also has a saved password", async () => {
    const exported = await run(
      [
        host("old", [direct("10.0.0.1:6767")], { password: "p&w" }),
        host("new", [direct("10.0.0.2:6767")], { password: "must-not-travel" }),
        host("relayed", [relay]),
      ],
      {
        new: accountClient(async () => ({ token: "tok-1" })),
        relayed: accountClient(async () => ({ token: "tok-2" })),
      },
    );

    expect(exported.hosts.map(({ login }) => login)).toEqual(["password", "invite", "invite"]);
    const targets = parseHostList(exported.text).hosts.map(({ name, target }) => [name, target]);
    expect(targets).toEqual([
      ["Host old", { kind: "direct", endpoint: "10.0.0.1:6767", useTls: false, password: "p&w" }],
      ["Host new", { kind: "direct", endpoint: "10.0.0.2:6767", useTls: false, invite: "tok-1" }],
      ["Host relayed", { kind: "relay", link: expect.stringContaining("invite=tok-2") }],
    ]);
  });

  it("says when a host is offline or its account may not invite", async () => {
    const exported = await run(
      [
        host("offline", [direct("10.0.0.1:6767")]),
        host("guest", [direct("10.0.0.2:6767")], { password: "not-exportable" }),
      ],
      { guest: accountClient(() => Promise.reject(new Error("permission_denied"))) },
    );
    expect(exported.hosts.map(({ login }) => login)).toEqual(["none", "none"]);
    expect(exported.text).toBe(
      "tcp://10.0.0.1:6767#Host%20offline\ntcp://10.0.0.2:6767#Host%20guest",
    );
  });

  it("picks an address another device can dial and names the hosts that have none", async () => {
    const socket: HostConnection = { id: "socket:/tmp/p", type: "directSocket", path: "/tmp/p" };
    const routed: HostConnection = { id: "via:a", type: "routed", originServerId: "a" };
    const exported = await run([
      host("a", [socket, direct("localhost:6767"), direct("10.0.0.1:6767")]),
      host("local", [socket, direct("127.0.0.1:6767")]),
      host("routed", [routed]),
    ]);
    expect(exported.hosts.map(({ address }) => address)).toEqual(["10.0.0.1:6767"]);
    expect(exported.leftOut).toEqual(["Host local"]);
  });
});
