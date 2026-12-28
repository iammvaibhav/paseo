// A stand-in for n8n: its public API, its data tables, and enough of its engine
// to run the real workflows of scripts/n8n/agent-watches.mjs. A test supplies
// the tools (`tool(name, args)`), and may move the clock.
import { createServer } from "node:http";
import {
  buildMail,
  buildMain,
  buildRun,
  buildTrial,
  NAMES,
  TABLES,
  TRIAL_PATH,
} from "../../n8n/agent-watches.mjs";

const API_KEY = "fake-n8n-key";
const IDS = { main: "WatchMain", run: "WatchRun", mail: "WatchMail", trial: "WatchTrial" };

const compare = {
  eq: (left, right) => (left ?? null) === (right ?? null),
  lt: (left, right) => left !== null && left !== undefined && left < right,
};
const clone = (value) => (value === undefined ? undefined : structuredClone(value));

const published = (id, workflow) => ({
  ...workflow,
  id,
  active: true,
  createdAt: new Date().toISOString(),
});

export function createFakeN8n({ tool, waitMs = 1 }) {
  const fake = {
    /** Milliseconds added to the real clock. */
    skew: 0,
    tool,
    workflows: [
      published(IDS.main, buildMain(IDS.run)),
      published(IDS.run, buildRun()),
      published(IDS.mail, buildMail(IDS.main)),
      published(IDS.trial, buildTrial()),
    ],
    tables: { [TABLES.watches]: [], [TABLES.waiting]: [], BusTable: [] },
    /** Finished runs, newest last. */
    runs: [],
    nextRowId: 1,
  };
  const memory = new Map();
  const seen = new Map();
  const running = new Set();
  let nextRun = 1;

  class Clock extends Date {
    constructor(...args) {
      super(...(args.length > 0 ? args : [Clock.now()]));
    }
    static now() {
      return Date.now() + fake.skew;
    }
  }

  const insert = (tableId, row) => {
    const saved = { ...row, id: fake.nextRowId++, createdAt: new Clock().toISOString() };
    fake.tables[tableId].push(saved);
    return saved;
  };

  const byName = (name) => fake.workflows.find((workflow) => workflow.id === name);

  async function execute(workflowId, triggerName, given) {
    const workflow = byName(workflowId);
    const execution = { id: String(nextRun++), workflowId, startedAt: new Clock().toISOString() };
    const done = {};
    let last = [];

    const reach = (node, json) => ({
      $json: json,
      $execution: { id: execution.id },
      $runIndex: done[node.name]?.length ?? 0,
      $getWorkflowStaticData: () => {
        if (!memory.has(workflowId)) memory.set(workflowId, {});
        return memory.get(workflowId);
      },
      $: (name) => {
        const items = (done[name]?.at(-1) ?? []).map((item) => ({ json: clone(item) }));
        return {
          isExecuted: done[name] !== undefined,
          all: () => {
            if (!done[name]) throw new Error(`Node '${name}' hasn't been executed`);
            return items;
          },
          first: () => items[0],
        };
      },
      Date: Clock,
    });
    const evaluate = (value, scope) => {
      if (typeof value !== "string" || !value.startsWith("=")) return value;
      const expression = /^=\{\{([\s\S]*)\}\}$/.exec(value)?.[1];
      if (expression === undefined) throw new Error(`Not a plain expression: ${value}`);
      return new Function(...Object.keys(scope), `return (${expression});`)(
        ...Object.values(scope),
      );
    };
    const passes = ({ conditions }, scope) => {
      const [{ leftValue, rightValue, operator }] = conditions;
      const left = evaluate(leftValue, scope);
      if (operator.operation === "notEmpty")
        return left !== "" && left !== null && left !== undefined;
      return left === evaluate(rightValue, scope);
    };

    const kinds = {
      code(node, input) {
        const { $json: _json, ...scope } = reach(node);
        const items = input.map((json) => ({ json: clone(json) }));
        const $input = { all: () => items, first: () => items[0] };
        const run = new Function("$input", ...Object.keys(scope), node.parameters.jsCode);
        // As n8n's task runner does it: only what survives JSON comes out.
        return [
          JSON.parse(JSON.stringify(run($input, ...Object.values(scope)))).map(({ json }) => json),
        ];
      },
      dataTable(node, input) {
        const { operation, dataTableId, filters, columns } = node.parameters;
        const table = () => fake.tables[dataTableId.value];
        const values = (scope) =>
          Object.fromEntries(
            Object.entries(columns.value).map(([name, value]) => [name, evaluate(value, scope)]),
          );
        return [
          input.flatMap((json) => {
            const scope = reach(node, json);
            const where = (filters?.conditions ?? []).map(({ keyName, condition, keyValue }) => ({
              keyName,
              test: compare[condition],
              value: evaluate(keyValue, scope),
            }));
            const matches = (row) =>
              where.every(({ keyName, test, value }) => test(row[keyName], value));
            if (operation === "insert") return [clone(insert(dataTableId.value, values(scope)))];
            const found = table().filter(matches);
            if (operation === "update") for (const row of found) Object.assign(row, values(scope));
            if (operation === "deleteRows") {
              fake.tables[dataTableId.value] = table().filter((row) => !found.includes(row));
            }
            return clone(found);
          }),
        ];
      },
      if: (node, input) => {
        const [yes, no] = [[], []];
        for (const json of input) {
          (passes(node.parameters.conditions, reach(node, json)) ? yes : no).push(json);
        }
        return [yes, no];
      },
      switch: (node, input) => {
        const rules = node.parameters.rules.values;
        const outputs = rules.map(() => []);
        for (const json of input) {
          const at = rules.findIndex(({ conditions }) => passes(conditions, reach(node, json)));
          outputs[at]?.push(json);
        }
        return outputs;
      },
      removeDuplicates(node, input) {
        const key = `${workflowId} ${node.name}`;
        const known = seen.get(key) ?? new Set();
        seen.set(key, known);
        return [
          input.filter((json) => {
            const value = evaluate(node.parameters.dedupeValue, reach(node, json));
            if (known.has(value)) return false;
            known.add(value);
            return true;
          }),
        ];
      },
      async wait(_node, input) {
        await new Promise((resolve) => setTimeout(resolve, waitMs));
        return [input];
      },
      async mcpClient(node, input) {
        const answers = [];
        for (const json of input) {
          const scope = reach(node, json);
          try {
            const name = evaluate(node.parameters.tool.value, scope);
            const args = JSON.parse(evaluate(node.parameters.jsonInput, scope));
            answers.push(await fake.tool(name, args));
          } catch (error) {
            answers.push({ error: { message: error.message } });
          }
        }
        return [answers];
      },
      executeWorkflow(node, input) {
        const { workflowId: target, workflowInputs, mode } = node.parameters;
        const items = input.map((json) => {
          const scope = reach(node, json);
          return Object.fromEntries(
            Object.entries(workflowInputs.value).map(([name, value]) => [
              name,
              evaluate(value, scope),
            ]),
          );
        });
        const trigger = byName(target.value).nodes.find(({ type }) =>
          type.endsWith(".executeWorkflowTrigger"),
        ).name;
        for (const batch of mode === "each" ? items.map((item) => [item]) : [items]) {
          start(target.value, trigger, batch);
        }
        return [input];
      },
    };

    const step = async (name, input) => {
      const node = workflow.nodes.find((entry) => entry.name === name);
      const kind = node.type.split(".").at(-1);
      const items = node.executeOnce ? input.slice(0, 1) : input;
      const outputs = kinds[kind] ? await kinds[kind](node, items) : [input];
      if (outputs[0].length === 0 && node.alwaysOutputData) outputs[0] = [{}];
      done[name] = [...(done[name] ?? []), outputs[0]];
      last = outputs.find((output) => output.length > 0) ?? [];
      for (const [index, output] of outputs.entries()) {
        if (output.length === 0) continue;
        for (const link of workflow.connections[name]?.main[index] ?? []) {
          await step(link.node, clone(output));
        }
      }
    };
    try {
      await step(triggerName, given);
      execution.status = "success";
    } catch (error) {
      execution.status = "error";
      execution.error = error.message;
    }
    fake.runs.push(execution);
    return { ...execution, last };
  }

  function start(workflowId, triggerName, input) {
    const run = execute(workflowId, triggerName, input).finally(() => running.delete(run));
    running.add(run);
    return run;
  }

  return Object.assign(fake, {
    ids: IDS,
    insert,
    now: () => Clock.now(),
    /** Lets every execution end, with those it started. */
    async settle() {
      while (running.size > 0) await Promise.all(running);
    },
    /** What n8n does every minute. */
    async tick() {
      for (const id of [IDS.main, IDS.mail]) {
        if (byName(id).active) await start(id, "Every minute", [{}]);
      }
      await fake.settle();
    },
    /** An event as the bus hands it over. */
    async event(source, event) {
      await start(IDS.main, "An event", [{ source, event }]);
      await fake.settle();
    },
    async trial(body) {
      const { last, error } = await start(IDS.trial, "Try a check", [{ body }]);
      return error ? { message: "Error in workflow" } : last[0];
    },
  });
}

