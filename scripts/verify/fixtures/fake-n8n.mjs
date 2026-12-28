// A stand-in for n8n's public API and its reminder hub. It holds workflows, data
// tables and runs in memory, and `tick` runs the real hub's code nodes.
import { createServer } from "node:http";
import { buildReminderHub } from "../../n8n/reminder-hub.mjs";

const API_KEY = "fake-n8n-key";

export async function startFakeN8n() {
  const state = {
    workflows: [],
    tables: { TimeTable0000001: [], MailTable0000001: [] },
    /** Workflow id → its newest run. */
    runs: {},
    nextRowId: 1,
  };
  const matches = (row, filter) =>
    filter.filters.every(({ columnName, value }) => row[columnName] === value);

  const answer = (method, url, body) => {
    const path = url.pathname.replace("/api/v1", "");
    if (method === "GET" && path === "/workflows") return { data: state.workflows };
    if (method === "GET" && path === "/executions") {
      const run = state.runs[url.searchParams.get("workflowId")];
      return { data: run ? [run] : [] };
    }
    const archive = /^\/workflows\/([^/]+)\/archive$/.exec(path);
    if (method === "POST" && archive) {
      state.workflows = state.workflows.filter(({ id }) => id !== archive[1]);
      return {};
    }
    const [, tableId, action] = /^\/data-tables\/([^/]+)\/rows(?:\/(\w+))?$/.exec(path) ?? [];
    const rows = state.tables[tableId];
    if (!rows) return null;
    if (method === "GET") return { data: rows };
    if (method === "POST") {
      for (const row of body.data) {
        rows.push({ ...row, id: state.nextRowId++, createdAt: new Date().toISOString() });
      }
      return { success: true };
    }
    if (method === "PATCH" && action === "update") {
      for (const row of rows) if (matches(row, body.filter)) Object.assign(row, body.data);
      return true;
    }
    if (method === "DELETE" && action === "delete") {
      const filter = JSON.parse(url.searchParams.get("filter"));
      state.tables[tableId] = rows.filter((row) => !matches(row, filter));
      return true;
    }
    return null;
  };

  const server = createServer(async (req, res) => {
    let raw = "";
    for await (const chunk of req) raw += chunk;
    const allowed = req.headers["x-n8n-api-key"] === API_KEY;
    const result = allowed
      ? answer(req.method, new URL(req.url, "http://fake"), raw ? JSON.parse(raw) : null)
      : null;
    res.statusCode = 200;
    if (result === null) res.statusCode = 404;
    if (!allowed) res.statusCode = 401;
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify(result));
  });
  const listen = (port) => {
    const { promise, resolve } = Promise.withResolvers();
    server.listen(port, "127.0.0.1", resolve);
    return promise;
  };
  await listen(0);
  const { port } = server.address();

  const runCode = (name, input, nodes = {}) => {
    const { jsCode } = buildReminderHub().nodes.find((node) => node.name === name).parameters;
    const items = (list) => ({ all: () => list.map((json) => ({ json })) });
    return new Function("$input", "$", jsCode)(items(input), (node) => items(nodes[node])).map(
      ({ json }) => json,
    );
  };

  return {
    url: `http://127.0.0.1:${port}`,
    apiKey: API_KEY,
    state,
    /**
     * One run of the hub. `wake(args)` calls fleet_send_prompt and returns its MCP result;
     * `crash` stops the run after the wake-ups, before n8n saves what happened.
     */
    async tick(wake, { crash = false } = {}) {
      const due = runCode("Due now", state.tables.TimeTable0000001);
      const answers = [];
      for (const { send_args } of due) {
        answers.push(await wake(send_args).catch((error) => ({ error: error.message })));
      }
      if (crash) return { due, answers, next: [] };
      const next = runCode("What next", answers, { "Due now": due });
      for (const { action, watch_id, was_due, alert: _alert, ...data } of next) {
        const isRow = (row) => row.watch_id === watch_id && row.next_at === was_due;
        if (action === "delete") {
          state.tables.TimeTable0000001 = state.tables.TimeTable0000001.filter(
            (row) => !isRow(row),
          );
        } else {
          Object.assign(state.tables.TimeTable0000001.find(isRow) ?? {}, data);
        }
      }
      return { due, answers, next };
    },
    /** Unreachable until `start` is called again. */
    stop: () => {
      const { promise, resolve } = Promise.withResolvers();
      server.close(resolve);
      server.closeAllConnections();
      return promise;
    },
    start: () => listen(port),
  };
}
