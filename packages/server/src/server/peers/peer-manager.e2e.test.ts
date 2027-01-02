import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import pino from "pino";
import { describe, expect, it, vi } from "vitest";

import { hashDaemonPassword } from "../auth.js";
import { moveConfigSecrets } from "../config-secrets-move.js";
import { loadConfig } from "../config.js";
import { loadPersistedConfig } from "../persisted-config.js";
import { createTestPaseoDaemon } from "../test-utils/paseo-daemon.js";
import { PeerManager } from "./peer-manager.js";

describe("PeerManager with a password kept in secrets.json", () => {
  it("connects while the value is there; without it the host starts and stays locked", async () => {
    const root = mkdtempSync(join(tmpdir(), "peer-secret-e2e-"));
    const serverHome = join(root, "server", ".paseo");
    const peerHome = join(root, "peer");
    mkdirSync(serverHome, { recursive: true });
    mkdirSync(peerHome);
    writeFileSync(
      join(serverHome, "config.json"),
      JSON.stringify({ daemon: { auth: { password: hashDaemonPassword("fleet-password") } } }),
    );
    await moveConfigSecrets(serverHome);

    const connectOnce = async () => {
      const host = await createTestPaseoDaemon({
        paseoHomeRoot: join(root, "server"),
        auth: loadConfig(serverHome, { env: {} }).auth,
        cleanup: false,
      });
      writeFileSync(
        join(peerHome, "config.json"),
        JSON.stringify({
          peers: [
            {
              name: "host",
              url: `tcp://127.0.0.1:${host.port}`,
              password: "secret://peers/host/password",
            },
          ],
        }),
      );
      writeFileSync(
        join(peerHome, "secrets.json"),
        JSON.stringify({ "peers/host/password": "fleet-password" }),
      );
      const manager = new PeerManager({
        logger: pino({ level: "silent" }),
        peers: loadPersistedConfig(peerHome).peers ?? [],
        lastSeenPath: join(root, "last-seen.json"),
      });
      const status = (password: string) =>
        fetch(`http://127.0.0.1:${host.port}/api/status`, {
          headers: { Authorization: `Bearer ${password}` },
        }).then((response) => response.status);
      try {
        const online = await vi
          .waitFor(() => expect(manager.getPeerStatus("host")?.state).toBe("online"), {
            timeout: 5_000,
            interval: 100,
          })
          .then(
            () => true,
            () => false,
          );
        return {
          online,
          right: await status("fleet-password"),
          reference: await status("secret://daemon/auth/password"),
        };
      } finally {
        await manager.close();
        await host.close();
      }
    };

    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      expect(await connectOnce()).toEqual({ online: true, right: 200, reference: 401 });
      expect(errors).not.toHaveBeenCalled();

      rmSync(join(serverHome, "secrets.json"));
      expect(await connectOnce()).toEqual({ online: false, right: 401, reference: 401 });
      expect(errors.mock.calls.flat().join("\n")).toContain("daemon/auth/password");
    } finally {
      errors.mockRestore();
      rmSync(root, { recursive: true, force: true });
    }
  }, 60_000);
});

describe("PeerManager lastSeen against a real peer daemon", () => {
  it("stamps and persists lastSeenAt when a connected peer goes away", async () => {
    const dir = mkdtempSync(join(tmpdir(), "peer-last-seen-e2e-"));
    const lastSeenPath = join(dir, "peer-last-seen.json");
    const peer = await createTestPaseoDaemon();
    const manager = new PeerManager({
      logger: pino({ level: "silent" }),
      peers: [{ name: "peer-a", url: `tcp://127.0.0.1:${peer.port}` }],
      lastSeenPath,
    });
    try {
      await vi.waitFor(() => expect(manager.getPeerStatus("peer-a")?.state).toBe("online"), {
        timeout: 15_000,
        interval: 100,
      });
      const onlineAt = manager.getPeerStatus("peer-a")?.lastSeenAt;
      expect(onlineAt).toEqual(expect.any(String));

      const closedAt = Date.now();
      await peer.close();
      await vi.waitFor(() => expect(manager.getPeerStatus("peer-a")?.state).toBe("unreachable"), {
        timeout: 15_000,
        interval: 100,
      });

      // The drop, not the earlier connect, is the last moment this host saw it.
      const droppedAt = manager.getPeerStatus("peer-a")?.lastSeenAt ?? "";
      expect(Date.parse(droppedAt)).toBeGreaterThanOrEqual(closedAt);
      await vi.waitFor(
        () =>
          expect(JSON.parse(readFileSync(lastSeenPath, "utf8"))).toEqual({ "peer-a": droppedAt }),
        { timeout: 5_000, interval: 50 },
      );

      // A restarted daemon (new PeerManager) still knows when the peer was last seen.
      const restarted = new PeerManager({
        logger: pino({ level: "silent" }),
        peers: [{ name: "peer-a", url: `tcp://127.0.0.1:${peer.port}` }],
        lastSeenPath,
      });
      expect(restarted.getPeerStatus("peer-a")).toMatchObject({
        state: "unreachable",
        lastSeenAt: droppedAt,
      });
      await restarted.close();
    } finally {
      await manager.close();
      rmSync(dir, { recursive: true, force: true });
    }
  }, 60_000);
});
