# Placement routing

Agents and bots get a placement for a prompt from `fleet_create_agent`: it fills every field the caller left out (project or a new project or the host's scratch area, host, isolation, model), and `dryRun: true` returns that plan without creating anything. There is no separate placement MCP tool. One daemon function serves it: `RoutingService.suggest` (`packages/server/src/server/routing/routing-service.ts`), also reachable over `routing.suggest.*`. The plan gives the model as `omp/anthropic/…`, the form `fleet_create_agent` takes. Every create path accepts both that and the config form (`omp:anthropic/…`) (`canonicalProviderModel` in `packages/protocol/src/provider-model.ts`).

The New workspace screen never asks for a placement. Typing in its composer sends nothing for inference, and Enter creates from whatever the user selected. Its project picker lists every host's projects, one row per project and host, so picking a row picks the host; there is no host field and no New project / Scratch target. One-off work goes in the host's `experiments` project, which the picker lists like any other. Do not wire the composer text to `routing.suggest.*` or any other model call: each keystroke-driven request cost a jev call and moved controls the user had already chosen.

## How a suggestion is made

```mermaid
flowchart LR
  P["Prompt"] --> A["jev: project / new_project / scratch + named host + named model"]
  C["Fleet catalog (fresh per suggestion)"] --> A
  A --> R["Rules: host, worktree only for git projects, model from the host's composer defaults"]
```

- **jev** is TypeSafe's System One judge (`POST https://api.typesafe.ai/v1/systemone`, model `jev-latest`). It only classifies: every question is a `choice` whose criteria are the option descriptions, and it answers with calibrated probabilities in about 0.4 s. It never writes text.
- The **catalog** is the fleet inventory (`buildFleetContextData`): each project's title, description, host, recent workspace titles, and each host's composer defaults. Project descriptions carry most of the signal; a project without one routes badly. Commander's own project and the scratch project are not options. It is loaded fresh for every suggestion. Do not cache it: a cache hides projects added outside routing (Add project, `fleet_create_project`, another host).
- Every question sees the prompt and the optional `routing.rules` text, and its instructions say to follow anything the prompt states explicitly ("on work").
- Model: one the prompt names, else the target host's `daemon.composerDefaults` (see [forms.md](forms.md)), else none.
- Isolation is `worktree` only for an existing git project. Scratch and new projects run local.
- Host: an existing project fixes it. For a new project or scratch, a host the prompt names wins, else `routing.defaultHost`.

## Naming

| Text                                                                                              | Model                                                                     | When                                                |
| ------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------- | --------------------------------------------------- |
| New project name, folder slug, first description                                                  | `routing.nameModel` (Groq `qwen/qwen3.8-27b`), `metadataModel` on failure | Once, at Enter: the folder name cannot change later |
| Project description (improved), workspace title, branch rename, agent title, commit and PR drafts | `routing.metadataModel` (Haiku 5.5 through Bifrost)                       | After creation, in the background                   |

Both are plain OpenAI-compatible calls with `reasoning_effort: "none"`. Haiku through omp costs about 5 s of process start; through Bifrost it answers in about 1.2 s. The Groq free tier allows 8,000 tokens per minute, which is why qwen runs once per Enter and never while typing.

Background and automatic metadata (workspace titles, branch renames, the boot identity backfill's agent descriptions) use `metadataModel` only (`generateStructuredMetadataResponse`). When it is not configured or unreachable they are skipped, and the backfill stops at the first failure and retries on the next boot. They never start a one-shot agent: on a host behind a broken proxy that once spawned one omp session per description, each timing out, and the failed spawns surfaced as agents. Only commit and PR drafts, which a user asked for and waits on, fall back to the per-host Metadata generation providers (`generateStructuredAgentResponseWithFallback`).

## New projects and scratch

`routing.project.create` runs on the target host: `mkdir -p` the configured project root, create the folder, `git init` on `main` with a first commit holding a README, register it as a git project. `fleet_create_project` and Add project → New directory make the same repository (`ensureGitRepository` in `project-directory-service.ts`).

Scratch is one shared plain-directory project per host, titled `experiments`, at `routing.scratchRootByHost` or `~/experiments` when the host has no entry. Every daemon ensures it and its base workspace at boot (`RoutingService.ensureScratchWorkspace`), so a new host has one without anyone routing to it. History Ask agents run in that base workspace (see [history-ask.md](history-ask.md)). The catalog hides it from placement options: by path when the root is configured, else any project rooted at a folder named `experiments`. A scratch `routing.project.create` never renames the project.

## Configuration

All keys live in central Mission Control config (`<paseoHome>/mission-control/central-config.json` on the Commander host, replicated to every peer), edited in Settings → Mission Control → Routing. Hosts are named by serverId.

| Key                                                      | Meaning                                                                                                                                                                                      |
| -------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `routing.defaultHost`                                    | Host for new projects and scratch when the prompt names none                                                                                                                                 |
| `routing.projectRootByHost`, `routing.scratchRootByHost` | Absolute paths per host                                                                                                                                                                      |
| `routing.workHosts`                                      | Hosts in the work profile; every other host is personal                                                                                                                                      |
| `routing.nameModel`, `routing.metadataModel`             | `{ baseUrl, model }`                                                                                                                                                                         |
| `routingSecrets`                                         | TypeSafe, name model, metadata model, and Gemini (live voice) API keys. Replicated to peers, never sent to a client: responses carry `routingSecretsSet` instead, and a patch merges per key |

Prefer a vault reference to a raw key in `routingSecrets`: a value of the form `aside://<account>/<itemId>` makes each host read the item's password field through `aside-vault` (using `~/.config/aside-vault/recovery.env`) once per daemon run, at startup, keep it in memory, and never write it to disk (`packages/server/src/server/secrets/vault-secret.ts`). A rotated key takes effect on the next daemon restart. The reference replicates to peers safely. The TypeSafe key is item `68a30248e39146d3` in the `iammvaibhav@gmail.com` account.
