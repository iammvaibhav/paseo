import { promises as fs } from "node:fs";
import { createServer, type AddressInfo } from "node:net";
import path from "node:path";
import { describe, expect, test } from "vitest";
import { createTempDir } from "../../../../test-utils/temp-dir.js";
import { findAuthBroker, localBrokerUrl, readGrokAccessToken } from "./grok-login.js";

const broker = { url: "http://broker:8770", token: "broker-secret" };
const HOUR = 3_600_000;

function snapshot(credentials: unknown[], status = 200) {
  const requests: Array<{ url: string; init?: RequestInit }> = [];
  const fetchSnapshot = (async (url: URL, init?: RequestInit) => {
    requests.push({ url: String(url), init });
    return new Response(JSON.stringify({ credentials }), { status });
  }) as typeof fetch;
  return { fetch: fetchSnapshot, requests };
}

describe("readGrokAccessToken", () => {
  test("reads the newest Grok Build access token, with one read-only request", async () => {
    const { fetch, requests } = snapshot([
      { provider: "anthropic", credential: { access: "other", expires: Date.now() + 9 * HOUR } },
      { provider: "grok-build", credential: { access: "old", expires: Date.now() + HOUR } },
      {
        provider: "grok-build",
        credential: { access: "new", refresh: "never-used", expires: Date.now() + 2 * HOUR },
      },
      { provider: "grok-build", credential: { key: "no token here" } },
    ]);
    await expect(readGrokAccessToken({ broker, fetch })).resolves.toBe("new");
    expect(requests).toHaveLength(1);
    expect(requests[0]!.url).toBe("http://broker:8770/v1/snapshot");
    expect(requests[0]!.init?.method).toBeUndefined();
  });

  test("an expired login is an error, never a refresh", async () => {
    const { fetch, requests } = snapshot([
      { provider: "grok-build", credential: { access: "a", refresh: "r", expires: Date.now() } },
    ]);
    await expect(readGrokAccessToken({ broker, fetch })).rejects.toThrow("has expired");
    expect(requests).toHaveLength(1);
  });

  test("errors say what is wrong without a token", async () => {
    await expect(readGrokAccessToken({ broker: null })).rejects.toThrow("no Grok login");
    const refused = readGrokAccessToken({ broker, fetch: snapshot([], 401).fetch });
    await expect(refused).rejects.toThrow("the Grok login could not be read (HTTP 401)");
    await expect(refused).rejects.not.toThrow("broker-secret");
  });
});

describe("findAuthBroker", () => {
  test("finds a broker that listens on another address of this host than the loopback one", async () => {
    const server = createServer().listen(0, "127.0.0.1");
    await new Promise((resolve) => server.once("listening", resolve));
    const { port } = server.address() as AddressInfo;
    // Stands for the host's own address; nothing listens on the first one.
    await expect(localBrokerUrl(port, ["::1", "127.0.0.1"])).resolves.toBe(
      `http://127.0.0.1:${port}`,
    );
    server.close();
    await expect(localBrokerUrl(1, ["::1"])).resolves.toBe("http://127.0.0.1:1");
  });

  test("takes omp's broker setting, else the broker token on this host", async () => {
    const home = await createTempDir("auth-broker-");
    await expect(findAuthBroker(home)).resolves.toBeNull();
    await fs.mkdir(path.join(home, ".omp", "agent"), { recursive: true });
    await fs.writeFile(path.join(home, ".omp", "auth-broker.token"), "local-token\n");
    await fs.writeFile(path.join(home, ".omp", "agent", "config.yml"), "auth: {}\n");
    await expect(findAuthBroker(home, async () => "http://here:8770")).resolves.toEqual({
      url: "http://here:8770",
      token: "local-token",
    });
    await fs.writeFile(
      path.join(home, ".omp", "agent", "config.yml"),
      "auth:\n  broker:\n    url: http://prod:8770\n    token: fleet-token\n",
    );
    await expect(findAuthBroker(home)).resolves.toEqual({
      url: "http://prod:8770",
      token: "fleet-token",
    });
  });
});
