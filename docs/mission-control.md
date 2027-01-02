# Mission Control

The Mission Control **board** groups agents on all hosts by lifecycle bucket. Its **inspector** opens an agent in place. Agents report their own status with `report_status`; nothing reads transcripts to guess. Bots run the fleet through the fleet MCP tools on `/mcp/fleet`.

There is no built-in Commander agent and no approval gate. "Commander" is a role: the bot Vaibhav names in `OPERATING.md` (served by `fleet_playbook`) turns asks into tickets and agents. The daemon only provides tools, state, and notifications.

No LLM gateway in this feature. Everything is omp.

## Vocabulary (glossary-bound)

| Term             | Meaning                                                                                                                  |
| ---------------- | ------------------------------------------------------------------------------------------------------------------------ |
| Board            | Every agent, every host, grouped by bucket. Plain data, no AI, cannot die.                                               |
| Inspector        | Embedded agent view inside Mission Control. Clicking a board row opens the agent here, never navigates away.             |
| Ready for review | The agent finished a run (or reported `completed`) and awaits a user verdict.                                            |
| Done             | Reviewed and confirmed complete. Bookkeeping only: marking an agent done never archives it or its workspace.             |
| Dormant          | Pre-rollout or long-idle agents. Hidden by default; visible via the "All unarchived" toggle.                             |
| report_status    | The tool every agent gets: self-reported status, title, description, milestones, proofs, learnings.                      |
| Machinery prompt | A prompt the daemon itself sends an agent (status ask, dead-process recovery, abort resume). Never a user's instruction. |

## Architecture

```
worker agents --report_status--> event store --instant push--> app (board, inspector)
                                   |
                                   +--ready-for-review--> run record --> fleet-memory (outbox)
terminal-state guarantee --run ended, zero self-reports--> one status-ask steer (machinery prompt)
watchdog --dead session, running record--> self-heal + stalled event + recovery interrupt (machinery prompt)
bots --/mcp/fleet--> fleet tools (spawn, send, wait, meta, memory) --> agents on any host
itsaplan Todo ticket --bridge--> fleet_create_agent (placed from the brief)
```

The board never waits on any LLM. Events hit the store and push to clients instantly.

## Production rules

Hard rules for anything user-visible in Mission Control. A violation is a bug even before it shows.

- **Snapshot at emit.** A recorded card renders the values that were true when the event was recorded. Never render live agent state as historical truth. Exactly two exceptions: the name chip (names are immutable anyway) and explicitly-ticking relative timestamps.
- **Immutable cards.** Once recorded, a card never mutates. Enrichment records new data; it never rewrites old rows.
- **No shared predicates.** Two unrelated behavioral rules never share one predicate — the coalesce check doubling as the rate-limit escape silently reintroduced a fixed bug. Duplicate the logic instead.
- **Machinery never rewrites user-visible timestamps.** Boot, restore, and reconciliation must not stamp activity fields that any surface renders as "when this really happened".
- **Client caches die on reconnect.** Any app-side cache of daemon state resets when the host connection cycles.
- **Names are permanent.** Assigned once at creation, never re-mapped; theme changes affect new agents only.
- **One system-owned filter.** A single predicate (`isSystemOwnedAgentLabels`) decides what the verbose debug gate hides; no surface rolls its own variant.

## Status reporting (`report_status`)

```ts
ReportStatusInput = {
  status: "working" | "completed" | "inconclusive" | "blocked",  // working/inconclusive still parse for legacy clients
  headline: string,        // <=120 chars, plain language
  detail?: string,         // 1-2 sentences
  kind?: "finding" | "fix" | "milestone" | "decision" | "progress",
  title?: string,          // ONLY when the record has no title yet; ignored afterwards
  description?: string,    // living 2-3 sentence description, ~400 chars max
  proofs?: Proof[],
  learnings?: { title, body, kind? }[],  // with completed: each becomes a fleet-memory vault note
}
```

