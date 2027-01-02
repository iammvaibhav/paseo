import { promises as fs } from "node:fs";
import { connect } from "node:net";
import { homedir, networkInterfaces } from "node:os";
import path from "node:path";
import { parse as parseYaml } from "yaml";
import { z } from "zod";

/**
 * The access token of the user's Grok Build login. The omp auth broker on the fleet's controller
 * host holds the login and one service there renews it. Refresh tokens work once, so a refresh
 * from here would sign the whole fleet out: this only ever reads the access token, once for each
 * connection, and keeps it in memory for that connection alone.
 */

const BROKER_PORT = 8770;
const LOCAL_CONNECT_TIMEOUT_MS = 2_000;
const LOGIN_PROVIDER = "grok-build";
const BROKER_TIMEOUT_MS = 8_000;
/** A token that expires sooner is no use for opening a connection. */
const MIN_LIFETIME_MS = 30_000;

export interface AuthBroker {
  url: string;
  token: string;
}

const OmpConfigSchema = z.object({
  auth: z
    .object({
      broker: z.object({ url: z.string().min(1), token: z.string().min(1) }).optional(),
    })
    .optional(),
});

const SnapshotSchema = z.object({
  credentials: z.array(z.object({ provider: z.string(), credential: z.unknown() })),
});
const CredentialSchema = z.object({ access: z.string().min(1), expires: z.number() });

async function readIfPresent(file: string): Promise<string | null> {
  try {
    return await fs.readFile(file, "utf8");
  } catch {
    return null;
  }
}

/** This host's own IPv4 addresses, the loopback one first. */
function ownAddresses(): string[] {
  const all = Object.values(networkInterfaces()).flatMap((entries) => entries ?? []);
  const outside = all.filter((entry) => entry.family === "IPv4" && !entry.internal);
  return ["127.0.0.1", ...outside.map((entry) => entry.address)];
}

function accepts(host: string, port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = connect({ host, port, timeout: LOCAL_CONNECT_TIMEOUT_MS });
    const settle = (answer: boolean) => {
      socket.destroy();
      resolve(answer);
    };
    socket.once("connect", () => settle(true));
    socket.once("error", () => settle(false));
    socket.once("timeout", () => settle(false));
  });
}

/** The broker on this host. It listens on one address only: on the fleet, the VPN one. */
export async function localBrokerUrl(
  port: number = BROKER_PORT,
  addresses: readonly string[] = ownAddresses(),
): Promise<string> {
  const answers = await Promise.all(addresses.map((address) => accepts(address, port)));
  const listening = addresses.find((_, index) => answers[index]);
  return `http://${listening ?? "127.0.0.1"}:${port}`;
}

/** Where this host reads logins from: omp's own setting, or the broker on this very host. */
export async function findAuthBroker(
  home: string = homedir(),
  findLocalUrl: () => Promise<string> = localBrokerUrl,
): Promise<AuthBroker | null> {
  const config = await readIfPresent(path.join(home, ".omp", "agent", "config.yml"));
  if (config) {
    let parsed: unknown = null;
    try {
      parsed = parseYaml(config);
    } catch {
      // A broken omp config is omp's to report.
    }
    const broker = OmpConfigSchema.safeParse(parsed).data?.auth?.broker;
    if (broker) return broker;
  }
  const token = await readIfPresent(path.join(home, ".omp", "auth-broker.token"));
  return token?.trim() ? { url: await findLocalUrl(), token: token.trim() } : null;
}

/** The current access token. Errors never carry a token. */
export async function readGrokAccessToken(
  options: { broker?: AuthBroker | null; fetch?: typeof fetch; now?: () => number } = {},
): Promise<string> {
  const broker = options.broker === undefined ? await findAuthBroker() : options.broker;
  if (!broker) throw new Error("this host has no Grok login");
  let snapshot: z.infer<typeof SnapshotSchema>;
  try {
    const response = await (options.fetch ?? fetch)(new URL("/v1/snapshot", broker.url), {
      headers: { Authorization: `Bearer ${broker.token}` },
      signal: AbortSignal.timeout(BROKER_TIMEOUT_MS),
    });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    snapshot = SnapshotSchema.parse(await response.json());
  } catch (error) {
    const reason = error instanceof z.ZodError ? "unexpected answer" : (error as Error).message;
    throw new Error(`the Grok login could not be read (${reason})`, { cause: error });
  }
  const logins = snapshot.credentials
    .filter((entry) => entry.provider === LOGIN_PROVIDER)
    .flatMap((entry) => CredentialSchema.safeParse(entry.credential).data ?? []);
  if (logins.length === 0) throw new Error("there is no Grok login to use");
  const newest = logins.reduce((best, login) => (login.expires > best.expires ? login : best));
  if (newest.expires < (options.now?.() ?? Date.now()) + MIN_LIFETIME_MS) {
    throw new Error("the Grok login has expired");
  }
  return newest.access;
}
