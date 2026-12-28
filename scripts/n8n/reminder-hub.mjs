// The n8n workflow behind fleet_watch's time watches: every minute it wakes the
// agents whose row in the data table `agent_time_watches` is due. See
// docs/agent-watches.md.
//
//   N8N_API_KEY=... node scripts/n8n/reminder-hub.mjs deploy [--url http://127.0.0.1:5678]
//
// creates the workflow, or updates the one named HUB_NAME. The two code nodes
// are plain functions, so scripts/verify runs the same code against a mock n8n.
import { pathToFileURL } from "node:url";
import { nextCronRun } from "../../packages/server/src/server/agent-watches/cron.ts";

export const HUB_NAME = "Agent reminder hub";
const PROJECT_ID = "RM3JbknqNIOqh0pk";
const AGENTS_FOLDER_ID = "Lg4jgDnS4VsCfe3W";
const TIME_TABLE_ID = "ZEXC4XYRiH8CkCdd";
const BIFROST = {
  httpHeaderAuth: { id: "Z25CbNvdqMZWlXcS", name: "Bifrost MCP (toolhive VK, bifrost only)" },
};
const GROK_BOT = {
  httpHeaderAuth: { id: "A8zm6WjEh0YEuy2K", name: "Grok Bot webhook (Cursor automation)" },
};

/** Code node "Due now": one item per row to wake, with the prompt to send. */
export function dueNow(rows, now) {
  const newline = String.fromCharCode(10);
  return rows.flatMap((row) => {
    const due = Date.parse(row.next_at);
    if (!row.watch_id || !row.agent_id || !(due <= now)) return [];
    // Retry every minute for ten minutes, then every ten minutes, until it works.
    const waited = now - Date.parse(row.last_attempt_at || 0);
    if (Number(row.attempts) >= 10 && waited < 9.5 * 60000) return [];
    const at = new Date(due).toLocaleString("en-GB", {
      timeZone: row.time_zone,
      dateStyle: "medium",
      timeStyle: "short",
    });
    // The same text on every retry: Paseo delivers one messageId with one text once.
    const prompt = [
      `[Reminder "${row.label}", watch time:${row.watch_id}, due ${at} ${row.time_zone}]`,
      row.prompt,
      ...(row.cron
        ? [
            "",
            `This one repeats. When it is no longer needed: fleet_watch {"action": "cancel", "watchId": "time:${row.watch_id}"}`,
          ]
        : []),
    ].join(newline);
    return [
      {
        row,
        send_args: {
          agentId: row.agent_id,
          prompt,
          mode: "steer",
          turnOrigin: "reminder",
          messageId: `watch-${row.watch_id}-${due}`,
        },
      },
    ];
  });
}

/** Code node "What next": what happens to each row after its wake-up was sent or failed. */
export function whatNext(sends, now, nextRun) {
  return sends.map(({ row, answer }) => {
    const text = (answer.content || [])
      .map((part) => (typeof part.text === "string" ? part.text : JSON.stringify(part.text)))
      .join(" ");
    const base = { watch_id: row.watch_id, was_due: row.next_at };
    let error = /"success"\s*:\s*true/.test(text)
      ? ""
      : String((answer.error && (answer.error.message || answer.error)) || text || "no answer");
    if (!error) {
      try {
        const next = row.cron ? nextRun(row.cron, row.time_zone, now) : null;
        if (next === null || (row.ends_at && next > Date.parse(row.ends_at))) {
          return { ...base, action: "delete" };
        }
        return {
          ...base,
          action: "update",
          next_at: new Date(next).toISOString(),
          last_fired_at: new Date(now).toISOString(),
          last_attempt_at: "",
          attempts: 0,
          last_error: "",
        };
      } catch (caught) {
        error = String(caught.message || caught);
      }
    }
    const attempts = (Number(row.attempts) || 0) + 1;
    return {
      ...base,
      action: "update",
      next_at: row.next_at,
      last_fired_at: row.last_fired_at || "",
      last_attempt_at: new Date(now).toISOString(),
      attempts,
      last_error: error.replace(/\s+/g, " ").slice(0, 300),
      // A deploy restarts the hosts for a minute or two; tell the user once it is longer.
      alert:
        attempts === 5
          ? `The reminder "${row.label}" could not wake its agent (${row.agent_id}) for five minutes: ${error.slice(0, 200)}. It keeps trying. What was due: ${String(row.prompt).slice(0, 500)}`
          : "",
    };
  });
}