Agents learn these rules from the `report_status` tool description and the Status section of the daemon append prompt (Flotilla's `bundles/paseo/append-system-prompt.md`, see [deploy](deploy.md#routine-steps)). The daemon injects no separate self-report paragraph.

- Report at major steps only: root cause found, fix landed, tests green, blocked, direction changed, done. Silence between milestones.
- **Title is write-once.** Set at registration (`explicit ?? first prompt line ?? derived stub`), then frozen. The only rename path is `fleet_rename_agent_title`.
- Send `completed` only when everything asked is conclusively done; `blocked` when waiting on a decision.
- Claims of completion carry proofs.
- **Description = 2-3 sentences, under ~400 characters.** The naming backfill accepts up to 400 chars (`DESCRIPTION_MAX_CHARS`).

`status: "completed"` moves the agent to ready-for-review (post-rollout). A finished run also moves it: under `evaluationScope: "all"` only when the run is auditable (a launch brief AND at least one `report_status` this run); under the default scope every finished run is marked ready. Event cards snapshot `agentName`, `agentTitle`, and `agentDescription`.

**Feed coalescing is run-scoped.** A later event supersedes the previous unacked card of the same kind and inherits its detail/proofs. A `started` event — or a daemon restart — opens a new run, so a later event neither coalesces over nor inherits from an earlier run's card. The 60s `report_status` rate limit is run-scoped the same way, and never applies to `completed`, `blocked` or `inconclusive`.

## Lifecycle

Buckets: **Needs you** (pending permission, error) → **Running** → **Ready for review** → **Done** → **Idle**. One function — `deriveLifecycleBucket` in `@getpaseo/protocol/agent-state-bucket` — computes the bucket server-side from stored state and exposes it as `bucket` on roster rows, `fleet_list_agents` rows, and agent snapshots. Every consumer reads that field.

- **Clean finish → ready, never needs-you.**
- **Ready aging**: when `readyAgeOutDays > 0`, a daily sweep moves old `ready` rows to done with `verdict: "aged-out"`. Default 0 (disabled).
- **User-stopped ≠ Needs you**: an agent whose last run the user stopped lands in **Done** with a "Stopped by you" chip. **Clear** writes `reviewState: "cleared"`. A new run clears the stop origin.
- Done is set by the user (Mark done, the itsaplan ticket moving to Done). Clear archives the agent and removes its row from Done; any new run puts the agent back in Running.
- **Archiving a workspace's last active agent archives the workspace** (`archiveWorkspaceIfLastAgentArchived` in `mission-control/service.ts`), from the app's Archive, Clear, `fleet_archive_agent`, and the `archive_agent` tool. A project's base workspace is never archived this way. Agents archived as part of a workspace archive skip the check.
- Needs you, Running and Ready show at any age, on the board, the sidebar, and `fleet_list_agents` (unless the caller passes `sinceHours`); a Ready agent stays until it is reviewed, marked done, or archived. On the board and in `fleet_list_agents`, Done shows for 30 days by default; the board's toggle shows all unarchived agents. The sidebar shows Done at any age.
- The sidebar's agent view does not split by bucket. It lists **Pinned**, **Running** (Needs you first, then running agents), then one **Recent** list of every other agent, closed ones included, newest first by `rowActivityMs`. Every unarchived agent is in the list whatever its age: only archiving takes one out. The row's status dot carries the bucket, so Mark done changes the dot and leaves the agent where it was (`buildSidebarAgentViewSections`, `packages/app/src/components/sidebar/agent-view/model.ts`). Each row has a second line, `project · host`; the status dot and the age stay on the title's line.
- A row's date is its last activity. The app holds only the newest page of Mission Control events per host (a few days on a busy host), so it cannot come from events alone; and verdict cards (Mark done, Clear, aging out) are not activity, so they never move a row or reset its age. See `rowActivityMs` in `packages/app/src/mission-control/lifecycle.ts`.
- **Pinned agents** carry the `paseo.pinned-at` label, set only through `agent.pin.set.request` (gated on `features.agentPinning`), so a pin follows the agent to every device. A pinned agent leaves Running and Recent, keeps its status dot, and stays pinned when it closes (dormant). The order inside Pinned is per device (`pinnedAgentOrder` in the sidebar agent-view store), like pinned workspaces. The workspaces view shows the same pinned agents at the top of its own Pinned section, above pinned workspaces, so a pin is visible whichever view is open. Switching views must not move anything above the list: every view renders the one `SidebarPinnedSection` (`packages/app/src/components/sidebar/sidebar-pinned-section.tsx`) with `SidebarPinnedAgentRows` inside, so heading, spacing, collapse state and rows are shared, and the agent view's bucket headings take the project rows' height. `ui-sidebar-pinned-agents-every-view` compares the section pixel for pixel across views.

Store: `reviewState: "none" | "ready" | "done" | "cleared"` + `verdict {by, summary, at}` per agent, persisted in the mission-control store (JSONL + snapshot). `verdict.by: "verifier"` only appears on records from before the Verifier was removed.

## Delivery modes (steer / interrupt / queue)

How a send reaches a **busy** agent. Idle agents always just run the prompt. Every mode first unarchives an archived agent and loads a closed one (`sendPromptToAgent`).

| Mode        | Semantics                                                                                                                                                                        | Used by                                                                                |
| ----------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------- |
| `steer`     | Join the live turn without cancelling (OMP `/steer`, else the provider's own steer). An agent that cannot steer right now gets the prompt once its turn ends (`"steer-queued"`). | **Default** for `fleet_send_prompt` and `send_agent_prompt`; status-ask steers         |
| `interrupt` | Cancel the running turn and replace it with the prompt (`replaceRunning: true`).                                                                                                 | A send where the user asked to cancel the running turn; dormant-turn recovery          |
| `queue`     | Wait for idle (bounded, 10 min), never cancelling.                                                                                                                               | Machinery only (`fleet_agent_status` notify on non-OMP agents). No send tool takes it. |

- **Send tools never take `queue`**: a queued send holds the tool call open until the agent goes idle, and MCP gateways cut that off — Bifrost on `prod` cancels any MCP tool call after 30 s — while the daemon still delivers minutes later and the caller's retry queues a second copy.
- **`send_agent_prompt` from an agent is the exception**: it goes through the agent-message delivery queue, so its default is `queue` and only `interrupt` replaces the turn (see [agent-lifecycle.md](agent-lifecycle.md)).
- A steer never cancels a turn. `dispatchLocalPromptMode` reports what actually happened: `"steer-queued"` when the agent could not take the steer, and the prompt goes in once its running turn ends. A peer gets the same rule for a fleet send (`dispatchMode: "steer"` from a daemon or bot, not a person) and answers `deliveryStatus: "queued"`.
- The composer's Default send has a third mode, **Steer** (Interrupt stays the default).

## Machinery prompts in the agent's own chat

Every prompt the daemon delivers into a worker's chat carries a classification on its `user_message` timeline row — `"machinery"` (status asks) vs `"instruction"` (everything else). **Absent = instruction (visible)**, so real user messages are never hidden.

- **Steers record a row — always.** The native OMP `/steer` records no row in Paseo's timeline, so `dispatchLocalPromptMode` appends one on a handled steer.
- **Status asks are auditable, never raw**: a `"machinery"` row renders as a muted "Mission Control asked for a status" placeholder only in verbose mode.
- **A user stop always wins**: machinery never prompts an agent whose last run the user stopped (`deliverMachineryPrompt`).

## Watchdogs + the terminal-state guarantee

The only automatic status ask is the **terminal-state guarantee**: when a run ends (finished, failed, machinery interrupt — never user-stop) with ZERO self-sourced `report_status` calls, the daemon sends exactly ONE status-ask steer per finish chain. If the steer's run still produces nothing, the record gets a deterministic description fallback. `fleet_agent_status { fresh: true }` is the only mid-run status ask.

Failure recovery is delivered directly as machinery prompts:

- **Eligibility — root agents with a run in progress.** Subagents and machinery-labeled agents are never recovered.
- **Reconciliation watchdog**: record `running` but provider runtime dead >2 min → self-heal to error, emit stalled, log loudly, send the recovery interrupt.
- **Provider-side abort** (`stopReason=aborted` with no user stop): one resume steer per run epoch.
- **Boot adoption of surviving runs**: records still `running` whose runtime is alive are adopted into tracking at boot, seeded from `lastActivityAt`.

**A silent agent is never prompted.** Until December 2026 the daemon interrupted an agent after 5 minutes without output or a tool call. Paseo cannot see a model request in flight or background work, so it hit healthy agents: of its last 26 prompts, 7 cut off a running model answer, and 19 reached agents that had finished their message, most of them waiting for background work. An agent that really hangs shows up in the [stall check](observability.md#checking-right-now). A message sent to it with Interrupt starts a fresh run.

## Fleet MCP (`/mcp/fleet`) and the Commander role

Remote MCP clients (configured under `daemon.mcp.remoteClients`) get the fleet tools. Every call applies directly: spawns are top-level agents, meta actions (rename, move, archive, promote, create project) run on the target's host. The tool descriptions say to ask Vaibhav before archiving anything he did not name; the archive tools take `dryRun: true` to list the agents an archive would take with it, each with its `blockers` (running, open question, open ticket) from OPERATING.md's `archive_only_if`, without archiving. The dry run does not check for work that would be lost; the archive itself does, and refuses with every warning listed (see [agent-lifecycle.md](agent-lifecycle.md)). The fleet tools have no force option.

What the endpoint lists:

- Every `fleet_*` and `memory_*` tool, plus `fleet_notify_on_finish`, `fleet_webhook_deliveries` and `paseo_skill`.
- No host-local tool that a fleet tool replaces. `FLEET_MCP_REPLACED_TOOLS` in `packages/server/src/server/mcp-fleet/fleet-mcp-server.ts` maps each one to its counterpart (`create_agent` → `fleet_create_agent`, `list_hosts` → `fleet_list_hosts`, …). Agent catalogs (`/mcp/agents`, omp host tools) keep them, because there they act for the calling agent: its subagents, its workspace.
- The host-local tools nothing replaces, each description ending in "Acts only on <host>, the host serving this MCP endpoint": workspace scripts, terminals, `create_workspace`, `list_providers` / `list_profiles` / `inspect_provider`, `list_pending_permissions` / `respond_to_permission`, browser and page tools, `report_status` and the file-thread tools (those last two need a calling agent, so they fail here). Upstream's connected-host selector (`serverId`, from `list_hosts`) is left off their schemas. A bot that gets `paseo.agent.needs_permission` for an agent on another host cannot answer it here yet; `fleet_agent_status` shows only the count.

Host names. Every `host` argument and every meta plan's host resolves through one resolver, `packages/server/src/server/peers/fleet-hosts.ts`, and `fleet_list_hosts` lists exactly the names it accepts. A host answers to the names it declares: `local` (only on itself), `missionControl.hostAlias`, its OS hostname, its serverId, the exact names in `daemon.hostnames` and their first label (`prod.netbird.cloud` gives `prod`), and central `routing.hostAliases[serverId]`. A peer also answers to its name in this host's `peers` config. Daemons send their `daemon.hostnames` as `server_info.hostNames`, so a peer accepts the same names a host accepts for itself. Matching ignores case. A name that fits no host, or two hosts, is refused with every host and its names; nothing is guessed. Fleet tools receive the canonical name (`local` or the peer's config name).

`local` means the daemon answering the call. Through ToolHive that is prod's daemon, so an agent on dev that passes `local` gets prod. Pass `prod` (or another listed name) when the target matters.

- `fleet_create_agent` fills whatever the caller left out from one placement call (`RoutingService.suggest`): host, cwd, isolation, model (a model the prompt names, else the target host's `daemon.composerDefaults`). A host the prompt names binds the placement; a model the prompt names wins; git projects always get a fresh worktree, including a caller-given cwd that is a git project root (`RoutingService.isolationForCwd`). `cwd` needs `host`: a path names a directory on one host, and placement used to move a cwd-only call to whatever host it picked (a prod path ran on dev). The base ref is paseo.json `worktree.warmPool.baseRef`, else the remembered base branch, else the repo default. `dryRun: true` returns the plan without creating anything. `ticket: "new"` or a key (`PASEO-71`) gives the agent its ticket on the agent's host (`fleet_ticketize_agent`), and `ask` (Vaibhav's words) is commented on it. Scratch work gets no ticket (`ticketError` says so), and the scratch root never gets a board. A directory create on a peer gets its own workspace instead of reusing the directory's.
- `fleet_plan_usage` returns each subscription's last reading and its age, whichever host answers it (see [providers.md](providers.md#plan-usage-fork-quota-fetcher)).
- `fleet_playbook` returns `OPERATING.md`; `memory_search` / `memory_get` / `memory_write` reach fleet-memory (below).
- Peers run host-owned work for each other over `mission_control.tools.execute`, limited to `fleet_wait_agent`, `fleet_unarchive_agent`, `fleet_unarchive_workspace`, `fleet_agent_status`, `fleet_ticketize_agent`, `fleet_watch`, and the internal `paseo.notify_arm` (arm a call's callbacks on the host that runs the agent).
- Callbacks go only to the targets a call names in `notifyTargets` (see [agent-lifecycle.md](agent-lifecycle.md)); a turn Vaibhav starts from the app calls back no one. What he typed still goes on the agent's ticket as "Vaibhav asked (in the app)", and into fleet memory with the turn; only the agent's host comments on the ticket. Milestones are never sent to bots; they go to the ticket.
- Watches wake an agent later (`fleet_watch`): n8n runs them, one host talks to n8n, and Paseo shows them on the agent. See [agent-watches.md](agent-watches.md).

## Topics

Open **Topics** in the sidebar for discussions across the fleet. Only **Needs you** counts. Use **Settled** to search decisions and outcomes by day. Move topics within a group, merge duplicates, or use **Select** to drop several.

**Go ahead** approves the exact message or steps you see, once. A changed proposal needs another decision. Approval moves the topic to **Working** until the agent reports an outcome or asks again after a failure. **Not now** defers the decision. Decisions join the running turn where the provider supports steering. **Drop** and **Close topic** settle immediately and keep the status. A later outcome from the agent explains the closure without reversing it.

Open a **Needs you** topic to work through decisions in list order. **Go ahead**, **Not now** and **Drop** briefly confirm your choice before moving on. Choose **Stay here** to pause. **Back** returns to a topic without undoing your decision. If you're writing or have an unsent draft, the topic stays open.

Ask questions in the topic without answering its proposal or reopening it. The owner replies in a [side thread](threads.md). A topic started in a side thread continues there. Expand an approval in **Log** to see exactly what you approved. **Chat links** opens the original discussions. **Copy reference** gives you the title and link. Agents can pass the link or ID to `topic` with `op: "list"` for the discussion, including settled topics. The asking agent can withdraw its proposal with `op: "update"`, `withdraw: "reason"` and the new state, or replace it with a new question and action. Neither approves anything.

The same hub as [agent watches](agent-watches.md) owns the list. Connect the app to that host. `PASEO_TOPICS_HUB` overrides the hub name for a separate fleet; all its members must agree. If the owner’s host is offline, the hub keeps your answer for delivery. Wren receives a recovery request if the owner is missing, failed or held. An unreachable hub cannot accept an answer.

To bring existing work in, have its agent check what is still open and call `topic` with `op: "list"` (open and settled in the last three days). Update a fitting topic by ID or use `op: "create"` with `title` and `line`. For an earlier source, include `messageId`, or `threadId` and optionally its comment’s `messageId`. A second agent can update the same topic without taking ownership. The tool and its instructions arrive on provider launch or resume, not in the middle of a running session.

## Memory

fleet-memory is the separate service behind `memory_search`, `memory_get`, `memory_write`, `fleet_playbook` and `report_status` learnings, reached through `memory.url` in each host's `config.json`. [fleet-memory.md](fleet-memory.md) owns where it stores things, every write path, search ranking, embeddings and the read-only viewer at memory.thevm.space.

## itsaplan bridge

A Todo ticket with no open blockers, assigned or delegated to the project's bot user ("Paseo"), is dispatched by the bridge on the host that owns the board's webhook: it calls `fleet_create_agent` with the ticket brief and the `itsaplan.issue` label, and routing places the worker. Each host syncs only its own projects; a repo checked out on several hosts maps to one board, and only the host that created it registers the webhook. That board is the oldest unarchived itsaplan project whose description is the Paseo project key; a host adopts it even when its derived key differs (old boards like `AMBIENTAISTA` predate the 10-character key rule), and a mapping that points at a later duplicate moves to it. A board deleted in itsaplan is dropped at the next resync (startup, project change, or `POST /api/itsaplan/resync`) and recorded in `itsaplan/deleted-boards.json`, so the sync never makes a replacement for that project.

Boards exist only for real projects: home directories, temp directories, verify-run roots and the daemon home never get one, so each host's `experiments` project (the scratch project) holds the board for one-off work. Ticketizing an agent in a home-directory project fails and asks you to move it first.

Removing or archiving a project archives its board: the bridge deletes the board's webhooks and bot first, so no ticket can dispatch into the gone project. Every reconcile sweep also archives this host's boards whose project is gone, which covers a removal made while the daemon was down or on an older build. Only boards of host-local projects (`host:<serverId>:<path>` keys) are archived this way. A repo board (`remote:` key) stays, because another host may still have the repo; archive it in itsaplan by hand. Re-adding the project restores its board and recreates the webhook and bot.

Columns follow the agent both ways: running or needs_you → In Progress, ready → Ready to review. A ticket you move to Done or Canceled closes its work: every live agent labeled with it is marked done and archived, and its workspace is archived unless another live agent works there. Open terminals or editors never block that. A running agent is never cut off: its close waits until the run ends, and the next sweep finishes it (on a peer, the webhook host also skips the done mark while the agent is running or needs you). The webhook answers before the archive runs, because a worktree archive outlasts itsaplan's 10 s delivery timeout. Each host's reconcile sweep (at boot, then every 60 s) corrects column drift, re-runs the closed-ticket archive for its own agents, and stops fetching tickets itsaplan answers 404 for.

An agent that comes back to a closed ticket reopens it. Unarchiving the agent (app, `fleet_unarchive_agent`, `fleet_unarchive_workspace`, or a prompt to the archived agent; all of them end in `AgentManager.unarchiveSnapshot`, whose `onAgentUnarchived` hook calls the bridge) or starting a new run on it moves the ticket from Done or Canceled to In Progress, clears the agent's Done mark, and comments "Reopened". Without this, the next sweep archived the agent again and killed the run it had just been given. The close re-reads the ticket right before acting, because a webhook payload or a sweep read can predate the reopen.

A host that is asleep or unreachable catches up without losing work. itsaplan retries a failed delivery with backoff and gives up after 8 attempts; after 20 straight failures it disables the webhook. The reconcile sweep is the backstop for both: every sweep projects each labeled agent's state onto its ticket (so a column move made while itsaplan was down lands on the next sweep), and at boot and every fifth sweep the host that owns a board's webhook re-enables a disabled webhook and dispatches any Todo ticket whose webhook never arrived. Dispatch moves the ticket to In Progress right away and skips a ticket that already has a live labeled agent, so a late redelivery or a second pass never starts a duplicate worker. Ticket comments written while itsaplan was down are not replayed.

A daemon stop (deploy, OOM kill, crash) that closes an agent mid-turn stores it with error attention, so it shows as needing attention instead of idle; its ticket moves to In Progress, is assigned to Vaibhav, and gets a comment saying the run stopped before finishing. Opening the agent clears the attention but not the state: the record keeps `lastTurnFailed`, which holds the agent in Needs you with a red dot until a turn starts, the user marks it done, or it is archived. The same goes for a turn that failed on its own. An idle labeled agent whose ticket is still in Todo or Backlog moves the ticket to In Progress on the next sweep. Done or Canceled archives the ticket's agents whether or not they are still loaded.

Webhook URLs name the host's fleet overlay address (100.64.0.0/10) when the daemon listens on a wildcard. Registering `127.0.0.1` sent dev's and blrofc3's boards to prod's daemon once itsaplan moved there. The project sync re-points a host's own webhook when its address changes and backfills a missing signing secret.

The bridge writes the ticket's routine comments: "Dispatched", each `report_status` milestone/finding/inconclusive (`Finding: <headline>`), the agent's open question, "Ready for review" with proofs, "Reopened" when an agent comes back to a closed ticket, and every prompt Vaibhav sends the agent directly from the app ("Vaibhav asked (in the app)").

## Protocol

Per docs/rpc-namespacing.md and docs/protocol-compatibility.md. The Commander-era RPCs (`proposals.*`, `mode.set`, `instructions.*`, `inbox.fetch`, `commander.reset`, `voice.mirror`, `tag_message`, `recall`, `context.records`, `search`, `spawn.apply`, `spawn_labels.resolve`, `event.forward`, `config.replica`) stay in the protocol schemas for old clients but have no handler.

- `mission_control.lifecycle.set.request/response` — mark done / clear / reopen `{ serverId, agentId, action }`.
- `mission_control.config.get/patch.request/response` — this host's Mission Control config.
- `mission_control.events.fetch` — cursor paging (`beforeSeq`, `limit`).
- `mission_control.meta.apply.request/response` — a peer applies a meta plan on its own registries.
- `mission_control.tools.execute.request/response` — peer tool execution (see Fleet MCP).
- Push: lifecycle changes ride `mission_control_event`; owned-subscription clients get it through `observeEvents(["mission_control_event"])` on hosts advertising `features.missionControlEventSubscription`.
- Feature flag: `server_info.features.missionControlV3: true` gates the inspector.

## Config

Per host, all of it; nothing replicates between daemons. Flotilla owns `config.json`'s provider and model keys. `./scripts/deploy.sh` copies the deploy host's `central-config.json` to every reachable host on each config sync (see docs/fleet-state-sync.md).

`config.json`:

- `missionControl.enabled`, `missionControl.hostAlias` — this machine's alias. It labels this host in fleet results (else `local`) and is one of its host names; `daemon.hostnames` adds the DNS names (see Host names above).
- `memory.url` — fleet-memory.
- `daemon.mcp.remoteClients`, `daemon.mcp.notifyTargets` — fleet MCP clients and finish-notification targets.

`mission-control/central-config.json` (the name predates per-host config):

- `retentionDays` (default 30), `readyAgeOutDays` (default 0), `evaluationScope`
- `namingTheme`, `hideAgentNames`, `defaultDispatchHost`
- `routing` (placement: hosts, project roots, work hosts, `hostAliases`, model per mode, rules) and `itsaplan`. `hostAliases` are host names in every fleet tool too.
- `trackSubagents`

Commander-era keys (`commanderHost`, `commanderModel`, `commanderInstructions`, `mode`, `verifier*`, `trackCommanderWorkers`, `trackVerifiers`, `hindsight*`, `voice*`) still parse and are ignored. The keys of the removed silent-agent prompt (`silenceNudgeSeconds`, `statusNudgeSeconds`, `escalateSeconds`, `stallDetectionEnabled`, `dormantTurnSeconds`) are dropped on load.

## App

- **Screen**: `/mission-control` opens the board, including for bookmarks saved while the grid was selected. The inspector opens beside it or full-screen on compact layouts.
- **Inspector** = embedded `AgentStreamView` with composer. Header: name/title, host glyph, "Open in workspace →" (the only thing that navigates). Reports `focusedAgentId` via the heartbeat.
- **Board**: running sorted by name (stable); needs-you / ready / done / dormant by time desc (dormant by real last activity). Rows: title is the key line, name is the identity chip, one-line last report. Host glyph: deterministic accent color + alias initial, overridable per host.
- **Board row context menu** (docs/menus.md): Open in workspace; Copy reference; Stop (running rows); Mark done / Clear; Archive (non-running rows).
- **Verbose mode = the debug gate** (Settings → Mission Control → Display): system-owned artifacts and machinery rows show only while it is on.
- **Settings**: Mission Control settings edit the config of the host the app talks to (local daemon, else the first host).
- **Names**: write-once; `hideAgentNames` hides chips leaving titles.

## Naming backfill (one-time, via omp scout — no in-daemon provider calls)

- One bulk omp one-shot per host (default model `@smol`), metadata-driven — never transcripts: current name/title/description + first user prompt excerpt (~200 chars) + last report_status headline. Descriptions capped at 400 chars.
- **Agent titles are replaced only when auto-generated** (they match the deterministic derivation from the first prompt). Anything else is user-set and untouched.
- Workspaces: old→new rename proposals only for titles equal to derived defaults, with the workspace's agents as context. Never auto-applied.
- **Deliverable = markdown report per host** (`--report <path>.md`); `--apply` consumes only the approved file.

## Logging

Background mechanisms log under `module: "mission-control"` with `component`: `stall` (status ask, watchdog heal, machinery prompts), `turn-lifecycle` (turn-step transitions with ages), `context`, `naming`. `grep mission-control ~/.paseo/daemon.log` must tell the whole story.

**Turn-step lifecycle retention**: turn-step transitions also mirror to `~/.paseo/mission-control-lifecycle.jsonl`, rotated at 10 MB to `<name>.1` (~20 MB retained) — the single-file daemon.log had already rotated past a 30-minute-old incident window.

## Edge cases (bound decisions)

- Machinery-labeled agents (old Commander/Verifier records, build-hash stamps) are hidden from board buckets, badge counts, and the feed. Subagents are lifecycle-tracked when `trackSubagents` is on.
- Board rows show a "Stopped by you" chip only from a terminal event snapshot, except for event-less agents, where the live stop origin is the only record.
- Host offline: board shows a "host offline" row; memory pushes queue in the outbox and retry when it returns.

## Verification checklist (dev stack; NEVER restart the production daemon on 6767)

1. A worker's `report_status` → instant card; `completed` → ready-for-review; Mark done → done.
2. Board: stable order while agents stream; buckets correct; dormant hidden until toggle; Done + Clear; badges.
3. Inspector: row click opens in place, composer replies, Open in workspace navigates.
4. `/mcp/fleet`: `fleet_create_agent` with and without placement, `dryRun`, send, wait, a meta action, `memory_search`.
5. Watchdog: kill a worker's provider process → record self-heals + stalled event + recovery prompt.
6. Typecheck, lint, format, build:client, build:server all green.
