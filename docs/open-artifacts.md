# Artifacts (open-artifacts)

Agents make documents, HTML pages, boards, slides, sheets, dashboards and films that you keep, edit
and comment on. They live in [open-artifacts](https://github.com/openartifactsai/open-artifacts), a
separate app at https://artifacts.thevm.space (NetBird only). Paseo is a window onto it, as it is
onto [VS Code Web](code-server.md). The daemon stores nothing and has no artifacts API.

## Who owns what

| Piece                                                                           | Owner                                                              |
| ------------------------------------------------------------------------------- | ------------------------------------------------------------------ |
| Artifacts, versions, editors, comment threads, pins                             | open-artifacts (`~/open-artifacts/data/site` on prod)              |
| Which agent made an artifact, and carrying comments to it                       | the bridge, `scripts/open-artifacts/bridge/`                       |
| Artifacts tab, artifact tab, chat card, composer pill, save button, Cmd+Shift+A | the built-in plugin `plugins/open-artifacts/`                      |
| Showing a web app inside a plugin                                               | `UrlFrame` in `@getpaseo/plugin/client/ui`                         |
| Tools for agents                                                                | Bifrost server `open_artifacts`, so `open_artifacts-*` in ToolHive |

The plugin's server entry registers one setting, the site's address. It is there because built-in
plugins need a server entry.

## How a comment reaches an agent

1. You pin a comment on the page or write in its Ask Paseo panel. On a comment "Send to Paseo" is
   ticked; untick it for a note to yourself.
2. The site puts the comment in its owner's queue. The bridge follows that queue (the site's Link
   API) and acknowledges a comment only once an agent has it, so a restart loses nothing.
3. The bridge prompts the agent through `/mcp/fleet`: the one you picked, else the maker, else the
   agent last active in the artifact's workspace. With nobody left, the thread says so. A busy agent
   gets it in its running turn. An offline host is tried again until it is back.
   What is sent about one artifact within 0.4 seconds ("Send all") goes out as one prompt.
4. The agent replies in the thread with its own `ArtifactComments` tool. If its turn ends without a
   reply, the bridge posts the turn's last message. If that turn was already running when the
   comment came, its last message is about other work, so the bridge asks once more instead.

