# Agent watches

A watch is anything that will wake an agent later: a reminder at a time, a mail, a WhatsApp reply, a page somebody has to look at every hour. n8n runs every watch and is the source of truth. Paseo sets watches there, shows them on their agent, and cancels them. Paseo has no scheduler and no reminder store of its own.

Open **Watches** in the sidebar to see every connected host's watches. Search by watch, source, agent or host. The next run comes first, followed by watches waiting for an event. An offline host is listed separately until it reconnects.

Hover an agent in the sidebar to see its next watch and how many more it has. Click the preview or tap the watch icon to open the agent and its **Watches** tab in Explorer. On a phone, swipe back from Explorer to return to the chat. Stop asks for confirmation.

## One table, triggers and checks apart

Every watch is one row of the n8n data table `agent_watches`. Its **source** says what starts a run; its optional **check** decides whether the run wakes the agent.

| Source     | A run starts                                                                            |
| ---------- | --------------------------------------------------------------------------------------- |
| `cron`     | at a time, once or again and again                                                      |
| `gmail`    | for each new mail in `account`; sent mail and drafts do not count                       |
| `whatsapp` | for each message others send to Wren's number; Vaibhav's own number is not connected    |
| `slack`    | for each mention of Vaibhav and each DM to him; edits and his own messages do not count |

There is no field for a sender, a word or a search. That belongs in the check, so one mechanism covers them all.

A check is a ToolHive script (Starlark, as in `toolhive_execute_tool_script`). It gets `event`, `state` and `now` as data and returns `{"wake": …, "state": …, "details": …}`. `state` is saved after every run that worked, so a check can count as well as compare. `details` goes below the prompt, marked as information. Without a check the agent gets ids only: what strangers write never becomes part of a prompt by itself.

Nothing stops a check from writing or sending. It runs unattended, so it should only read.

A **deadline** wakes the agent with its own prompt when nothing else has woken it by then. The watch goes on afterwards. `once` ends the watch with its first wake-up, and a deadline does not count as one.

## Setting one

`fleet_watch` is one tool with four actions, native in every agent and on `/mcp/fleet`. The tool's own descriptions say what each argument does; the skill `agent-watch` has examples to copy.

- The target is the calling agent. A caller through ToolHive is unknown to the daemon and must pass its own `agentId`.
- `create` and `change` run a new check once before they save anything: on the present state for `cron`, on the last few real mails or messages for the others. The answer's `trial` shows what it returned. Nobody is woken and no state is kept. A script that fails or returns another shape is refused.
- `change` starts the watch afresh: it is tried again now, whatever failed before. A new check also starts without state.
- `cancel` takes every kind. Cancelling a workflow (`flow:<id>`) archives all of it, also the parts that do more than wake an agent; the app says so first.

## Who talks to n8n

One host, named by `agentWatches.hubHost` in `mission-control/central-config.json`. Deploy copies that file to every host, so all of them know who to ask. The hub host reads n8n's public API every 30 s; every other host calls the hub host's `fleet_watch` over the peer link every 20 s. A change made in n8n is therefore on the agent within a minute.

```json
"agentWatches": {
  "hubHost": "prod",
  "n8nUrl": "http://127.0.0.1:5678",
  "n8nWebUrl": "https://n8n.thevm.space",
  "apiKey": "aside://iammvaibhav@gmail.com/<item>",
  "tableId": "xp9XakycTPQ5soOc",
  "workflowId": "QD2MxtJ3YyuF6N5p",
  "mailWorkflowId": "MRItOJEqYxrPuIzi",
  "busTableId": "rsyBKp3U4kxdJLwB",
  "busWorkflowId": "5pg60fwiKhI7ROCm"
}
```

`apiKey` is a vault reference; only the hub host resolves it, in memory. No client response contains this block.

Each host keeps the last list in `$PASEO_HOME/agent-watches.json`. When n8n or the hub host has been unreachable for 90 s, the agents keep their watches with a note saying how old they are. `create`, `change` and `cancel` fail then; they are never queued.

## The n8n workflows

`scripts/n8n/agent-watches.mjs` builds them and `scripts/n8n/watch-code.mjs` holds their code. Edit there and deploy; do not edit them in n8n:

```bash
aside-vault exec <item> --account <account> --env N8N_API_KEY=password -- \
  node scripts/n8n/agent-watches.mjs deploy --url https://n8n.thevm.space
```

| Workflow                   | What it does                                                                                        |
| -------------------------- | --------------------------------------------------------------------------------------------------- |
| Agent watches              | Every minute starts the rows that are due; gives each event to the rows of its source               |
| Agent watches: one run     | Locks the row, runs the check, wakes the agent, saves. Each run is an execution of its own          |
| Agent watches: new mail    | One search per account a minute, however many watches there are                                     |
| Agent watches: try a check | The trial. Its webhook takes the n8n API key and is not among the paths Caddy serves to the outside |

WhatsApp and Slack come from the **Agent event bus**, through the node `To the agent watches` that `agent-watches.mjs connect` adds to it.

What the code does not tell you:

- **ToolHive.** n8n's other workflows call single tools through Bifrost, which has no script tool. Only these workflows talk to ToolHive, with a token of their own that Caddy accepts from n8n's Docker network alone (`/etc/caddy/toolhive-n8n-auth.caddy` on prod). To revoke it, replace the token there and reload Caddy.
- **The lock** is a column with a time and the execution's id. Runs of one watch wait for each other, so that no state is overwritten; different watches run side by side. A run that died gives its watch free after five minutes. `change` clears the lock on purpose: the running execution then cannot save over the change.
- **No double wake-ups.** Each wake-up carries a `messageId` made of the watch and its time or event. The agent's host keeps a receipt per id (`message-receipts/`). The same id with another text answers `agent_request_key_conflict`, which means that an earlier try did arrive.
- **Failures** have one rule. A run counts only when the check ran and the wake-up was accepted. Until then the row stays due and is tried every minute; after ten failures in a row it is red in Paseo, Wren is told once, and it is tried every half hour. Mail and messages come only once, so a failed one waits in `agent_watch_events`, and later ones queue behind it.
- **Remove Duplicates** in n8n rewrites its list without a lock and can fail when several messages arrive at once. It then lets the event through: a double is dropped by its `messageId`, a lost event would be lost.
- **The copied functions** (`nextCronRun` and all of `watch-code.mjs`) go into the workflows as text, so they must not refer to anything the node does not also copy.

## Watches with a workflow of their own

A webhook, a login page or several steps with waiting in between still need an n8n workflow. Paseo shows and stops every workflow that is not archived, has a schedule or webhook trigger, and calls `fleet_send_prompt` with a fixed agent id (`AGENT_ID = '…'`, `agentId: '…'`, or an Edit Fields value named `…agent_id`). Dispatchers that pick the agent at run time do not count.

The words on screen come from a line `Paseo watch: <what it waits for>` in a sticky note or a code comment, with an optional `Ends: <date>` line, else from the workflow's name. n8n's API does not return a workflow's description.

A workflow is red when it is switched off or its last run failed. Rows are also red when the shared workflow behind their source is off, failed on its last run, or has not run for five minutes.

## Checking it

`node --test scripts/n8n/agent-watches.test.mjs` runs the real workflows in a stand-in for n8n (`scripts/verify/fixtures/fake-n8n.mjs`). `node scripts/verify/run.mjs agent-watches --up` does the same with two real hosts, real agents and the app.
