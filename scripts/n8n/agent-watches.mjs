// The n8n workflows behind fleet_watch. A watch is a row of the data table
// `agent_watches`; see docs/agent-watches.md.
//
//   N8N_API_KEY=... node scripts/n8n/agent-watches.mjs deploy [--url http://127.0.0.1:5678]
//   N8N_API_KEY=... node scripts/n8n/agent-watches.mjs connect --backup DIR [--url ...]
//
// `connect` makes the Agent event bus hand WhatsApp and Slack messages to them,
// after saving a copy of the bus. The logic is in watch-code.mjs, and the tests
// run the workflows built here in a stand-in for n8n.
import { mkdir, writeFile } from "node:fs/promises";
import { pathToFileURL } from "node:url";
import { nextCronRun } from "../../packages/server/src/server/agent-watches/cron.ts";
import * as code from "./watch-code.mjs";
import {
  callWorkflow,
  columnsFromItem,
  deployWorkflow,
  everyMinute,
  HUB_SETTINGS,
  ifNotEmpty,
  n8nApi,
  node,
  note,
  rowsWhere,
  switchOn,
  to,
  toolCall,
  TOOLHIVE,
} from "./hub-kit.mjs";

export const NAMES = {
  main: "Agent watches",
  run: "Agent watches: one run",
  mail: "Agent watches: new mail",
  trial: "Agent watches: try a check",
};
export const TABLES = { watches: "xp9XakycTPQ5soOc", waiting: "JDzvhUV4RkXNT5fQ" };
export const TRIAL_PATH = "agent-watch-trial";
const BUS_WORKFLOW_ID = "5pg60fwiKhI7ROCm";
const SLACK_LOG_TABLE_ID = "ATHK69EYR26eoLgn";
const PROJECT_ID = "RM3JbknqNIOqh0pk";

const ITEMS = "const items = (name) => $(name).all().map((item) => item.json);";
const asItems = (expression) => `return ${expression}.map((json) => ({ json }));`;
/** A Code node: the functions it uses, then its own few lines. */
const codeNode = (name, position, functions, lines, extra = {}) =>
  node(
    name,
    "code",
    2,
    position,
    { jsCode: [ITEMS, ...functions.map(String), lines].join("\n") },
    extra,
  );
/** Reads and writes of the tables are tried again: a busy database must not lose an event. */
const table = (name, position, parameters, extra = {}) =>
  node(name, "dataTable", 1.1, position, parameters, {
    retryOnFail: true,
    maxTries: 3,
    waitBetweenTries: 1000,
    ...extra,
  });
const everyRow = (tableId) => rowsWhere(tableId, "get", {}, { returnAll: true });
/** Runs once whatever comes in, and goes on when it finds nothing. */
const ONCE = { executeOnce: true, alwaysOutputData: true };
const inputs = (values) => ({
  inputSource: "workflowInputs",
  workflowInputs: { values: Object.entries(values).map(([name, type]) => ({ name, type })) },
});

const RUN_INPUT = { watch_id: "string", kind: "string", event: "object" };
const EVENT_INPUT = { source: "string", event: "object" };

