// Builders for the nodes of the n8n workflows in agent-watches.mjs, and the
// deploy step.
const PROJECT_ID = "RM3JbknqNIOqh0pk";
const AGENTS_FOLDER_ID = "Lg4jgDnS4VsCfe3W";
/** Single tools: every n8n workflow calls them through here. */
export const BIFROST = {
  url: "https://bifrost.thevm.space/mcp",
  credentials: {
    httpHeaderAuth: { id: "Z25CbNvdqMZWlXcS", name: "Bifrost MCP (toolhive VK, bifrost only)" },
  },
};
/** Scripts over several tools: a token of its own that only the agent watches use. */
export const TOOLHIVE = {
  url: "https://toolhive.thevm.space/mcp",
  credentials: {
    httpHeaderAuth: { id: "aMLPNr12FBhFD7Kz", name: "ToolHive scripts (agent watches only)" },
  },
};
export const HUB_SETTINGS = {
  executionOrder: "v1",
  timezone: "Asia/Kolkata",
  availableInMCP: true,
};

export function node(name, type, typeVersion, position, parameters, extra = {}) {
  return {
    id: name.toLowerCase().replaceAll(" ", "-"),
    name,
    type: type.startsWith("@") ? type : `n8n-nodes-base.${type}`,
    typeVersion,
    position,
    parameters,
    ...extra,
  };
}

/** One output's connections. */
export const to = (...names) => names.map((name) => ({ node: name, type: "main", index: 0 }));

export const everyMinute = (position) =>
  node("Every minute", "scheduleTrigger", 1.4, position, {
    rule: { interval: [{ field: "minutes", minutesInterval: 1 }] },
  });

/** Calls one tool with `args` (an expression); a failure comes out as an item with `error`. */
export const toolCall = (name, position, tool, args, gateway = BIFROST) =>
  node(
    name,
    "@n8n/n8n-nodes-langchain.mcpClient",
    1.1,
    position,
    {
      authentication: "headerAuth",
      endpointUrl: gateway.url,
      tool: { __rl: true, mode: "id", value: tool },
      inputMode: "json",
      jsonInput: `={{ JSON.stringify(${args}) }}`,
      options: { convertToBinary: false, timeout: 90000 },
    },
    { credentials: gateway.credentials, onError: "continueRegularOutput" },
  );

/** An operation on a data table; `where` maps columns to expressions they equal, null when it takes none. */
export const rowsWhere = (tableId, operation, where, extra = {}) => ({
  resource: "row",
  operation,
  dataTableId: { __rl: true, mode: "id", value: tableId },
  ...(where && Object.keys(where).length > 0
    ? {
        matchType: "allConditions",
        filters: {
          conditions: Object.entries(where).map(([keyName, value]) => ({
            keyName,
            condition: "eq",
            keyValue: `={{ ${value} }}`,
          })),
        },
      }
    : {}),
  options: {},
  ...extra,
});

const schemaOf = (types) =>
  Object.entries(types).map(([id, type]) => ({
    id,
    displayName: id,
    required: false,
    defaultMatch: false,
    display: true,
    type,
    canBeUsedToMatch: true,
  }));

/** The columns to write, each from the item's field of that name unless `values` says otherwise. */
export const columnsFromItem = (types, values = {}) => ({
  mappingMode: "defineBelow",
  matchingColumns: [],
  value: Object.fromEntries(
    Object.keys(types).map((name) => [name, values[name] ?? `={{ $json.${name} }}`]),
  ),
  schema: schemaOf(types),
});

const condition = (leftValue, operator, rightValue = "") => ({
  combinator: "and",
  conditions: [{ id: "c1", leftValue, rightValue, operator }],
  options: { caseSensitive: true, leftValue: "", typeValidation: "loose", version: 2 },
});

/** First output when the expression gives a text, second when it is empty. */
export const ifNotEmpty = (name, position, expression) =>
  node(name, "if", 2.2, position, {
    conditions: condition(expression, { type: "string", operation: "notEmpty", singleValue: true }),
    options: {},
  });

/** One output per value of the item's `field`. */
export const switchOn = (name, position, field, values) =>
  node(name, "switch", 3.2, position, {
    mode: "rules",
    rules: {
      values: values.map((outputKey) => ({
        conditions: condition(
          `={{ $json.${field} }}`,
          { type: "string", operation: "equals" },
          outputKey,
        ),
        renameOutput: true,
        outputKey,
      })),
    },
    options: {},
  });

/** Starts another workflow and does not wait: "each" item in an execution of its own, or all in "once". */
export const callWorkflow = (name, position, workflowId, types, mode) =>
  node(
    name,
    "executeWorkflow",
    1.2,
    position,
    {
      source: "database",
      workflowId: { __rl: true, mode: "id", value: workflowId },
      workflowInputs: columnsFromItem(types),
      mode,
      options: { waitForSubWorkflow: false },
    },
    { onError: "continueRegularOutput" },
  );

export const note = (position, lines) =>
  node("Note", "stickyNote", 1, position, { width: 640, height: 260, content: lines.join("\n") });

export function n8nApi() {
  const key = process.env.N8N_API_KEY;
  if (!key) throw new Error("N8N_API_KEY is not set");
  const at = process.argv.indexOf("--url");
  const baseUrl = at > 0 ? process.argv[at + 1] : "http://127.0.0.1:5678";
  return async (method, path, body) => {
    const response = await fetch(`${baseUrl}/api/v1${path}`, {
      method,
      headers: { "X-N8N-API-KEY": key, "content-type": "application/json" },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
    const text = await response.text();
    if (!response.ok) throw new Error(`${method} ${path}: ${response.status} ${text}`);
    return JSON.parse(text);
  };
}

/** Creates the workflow in the Agents folder, or updates the one of that name; returns its id. */
export async function deployWorkflow(call, workflow) {
  const { data } = await call("GET", "/workflows?limit=250");
  const existing = data.find((entry) => entry.name === workflow.name && !entry.isArchived);
  const { id } = existing
    ? await call("PUT", `/workflows/${existing.id}`, workflow)
    : await call("POST", "/workflows", {
        ...workflow,
        projectId: PROJECT_ID,
        parentFolderId: AGENTS_FOLDER_ID,
      });
  await call("POST", `/workflows/${id}/activate`);
  console.log(`${existing ? "updated" : "created"} ${workflow.name}: ${id}`);
  return id;
}
