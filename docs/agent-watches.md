# Agent watches

A watch is anything that will wake an agent later: a reminder at a time, mail that matches a search, a WhatsApp reply, a page that n8n polls. n8n runs every watch and is the source of truth. Paseo sets time watches there, shows all of them on their agent, and cancels them. Paseo has no scheduler and no reminder store of its own.

## Setting one

`fleet_watch` is one tool with four actions, native in every agent and on `/mcp/fleet`:

```json
{
  "action": "create",
  "prompt": "Check the visa status and tell Vaibhav",
  "label": "visa status",
  "repeat": "daily 09:00"
}
```

- The time is one of `repeat` (`daily 09:00`, `weekdays 09:00`, `mon,thu 18:00`, or 5-field cron), `at`, or `inMinutes`. The time zone defaults to Asia/Kolkata.
- The target is the calling agent. A caller through ToolHive is unknown to the daemon and must pass its own `agentId`.
- `change` takes time watches only. `list` and `cancel` take every kind. Cancelling a workflow archives all of it, also the parts that do more than wake an agent; the app says so before it does.

Other kinds of watch are set up in n8n as the `agent-watch` skill describes. They appear in Paseo by themselves.

## Who talks to n8n

One host, named by `agentWatches.hubHost` in `mission-control/central-config.json`. Deploy copies that file to every host, so all of them know who to ask. The hub host reads n8n's public API every 30 s; every other host calls the hub host's `fleet_watch` over the peer link every 20 s. A change made in n8n is therefore on the agent within a minute.

```json
"agentWatches": {
  "hubHost": "prod",
  "n8nUrl": "http://127.0.0.1:5678",
  "n8nWebUrl": "https://n8n.thevm.space",
  "apiKey": "aside://iammvaibhav@gmail.com/<item>",
  "timeTableId": "ZEXC4XYRiH8CkCdd",
  "timeHubWorkflowId": "rXTJuts6iMgAc2gb",
  "mailTableId": "z1ADJ7x93ZQhUsB6",
  "mailHubWorkflowId": "IQIUxmUDcXzSSlV4",
  "busTableId": "rsyBKp3U4kxdJLwB",
  "busWorkflowId": "5pg60fwiKhI7ROCm"
}
```

`apiKey` is a vault reference; only the hub host resolves it, in memory. No client response contains this block.

Each host keeps the last list in `$PASEO_HOME/agent-watches.json`. When n8n or the hub host has been unreachable for 90 s, the agents keep their watches with a note saying how old they are. `create`, `change` and `cancel` fail then; they are never queued.

## What counts as a watch

- Every row of the reminder hub's table and of the Gmail hub's table.
- Every other workflow that is not archived, has a schedule or webhook trigger, and calls `fleet_send_prompt` with a fixed agent id (`AGENT_ID = '…'`, `agentId: '…'`, or an Edit Fields value named `…agent_id`). Dispatchers that pick the agent at run time do not count.

The words on screen come from the row's `label`. For a workflow they come from a line `Paseo watch: <what it waits for>` in a sticky note or a code comment, with an optional `Ends: <date>` line, else from the workflow's name. n8n's API does not return a workflow's description.

A watch turns red when its workflow is switched off, its last run failed, its hub stopped, its Gmail search failed in the hub's last run (the run itself still reads as a success), three wake-ups in a row failed, or its agent is archived.

## The reminder hub

`scripts/n8n/reminder-hub.mjs` is the source of the n8n workflow **Agent reminder hub**. Every minute it wakes the agents whose row in `agent_time_watches` is due. Edit the script and deploy it; do not edit the workflow in n8n:

```bash
aside-vault exec <item> --account <account> --env N8N_API_KEY=password -- \
  node scripts/n8n/reminder-hub.mjs deploy --url https://n8n.thevm.space
```

- **The next time** comes from `nextCronRun` (`agent-watches/cron.ts`). The script copies the function's source into the workflow, so it must not refer to anything outside itself.
- **No double wake-ups.** Each wake-up carries a `messageId` made of the watch and its due time. The agent's host keeps a receipt per id (`message-receipts/`), so a repeated or overlapping run delivers nothing twice. The receipt also covers the text: keep the prompt identical across retries, and put nothing in it that depends on the current time.
- **A failed wake-up** keeps its due time. The hub retries every minute, after ten failures every ten minutes, until it works. After five failures it tells Vaibhav once through Grok Bot.
- **A repeating watch** that was held up wakes the agent once and moves on to the next time after now.

## Checking it

`node scripts/verify/run.mjs agent-watches --up` runs both hosts, the app and the hub's own code against a stand-in n8n (`scripts/verify/fixtures/fake-n8n.mjs`).
