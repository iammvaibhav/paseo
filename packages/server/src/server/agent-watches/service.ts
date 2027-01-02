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
  type WatchSource,
} from "@getpaseo/protocol/agent-watches";
import { writeJsonFileAtomic } from "../atomic-file.js";
import {
  createN8nApi,
  WatchTrialSchema,
  type N8nApi,
  type N8nRow,
  type N8nValue,
  type WatchTrial,
} from "./n8n-api.js";
import {
  findWatchWorkflows,
  readN8nWatches,
  readRow,
  type WatchTableConfig,
} from "./n8n-watches.js";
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

export interface CreateWatchInput {
  agentId: string;
  prompt: string;
  label: string;
  source: WatchSource;
  /** Which mailbox, for "gmail"; else "". */
  account: string;
  /** For "cron" only. */
  time: WatchTime | null;
  timeZone: string;
  /** The script that decides whether to wake the agent; null always wakes it. */
  check: string | null;
  /** End with the first wake-up. */
  once: boolean;
  deadline: Date | null;
  deadlinePrompt: string;
  until: Date | null;
  createdBy: string;
}

/** Null takes the check, the deadline or the end away. */
export interface ChangeWatchInput extends Partial<
  Pick<
    CreateWatchInput,
    "prompt" | "label" | "check" | "once" | "deadline" | "deadlinePrompt" | "until"
  >
> {
  watchId: string;
  time?: WatchTime;
}

export interface SavedWatch {
  watch: AgentWatch;
  /** What a new check said about what is there now. */
  trial: WatchTrial | null;
}

export interface AgentWatchService {
  start(): Promise<void>;
  stop(): void;
  /** What wakes this agent, as last read; null when nothing does. */
  forAgent(agentId: string): AgentWatches | null;
  /** Every watch in n8n, read now; the last state (staleSince set) when it cannot be read. */
  list(): Promise<AgentWatches>;
  /** Both refuse a check that fails its trial. */
  create(input: CreateWatchInput): Promise<SavedWatch>;
  change(input: ChangeWatchInput): Promise<SavedWatch>;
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
  trial: WatchTrialSchema.nullable().optional(),
  staleSince: z.string().nullable().optional(),
  error: z.string().optional(),
});

function timeColumns(time: WatchTime) {
  const next = time.nextAt.toISOString();
  return { schedule: time.cron ?? next, time_zone: time.timeZone, next_run: next };
}

/** What only a change of a watch does: try it again now, whatever failed before. */
const FRESH_START = { failures: 0, failed_at: "", last_error: "", lock: "" };

const instantColumn = (value: Date | null | undefined) =>
  value === undefined ? undefined : (value?.toISOString() ?? "");