/** The same behind HTTP, as Paseo reaches n8n. */
export async function serveFakeN8n(options) {
  const fake = createFakeN8n(options);
  const matches = (row, { filters }) =>
    filters.every(({ columnName, value }) => (row[columnName] ?? null) === value);

  const answer = async (method, url, body) => {
    if (url.pathname === `/webhook/${TRIAL_PATH}`) return fake.trial(body);
    const path = url.pathname.replace("/api/v1", "");
    if (method === "GET" && path === "/workflows") {
      return { data: fake.workflows };
    }
    if (method === "GET" && path === "/executions") {
      const id = url.searchParams.get("workflowId");
      const runs = fake.runs.filter(({ workflowId }) => workflowId === id);
      return { data: runs.toReversed().slice(0, Number(url.searchParams.get("limit"))) };
    }
    const archive = /^\/workflows\/([^/]+)\/archive$/.exec(path);
    if (method === "POST" && archive) {
      fake.workflows = fake.workflows.filter(({ id }) => id !== archive[1]);
      return {};
    }
    const [, tableId, action] = /^\/data-tables\/([^/]+)\/rows(?:\/(\w+))?$/.exec(path) ?? [];
    const rows = fake.tables[tableId];
    if (!rows) return null;
    if (method === "GET") return { data: rows };
    if (method === "POST") {
      for (const row of body.data) fake.insert(tableId, row);
      return { success: true };
    }
    if (method === "PATCH" && action === "update") {
      for (const row of rows) if (matches(row, body.filter)) Object.assign(row, body.data);
      return true;
    }
    if (method === "DELETE" && action === "delete") {
      const filter = JSON.parse(url.searchParams.get("filter"));
      fake.tables[tableId] = rows.filter((row) => !matches(row, filter));
      return true;
    }
    return null;
  };

  const server = createServer(async (req, res) => {
    let raw = "";
    for await (const chunk of req) raw += chunk;
    const allowed = req.headers["x-n8n-api-key"] === API_KEY;
    const result = allowed
      ? await answer(req.method, new URL(req.url, "http://fake"), raw ? JSON.parse(raw) : null)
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
  return Object.assign(fake, {
    url: `http://127.0.0.1:${port}`,
    apiKey: API_KEY,
    /** What Paseo's config needs to find the workflows and tables. */
    config: {
      tableId: TABLES.watches,
      workflowId: IDS.main,
      mailWorkflowId: IDS.mail,
      trialPath: TRIAL_PATH,
    },
    names: NAMES,
    /** Unreachable until `start` is called again. */
    stop: () => {
      const { promise, resolve } = Promise.withResolvers();
      server.close(resolve);
      server.closeAllConnections();
      return promise;
    },
    start: () => listen(port),
  });
}
