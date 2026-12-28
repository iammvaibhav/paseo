import { randomBytes } from "node:crypto";
import { readFile } from "node:fs/promises";
import type { Logger } from "pino";
import { z } from "zod";
import type { DaemonClient } from "@getpaseo/client/internal/daemon-client";
import {
  AgentWatchSchema,
  type AgentWatch,
  type AgentWatches,
  type AgentWatchesConfig,
} from "@getpaseo/protocol/agent-watches";
import { writeJsonFileAtomic } from "../atomic-file.js";
import { createN8nApi, type N8nApi, type N8nRow } from "./n8n-api.js";
import { findWatchWorkflows, readN8nWatches, readTimeRow } from "./n8n-watches.js";
import type { WatchTime } from "./watch-time.js";

/**
 * Agent watches live in n8n; this service reads them, and sets, changes and
 * cancels them there. One host (central config `agentWatches.hubHost`) talks to
 * n8n. Every other host asks that one through its fleet_watch tool, so no
 * second host needs the n8n key. Nothing here schedules or fires anything.
 */

const HUB_REFRESH_MS = 30_000;
const PEER_REFRESH_MS = 20_000;
/** A missed read or two is not worth a note. */
const STALE_AFTER_MS = 90_000;

export interface CreateTimeWatchInput {
  agentId: string;
  prompt: string;
  label: string;
  time: WatchTime;
  until: Date | null;
  createdBy: string;
}

export interface ChangeTimeWatchInput {
  watchId: string;
  prompt?: string;
  label?: string;
  time?: WatchTime;
  /** Null removes the end. */
  until?: Date | null;
}

export interface AgentWatchService {
  start(): Promise<void>;
  stop(): void;
  /** What wakes this agent, as last read; null when nothing does. */
  forAgent(agentId: string): AgentWatches | null;
  /** Every watch in n8n, read now; the last state (staleSince set) when it cannot be read. */
  list(): Promise<AgentWatches>;
  create(input: CreateTimeWatchInput): Promise<AgentWatch>;
  change(input: ChangeTimeWatchInput): Promise<AgentWatch>;
  /** Stop a watch of any kind; null when there is no such watch. */
  cancel(watchId: string): Promise<AgentWatch | null>;
}

/** Runs fleet_watch on the hub host. */
export type RunOnHub = (client: DaemonClient, args: Record<string, unknown>) => Promise<unknown>;

export interface AgentWatchServiceOptions {
  /** The last state, kept for a daemon that starts while n8n is down. */
  filePath: string;
  logger: Logger;
  getConfig: () => AgentWatchesConfig | null;
  resolveSecret: (value: string) => Promise<string | undefined>;
  isThisHost: (host: string) => boolean;
  peerClient: (host: string) => DaemonClient | null;
  runOnHub: RunOnHub;
  /** The agent's watches changed: push its snapshot to clients. */
  onChange: (agentId: string) => void;
  createApi?: typeof createN8nApi;
  now?: () => number;
}

const StoreSchema = z.object({
  version: z.literal(1),
  readAt: z.string(),
  watches: z.array(AgentWatchSchema),
});

const HubAnswerSchema = z.object({
  ok: z.boolean(),
  watches: z.array(AgentWatchSchema).optional(),
  watch: AgentWatchSchema.nullable().optional(),
  staleSince: z.string().nullable().optional(),
  error: z.string().optional(),
});

function timeColumns(time: WatchTime) {
  return {
    cron: time.cron ?? "",
    time_zone: time.timeZone,
    next_at: time.nextAt.toISOString(),
    attempts: 0,
    last_error: "",
    last_attempt_at: "",
  };
}