const DUE_NOW_CODE = `${dueNow}
return dueNow($input.all().map((item) => item.json), Date.now()).map((json) => ({ json }));`;

const WHAT_NEXT_CODE = `${nextCronRun}
${whatNext}
const rows = $('Due now').all().map((item) => item.json.row);
const sends = $input.all().map((item, index) => ({ row: rows[index], answer: item.json || {} }));
return whatNext(sends, Date.now(), nextCronRun).map((json) => ({ json }));`;

const table = { __rl: true, mode: "id", value: TIME_TABLE_ID };
// next_at too: a row changed while its wake-up was under way keeps the change.
const sameRow = {
  conditions: [
    { keyName: "watch_id", condition: "eq", keyValue: "={{ $json.watch_id }}" },
    { keyName: "next_at", condition: "eq", keyValue: "={{ $json.was_due }}" },
  ],
};
const updated = ["next_at", "last_fired_at", "last_attempt_at", "attempts", "last_error"];

function condition(expression, operator, rightValue) {
  return {
    conditions: {
      combinator: "and",
      conditions: [{ id: "c1", leftValue: expression, rightValue, operator }],
      options: { caseSensitive: true, leftValue: "", typeValidation: "loose", version: 2 },
    },
    options: {},
  };
}

export function buildReminderHub() {
  const node = (name, type, typeVersion, position, parameters, extra = {}) => ({
    id: name.toLowerCase().replaceAll(" ", "-"),
    name,
    type,
    typeVersion,
    position,
    parameters,
    ...extra,
  });
  const to = (...names) => names.map((name) => ({ node: name, type: "main", index: 0 }));
  return {
    name: HUB_NAME,
    nodes: [
      node("Every minute", "n8n-nodes-base.scheduleTrigger", 1.4, [0, 0], {
        rule: { interval: [{ field: "minutes", minutesInterval: 1 }] },
      }),
      node("Time watches", "n8n-nodes-base.dataTable", 1.1, [220, 0], {
        resource: "row",
        operation: "get",
        dataTableId: table,
        returnAll: true,
      }),
      node("Due now", "n8n-nodes-base.code", 2, [440, 0], { jsCode: DUE_NOW_CODE }),
      node(
        "Wake agent",
        "@n8n/n8n-nodes-langchain.mcpClient",
        1.1,
        [660, 0],
        {
          authentication: "headerAuth",
          endpointUrl: "https://bifrost.thevm.space/mcp",
          tool: { __rl: true, mode: "id", value: "paseo-fleet_send_prompt" },
          inputMode: "json",
          jsonInput: "={{ JSON.stringify($json.send_args) }}",
          options: { convertToBinary: false, timeout: 45000 },
        },
        { credentials: BIFROST, onError: "continueRegularOutput" },
      ),
      node("What next", "n8n-nodes-base.code", 2, [880, 0], { jsCode: WHAT_NEXT_CODE }),
      node(
        "Done",
        "n8n-nodes-base.if",
        2.2,
        [1100, 0],
        condition("={{ $json.action }}", { type: "string", operation: "equals" }, "delete"),
      ),
      node("Remove the row", "n8n-nodes-base.dataTable", 1.1, [1320, -100], {
        resource: "row",
        operation: "deleteRows",
        dataTableId: table,
        matchType: "allConditions",
        filters: sameRow,
        options: {},
      }),
      node("Keep the row", "n8n-nodes-base.dataTable", 1.1, [1320, 100], {
        resource: "row",
        operation: "update",
        dataTableId: table,
        matchType: "allConditions",
        filters: sameRow,
        columns: {
          mappingMode: "defineBelow",
          matchingColumns: [],
          value: Object.fromEntries(updated.map((name) => [name, `={{ $json.${name} }}`])),
          schema: updated.map((name) => ({
            id: name,
            displayName: name,
            required: false,
            defaultMatch: false,
            display: true,
            type: name === "attempts" ? "number" : "string",
            canBeUsedToMatch: true,
          })),
        },
        options: {},
      }),
      node(
        "Failed for five minutes",
        "n8n-nodes-base.filter",
        2.2,
        [1100, 260],
        condition(
          "={{ $json.alert }}",
          { type: "string", operation: "notEmpty", singleValue: true },
          "",
        ),
      ),
      node(
        "Tell Grok Bot",
        "n8n-nodes-base.httpRequest",
        4.2,
        [1320, 260],
        {
          method: "POST",
          url: "https://api2.cursor.sh/automations/webhook/0503f815-7d0b-5ef6-8393-ef8935548b6d",
          authentication: "genericCredentialType",
          genericAuthType: "httpHeaderAuth",
          sendBody: true,
          specifyBody: "json",
          jsonBody:
            "={{ JSON.stringify({ type: 'n8n.agent_watch.event', source: 'n8n', workflow: { id: $workflow.id, name: $workflow.name }, text: $json.alert, events: [{ key: $json.watch_id + ':' + $json.was_due, summary: $json.alert }] }) }}",
          options: { timeout: 20000 },
        },
        { credentials: GROK_BOT, onError: "continueRegularOutput" },
      ),
      node("Note", "n8n-nodes-base.stickyNote", 1, [0, -260], {
        width: 640,
        height: 200,
        content: [
          "## Agent reminder hub",
          "Wakes agents at a time. One row of `agent_time_watches` per reminder; agents set them with the Paseo tool `fleet_watch`.",
          "A one-off row is deleted after it fired. A failed wake-up is retried until it works; Paseo shows it as broken.",
          "Source: `scripts/n8n/reminder-hub.mjs` in the Paseo fork. Edit it there and deploy, not here.",
        ].join("\n"),
      }),
    ],
    connections: {
      "Every minute": { main: [to("Time watches")] },
      "Time watches": { main: [to("Due now")] },
      "Due now": { main: [to("Wake agent")] },
      "Wake agent": { main: [to("What next")] },
      "What next": { main: [to("Done", "Failed for five minutes")] },
      Done: { main: [to("Remove the row"), to("Keep the row")] },
      "Failed for five minutes": { main: [to("Tell Grok Bot")] },
    },
    settings: { executionOrder: "v1", timezone: "Asia/Kolkata", availableInMCP: true },
  };
}

