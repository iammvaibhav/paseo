# omp-proxy

Small Bun + TypeScript server. It exposes OpenAI-style endpoints for
6 subscription providers. It gets the sign-in data from the OMP auth
broker (`omp auth-broker serve`) and calls each provider the same way
OMP does.

Run from source (development):

```sh
bun run start             # the proxy
bun run grok-refresher    # the grok-build refresher (broker host only)
```

## Credentials

The proxy reads credentials only from the OMP auth broker. The broker
runs on prod: `http://prod.netbird.cloud:8770` (NetBird only).

The proxy finds the broker the same way the `omp` command does:

1. `OMP_AUTH_BROKER_URL` and `OMP_AUTH_BROKER_TOKEN`, if set.
2. Else `auth.broker.url` and `auth.broker.token` in
   `~/.omp/agent/config.yml`.
3. Else the token file `<home>/.omp/auth-broker.token`.

It does not start if it finds no broker URL. On prod, the broker keeps
its token in `~/.omp/auth-broker.token`.

The broker owns token refresh. The proxy receives credentials without
refresh tokens, and asks the broker to refresh an expired access token.

The broker refreshes only the providers built into OMP. It cannot
refresh `grok-build`, because that provider comes from a plugin
(broker log: `Unknown OAuth provider: grok-build`). To fix this,
`src/grok-refresher.ts` runs on the broker host (prod) as the systemd
user unit `omp-grok-refresher` (`deploy/omp-grok-refresher.service`).
Every 5 minutes it refreshes each `grok-build` token that expires in
less than 30 minutes. It uses the plugin's own refresh call and writes
to the broker's `agent.db` with OMP's refresh lease. The broker sees
the change in `agent.db` and sends the new token to its clients.

It runs as the second mode of the same binary
(`omp-proxy grok-refresher`), so the host stores one Bun runtime.
The plugin code is compiled in.

OMP still opens `agent.db` and `models.db` in the agent folder, and
`<home>/.omp/cache/`, for model and snapshot caches. These files hold
no credentials.

Default bind is `127.0.0.1:4317`. Set `OMP_PROXY_BIND` to change it.
A non-loopback bind refuses to start unless `OMP_PROXY_TOKEN` is set,
or `OMP_PROXY_NO_AUTH=1` is set. When the token is set, `/v1` and `/api`
routes need `Authorization: Bearer <token>`. Use `OMP_PROXY_NO_AUTH=1`
only on a private network (for example NetBird): every peer can then
use all stored subscription sign-ins.

## Endpoints

- `GET /healthz` shows `{ ok: true, version }`.
- `GET /api/providers` lists the 6 providers with accounts and routing.
- `GET /v1/models` lists all models; `GET /v1/{provider}/models` lists one.
  Each row's `thinking` holds omp's choices for the model (`levels`: `off`,
  `auto`, then its efforts) and the level a request that names none runs
  at (`default`).
- `POST /v1/chat/completions`, `/v1/responses`, `/v1/messages` take
  `model` as `<provider>/<modelId>`, or a bare id with `?provider=<id>`.
- `POST /v1/{provider}/chat/completions|responses|messages` is the same,
  with `model` bare or qualified.
- `GET /api/requests?limit=N` (newest first) and
  `GET /api/requests/{requestId}` show past turns (ring buffer, 500).