/** Every minute: what is due. For every event: whose it is. Each watch runs in an execution of its own. */
export function buildMain(runWorkflowId) {
  return {
    name: NAMES.main,
    nodes: [
      everyMinute([0, 0]),
      table("Watches", [220, 0], everyRow(TABLES.watches), { alwaysOutputData: true }),
      table("Waiting events", [440, 0], everyRow(TABLES.waiting), ONCE),
      codeNode(
        "Due",
        [660, 0],
        [code.dueRuns],
        asItems(
          "dueRuns(items('Watches').filter((row) => row.watch_id), items('Waiting events').filter((row) => row.watch_id), Date.now())",
        ),
      ),
      switchOn("What to do", [880, 0], "to", ["run", "drop", "forget"]),
      callWorkflow("Run the watch", [1100, -100], runWorkflowId, RUN_INPUT, "each"),
      table(
        "Remove what is over",
        [1100, 60],
        rowsWhere(TABLES.watches, "deleteRows", { watch_id: "$json.watch_id" }),
      ),
      table(
        "Forget events without a watch",
        [1100, 220],
        rowsWhere(TABLES.waiting, "deleteRows", { id: "$json.waiting_id" }),
      ),

      node("An event", "executeWorkflowTrigger", 1.1, [0, 420], inputs(EVENT_INPUT)),
      codeNode(
        "Read the event",
        [220, 420],
        [code.readWhatsApp, code.readSlack, code.toEvent],
        asItems(
          "$input.all().map(({ json }) => toEvent(json.source, json.event || {})).filter(Boolean)",
        ),
      ),
      // Two executions can get in each other's way here (n8n updates its list without a lock).
      // A double does less harm than a lost event: Paseo delivers one event to one watch once.
      node(
        "Each event once",
        "removeDuplicates",
        2,
        [440, 420],
        {
          operation: "removeItemsSeenInPreviousExecutions",
          logic: "removeItemsWithAlreadySeenKeyValues",
          dedupeValue: "={{ [$json.source, $json.account, $json.id].join(' ') }}",
          options: {},
        },
        {
          retryOnFail: true,
          maxTries: 3,
          waitBetweenTries: 1000,
          onError: "continueRegularOutput",
        },
      ),
      table(
        "Watches for it",
        [660, 420],
        rowsWhere(
          TABLES.watches,
          "get",
          { source: "$json.source", account: "$json.account" },
          { returnAll: true },
        ),
        { executeOnce: true },
      ),
      codeNode(
        "Whose is it",
        [880, 420],
        [],
        `const rows = $input.all().map((item) => item.json);
// An event from before a watch was set is not for it.
const since = (row) => Date.parse(row.createdAt) - 60000;
${asItems(
  `items('Each event once').flatMap((event) => rows
  .filter((row) => row.account === event.account && !(Date.parse(event.time) < since(row)))
  .map(({ watch_id }) => ({ watch_id, kind: 'event', event })))`,
)}`,
      ),
      callWorkflow("Run the watch for it", [1100, 420], runWorkflowId, RUN_INPUT, "each"),
      note(
        [0, -300],
        [
          "## Agent watches",
          "Wakes Paseo agents: at a time, or when mail, a WhatsApp message to Wren's number or a Slack mention or DM comes in. One row of `agent_watches` per watch; agents set them with the Paseo tool `fleet_watch`.",
          "Events come from the workflow **Agent watches: new mail** and from the Agent event bus.",
          "Source: `scripts/n8n/agent-watches.mjs` in the Paseo fork. Edit it there and deploy, not here.",
        ],
      ),
    ],
    connections: {
      "Every minute": { main: [to("Watches")] },
      Watches: { main: [to("Waiting events")] },
      "Waiting events": { main: [to("Due")] },
      Due: { main: [to("What to do")] },
      "What to do": {
        main: [to("Run the watch"), to("Remove what is over"), to("Forget events without a watch")],
      },
      "An event": { main: [to("Read the event")] },
      "Read the event": { main: [to("Each event once")] },
      "Each event once": { main: [to("Watches for it")] },
      "Watches for it": { main: [to("Whose is it")] },
      "Whose is it": { main: [to("Run the watch for it")] },
    },
    settings: HUB_SETTINGS,
  };
}

