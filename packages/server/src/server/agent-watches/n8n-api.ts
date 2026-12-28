/** The few n8n public API calls agent watches need. */

const TIMEOUT_MS = 20_000;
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

export interface N8nItem {
  json?: Record<string, unknown>;
}

export interface N8nRun {
  status: string;
  startedAt: string | null;
  /** Only with data: each node's last output, by node name. */
  output?: Record<string, N8nItem[]>;
}

export type N8nValue = string | number | boolean | null;
export type N8nRow = Record<string, N8nValue> & { id: number; createdAt: string };

export interface N8nApi {
  listWorkflows(): Promise<N8nWorkflow[]>;
  /** The workflow's newest finished run; null when it never ran (or n8n pruned it). */
  lastRun(workflowId: string, options?: { withOutput?: boolean }): Promise<N8nRun | null>;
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

interface RawExecution {
  status: string;
  startedAt: string | null;
  data?: {
    resultData?: {
      runData?: Record<string, Array<{ data?: { main?: Array<N8nItem[] | null> } }>>;
    };
  };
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
  const base = `${options.baseUrl.replace(/\/$/, "")}/api/v1`;

  const call = async <T>(method: string, path: string, body?: unknown): Promise<T> => {
    const response = await fetch(`${base}${path}`, {
      method,
      headers: {
        "X-N8N-API-KEY": await options.apiKey(),
        ...(body === undefined ? {} : { "content-type": "application/json" }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      signal: AbortSignal.timeout(TIMEOUT_MS),
    }).catch((error: unknown) => {
      throw new Error("n8n cannot be reached", { cause: error });
    });
    if (!response.ok) {
      throw new Error(`n8n answered ${response.status} to ${method} ${path.split("?")[0]}`);
    }
    return (await response.json()) as T;
  };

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
    listWorkflows: () => listAll<N8nWorkflow>("/workflows"),

    async lastRun(workflowId, { withOutput = false } = {}) {
      // Two, because the newest may still be running.
      const query = new URLSearchParams({
        workflowId,
        limit: "2",
        ...(withOutput ? { includeData: "true" } : {}),
      });
      const { data } = await call<{ data: RawExecution[] }>("GET", `/executions?${query}`);
      const run = data.find(({ status }) => !["new", "running", "waiting"].includes(status));
      if (!run) return null;
      const nodes = Object.entries(run.data?.resultData?.runData ?? {});
      return {
        status: run.status,
        startedAt: run.startedAt,
        ...(withOutput
          ? {
              output: Object.fromEntries(
                nodes.map(([name, runs]) => [name, runs.at(-1)?.data?.main?.[0] ?? []]),
              ),
            }
          : {}),
      };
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
