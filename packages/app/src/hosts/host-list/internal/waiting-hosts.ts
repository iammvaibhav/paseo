import { createStore, type StoreApi } from "zustand/vanilla";
import { z } from "zod";
import type { DaemonHelloRejection } from "@getpaseo/client/internal/daemon-client";
import type { PairingOutcome } from "@/runtime/host-runtime";
import { parseHostList, type ListedHost } from "./format";

const STORAGE_KEY = "@paseo:waiting-hosts";
const RETRY_MS = 15_000;
const StoredLinesSchema = z.array(z.string());

export interface WaitingHost {
  host: ListedHost;
  /** The host answered and refused the login, so there is nothing to wait for. */
  rejection: DaemonHelloRejection | null;
}

export interface WaitingHosts {
  store: StoreApi<{ hosts: WaitingHost[] }>;
  add(host: ListedHost): Promise<void>;
  remove(address: string): Promise<void>;
  /** Tries every waiting host now and then until stopped. */
  start(): () => void;
}

/**
 * Imported hosts that have not answered yet. A saved host is known by the id its daemon reports,
 * so one that was never reached cannot be in the host registry. It waits here, login included, and
 * moves to the registry when it first answers.
 */
export function createWaitingHosts(deps: {
  storage: {
    getItem(key: string): Promise<string | null>;
    setItem(key: string, value: string): Promise<void>;
  };
  connect(host: ListedHost, signal: AbortSignal): Promise<PairingOutcome>;
}): WaitingHosts {
  const store = createStore<{ hosts: WaitingHost[] }>(() => ({ hosts: [] }));
  let loading: Promise<void> | null = null;
  let round: Promise<void> | null = null;
  let trying: { address: string; attempt: AbortController } | null = null;

  async function readStored(): Promise<void> {
    const lines = readLines(await deps.storage.getItem(STORAGE_KEY));
    const { hosts } = parseHostList(lines.join("\n"));
    store.setState({ hosts: hosts.map((host) => ({ host, rejection: null })) });
  }

  function load(): Promise<void> {
    loading ??= readStored();
    return loading;
  }

  async function save(hosts: WaitingHost[]): Promise<void> {
    store.setState({ hosts });
    await deps.storage.setItem(STORAGE_KEY, JSON.stringify(hosts.map(({ host }) => host.line)));
  }

  const others = (address: string) =>
    store.getState().hosts.filter((waiting) => waiting.host.address !== address);

  async function remove(address: string): Promise<void> {
    await load();
    if (trying?.address === address) trying.attempt.abort();
    await save(others(address));
  }

  async function tryHost(host: ListedHost): Promise<void> {
    const isWaiting = () => store.getState().hosts.some((waiting) => waiting.host === host);
    if (!isWaiting()) return;
    const attempt = new AbortController();
    trying = { address: host.address, attempt };
    const outcome = await deps.connect(host, attempt.signal);
    trying = null;
    if (!isWaiting()) return;
    if (outcome.status === "connected") {
      await save(others(host.address));
    } else if (outcome.status === "password_required" || outcome.status === "refused") {
      store.setState(({ hosts }) => ({
        hosts: hosts.map((waiting) =>
          waiting.host === host ? { host, rejection: outcome.rejection } : waiting,
        ),
      }));
    }
  }

  async function tryAll(): Promise<void> {
    await load();
    for (const { host, rejection } of store.getState().hosts) {
      if (!rejection) await tryHost(host);
    }
  }

  function retry(): void {
    round ??= tryAll()
      .catch((error) => console.error("[WaitingHosts] Failed to save a waiting host", error))
      .finally(() => {
        round = null;
      });
  }

  return {
    store,
    async add(host) {
      await load();
      await save([...others(host.address), { host, rejection: null }]);
    },
    remove,
    start() {
      retry();
      const timer = setInterval(retry, RETRY_MS);
      return () => {
        clearInterval(timer);
        trying?.attempt.abort();
      };
    },
  };
}

function readLines(raw: string | null): string[] {
  if (raw === null) return [];
  try {
    return StoredLinesSchema.parse(JSON.parse(raw));
  } catch {
    return [];
  }
}
