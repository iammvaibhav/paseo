import { readFile } from "node:fs/promises";
import { join } from "node:path";
import YAML from "yaml";
import type { ProviderUsage, ProviderUsageHistory } from "../../server/messages.js";

/** The Paseo daemon on the host that runs OMP's auth broker, as this daemon reaches it. */
export interface BrokerHostUsage {
  readHistory?(id: string): Promise<ProviderUsageHistory>;
  /** Its last usage, once the refresh this call asks for is done. Throws when it is unreachable. */
  readUsage(options: { fresh: boolean }): Promise<ProviderUsage[]>;
}

/** Finds the daemon at a host name or address; null when no fleet peer runs there. */
export type FindBrokerHostUsage = (host: string) => BrokerHostUsage | null;

/**
 * Host name of the auth broker OMP on this machine gets its logins from, or null when OMP uses
 * its own store (no broker, or this machine runs it). Same order as OMP: environment, then
 * `auth.broker.url` in the agent directory's config.yml.
 */
export async function readOmpBrokerHost(agentDir: string): Promise<string | null> {
  const url =
    process.env["OMP_AUTH_BROKER_URL"]?.trim() || (await readConfiguredBrokerUrl(agentDir));
  return url && URL.canParse(url) ? new URL(url).hostname : null;
}

async function readConfiguredBrokerUrl(agentDir: string): Promise<string | null> {
  try {
    const config = YAML.parse(await readFile(join(agentDir, "config.yml"), "utf8")) as {
      auth?: { broker?: { url?: unknown } | null } | null;
    } | null;
    const url = config?.auth?.broker?.url;
    return typeof url === "string" ? url.trim() : null;
  } catch {
    // No config.yml, or one OMP itself cannot read: OMP runs on its own store.
    return null;
  }
}