/** One run of one watch: lock, check, wake, save. Runs of the same watch wait for each other. */
export function buildRun() {
  const input = "$('Run a watch').first().json";
  const job = "$('Decide').first().json";
  const mine = { watch_id: "$json.watch_id", lock: "$json.lock" };
  return {
    name: NAMES.run,
    nodes: [
      node("Run a watch", "executeWorkflowTrigger", 1.1, [0, 0], inputs(RUN_INPUT)),
      table(
        "Take the lock",
        [220, 0],
        {
          ...rowsWhere(TABLES.watches, "update", { watch_id: `${input}.watch_id` }),
          filters: {
            conditions: [
              { keyName: "watch_id", condition: "eq", keyValue: `={{ ${input}.watch_id }}` },
              // An execution that died gives the watch free after five minutes.
              { keyName: "lock", condition: "lt", keyValue: "={{ new Date().toISOString() }}" },
            ],
          },
          columns: columnsFromItem(
            { lock: "string" },
            { lock: "={{ new Date(Date.now() + 300000).toISOString() + '#' + $execution.id }}" },
          ),
        },
        ONCE,
      ),
      table(
        "The watch",
        [440, 0],
        rowsWhere(TABLES.watches, "get", { watch_id: `${input}.watch_id` }, { returnAll: true }),
        ONCE,
      ),
      table(
        "Its waiting events",
        [660, 0],
        rowsWhere(TABLES.waiting, "get", { watch_id: `${input}.watch_id` }, { returnAll: true }),
        ONCE,
      ),
      codeNode(
        "Decide",
        [880, 0],
        [code.decide],
        `const row = items('The watch').find((entry) => entry.watch_id);
const waiting = items('Its waiting events').filter((entry) => entry.watch_id);
const step = decide(items('Run a watch')[0], row, waiting, { owner: $execution.id, tries: $runIndex, now: Date.now() });
return step ? [{ json: { ...step, waiting_left: waiting.length } }] : [];`,
      ),
      switchOn("Step", [1100, 0], "step", ["run", "wait", "queue", "release"]),
      node("Three seconds", "wait", 1.1, [1320, 160], { amount: 3, unit: "seconds" }),
      table(
        "Behind the others",
        [1320, 320],
        rowsWhere(TABLES.waiting, "insert", null, {
          columns: columnsFromItem(
            { watch_id: "string", event: "string" },
            { watch_id: "={{ $json.row.watch_id }}", event: "={{ JSON.stringify($json.event) }}" },
          ),
        }),
      ),
      table(
        "Give the lock back",
        [1540, 400],
        rowsWhere(
          TABLES.watches,
          "update",
          { watch_id: `${job}.row.watch_id`, lock: `${job}.lock` },
          { columns: columnsFromItem({ lock: "string" }, { lock: "" }) },
        ),
      ),
      ifNotEmpty(
        "With a check",
        [1320, -120],
        "={{ $json.kind === 'deadline' ? '' : $json.row.check }}",
      ),
      ifNotEmpty(
        "Mail to read",
        [1540, -220],
        "={{ $json.event && $json.event.source === 'gmail' ? $json.event.id : '' }}",
      ),
      toolCall(
        "Read the mail",
        [1760, -320],
        "={{ 'google_workspace_' + $json.event.account + '-get_gmail_messages_content_batch' }}",
        "{ message_ids: [$json.event.id] }",
      ),
      codeNode(
        "Script and data",
        [1980, -220],
        [code.answerText, code.readMails, code.checkInput],
        `const { row, event } = ${job};
const asked = $('Read the mail').isExecuted;
const mail = asked ? readMails(answerText($input.first().json))[0] : null;
const reason = 'Check of the watch ' + row.watch_id;
if (asked && !mail) {
  const answer = $input.first().json;
  const why = String((answer.error && (answer.error.message || answer.error)) || 'no answer');
  return [{ json: { script: 'fail(why)', data: { why: 'the mail could not be read: ' + why }, reason } }];
}
const data = checkInput(row, event && { ...event, ...mail }, Date.now());
return [{ json: { script: row.check, data, reason } }];`,
      ),
      toolCall("Run the check", [2200, -220], "execute_tool_script", "$json", TOOLHIVE),
      codeNode(
        "Outcome",
        [2420, 0],
        [code.answerText, code.readCheck, code.wakeUp],
        `const job = ${job};
try {
  const checked = $('Run the check').isExecuted;
  const { wake, state, details } = checked ? readCheck($input.first().json) : { wake: true, details: '' };
  return [{ json: { wake: wake ? 'yes' : '', state, error: '', send_args: wake ? wakeUp(job, details) : null } }];
} catch (caught) {
  return [{ json: { wake: '', error: String(caught.message || caught) } }];
}`,
      ),
      ifNotEmpty("Wake it", [2640, 0], "={{ $json.wake }}"),
      toolCall("Wake agent", [2860, -100], "paseo-fleet_send_prompt", "$json.send_args"),
      codeNode(
        "What next",
        [3080, 0],
        [
          nextCronRun,
          code.answerText,
          code.wakeError,
          code.afterFailure,
          code.nextAfter,
          code.afterRun,
        ],
        `const job = ${job};
const { state, error } = items('Outcome')[0];
const woke = $('Wake agent').isExecuted;
const failed = error || (woke ? wakeError($input.first().json) : '');
${asItems(
  "afterRun(job, { error: failed, woke, state }, { now: Date.now(), nextRun: nextCronRun, waitingLeft: job.waiting_left })",
)}`,
      ),
      // In this order: the watch is unlocked after its waiting events are right.
      switchOn("Save", [3300, 0], "save", ["queue", "forget", "keep", "remove", "tell"]),
      table(
        "Keep the event",
        [3520, -320],
        rowsWhere(TABLES.waiting, "insert", null, {
          columns: columnsFromItem({ watch_id: "string", event: "string" }),
        }),
      ),
      table(
        "Event done",
        [3520, -160],
        rowsWhere(TABLES.waiting, "deleteRows", { id: "$json.waiting_id" }),
      ),
      table(
        "Save the watch",
        [3520, 0],
        rowsWhere(TABLES.watches, "update", mine, {
          columns: columnsFromItem(
            {
              state: "string",
              next_run: "string",
              deadline: "string",
              last_run: "string",
              failures: "number",
              failed_at: "string",
              last_error: "string",
              lock: "string",
            },
            { lock: "" },
          ),
        }),
      ),
      table("Remove the watch", [3520, 160], rowsWhere(TABLES.watches, "deleteRows", mine)),
      toolCall("Tell Wren", [3520, 320], "paseo-fleet_send_prompt", "$json.tell_args"),
    ],
    connections: {
      "Run a watch": { main: [to("Take the lock")] },
      "Take the lock": { main: [to("The watch")] },
      "The watch": { main: [to("Its waiting events")] },
      "Its waiting events": { main: [to("Decide")] },
      Decide: { main: [to("Step")] },
      Step: {
        main: [
          to("With a check"),
          to("Three seconds"),
          to("Behind the others"),
          to("Give the lock back"),
        ],
      },
      "Three seconds": { main: [to("Take the lock")] },
      "Behind the others": { main: [to("Give the lock back")] },
      "With a check": { main: [to("Mail to read"), to("Outcome")] },
      "Mail to read": { main: [to("Read the mail"), to("Script and data")] },
      "Read the mail": { main: [to("Script and data")] },
      "Script and data": { main: [to("Run the check")] },
      "Run the check": { main: [to("Outcome")] },
      Outcome: { main: [to("Wake it")] },
      "Wake it": { main: [to("Wake agent"), to("What next")] },
      "Wake agent": { main: [to("What next")] },
      "What next": { main: [to("Save")] },
      Save: {
        main: [
          to("Keep the event"),
          to("Event done"),
          to("Save the watch"),
          to("Remove the watch"),
          to("Tell Wren"),
        ],
      },
    },
    // Other people's messages pass through here: only failed runs are kept.
    settings: { ...HUB_SETTINGS, saveDataSuccessExecution: "none" },
  };
}