The agent's chat shows one row for all of this, "Answered on artifact" with the title and the question.
The row opens the artifact at the comment. It is a [thread's row](threads.md#in-the-chat): the bridge
names the thread in `_meta["paseo/thread"]` of its `fleet_send_prompt` call. A daemon that does not know
it shows the prompt as a message instead.

Two things about the site's queue that its types do not tell you:

- The Ask panel names the sender on every message, the owner too. A comment names one only when it is
  somebody else. The bridge goes by the sender's `role`, which the site sets from the sign-in. What it
  refuses is logged and shows as "not delivered" on the page.
- A message from the Ask panel (`ask_…`) is no comment thread. A hosted site takes no reply to it from
  its own tools, whatever their description says, so the bridge sends that answer over the Link API
  (patch 3).

An agent is known by the `paseo_agent_id` it passes when it publishes. The bridge adds that argument
to the site's tools and removes it before the site sees it. When Paseo does not find the agent, for
example because its host is asleep, the bridge keeps the id for 7 days, looks again every 5 minutes
and when a comment arrives, and then makes the link. The same goes for a saved page.

## Saving a shown page

Every `show_page` page has a **Save as artifact** button in its title row, inline and in full size.
The app sends the page to the bridge (`POST /paseo/pages`), so the agent does nothing and no model
runs. The button shows only when the app can reach the site; pages shown by URL have none.

- The bridge knows a saved page by its agent and its name (the file, else the title). Tapping again
  opens the artifact. When the agent shows a newer version, the button offers the update.
- The artifact carries Paseo's page kit (`packages/protocol/src/page/standalone.ts`), so charts and
  theme colors work outside Paseo.
- The bridge adds space around it (`bridge/page-padding.ts`), which the chat gives it otherwise. Not to
  a page that sets a body padding, 0 included, or that is sized to the window.
- Lost in an artifact: pictures from other sites, API calls, localhost calls and frames, and
  `paseo.state` after a reload. Open-artifacts' sandbox blocks all of them.

## Access

- Caddy signs you in with headers only it can send (`header-auth`, upstream's own plugin). Anyone on
  NetBird who opens the site acts as you.
- The site's container is on a Docker network with no way out (`internal: true`). It cannot reach
  the internet, prod's other services or your machines. Usage counts could not leave even if a later
  version sent them; `DO_NOT_TRACK` and `OPEN_ARTIFACTS_STATISTICS=off` are set as well.
- Your browser still loads what an artifact names from jsDelivr, esm.sh, cdnjs or unpkg, Google
  Fonts when an editor uses one, and pictures and videos embedded in a document.
- `open-artifacts` in prod's `daemon.mcp.remoteClients` is the bridge's key. Paseo cannot limit a
  client to some tools, so the limit is in code: `bridge/paseo.ts` knows three.
- Pages run on `*.artifact-pages.thevm.space`, one host name each, in open-artifacts' sandbox.

## Patches

`scripts/open-artifacts/deploy/patches/`, applied by `build.sh`. A patch that no longer fits stops
the build.

| Patch                               | Why                                                                                                                                                                                               |
| ----------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `1-pages-on-one-domain`             | Upstream turns HTML pages off when the app and the pages share a domain. There is no setting for it.                                                                                              |
| `2-send-comments-to-the-agent`      | Upstream leaves "Send to agent" unticked, and an agent may not answer a comment that was not sent.                                                                                                |
| `3-answers-in-the-ask-panel`        | The panel can show answers, but a hosted site neither takes nor keeps them.                                                                                                                       |
| `4-only-paseo-hears-what-you-write` | An acknowledgement counts for every linked computer, so a linked Mac could swallow a comment.                                                                                                     |
| `5-thin-scrollbars`                 | A page without `color-scheme` had a thick white scrollbar on a dark background. What a page says about its own scrollbars wins.                                                                   |
| `6-never-a-blank-editor`            | An editor that did not load or broke down left a blank area. Also tells the Mac app that the page is there, not only https origins, and lets sheets run inside a daemon's own `http://` web page. |

## Run it on prod

`~/open-artifacts` on prod is a copy of `scripts/open-artifacts/deploy/` plus `bridge/`, `plugins/`
(upstream's `examples/host-plugins/header-auth.mjs`), `.env` and `paseo-token` (both mode 600).

- **Update:** take a release at least 7 days old. Set `VERSION` and `COMMIT` in `build.sh` and the
  image tag in `compose.yaml`, copy the folder over, run `./build.sh`, then `docker compose up -d`.
- **Bridge change:** `rsync -a --delete scripts/open-artifacts/bridge prod:open-artifacts/`, then
  `docker compose up -d --force-recreate bridge`.
- **Backup:** `backup.sh` runs daily from cron, keeps 14 days in `~/open-artifacts-backups` on prod.
  To restore, stop the stack, unpack a file into `~/open-artifacts`, start it. `PROXY_SECRET` in `.env`
  must equal `/etc/caddy/open-artifacts-proxy-secret`, which is not in the backup.
- **Caddy:** `Caddyfile` here is the block in `/etc/caddy/Caddyfile`. It puts the desktop app and the
  daemons' web UI into `frame-ancestors`, which upstream limits to https origins. `OA_FRAME_ANCESTORS`
  holds an address of ours that shows no page. Caddy searches for it and replaces it, so change both
  together. The bridge has its own list, `BRIDGE_ALLOWED_ORIGINS` in `.env`. Both hosts need the
  list: an editor's frame on `*.artifact-pages` has its own, and a page has none, so a page that works
  proves nothing about the editors. `caddy reload` lets running requests finish.
- **Tools for agents:** `bifrost.py check|add|remove`, then a ToolHive restart.
- **Go back:** the version before stays as an image. Set its tag in `compose.yaml` and run
  `docker compose up -d --no-deps site`. Without patch 6 the Mac app says that every artifact did not
  load, because it waits for the page's greeting. An older version runs on a newer database as long as the
  migrations in between only add; try it on a copy first.

## Link the Open Artifacts app on a Mac

The app has a library of its own, on the Mac. The site is a place it can open and share to; what
agents made in Paseo does not appear in the Mac's library.

1. **File → Add Site…**, address `https://artifacts.thevm.space`, make it the default site, and approve
   the Mac on the page that opens (NetBird on). The CLI refuses this step inside an agent session.
2. **Settings → Statistics**: off. From 0.34.2 on, the app reports anonymous counts to
   open-artifacts.ai unless you do.
3. **Settings → Sharing**: turn the official site off, so nothing can be shared to open-artifacts.ai.
4. **Settings → About**: automatic updates off, or releases younger than 7 days install themselves.

With patch 4 the Mac gets file changes only. Everything you write to an agent goes to Paseo's bridge
and waits there while the bridge is off, also on artifacts shared from the Mac. Those have no Paseo
agent until you pick one in the artifact's tab.

To test with a second computer, issue a token in the site's container
(`node packages/host/src/node/main.ts link-token --user <email>`, `--revoke <id>` afterwards) and read
`link.events`. Never acknowledge an event there: that takes it away from the real Mac.

## Develop

```bash
node scripts/open-artifacts/dev-stack.mjs --source <built open-artifacts checkout> \
  --paseo-url http://127.0.0.1:<port>/mcp/fleet --paseo-token-file <file>
OPEN_ARTIFACTS_SOURCE=<checkout> node scripts/verify/run.mjs open-artifacts --up
```

`docker cp open-artifacts:/app` from prod gives a built checkout; add upstream's
`examples/host-plugins/header-auth.mjs` to it.

- The site takes no theme from the page around it. It follows the system's light or dark setting.
- A page shows comments only when it declares them; the bridge adds that to every page it creates.
- `publish` ignores `files` on the call that creates an artifact. Fill it with a second call.