async function deploy(baseUrl) {
  const call = async (method, path, body) => {
    const response = await fetch(`${baseUrl}/api/v1${path}`, {
      method,
      headers: { "X-N8N-API-KEY": process.env.N8N_API_KEY, "content-type": "application/json" },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
    const text = await response.text();
    if (!response.ok) throw new Error(`${method} ${path}: ${response.status} ${text}`);
    return JSON.parse(text);
  };
  const workflow = buildReminderHub();
  const { data } = await call("GET", "/workflows?limit=250");
  const existing = data.find((entry) => entry.name === HUB_NAME && !entry.isArchived);
  const { id } = existing
    ? await call("PUT", `/workflows/${existing.id}`, workflow)
    : await call("POST", "/workflows", {
        ...workflow,
        projectId: PROJECT_ID,
        parentFolderId: AGENTS_FOLDER_ID,
      });
  await call("POST", `/workflows/${id}/activate`);
  console.log(`${existing ? "updated" : "created"} ${HUB_NAME}: ${id}`);
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  if (process.argv[2] !== "deploy" || !process.env.N8N_API_KEY) {
    console.error("usage: N8N_API_KEY=... node scripts/n8n/reminder-hub.mjs deploy [--url URL]");
    process.exit(1);
  }
  const at = process.argv.indexOf("--url");
  await deploy(at > 0 ? process.argv[at + 1] : "http://127.0.0.1:5678");
}
