import { z } from "zod";

/** The few n8n calls agent watches need: its public API and one webhook. */

const TIMEOUT_MS = 20_000;
/** A trial runs the script on up to five items. */
const TRIAL_TIMEOUT_MS = 180_000;
/** The webhook of the workflow "Agent watches: try a check" (scripts/n8n/agent-watches.mjs). */
const TRIAL_PATH = "/webhook/agent-watch-trial";
const PAGE_SIZE = 250;

export interface N8nNode {
  name: string;
  type: string;
  disabled?: boolean;
  parameters?: Record<string, unknown>;
}

export interface N8nWorkflow {
  id: string;
  name: string;
  active: boolean;
  isArchived?: boolean;
  createdAt: string;
  nodes: N8nNode[];
  settings?: { timezone?: string } | null;
}

export interface N8nRun {
  status: string;
  startedAt: string | null;
}

export type N8nValue = string | number | boolean | null;
export type N8nRow = Record<string, N8nValue> & { id: number; createdAt: string };

/** What a check said about what is there now: one run, or one per recent mail or message. */
export const WatchTrialSchema = z.object({
  ok: z.boolean(),
  error: z.string().optional(),
  runs: z.array(
    z.object({
      event: z.record(z.string(), z.unknown()).optional(),
      wake: z.boolean(),
      state: z.unknown().optional(),
      details: z.string(),
    }),
  ),
});
export type WatchTrial = z.infer<typeof WatchTrialSchema>;

export interface N8nApi {
  /** Run a check script as a watch would; wakes nobody and saves nothing. */
  tryCheck(trial: {
    source: string;
    account: string;
    check: string;
    timeZone: string;
  }): Promise<WatchTrial>;
  listWorkflows(): Promise<N8nWorkflow[]>;
  /** The workflow's newest finished run; null when it never ran (or n8n pruned it). */
  lastRun(workflowId: string): Promise<N8nRun | null>;
  archiveWorkflow(workflowId: string): Promise<void>;
  rows(tableId: string): Promise<N8nRow[]>;
  insertRow(tableId: string, row: Record<string, N8nValue>): Promise<void>;
  /** `where` matches columns by equality. */
  updateRows(
    tableId: string,
    where: Record<string, N8nValue>,
    data: Record<string, N8nValue>,
  ): Promise<void>;
  deleteRows(tableId: string, where: Record<string, N8nValue>): Promise<void>;
}

function rowFilter(where: Record<string, N8nValue>) {
  return {
    type: "and",
    filters: Object.entries(where).map(([columnName, value]) => ({
      columnName,
      condition: "eq",
      value,
    })),
  };
}

export function createN8nApi(options: {
  baseUrl: string;
  /** Read per call and never put in an error. */
  apiKey: () => Promise<string>;
}): N8nApi {
  const base = options.baseUrl.replace(/\/$/, "");

  const request = async (
    method: string,
    path: string,
    body?: unknown,
    timeoutMs = TIMEOUT_MS,
  ): Promise<unknown> => {
    const response = await fetch(`${base}${path}`, {
      method,
      headers: {
        "X-N8N-API-KEY": await options.apiKey(),
        ...(body === undefined ? {} : { "content-type": "application/json" }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      signal: AbortSignal.timeout(timeoutMs),
    }).catch((error: unknown) => {
      throw new Error("n8n cannot be reached", { cause: error });
    });
    if (!response.ok) {
      throw new Error(`n8n answered ${response.status} to ${method} ${path.split("?")[0]}`);
    }
    return response.json();
  };
  const call = async <T>(method: string, path: string, body?: unknown): Promise<T> =>
    (await request(method, `/api/v1${path}`, body)) as T;

  const listAll = async <T>(path: string): Promise<T[]> => {
    const all: T[] = [];
    let cursor: string | null = null;
    do {
      const query = new URLSearchParams({
        limit: String(PAGE_SIZE),
        ...(cursor ? { cursor } : {}),
      });
      const page: { data: T[]; nextCursor?: string | null } = await call("GET", `${path}?${query}`);
      all.push(...page.data);
      cursor = page.nextCursor ?? null;
    } while (cursor);
    return all;
  };

  return {
    tryCheck: async (trial) =>
      WatchTrialSchema.parse(await request("POST", TRIAL_PATH, trial, TRIAL_TIMEOUT_MS)),

    listWorkflows: () => listAll<N8nWorkflow>("/workflows"),

    async lastRun(workflowId) {
      // A few, because the newest may still be running.
      const query = new URLSearchParams({ workflowId, limit: "5" });
      const { data } = await call<{ data: N8nRun[] }>("GET", `/executions?${query}`);
      const run = data.find(({ status }) => !["new", "running", "waiting"].includes(status));
      return run ? { status: run.status, startedAt: run.startedAt } : null;
    },

    async archiveWorkflow(workflowId) {
      await call("POST", `/workflows/${encodeURIComponent(workflowId)}/archive`);
    },

    rows: (tableId) => listAll<N8nRow>(`/data-tables/${tableId}/rows`),

    async insertRow(tableId, row) {
      await call("POST", `/data-tables/${tableId}/rows`, { data: [row] });
    },

    async updateRows(tableId, where, data) {
      await call("PATCH", `/data-tables/${tableId}/rows/update`, {
        filter: rowFilter(where),
        data,
      });
    },

    async deleteRows(tableId, where) {
      const query = new URLSearchParams({ filter: JSON.stringify(rowFilter(where)) });
      await call("DELETE", `/data-tables/${tableId}/rows/delete?${query}`);
    },
  };
}