export function createAgentWatchService(options: AgentWatchServiceOptions): AgentWatchService {
  const logger = options.logger.child({ module: "agent-watches" });
  const now = options.now ?? Date.now;
  const createApi = options.createApi ?? createN8nApi;
  let watches: AgentWatch[] = [];
  let readAt: number | null = null;
  /** The hub host's own note, when this host asks one that cannot reach n8n. */
  let hubStaleSince: string | null = null;
  let staleShown: string | null = null;
  let reading: Promise<void> | null = null;
  let timer: NodeJS.Timeout | null = null;
  let stopped = false;
  let failing = false;

  const requireConfig = (): AgentWatchesConfig => {
    const config = options.getConfig();
    if (!config) throw new Error("Watches are not set up (central config agentWatches)");
    return config;
  };

  const n8n = (config: AgentWatchesConfig): N8nApi =>
    createApi({
      baseUrl: config.n8nUrl,
      apiKey: async () => {
        const key = await options.resolveSecret(config.apiKey);
        if (!key) throw new Error("The n8n API key is empty");
        return key;
      },
    });

  const askHub = async (config: AgentWatchesConfig, args: Record<string, unknown>) => {
    const client = options.peerClient(config.hubHost);
    if (!client) throw new Error(`Host "${config.hubHost}", which talks to n8n, is unreachable`);
    const answer = HubAnswerSchema.parse(await options.runOnHub(client, args));
    if (!answer.ok) throw new Error(answer.error ?? "The hub host refused the call");
    return answer;
  };

  const readN8n = async (config: AgentWatchesConfig): Promise<AgentWatch[]> => {
    const api = n8n(config);
    const [workflows, timeRows, mailRows, busRows] = await Promise.all([
      api.listWorkflows(),
      api.rows(config.timeTableId),
      api.rows(config.mailTableId),
      config.busTableId ? api.rows(config.busTableId) : [],
    ]);
    const runs = await Promise.all([
      api
        .lastRun(config.mailHubWorkflowId, { withOutput: true })
        .then((run) => [config.mailHubWorkflowId, run] as const),
      ...[
        config.timeHubWorkflowId,
        ...findWatchWorkflows(workflows, config).map(({ id }) => id),
      ].map(async (id) => [id, await api.lastRun(id)] as const),
    ]);
    const state = { workflows, timeRows, mailRows, busRows, runs: new Map(runs) };
    return readN8nWatches(state, config, now());
  };

  const staleSince = (): string | null => {
    if (hubStaleSince) return hubStaleSince;
    if (readAt === null || !failing || now() - readAt < STALE_AFTER_MS) return null;
    return new Date(readAt).toISOString();
  };

  const forAgent = (agentId: string): AgentWatches | null => {
    const items = watches.filter((watch) => watch.agentId === agentId);
    return items.length > 0 ? { items, staleSince: staleSince() } : null;
  };

  const persist = () => {
    const state = { version: 1, readAt: new Date(readAt ?? 0).toISOString(), watches };
    return writeJsonFileAtomic(options.filePath, state).catch((error: unknown) => {
      logger.warn({ err: error }, "agent watch state not saved");
    });
  };

  /** Take a fresh list, and push the agents whose watches changed. */
  const apply = async (next: AgentWatch[]) => {
    const describe = (list: AgentWatch[], agentId: string) =>
      JSON.stringify(list.filter((watch) => watch.agentId === agentId));
    const agentIds = new Set([...watches, ...next].map((watch) => watch.agentId));
    const stale = staleSince();
    const changed = [...agentIds].filter(
      (agentId) => stale !== staleShown || describe(watches, agentId) !== describe(next, agentId),
    );
    watches = next;
    staleShown = stale;
    for (const agentId of changed) options.onChange(agentId);
    if (changed.length > 0) await persist();
  };

  const readOnce = async () => {
    const config = options.getConfig();
    if (!config) return;
    try {
      let next: AgentWatch[];
      if (options.isThisHost(config.hubHost)) {
        next = await readN8n(config);
        hubStaleSince = null;
      } else {
        const answer = await askHub(config, { action: "list", all: true });
        next = answer.watches ?? [];
        hubStaleSince = answer.staleSince ?? null;
      }
      readAt = now();
      if (failing) logger.info("agent watches readable again");
      failing = false;
      await apply(next);
    } catch (error) {
      if (!failing) logger.warn({ err: error }, "agent watches could not be read");
      failing = true;
      await apply(watches);
    }
  };

  /** Join the read in progress, or start one. */
  const read = (): Promise<void> => {
    reading ??= readOnce().finally(() => {
      reading = null;
    });
    return reading;
  };

  /** A read that starts after now, so it sees a write that just finished. */
  const readAfterWrite = async () => {
    await reading;
    await read();
  };

  const loop = async () => {
    await read();
    if (stopped) return;
    const config = options.getConfig();
    const hub = config !== null && options.isThisHost(config.hubHost);
    timer = setTimeout(() => void loop(), hub ? HUB_REFRESH_MS : PEER_REFRESH_MS);
    timer.unref?.();
  };

  const load = async () => {
    let raw: string;
    try {
      raw = await readFile(options.filePath, "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
      throw error;
    }
    const stored = StoreSchema.safeParse(JSON.parse(raw));
    if (!stored.success) return;
    watches = stored.data.watches;
    readAt = Date.parse(stored.data.readAt);
  };

  const timeRow = async (api: N8nApi, config: AgentWatchesConfig, watchId: string) => {
    const rowId = /^time:(.+)$/.exec(watchId)?.[1];
    if (!rowId) {
      throw new Error(
        `Only a time watch can be changed. Cancel "${watchId}" and set it up again (skill agent-watch)`,
      );
    }
    const row = (await api.rows(config.timeTableId)).find((entry) => entry.watch_id === rowId);
    if (!row) throw new Error(`There is no watch "${watchId}"`);
    return { rowId, row };
  };

  return {
    async start() {
      await load().catch((error: unknown) => {
        logger.warn({ err: error }, "saved agent watches unreadable");
      });
      void loop();
    },

    stop() {
      stopped = true;
      clearTimeout(timer ?? undefined);
    },

    forAgent,

    async list() {
      requireConfig();
      await read();
      return { items: watches, staleSince: staleSince() };
    },

    async create(input) {
      const config = requireConfig();
      const { agentId, prompt, label, time, until, createdBy } = input;
      if (!options.isThisHost(config.hubHost)) {
        const answer = await askHub(config, {
          action: "create",
          agentId,
          prompt,
          label,
          ...hubTimeArgs(time),
          ...(until ? { until: until.toISOString() } : {}),
          createdBy,
        });
        await readAfterWrite();
        return answer.watch!;
      }
      const row = {
        watch_id: randomBytes(5).toString("hex"),
        agent_id: agentId,
        prompt,
        label,
        ...timeColumns(time),
        ends_at: until?.toISOString() ?? "",
        last_fired_at: "",
        created_by: createdBy,
      };
      await n8n(config).insertRow(config.timeTableId, row);
      logger.info({ watchId: row.watch_id, agentId, nextAt: row.next_at }, "agent watch set");
      await readAfterWrite();
      return (
        watches.find((watch) => watch.id === `time:${row.watch_id}`) ??
        readTimeRow({ ...row, id: 0, createdAt: new Date(now()).toISOString() }, null, null)
      );
    },

    async change(input) {
      const config = requireConfig();
      if (!options.isThisHost(config.hubHost)) {
        const { watchId, prompt, label, time, until } = input;
        const answer = await askHub(config, {
          action: "change",
          watchId,
          ...(prompt !== undefined ? { prompt } : {}),
          ...(label !== undefined ? { label } : {}),
          ...(time ? hubTimeArgs(time) : {}),
          ...(until !== undefined ? { until: until?.toISOString() ?? "" } : {}),
        });
        await readAfterWrite();
        return answer.watch!;
      }
      const api = n8n(config);
      const { rowId, row } = await timeRow(api, config, input.watchId);
      const data = {
        ...(input.prompt !== undefined ? { prompt: input.prompt } : {}),
        ...(input.label !== undefined ? { label: input.label } : {}),
        ...(input.time ? timeColumns(input.time) : {}),
        ...(input.until !== undefined ? { ends_at: input.until?.toISOString() ?? "" } : {}),
      };
      await api.updateRows(config.timeTableId, { watch_id: rowId }, data);
      logger.info({ watchId: rowId, agentId: row.agent_id }, "agent watch changed");
      await readAfterWrite();
      return (
        watches.find((watch) => watch.id === input.watchId) ??
        readTimeRow({ ...row, ...data } as N8nRow, null, null)
      );
    },

    async cancel(watchId) {
      const config = requireConfig();
      if (!options.isThisHost(config.hubHost)) {
        const answer = await askHub(config, { action: "cancel", watchId });
        await readAfterWrite();
        return answer.watch ?? null;
      }
      await readAfterWrite();
      if (failing) throw new Error("n8n cannot be reached right now; the watch is still set");
      // Only what is listed as a watch can be cancelled: never a hub or an unrelated workflow.
      const watch = watches.find((entry) => entry.id === watchId);
      if (!watch) return null;
      const api = n8n(config);
      const id = watchId.slice(watchId.indexOf(":") + 1);
      if (watchId.startsWith("time:")) await api.deleteRows(config.timeTableId, { watch_id: id });
      else if (watchId.startsWith("mail:"))
        await api.deleteRows(config.mailTableId, { sub_id: id });
      else await api.archiveWorkflow(id);
      logger.info({ watchId, agentId: watch.agentId }, "agent watch cancelled");
      await readAfterWrite();
      return watch;
    },
  };
}

/** A resolved time as the hub host's fleet_watch takes it: nothing left to interpret. */
function hubTimeArgs(time: WatchTime): Record<string, unknown> {
  return {
    ...(time.cron ? { repeat: time.cron } : { at: time.nextAt.toISOString() }),
    timeZone: time.timeZone,
  };
}