- `GET /api/bifrost/model-parameters[?provider=<name>]` is a Bifrost
  model-parameters datasheet for every model, built from the same omp
  data; see [Bifrost](#bifrost-prod).
- `/`, `/app.js`, `/app.css` serve the UI (embedded from `public/`).

## Per-request controls

Query param wins over header.

- `account` / `x-omp-account`: `auto` (default), `any`, alias, email,
  or credential row id. `auto` uses the routing rules from
  `account-routing.yml` in the agent folder when set, else pi-ai
  selection.
  `any` uses pi-ai selection only. An explicit value pins that sign-in;
  an unknown value gives 400.
- `session` / `x-session-id` (also the standard keys pi-ai reads:
  body `prompt_cache_key`, `metadata.session_id`, headers `session_id`,
  `conversation_id`, `x-prompt-cache-key`, ...). When absent, the proxy
  links the turn to the prior turn it continues (`chain`), else starts
  a new id (`new`).

Account notes:

- pi-ai does not use a pinned sign-in when it has a rate-limit block
  for the model family (for example the Antigravity `counter:google`
  block). It selects a different sign-in, as OMP does. The
  `x-omp-account` response header always shows the sign-in that did
  the request.
- `auto` routing does not use sign-ins that model discovery shows
  without access to the model (Codex `accountAccess`).

## Thinking levels

The proxy picks each request's thinking level the way an omp session
does, so a client sees omp's levels and omp's defaults:

| Request names | Level used |
|---|---|
| An effort (`minimal` … `max`) | That effort, clamped to the model's efforts (`minimal` on a model without it runs `low`) |
| `auto` | omp's `auto`: the judge role (TypeSafe jev when signed in) classifies the user turn, capped at `xhigh`; `ultrathink` in the prompt jumps to the top tier |
| `none` / `off` / Messages `thinking: disabled` | Reasoning off; where the model cannot turn it off, omp runs its fallback level |
| Nothing | An explicit `defaultThinkingLevel` setting; else the model's catalog default (`thinking.defaultLevel`); else `high`. The setting wins so `auto` covers Cursor's fixed-tier models too (omp's own session start lets the catalog default win) |

- The selector goes in `reasoning_effort` (chat), `reasoning.effort`
  (Responses) or `output_config.effort` (Messages).
- `auto` classifies once per user turn. A tool-loop follow-up in the
  same session reuses that turn's level, as omp does.
- The `x-omp-thinking` and `x-omp-thinking-source` response headers and
  the request record's `thinking` field show the level used and why
  (`auto`, `explicit`, `default`).
- Settings come from the file named by `OMP_PROXY_SETTINGS`, a
  config.yml overlay with `defaultThinkingLevel`,
  `providers.autoThinkingMaxEffort` and the `judge` model role. Deploy
  writes it on prod from the orchestrator's omp config
  (`scripts/settings-overlay.ts`), so the proxy follows the fleet.

## Images

All three formats accept images in user messages and tool results:
chat `image_url`, Responses `input_image`, and Messages `image` with a
`base64` or `url` source.

- **Base64 (`data:` URL)**: the proxy treats it like an image pasted
  into OMP. It converts unsupported formats to PNG and resizes with
  OMP's `resizeImage` defaults (longest edge 1568 px, about 500 KB,
  shortest edge at least 200 px). The output is byte-for-byte the same
  as OMP's. Results are cached, so a resent history is not resized again.
- **`http(s)` URL**: the proxy sends the URL unchanged, without a
  resize, and the provider downloads the image. Some sites refuse
  provider downloaders (robots.txt), and the request then fails with
  the provider's error.
  - Antigravity (Gemini) needs the image type with the URL. The proxy
    sends the URL only when its file extension gives the type
    (`.png`, `.jpg`, `.jpeg`, `.gif`, `.webp`).
  - Cursor cannot take a URL.
  - For those cases the proxy downloads the image (30 s timeout, 20 MB
    limit) and treats it like a base64 image.
- `file_id` references are not supported (400).

pi-ai's wire parsers (checked on 18.4.3) lose URL images and every image
in Responses-format user messages; `src/images.ts` restores them.

## Build

One compiled file holds the proxy, both plugins and the UI. Build it on
the linux-arm64 dev host only; prod gets the binary.

```sh
bun install --frozen-lockfile
bun run build          # dist/omp-proxy (about 170 MB with the native library, linux-arm64)
bun run typecheck
```

`build` and `typecheck` first copy `omp-grok-build` and
`omp-account-routing` from the repo's `plugins/` into `vendor/`
(gitignored), so the proxy always compiles in the same plugin source that
deploy installs on the hosts.

The build marks `omp-legacy-pi-modules` as external. OMP's own build
generates that module so that plugins on disk can import OMP. The proxy
compiles its plugins in and never loads plugins from disk, so it does
not need it.

The binary needs no Bun on the target host, and carries OMP's native
library (`scripts/build.ts` embeds it the way omp's release binary does).
At start it unpacks the library to
`~/.omp/natives/<pinned version>/embedded-<hash>/`, the same directory the
`omp` of that version uses, and loading a library deletes the other
versions' directories. So the proxy and `omp` on one host must be the same
version, or each start deletes the other's library. Since omp 19.2, `omp`
no longer leaves a plain `pi_natives.linux-arm64.node` in that directory,
so a proxy built without the embedded copy cannot start.

## Deployment (prod)

`./scripts/deploy.sh` manages prod through the `omp-proxy` service entry in
`~/.paseo/fleet-hosts.json`. From a `linux-arm64` deploy host, it runs
`scripts/omp-proxy/deploy-prod.sh` when `scripts/omp-proxy`, `plugins/`, or the
`omp` release chosen for prod changes (or on `--force`). It builds the binary,
then on prod installs that `omp` release, the changed units from `deploy/`, swaps
`~/.local/bin/omp-proxy` (the old one stays as `omp-proxy.prev`), installs the
thinking settings overlay `~/.omp-proxy/settings.yml`, restarts
`omp-auth-broker`, then `omp-proxy` and `omp-grok-refresher`, checks `/healthz`,
and makes Bifrost resync its datasheets. `PASEO_PROD_HOST` is passed by deploy
from the inventory entry's `ssh` property.

Prod runs the broker, so the proxy uses the broker's own token file
`~/.omp/auth-broker.token`. One-time setup on a new prod host:

- `~/.omp-proxy/agent/account-routing.yml`: account aliases and routing
  (copy from the dev host). Without it, `auto` uses pi-ai selection and
  aliases do not resolve.
- `systemctl --user enable` for the four units, and `loginctl enable-linger`.

`omp-proxy.service` sets `PI_CODING_AGENT_DIR=~/.omp-proxy/agent`, so
the proxy keeps its caches out of the broker's `~/.omp/agent/agent.db`.

On prod the proxy listens on `127.0.0.1:4317` only. To use it from
another host, open an SSH tunnel:

```sh
ssh -N -L 4317:127.0.0.1:4317 prod   # then use http://127.0.0.1:4317
```

## Bifrost (prod)

Bifrost v2.2.5 (https://github.com/maximhq/bifrost) runs on prod in
front of omp-proxy. It gives a web UI with login and API keys.

- Binary: `~/.local/bin/bifrost-http` (linux-arm64, web UI built in),
  from `https://downloads.getmaxim.ai/bifrost/v2.2.5/linux/arm64/bifrost-http`.
- systemd user unit: `deploy/bifrost.service`. It listens on
  `127.0.0.1:8080`; Caddy fronts it.
- Data folder `~/.bifrost/` (mode 700): `config.json`, `config.db`,
  `logs.db`, and `credentials.txt` with the admin password and the API
  key.
- Provider `omp-proxy` (OpenAI type, base URL `http://127.0.0.1:4317`,
  without `/v1`) with one allowed model. Clients use the model
  `omp-proxy/opencode-go/muse-spark-1.3-contributor` and the header
  `Authorization: Bearer sk-bf-...`.
- Request logs are kept for 7 days.
- Model Settings → model parameters URL is
  `http://127.0.0.1:4317/api/bifrost/model-parameters`. Bifrost's own
  datasheet does not know the proxy's models (it only strips provider
  prefixes it knows, so `cursor/…` never matches) and does not read
  `/v1/models`. Without these rows Bifrost hides the reasoning control and
  cuts `reasoning_effort` to low/medium/high. Each row is tagged
  `provider: omp-proxy`, lists the model's efforts, and draws one
  Reasoning Effort control (Off, Auto, the efforts, omp's default
  preselected). The URL takes one source; the official rows already in
  `config.db` stay but no longer refresh, which is fine while
  `omp-proxy` is the only provider. Bifrost syncs it daily and on Force
  Sync; deploy forces a sync after each proxy restart.
- The rows are also the allowlist for Bifrost's `compat.should_drop_params`
  (on): Bifrost strips every request field a row does not grant. Rows grant
  `tools` and `tool_choice` (`supports_function_calling`,
  `supports_tool_choice`) for every model. `top_p` and `presence_penalty`
  are granted only on models where omp sends them upstream and the provider
  accepts them (see `sampling()` in `src/server.ts`). Rows never grant
  `stop`, `frequency_penalty`, `response_format` or `parallel_tool_calls`,
  because omp drops all four before the provider call.

Edits made in the Bifrost UI stay after a restart. If you edit
`config.json`, the changed sections replace the UI values at the next
start.

## Version pin

The three `@oh-my-pi/*` deps are pinned to one exact omp version. The binary
on prod must be built for the `omp` version on prod: the broker protocol and
the native library both change between releases.

Deploy chooses the `omp` release (see [docs/deploy.md](../../docs/deploy.md#omp-releases)).
When prod gets another release than this pin, the `prod` job runs `bump.sh` on a scratch copy and deploys the
result, so a release without an API break needs no manual step; it logs a
warning that the pin is behind, and you record the new pin with
`./bump.sh <version>` and a commit. When the scratch build fails (an API
break), the job fails before touching prod, and prod keeps running the
previous omp and proxy together. Fix the code, run `./bump.sh <version>`,
commit, and deploy.
