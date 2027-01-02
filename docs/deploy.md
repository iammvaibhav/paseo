# Deploy

Paseo fleet deploy ships code changes from the shared `vaibhav/customizations` branch to every host in the inventory. Entry point: [`scripts/deploy.sh`](../scripts/deploy.sh), which runs [`scripts/deploy/main.ts`](../scripts/deploy/main.ts) on Node 22.

## Running deploy

```bash
./scripts/deploy.sh          # deploy what changed since each host's last deploy, to every host
./scripts/deploy.sh desktop  # only build and install the MacBook app (/Applications/Paseo.app)
./scripts/deploy.sh ios      # only build the iOS app on the MacBook and publish it to ios.thevm.space
```

Options:

- `--hosts a,b` — limit to specific inventory hosts.
- `--force` — redeploy unchanged components too.
- `--no-ios` — leave out the iPhone app. The next run without this option builds it.
- `--now` — switch as soon as every host is ready, without the [two-minute notice](#all-hosts-switch-together).
- `--omp-version x` — install exactly this omp release this once ([omp releases](#omp-releases)). Use it only when Vaibhav asks for it.
- `--pending` — only bring the MacBook what an earlier run could not ([below](#when-the-macbook-is-offline)).
- `--dry-run` — print the plan; make no commits, pushes, or host changes.
- `--commit "msg"` — commit uncommitted changes with this subject before deploying.
- `--merge-upstream` — merge `upstream/main` before pushing to `origin`.
- `--foreground` — stay attached in the terminal (default detaches).

### Execution model, logs, and lock

Deploy detaches into its own process session by default so cancelling an agent tool or closing your terminal cannot kill a run mid-flight.

An agent on the deploy host starts it over ssh: `ssh dev 'cd /data/paseo && ./scripts/deploy.sh'`. An agent's shell puts a syscall filter on every process it starts, detached ones too. When the deploy restarts this host's daemon, that agent dies, and the deploy dies with it at the next file it opens (`ENOSYS`, with no result line in `deploy.log`). An ssh session has no such filter.

- **Follow progress:** `tail -f ~/.paseo/deploy-logs/latest.log`
- **Run directories:** `~/.paseo/deploy-logs/run-<timestamp>/` contains `deploy.log` and per-host logs (`job-<host>.log`).
- **Concurrency:** `~/.paseo/deploy.lock` holds the active PID. A second run refuses to start while another deploy is active.

### Git rules

- Deploy runs only from `vaibhav/customizations`. It refuses other branches.
- Deploy owns pushing to `origin`. Worktrees merge locally into `vaibhav/customizations` via [`scripts/land-worktree.sh`](../scripts/land-worktree.sh); do not push to `origin` directly.
- A push deploys nothing, on any host. A push while a deploy runs does not change what that deploy ships.
- Uncommitted changes stop deploy unless `--commit "<subject>"` is passed.
- Merging `upstream/main` (`--merge-upstream`) stops on conflict with the merge left in progress. Resolve the conflict, commit, and rerun deploy. Deploy never invents commit subjects or resolves conflicts.

## Inventory (`~/.paseo/fleet-hosts.json`)

The inventory defines all fleet machines. See [`scripts/deploy/fleet-hosts.example.json`](../scripts/deploy/fleet-hosts.example.json) for the format:

- `name`: host identifier (`iammvaibhav`, `blrofc3`, `prod`, `dell-server`, `macbook`).
- `ssh`: SSH host alias from `~/.ssh/config`.
- `address`: NetBird IPv4 address.
- `dns`: NetBird DNS name.
- `hostnames` (optional): extra DNS names that resolve to the host, such as NetBird custom-zone records (`["paseo.thevm.space"]`). Names only, or a leading-dot pattern (`.example.com`); never `true` or `*`. Config sync merges `dns` plus these into the daemon's `daemon.hostnames`, the Host-header allowlist; without them the daemon answers `403 {"error":"Invalid Host header"}` to that name.
- `platform`: `linux-arm64`, `linux-x64`, `darwin-arm64`, or `darwin-x64`.
- `role`:
  - `builder` — has a checkout and builds packages locally.
  - `target` — has no checkout; receives pre-built tarballs from its `buildFrom` builder.
- `buildFrom`: for targets, the name of the builder that packages their runtime (e.g. `iammvaibhav` for `prod`, `blrofc3` for `dell-server`).
- `daemon`: `systemd` (Linux) or `desktop` (MacBook).
- `artifactDir`: directory on builders where tarballs stage.
- `codeServerPort` (optional, default `8765`): the port code-server binds. `prod` uses `8775` because aside-broker holds `8765` there. Deploy rewrites code-server's bind address from it on every code-server install, so a host bound to another port by hand moves back unless this says otherwise.
- `services`: what the host runs besides its daemon (below).

### Services

Every daemon host runs the same set, so agents behave the same wherever they land. Hosts without a checkout get them from the **kit**: deploy ships the files these services need (`scripts/code-server`, the stall check, `plugins/`, the verifier role, and a prebuilt `paseo-bridge.vsix`) to `~/.local/share/paseo/kit` and runs the installers from there.

| Service         | What it is                                                                                          | Runs on                                                                         |
| --------------- | --------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------- |
| `omp`           | [omp release](#omp-releases), in-repo plugins, verifier role                                        | every host except `prod`, whose omp `omp-proxy` updates in step with the broker |
| `code-server`   | VS Code Web on `codeServerPort` for **Open → VS Code Web** ([docs](code-server.md))                 | every host                                                                      |
| `stall-cron`    | per-minute stall check of this host's agents                                                        | every host                                                                      |
| `voice`         | Commander Voice node; npm-installs from the checkout. Opt-in: list it only on a host you want it on | none by default                                                                 |
| `macbook-watch` | brings the MacBook what a deploy could not ([below](#when-the-macbook-is-offline))                  | the deploy host                                                                 |
| `omp-proxy`     | omp auth broker, proxy, refresher (`scripts/omp-proxy/deploy-prod.sh`)                              | `prod`                                                                          |

On targets (`prod`, `dell-server`) deploy keeps dictation and voice mode off unless the host's config turns them on, so the daemon never downloads its local speech models (~765 MiB under `~/.paseo/models/local-speech`).

To add a host, add an entry to `~/.paseo/fleet-hosts.json` (write it atomically; give it a `services` list, or it runs only the daemon) and run `./scripts/deploy.sh --hosts <name>`. Only that host's daemon restarts; the other daemons get the new peer through `paseo daemon reload`. For new targets, deploy generates a daemon password and saves it to `~/.paseo/deploy.env`.

When a target moves to a new NetBird address, update its `address`/`dns` and run the same command: deploy sees the address differ from the one it recorded and restarts the daemon on the new IP. An unreachable host is reported as `UNREACHABLE (skipped)` in the log; the run still exits 0.

Linux daemons need a systemd user manager. A container whose PID 1 is not systemd (for example `tini`) cannot run them yet.

## Secrets (`~/.paseo/deploy.env`)

Secrets live in `~/.paseo/deploy.env` (`chmod 600`) on the deploy host:

- `PASEO_PASSWORD` — daemon auth password for the local host.
- `PASEO_HOST_PASSWORD_<HOST>` — peer passwords for remote hosts (e.g. `PASEO_HOST_PASSWORD_PROD`).
- `GITHUB_TOKEN` — optional GitHub token to raise rate limits when reading omp's release dates; falls back to `gh auth token`.

Deploy writes the peer passwords to each host's `config.json`, or to its `secrets.json` once `paseo daemon config move-secrets` has run there and on new hosts ([secrets outside config.json](data-model.md#secrets-outside-configjson)). An older release cannot read such a config: run `paseo daemon config move-secrets --undo` on the host before you put one back.

The Gemini key for [live voice](live-voice.md) is not a deploy secret: it lives in central config (`routingSecrets.geminiApiKey`, a vault reference), which every config sync copies to each host.

## Change detection

Each host stores component commits in `~/.paseo/deploy-state.json`. A component is redeployed only when files under its paths changed since that commit, or on `--force`.

Component paths live in [`scripts/deploy/plan.ts`](../scripts/deploy/plan.ts):

- `daemon`: server, CLI, client, protocol, relay, highlight, plugin packages, the lockfile, and patches. Changes to the deploy tooling itself (`scripts/deploy/**`) never restart a daemon.
- `app`: desktop package, daemon paths, and app UI paths.
- `ios`: app UI paths and client dependencies, plus `patches/`.
- `code-server`: `scripts/code-server`.
- `omp-proxy`: `scripts/omp-proxy` and `plugins/` (also redeploys when prod's omp version changes).

### Routine steps

Every deploy runs idempotent routine steps on selected reachable hosts:

1. **omp:** installs the [omp release](#omp-releases) this run chose, installs plugins from `plugins/`, and syncs the verifier agent role ([`scripts/set-omp-verifier-role.mjs`](../scripts/set-omp-verifier-role.mjs)).
2. **Services:** refreshes stall-cron and macbook-watch if listed in host services. code-server and voice reinstall only when their files change.
3. **code-server settings:** pushes the deploy host's live `~/.local/share/code-server/User/settings.json` merged with remote settings; restarts code-server only when settings changed.
4. **Config sync:** writes peer definitions and DNS hostnames, and enables the web UI on every reachable daemon, then runs `paseo daemon reload`.

Deploy never writes `daemon.appendSystemPrompt`. Flotilla owns it: the text is `bundles/paseo/append-system-prompt.md` in the Flotilla state (`prod:~/.config/flotilla/state`), editable in the Flotilla config UI. To change it, edit that file and run `flotilla apply paseo`; the bundle reloads every daemon. New agents, and agents that start, resume or reload after the apply, get the new text. Never set the text on a host.

### omp releases

A full deploy installs the newest stable omp release that was published at least 7 days ago, the same cooldown pnpm and uv have on every host. `omp update` can only take the newest release, so deploy runs the installer of the chosen release instead. `omp-proxy` is built from the version prod gets.

- A host never goes back: one with a newer omp keeps it until a newer release is old enough. Hosts can therefore differ for a while.
- When the release dates cannot be read, omp stays as it is on every host. The log says so, and the deploy goes on.
- `--omp-version x` installs exactly `x` on every host of that run, younger or older. A MacBook that is offline does not get it with its pending delivery, which follows the 7-day rule.
- The plan and the `ready` line name each change, such as `omp 19.7.1 → 19.8.6 (released 8 days ago)`. Pass it on before the switch.

## Build-once runtime layout

Deploy builds once per platform:

1. **Linux builders** (`iammvaibhav` linux-arm64, `blrofc3` linux-x64) build the server and web UI, then bundle a standalone runtime tarball via [`scripts/deploy/host/package-runtime.mjs`](../scripts/deploy/host/package-runtime.mjs).
2. **Linux targets** (`prod`, `dell-server`) receive the tarball over SSH, verified with SHA-256 checksums. Targets never clone the repository or run builds.
3. **Activation:** [`scripts/deploy/host/activate-runtime.sh`](../scripts/deploy/host/activate-runtime.sh) unrolls the runtime under `~/.local/share/paseo/releases/<release>`, atomically swaps the symlink `~/.local/share/paseo/current`, links `~/.local/bin/paseo`, updates the systemd user service `paseo-daemon.service`, and restarts the unit. Only the currently running release is retained on disk.

## All hosts switch together

A run has two halves. First every host prepares while its old version keeps running: builders build, targets receive and unpack their package, the MacBook builds Paseo.app. Then all of them restart at the same moment, instead of each one when its own build happens to be ready.

- Once the last host is ready, `deploy.log` says `ready: <hosts>; switching together in 120 seconds`. Use that time to tell people, and to note which agents are running on every host.
- Each host resumes the agents its restart stopped, and tells them that their last command may not have finished. Compare with your list afterwards.
- A host that fails or goes offline while it prepares is left behind; the others do not wait for it. A MacBook that goes offline gets the version [when it is back](#when-the-macbook-is-offline).
- A host that does not come up healthy fails alone. Roll that one back; the others stay.

The gate is [`scripts/deploy/gate.ts`](../scripts/deploy/gate.ts).

## MacBook desktop contract

The MacBook is a builder with `daemon: "desktop"`.

- [`scripts/deploy/host/desktop-app.sh`](../scripts/deploy/host/desktop-app.sh) builds unsigned Electron packages (`CSC_IDENTITY_AUTO_DISCOVERY=false pnpm run build:desktop`) while the old app keeps running, and installs them in a second call when all hosts switch.
- Before replacement, it copies `/Applications/Paseo.app` to `/Applications/Paseo (Orig).app` as a fallback.
- It stops running Paseo processes, deletes `/Applications/Paseo.app`, copies the new build into place, and opens the app.
- [`scripts/deploy/host/desktop-daemon.sh`](../scripts/deploy/host/desktop-daemon.sh) restarts the MacBook daemon only when daemon code changed. It snapshots running agents with [`scripts/deploy-nudge.mjs`](../scripts/deploy-nudge.mjs), restarts the supervisor worker via [`scripts/restart-local-daemon.sh`](../scripts/restart-local-daemon.sh), and nudges the snapshot so agents resume on the new worker.

### When the MacBook is offline

A run that includes the MacBook and cannot reach it, or loses it halfway (`exited 255`), notes its commit on the deploy host. `macbook-watch`, a systemd user timer that runs every two minutes, delivers exactly that commit once the MacBook answers, even when the branch has moved on. See what is pending with:

```bash
cat ~/.paseo/macbook-pending-deploy.json   # no such file: nothing is pending
```

- The next run that includes the MacBook replaces the note. A run without it (`--hosts prod`) adds nothing and leaves an older note alone.
- Delete the file to call the delivery off. `./scripts/deploy.sh --pending` delivers now instead of waiting for the timer.
- A delivery touches no other host. One that fails for another reason than the connection is repeated after 30 minutes. Its log is a normal run directory, and `~/.paseo/macbook-redeploy-watch.log` has a line for each start.
- When a step fails on a MacBook that is online in a run you started, nothing is noted: read the log, fix it, and deploy again.

## iOS app (ios.thevm.space)

Vaibhav runs the native iOS app sideloaded with a free Apple ID. When the `ios` component changed, the MacBook job runs [`scripts/deploy/host/ios-app.sh`](../scripts/deploy/host/ios-app.sh) after the desktop app: `expo prebuild --platform ios --clean`, `pod install`, an unsigned Release `xcodebuild archive`, then `Payload/Paseo.app` zipped into `~/paseo-ios-build/Paseo.ipa` (the previous build stays as `Paseo-previous.ipa`; build logs are next to it). It then publishes the `.ipa` with the Flotilla `ios-apps` skill to https://ios.thevm.space, which keeps only the latest build per app.

- The build number is the date and the quarter hour (`YYYYMMDDnn`), not the one `app.config.js` derives: that one is the same for every build of a Paseo version, and AltStore offers an update only for a higher number.
- The build must stay unsigned: AltStore re-signs it on install with the free Apple ID. Opening an `.ipa` from AirDrop or Files makes iOS install it unsigned, and it won't launch.
- **Install with AltStore** on the page is an `altstore://install?url=` link. AltStore only downloads over https, which is why the page sits behind prod's Caddy (DNS-01 certificate, NetBird source IPs only) instead of a plain NetBird port. The files live on dell-server in `~/ios-apps/www`, served by `systemctl --user status ios-apps`.
- AltServer-Linux on dell-server (`altserver.service` + `netmuxd.service`) installs and refreshes apps over home Wi-Fi, so the MacBook can sleep. It sends Apple a current macOS client identity (`/etc/systemd/system/altserver.service.d/client-info.conf`); with the anisette server's own `Mac OS X 10.12.6` identity Apple refuses sign-in with `-23782`.
- The MacBook needs Xcode's iOS platform component (`xcodebuild -downloadPlatform iOS`), CocoaPods (`brew install cocoapods`), and the `ios-apps` skill in `~/.agents/skills` (Flotilla's skills bundle). The script stops with the fix when one is missing.
- An archive takes about 10 minutes, so a UI-only deploy now runs that long on the MacBook.

## Recovery

### Restarting a Linux daemon

Linux daemons run under systemd:

```bash
systemctl --user restart paseo-daemon.service
systemctl --user status paseo-daemon.service
```

Agents run their commands in the unit's cgroup. The unit sets `OOMPolicy=continue`, so a command the kernel's OOM killer takes fails alone; systemd's default stops the daemon with it. The policy applies as soon as the unit file is reloaded (`systemctl --user daemon-reload`), without a restart.

### Rolling back

Hosts keep only the running release, so going back means shipping a new commit: revert the bad commit on `vaibhav/customizations` and deploy. Change detection redeploys exactly the components the revert touches.

```bash
git revert <bad-commit>
./scripts/deploy.sh
```