/** Every minute one search per account with mail watches; each new mail is an event. */
export function buildMail(mainWorkflowId) {
  const memory = "const memory = $getWorkflowStaticData('global');";
  return {
    name: NAMES.mail,
    nodes: [
      everyMinute([0, 0]),
      table(
        "Mail watches",
        [220, 0],
        rowsWhere(TABLES.watches, "get", { source: "'gmail'" }, { returnAll: true }),
      ),
      codeNode(
        "One search per account",
        [440, 0],
        [code.mailSearches],
        `${memory}
${asItems("mailSearches(items('Mail watches'), memory, Date.now())")}`,
      ),
      toolCall("Search Gmail", [660, 0], "={{ $json.tool }}", "$json.args"),
      codeNode(
        "Found mail",
        [880, 0],
        [code.answerText, code.foundMail],
        `${memory}
const answers = $input.all().map((item) => item.json);
${asItems("foundMail(items('One search per account'), answers, memory, Date.now())")}`,
      ),
      switchOn("Found or failed", [1100, 0], "to", ["event", "fail"]),
      node("Only new mail", "removeDuplicates", 2, [1320, -100], {
        operation: "removeItemsSeenInPreviousExecutions",
        logic: "removeItemsWithAlreadySeenKeyValues",
        dedupeValue: "={{ $json.event.account + ' ' + $json.event.id }}",
        options: {},
      }),
      callWorkflow("To the watches", [1540, -100], mainWorkflowId, EVENT_INPUT, "once"),
      toolCall("Tell Wren", [1320, 100], "paseo-fleet_send_prompt", "$json.tell_args"),
      // A failed run is what turns the mail watches red in Paseo.
      codeNode(
        "Fail the run",
        [1540, 100],
        [],
        "throw new Error('Gmail search: ' + items('Found mail').find(({ to }) => to === 'fail').error);",
      ),
    ],
    connections: {
      "Every minute": { main: [to("Mail watches")] },
      "Mail watches": { main: [to("One search per account")] },
      "One search per account": { main: [to("Search Gmail")] },
      "Search Gmail": { main: [to("Found mail")] },
      "Found mail": { main: [to("Found or failed")] },
      "Found or failed": { main: [to("Only new mail"), to("Tell Wren")] },
      "Only new mail": { main: [to("To the watches")] },
      "Tell Wren": { main: [to("Fail the run")] },
    },
    settings: HUB_SETTINGS,
  };
}