function changedColumns(input: ChangeWatchInput): Record<string, N8nValue> {
  const { prompt, label, time, check, once, deadline, deadlinePrompt, until } = input;
  const columns: Record<string, N8nValue | undefined> = {
    ...FRESH_START,
    prompt,
    label,
    once,
    deadline: instantColumn(deadline),
    deadline_prompt: deadlinePrompt,
    ends_at: instantColumn(until),
    ...(time ? timeColumns(time) : {}),
    // Another script may keep another state.
    ...(check !== undefined ? { check: check ?? "", state: "" } : {}),
  };
  return Object.fromEntries(
    Object.entries(columns).filter((entry): entry is [string, N8nValue] => entry[1] !== undefined),
  );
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

  const requireTable = (config: AgentWatchesConfig): WatchTableConfig => {
    const { tableId, workflowId, mailWorkflowId } = config;
    if (!tableId || !workflowId || !mailWorkflowId) {
      throw new Error("Central config agentWatches lacks tableId, workflowId or mailWorkflowId");
    }
    return { ...config, tableId, workflowId, mailWorkflowId };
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

  const readN8n = async (config: WatchTableConfig): Promise<AgentWatch[]> => {
    const api = n8n(config);
    const [workflows, rows, busRows] = await Promise.all([
      api.listWorkflows(),
      api.rows(config.tableId),
      config.busTableId ? api.rows(config.busTableId) : [],
    ]);
    const watched = [
      config.workflowId,
      config.mailWorkflowId,
      ...findWatchWorkflows(workflows, config).map(({ id }) => id),
    ];
    const runs = await Promise.all(watched.map(async (id) => [id, await api.lastRun(id)] as const));
    return readN8nWatches({ workflows, rows, busRows, runs: new Map(runs) }, config, now());
  };

  /** Try a check on what is there now; throws what is wrong with it. */
  const tryCheck = async (
    config: AgentWatchesConfig,
    watch: { source: string; account: string; check: string; timeZone: string },
  ): Promise<WatchTrial> => {
    const trial = await n8n(config).tryCheck(watch);
    if (!trial.ok) throw new Error(`The check was refused, nothing is saved: ${trial.error}`);
    return trial;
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
        next = await readN8n(requireTable(config));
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

  const askToSave = async (
    config: AgentWatchesConfig,
    args: Record<string, unknown>,
  ): Promise<SavedWatch> => {
    const answer = await askHub(config, args);
    if (!answer.watch) throw new Error("The hub host did not return the watch");
    await readAfterWrite();
    return { watch: answer.watch, trial: answer.trial ?? null };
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

  const findRow = async (config: WatchTableConfig, watchId: string): Promise<N8nRow> => {
    if (watchId.startsWith("flow:")) {
      throw new Error(`"${watchId}" is an n8n workflow of its own: change it in n8n`);
    }
    const rows = await n8n(config).rows(config.tableId);
    const row = rows.find((entry) => entry.watch_id === watchId);
    if (!row) throw new Error(`There is no watch "${watchId}"`);
    return row;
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
      if (!options.isThisHost(config.hubHost)) return askToSave(config, createArgs(input));
      const table = requireTable(config);
      const { agentId, source, account, time, timeZone, check } = input;
      const trial = check ? await tryCheck(config, { source, account, check, timeZone }) : null;
      const row = {
        watch_id: randomBytes(5).toString("hex"),
        source,
        ...(time ? timeColumns(time) : { schedule: "", time_zone: timeZone, next_run: "" }),
        account,
        check: check ?? "",
        state: "",
        agent_id: agentId,
        prompt: input.prompt,
        once: input.once,
        deadline: input.deadline?.toISOString() ?? "",
        deadline_prompt: input.deadlinePrompt,
        label: input.label,
        ends_at: input.until?.toISOString() ?? "",
        created_by: input.createdBy,
        last_run: "",
        ...FRESH_START,
      };
      await n8n(config).insertRow(table.tableId, row);
      logger.info({ watchId: row.watch_id, agentId, source }, "agent watch set");
      await readAfterWrite();
      const watch =
        watches.find(({ id }) => id === row.watch_id) ??
        readRow({ ...row, id: 0, createdAt: new Date(now()).toISOString() }, null, null);
      return { watch, trial };
    },

    async change(input) {
      const config = requireConfig();
      if (!options.isThisHost(config.hubHost)) return askToSave(config, changeArgs(input));
      const table = requireTable(config);
      const row = await findRow(table, input.watchId);
      const { time, check, deadline, deadlinePrompt } = input;
      if (time && row.source !== "cron") {
        throw new Error(`A ${row.source} watch has no schedule; it can have a deadline`);
      }
      if (deadline && !(deadlinePrompt ?? row.deadline_prompt)) {
        throw new Error("deadline needs deadlinePrompt: what to do when nothing came by then");
      }
      const trial = check
        ? await tryCheck(config, {
            source: String(row.source),
            account: String(row.account ?? ""),
            check,
            timeZone: time?.timeZone ?? String(row.time_zone),
          })
        : null;
      const data = changedColumns(input);
      await n8n(config).updateRows(table.tableId, { watch_id: input.watchId }, data);
      logger.info({ watchId: input.watchId, agentId: row.agent_id }, "agent watch changed");
      await readAfterWrite();
      const watch =
        watches.find(({ id }) => id === input.watchId) ??
        readRow({ ...row, ...data } as N8nRow, null, null);
      return { watch, trial };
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
      const workflowId = /^flow:(.+)$/.exec(watchId)?.[1];
      if (workflowId) await n8n(config).archiveWorkflow(workflowId);
      else await n8n(config).deleteRows(requireTable(config).tableId, { watch_id: watchId });
      logger.info({ watchId, agentId: watch.agentId }, "agent watch cancelled");
      await readAfterWrite();
      return watch;
    },
  };
}

/** A resolved time as the hub host's fleet_watch takes it: nothing left to interpret. */
function timeArgs(time: WatchTime | null | undefined): Record<string, unknown> {
  if (!time) return {};
  return {
    ...(time.cron ? { repeat: time.cron } : { at: time.nextAt.toISOString() }),
    timeZone: time.timeZone,
  };
}

function createArgs(input: CreateWatchInput): Record<string, unknown> {
  const { time, check, deadline, deadlinePrompt, account, until, ...rest } = input;
  return {
    action: "create",
    ...rest,
    ...timeArgs(time),
    ...(account ? { account } : {}),
    ...(check ? { check } : {}),
    ...(deadline ? { deadline: deadline.toISOString(), deadlinePrompt } : {}),
    ...(until ? { until: until.toISOString() } : {}),
  };
}

function changeArgs(input: ChangeWatchInput): Record<string, unknown> {
  const { time, check, deadline, until, ...rest } = input;
  return {
    action: "change",
    ...rest,
    ...timeArgs(time),
    // "" takes it away.
    ...(check !== undefined ? { check: check ?? "" } : {}),
    ...(deadline !== undefined ? { deadline: deadline?.toISOString() ?? "" } : {}),
    ...(until !== undefined ? { until: until?.toISOString() ?? "" } : {}),
  };
}