/** Runs a check on what is there now, for fleet_watch: wakes nobody, saves nothing. */
export function buildTrial() {
  const asked = "$('Try a check').first().json.body";
  return {
    name: NAMES.trial,
    nodes: [
      node(
        "Try a check",
        "webhook",
        2,
        [0, 0],
        {
          httpMethod: "POST",
          path: TRIAL_PATH,
          authentication: "headerAuth",
          responseMode: "lastNode",
          options: {},
        },
        {
          webhookId: TRIAL_PATH,
          credentials: {
            httpHeaderAuth: { id: "alBljoYzBxDvpl6P", name: "Paseo daemon (agent watch trial)" },
          },
        },
      ),
      codeNode(
        "Where to look",
        [220, 0],
        [],
        `const { source, account } = $input.first().json.body;
const from = {
  gmail: ['google_workspace_' + (account === 'work' ? 'work' : 'personal') + '-search_gmail_messages', { query: '-in:sent -in:drafts -in:chats', page_size: 5 }],
  whatsapp: ['waha-chats-overview', { session: 'default', limit: 8 }],
  slack: ['n8n-get_data_table_rows', { dataTableId: '${SLACK_LOG_TABLE_ID}', projectId: '${PROJECT_ID}', limit: 8, sortBy: 'createdAt:desc' }],
}[source];
return [{ json: { source, tool: from ? from[0] : '', args: from ? from[1] : null } }];`,
      ),
      ifNotEmpty("Something to look at", [440, 0], "={{ $json.tool }}"),
      toolCall("Latest items", [660, -100], "={{ $json.tool }}", "$json.args"),
      ifNotEmpty("Is it mail", [880, -100], `={{ ${asked}.source === 'gmail' ? 'yes' : '' }}`),
      toolCall(
        "Read the mails",
        [1100, -200],
        "={{ 'google_workspace_' + ($('Try a check').first().json.body.account === 'work' ? 'work' : 'personal') + '-get_gmail_messages_content_batch' }}",
        "{ message_ids: [...JSON.stringify($json.content).matchAll(/Message ID: ([0-9a-f]{10,})/g)].map((match) => match[1]) }",
      ),
      codeNode(
        "Script and data",
        [1320, 0],
        [
          code.readWhatsApp,
          code.readSlack,
          code.toEvent,
          code.answerText,
          code.readMails,
          code.checkInput,
        ],
        `const { source, account, check, timeZone } = ${asked};
const reason = 'Trial of a check for a new watch';
let events = [null];
if (source !== 'cron') {
  const answer = $input.first().json;
  const text = answerText(answer) || JSON.stringify(answer.error || '');
  let found = [];
  if (source === 'gmail') found = readMails(text).map((mail) => ({ ...toEvent(source, { account, id: mail.id }), ...mail }));
  else if (!answer.error) {
    const read = JSON.parse(text);
    const list = read.rows || (typeof read.response === 'string' ? JSON.parse(read.response) : read.response || read);
    found = list.map((item) => toEvent(source, source === 'whatsapp' ? item.lastMessage || {} : item)).filter(Boolean);
  }
  if (found.length === 0) {
    const data = { why: 'no ' + source + ' item could be read to try the check on: ' + text.slice(0, 200) };
    return [{ json: { event: null, call: { script: 'fail(why)', data, reason } } }];
  }
  events = found.slice(0, 5);
}
const row = { state: '', time_zone: timeZone };
${asItems(
  "events.map((event) => ({ event, call: { script: check, data: checkInput(row, event, Date.now()), reason } }))",
)}`,
      ),
      toolCall("Run the check", [1540, 0], "execute_tool_script", "$json.call", TOOLHIVE),
      codeNode(
        "Answer",
        [1760, 0],
        [code.answerText, code.readCheck, code.trialAnswer],
        `const answers = $input.all().map((item) => item.json);
return [{ json: trialAnswer(items('Script and data').map(({ event }) => event), answers) }];`,
      ),
    ],
    connections: {
      "Try a check": { main: [to("Where to look")] },
      "Where to look": { main: [to("Something to look at")] },
      "Something to look at": { main: [to("Latest items"), to("Script and data")] },
      "Latest items": { main: [to("Is it mail")] },
      "Is it mail": { main: [to("Read the mails"), to("Script and data")] },
      "Read the mails": { main: [to("Script and data")] },
      "Script and data": { main: [to("Run the check")] },
      "Run the check": { main: [to("Answer")] },
    },
    settings: { ...HUB_SETTINGS, saveDataSuccessExecution: "none" },
  };
}

/** The bus workflow with one more node, which hands every event to the watches and waits for nothing. */
export function withFeed(bus, mainWorkflowId) {
  const feed = callWorkflow(
    "To the agent watches",
    [448, 288],
    mainWorkflowId,
    EVENT_INPUT,
    "each",
  );
  const connections = structuredClone(bus.connections);
  const [first] = connections["Normalize event"].main;
  connections["Normalize event"].main[0] = [
    ...first.filter((link) => link.node !== feed.name),
    ...to(feed.name),
  ];
  return {
    name: bus.name,
    nodes: [...bus.nodes.filter(({ name }) => name !== feed.name), feed],
    connections,
    settings: bus.settings,
  };
}

async function deploy(call) {
  const run = await deployWorkflow(call, buildRun());
  const main = await deployWorkflow(call, buildMain(run));
  await deployWorkflow(call, buildMail(main));
  await deployWorkflow(call, buildTrial());
}

async function connect(call, backup) {
  const { data } = await call("GET", "/workflows?limit=250");
  const main = data.find((entry) => entry.name === NAMES.main && !entry.isArchived);
  if (!main) throw new Error("Deploy the workflows first");
  const bus = await call("GET", `/workflows/${BUS_WORKFLOW_ID}`);
  await mkdir(backup, { recursive: true, mode: 0o700 });
  const file = `${backup}/${BUS_WORKFLOW_ID}-${new Date().toISOString().replaceAll(":", "")}.json`;
  await writeFile(file, JSON.stringify(bus, null, 2), { mode: 0o600 });
  await call("PUT", `/workflows/${BUS_WORKFLOW_ID}`, withFeed(bus, main.id));
  await call("POST", `/workflows/${BUS_WORKFLOW_ID}/activate`);
  console.log(`connected ${bus.name}; copy in ${file}`);
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  const at = process.argv.indexOf("--backup");
  if (process.argv[2] === "deploy") await deploy(n8nApi());
  else if (process.argv[2] === "connect" && at > 0) await connect(n8nApi(), process.argv[at + 1]);
  else {
    console.error("usage: node scripts/n8n/agent-watches.mjs deploy | connect --backup DIR");
    process.exit(1);
  }
}
