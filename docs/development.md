# Development

## Prerequisites

- Node.js (see `.tool-versions` for exact version)
- npm workspaces (comes with Node)

## Running the dev server

```bash
pnpm run dev:server
pnpm run dev:app
pnpm run dev:desktop
```

Root checkout dev is intentionally split across terminals:

- `pnpm run dev:server` runs the daemon on `127.0.0.1:6768`.
- `pnpm run dev:app` runs Expo on `http://localhost:8081` and connects to the dev daemon.
- `pnpm run dev:desktop` runs its own Electron-flavored Expo server on the first free port from `8082` through `8089`. It never claims port `8081`.

Desktop dev launches its desktop-managed daemon with `PASEO_NODE_ENV=development`,
so development-only providers such as Mock Load Test are available. Packaged
desktop launches always force the daemon to production mode.

The web and desktop dev launchers pass the current Git branch to Metro as
`EXPO_PUBLIC_PASEO_DEV_BUILD_LABEL`. The expanded desktop sidebar shows it in
the titlebar row. Production builds leave the variable unset and show no label.

`pnpm run dev` is only a shorthand for `pnpm run dev:server`. Keep `127.0.0.1:6767` for the packaged app and production-style `~/.paseo` state.

## Experimental GPUI client

The opt-in [GPUI target](../packages/app/gpui/README.md) runs the existing React
Native app on macOS and Linux. Its contributor guide covers setup, the renderer comparison,
unsupported features, native checks, and experiments to pick up. It connects to
an already-running daemon and does not replace the Electron dev command.

## Nix desktop package

The flake exposes `packages.<system>.desktop` on Linux and macOS:

```bash
nix build .#desktop
```

Linux produces the `paseo-desktop` launcher and desktop entry. macOS produces
`Applications/Paseo.app` plus the `paseo-desktop` launcher. Both use the nixpkgs
Electron runtime and the checkout's built daemon, client, and renderer rather
than downloading a published desktop release.

### PASEO_HOME

`PASEO_HOME` is the directory that holds runtime state (agents, worktrees, workspace config, sockets, daemon log). Resolution rules:

- An empty or whitespace-only value counts as unset.
- The **server itself** (e.g. when launched by the desktop app or `pnpm run start`) defaults to `~/.paseo` (see `packages/server/src/server/paseo-home.ts`).
- **Repo dev scripts** default to `$ROOT/.dev/paseo-home`, where `$ROOT` is the current checkout or worktree root. This keeps all dev state scoped to the checkout instead of the packaged desktop app.
- **`pnpm run cli -- ...`** runs through the same dev-home wrapper as the dev scripts, so the in-repo CLI automatically targets the current checkout's `.dev/paseo-home` and configured dev daemon endpoint.
- **Paseo-created worktrees** seed `$PASEO_WORKTREE_PATH/.dev/paseo-home` from `$PASEO_SOURCE_CHECKOUT_PATH/.dev/paseo-home` by copying agent and project JSON metadata and configuration. Both this setup and `PASEO_DEV_SEED_HOME` use the same seeder, which disables `agents.resumeOnStartup` in the copied config. Startup repairs copied running records without resuming agents or sending recovery prompts. Runtime files, identities, sockets, and logs are not copied. Existing nonempty homes are left unchanged unless explicitly reset. Copied agents still reference the original provider sessions and working directories: manually prompting one reaches that real session.
- **This repo's worktree setup** also best-effort seeds `packages/app/ios` and the newest `.dev/ios-build` entry from the source checkout so iOS simulator services can reuse native project and Xcode cache state when it is safe enough to do so.

Override knobs:

```bash
PASEO_HOME=~/.paseo-blue pnpm run dev          # explicit home
PASEO_DEV_SEED_HOME=/path/to/home pnpm run dev # seed from a different source home
PASEO_DEV_RESET_HOME=1 pnpm run dev            # clear and reseed the derived worktree home
```

### Fast worktrees (shared pnpm store)

Worktree setup (`paseo.json` → `worktree.setup`) runs a plain `pnpm install` in every worktree. There is no custom node_modules-sharing script: pnpm keeps a single content-addressable store per machine (`pnpm store path`), so every worktree's `node_modules` links into the same on-disk package contents. A worktree on a branch with unchanged dependencies installs in seconds because nothing new needs to be fetched or written to the store; a worktree that changed dependencies only pays for the new or updated packages.

Ownership rule: each worktree owns its own `node_modules` — `pnpm install` in one worktree never touches another's. Change dependencies on the branch, then re-run `pnpm install` in that worktree.

Three things keep a worktree at about 0.3G of unshared files:

- **Patches never edit the store.** pnpm applies [dependency patches](#dependency-patches) at import and stores each patched package as its own entry, so the side-effects cache stays on: a package with a build script (`@shopify/react-native-skia`, `node-pty`, `electron-winstaller`) builds once per machine and every later worktree hardlinks the result. Editing files under `node_modules` by hand writes through the hardlink into the store and every other worktree; use `pnpm patch` instead.
- **npm is refused.** The root `preinstall` fails any install whose user agent is not pnpm. `npm ci` writes a private copy of every package (about 4G per worktree).
- **Worktrees start from the configured base.** A create that names no base starts from `worktree.warmPool.baseRef` when set, then the project's remembered base, then the repository default branch (as `origin/<default>` when that tracking ref exists). On this fork the base is `vaibhav/customizations`; a worktree cut from upstream `main` would run `main`'s setup, which is `npm ci`. A bare configured base resolves local branch first, then `origin/<base>`, in both the create path and the [warm pool](#warm-worktree-pool), so the claimed warm tree is already at its target and skips setup.

### Worktree git state

A worktree shares its whole repository with every other worktree: one object store, one ref database, one config, one hook set. Only `HEAD`, the index, `ORIG_HEAD`, `MERGE_HEAD`, `COMMIT_EDITMSG`, `logs/HEAD`, and the working files belong to the worktree that owns them. Everything under `refs/` does not.

So `refs/stash` is a **repo-wide** stack, not a per-worktree one, and git has no option to make it local. `git stash pop` with no argument pops `stash@{0}` — the newest entry pushed by any worktree — so in a repo with several live worktrees it applies a different ticket's changes, drops them, and leaves your own entry stranded further down the stack. `git stash pop` writes no `HEAD` reflog line either, so the damage leaves no trace in reflog history.

To get a clean tree, commit: `git commit -am "wip(<ticket>): <what>"`, then `git reset --soft HEAD~1` when you want the changes uncommitted again. When a stash is genuinely unavoidable:

```bash
git stash push -m "<ticket>: <what>"
git branch wip/<ticket> $(git rev-parse refs/stash)   # reachable, so a drop or gc cannot reclaim it
git stash list                                        # READ it, then address the entry by id
git stash apply stash@{N}                             # apply, never pop; drop only after verifying
```

A stash commit's `On <branch>` line records the branch `HEAD` was on in the worktree that ran the push, not the content the stash carries, so it cannot be used to attribute a stash to a ticket.

Dropped stashes are recoverable. Look before you give up:

```bash
git fsck --unreachable --no-reflogs | awk '$2=="commit"{print $3}' \
  | xargs git log --no-walk --format='%h %ci %s' | grep -E 'WIP on|On '
```

Dangling objects survive until a `git gc` runs after `gc.pruneExpire` (two weeks by default). Recover with `git stash store -m "<what>" <sha>` or `git checkout <sha> -- <paths>`.

### Daemon endpoints

- Stable daemon launched by the desktop app: `localhost:6767`.
- Root checkout dev daemon: `localhost:6768`.
- Root checkout Expo: `http://localhost:8081`.
- Root checkout desktop dev Expo: first free port from `8082` through `8089`.
- `pnpm run dev` (Windows): `localhost:6767` for the daemon.

In Paseo-managed worktree services, use the injected service environment rather than hardcoded root checkout ports.

### Expo Router

Route ownership, startup restore, and native blank-screen gotchas live in
[expo-router.md](expo-router.md). Read it before changing `packages/app/src/app`,
startup routing, remembered workspace restore, or active workspace selection.

### iOS simulator preview service

Paseo worktrees expose the native iOS dev app through the `ios-simulator` service in `paseo.json`. The service URL serves the simulator preview at `/.sim`, so the preview link is `${PASEO_URL}/.sim`.

**Prerequisites (macOS only).** The service shells out to the Apple toolchain, so beyond the `pnpm install` that worktree setup runs you must install:

- **Xcode** (the full app, not just the Command Line Tools) — install it from the Mac App Store, or from `developer.apple.com/download` for a specific version. It provides `xcodebuild` and `xcrun simctl`; accept its license and let first-run component installation finish before starting the service.
- **An iOS Simulator runtime with at least one iPhone device type**. Recent Xcode versions may not bundle a runtime — add one via Xcode → Settings → Components (older Xcode: "Platforms"). The service targets `iPhone 16 Pro` by default (override with `PASEO_IOS_DEVICE_TYPE`) and falls back to any iPhone; it fails with `No iPhone simulator device type is installed` when none exist.
- **Homebrew** — CocoaPods itself installs automatically: `expo prebuild` runs `pod install` on a cold worktree, and when the CocoaPods CLI is missing the runner installs it for you. It tries `gem install cocoapods` first and falls back to Homebrew (`brew install cocoapods`), so having Homebrew available lets that fallback succeed without a manual step.

`serve-sim`, Expo, and Metro come from `pnpm install`, and CocoaPods installs itself on the first prebuild as described above.

The service is designed for concurrent worktrees: it derives a deterministic simulator identity from the worktree path, uses the worktree's assigned `PASEO_PORT`, pins `serve-sim` to that simulator UDID, and only tears down that worktree's helper/simulator state. It must not rely on the globally booted simulator or any fixed Metro port.

Worktree setup best-effort seeds the generated iOS project and newest native build cache from the source checkout before the service runs. The service still validates the native project by running Expo prebuild and Xcode; the seed only avoids paying all setup/build cost from a cold worktree every time.

Starting the service must not create, focus, reveal, or leave behind macOS Simulator.app windows — a guard hides Simulator.app every 250ms, so the native window vanishes if you focus it. The user-visible surface is the interactive `/.sim` preview: a `serve-sim` stream (60 FPS MJPEG + a WebSocket control channel) that Metro mounts at `basePath: "/.sim"` (`packages/app/metro.config.cjs`) and that forwards taps and gestures, so first-launch prompts like "Open in PaseoDebug?" are answered there, not in the native window. Open the `${PASEO_URL}/.sim` link the service prints — not `serve-sim`'s raw stream port (`:3100`), which is view-only. Because the stream sits behind the daemon proxy it is convenient for remote viewing but laggy up close; for fast local dev at the Mac, use the native simulator path below.

**Troubleshooting.** If `xcrun simctl` fails with `unable to find utility "simctl"`, the active developer directory is still the Command Line Tools even though Xcode is installed. Point it at Xcode: `sudo xcode-select -s /Applications/Xcode.app/Contents/Developer`, then confirm with `xcrun --find simctl`.

### Running the iOS app on a local simulator

For fast, native, interactive iOS dev at the Mac — as opposed to the remote `/.sim` preview above — skip the service and build the dev client directly:

```bash
pnpm run ios        # → expo run:ios (packages/app): builds and launches the app in the real Simulator.app
```

`expo run:ios` starts its own Metro and gives you the normal Simulator.app window (full speed, native touch, no stream).

**Pointing the app at a daemon.** The client resolves its local daemon from `EXPO_PUBLIC_LOCAL_DAEMON` (`packages/app/src/runtime/host-runtime.ts`); when unset it falls back to `localhost:6767`, the production `~/.paseo` daemon. To target a worktree's dev daemon instead, set it on the build command:

```bash
EXPO_PUBLIC_LOCAL_DAEMON=localhost:${PASEO_SERVICE_DAEMON_PORT} pnpm run ios   # worktree daemon running as a Paseo service
EXPO_PUBLIC_LOCAL_DAEMON=localhost:6768 pnpm run ios                          # standalone `pnpm run dev:server`
```

The iOS simulator shares the Mac's loopback, so `localhost:<port>` reaches the host daemon directly.

**Gotcha — `EXPO_PUBLIC_*` is inlined into the JS bundle at Metro bundle time, not read at runtime.** Set it in the same shell that starts Metro. If the app still connects to the old daemon, Metro served a cached bundle; re-bundle clean with `cd packages/app && EXPO_PUBLIC_LOCAL_DAEMON=… npx expo start -c` and reload the app.

### Desktop renderer profiling

`pnpm run dev:desktop` starts Electron with Chromium remote debugging enabled so
renderer CPU profiles can be captured through CDP. By default it passes
`--remote-debugging-port=0`, so Chromium atomically asks the OS for an available
port and prints the selected DevTools endpoint. Set
`PASEO_ELECTRON_REMOTE_DEBUGGING_PORT` when a QA workflow requires a validated,
fixed port.

Desktop dev also scopes Electron `userData` to the current dev root. This prevents
desktop-only environment inherited by terminals opened inside Paseo from coupling
a new worktree instance to the parent desktop instance's profile or single-instance
lock.

The desktop workspace script `exec`s the dev runner so the terminal owns the runner
PID. Terminal shutdown reaches the runner as `SIGHUP`; the runner stops Metro and
asks Electron to quit through its normal app lifecycle. Do not add an npm wrapper or
detach Electron: either change leaves an orphan holding the worktree's single-instance
lock and broken output pipes.

With desktop dev running, verify the real BrowserWindow, titlebar clearance, fullscreen
transition, and 751-pixel settings split with:

```bash
pnpm --filter @getpaseo/desktop run verify:electron-cdp
```

The verifier reads the same `EXPO_PORT` and
`PASEO_ELECTRON_REMOTE_DEBUGGING_PORT` environment names as desktop dev. Set an
explicit remote-debugging port for verifier runs, and set both when testing an
isolated instance on non-default ports.

When running a dedicated Electron QA instance against a non-default Expo port, set
`EXPO_DEV_URL` explicitly. Desktop main defaults to `http://localhost:8081`, so
`PASEO_PORT=57928` alone starts Metro on 57928 but Electron still loads 8081.

### React render profiling

The app has a gated React render profiler in
`packages/app/src/utils/render-profiler.tsx`. Wrap the component boundary you want
to measure with `RenderProfile`, then open the app with `?renderProfile=1`. When
the query param is absent, `RenderProfile` returns children directly and records
nothing.

Captured samples are exposed on `globalThis.__PASEO_RENDER_PROFILE__`. Call
`globalThis.__PASEO_RESET_RENDER_PROFILE__?.()` after warm-up and before the
interaction you want to measure. If a memo comparator or subscription boundary
needs explanation, call `recordRenderProfileReasons(id, reasons)` while profiling;
reason counts are exposed on `globalThis.__PASEO_RENDER_PROFILE_REASONS__`.

Use this workflow for any render investigation:

1. Add stable `RenderProfile` boundaries around the suspected root and expensive
   children. Keep IDs specific enough to compare before and after.
2. Reproduce against real app state, not toy fixtures, whenever practical.
3. Record an idle baseline first. If idle is noisy, fix or account for that
   before optimizing the interaction.
4. Warm up the route, reset profiler samples, run the exact interaction, then
   compare `actualDuration`, render counts, and per-commit samples.
5. When a memo boundary still renders, record reasons before changing code. Do
   not guess from object identity alone.
6. Keep changes that move the measured profile. Remove probes or memo wrappers
   that do not move the number.

What this caught during the workspace tab investigation:

- A large apparent workspace cost was real interaction work, not daemon noise;
  the idle baseline stayed near zero.
- The expensive stream rerender was mostly prop identity churn from pane context
  callbacks and capability objects, not new stream data.
- Stabilizing provider actions at the pane boundary helped because every mounted
  panel consumes that context.
- Comparing value-shaped capability flags beat preserving object identity through
  unrelated stores.
- Some plausible fixes did not pay off: memoizing the tab row and composer draft
  object barely moved the profile, so they were removed.

Existing scenario script: workspace agent/terminal tab switching. Start Expo on
web, keep a daemon available, then run:

```bash
PASEO_PROFILE_SERVER_ID=<server-id> \
PASEO_PROFILE_WORKSPACE_ID=<workspace-path> \
PASEO_PROFILE_AGENT_ID=<agent-id> \
  pnpm --filter @getpaseo/app run profile:workspace-tabs
```

This script opens the app with `?renderProfile=1`, creates a temporary terminal
tab, switches between a real agent and that terminal, prints aggregated React
Profiler timings, then removes the temporary terminal. It is an example of the
workflow above, not the only way to use the profiler. Useful knobs:

```bash
PASEO_PROFILE_APP_URL=http://localhost:19010 # Expo web URL
PASEO_PROFILE_SWITCH_COUNT=1                # number of agent/terminal switch pairs
PASEO_PROFILE_SWITCH_WAIT_MS=250            # delay after each click
PASEO_PROFILE_IDLE_WAIT_MS=3000             # idle baseline before switching
PASEO_PROFILE_DUMP_COMMITS=1                # include per-commit profiler samples
```

For warm workspace switching, point the benchmark at an app backed by seeded
daemon state:

```bash
PASEO_PROFILE_APP_URL=http://localhost:19010 \
  pnpm --filter @getpaseo/app run profile:workspace-switching
```

The benchmark first warms `Cmd+1` through `Cmd+7`, then records a rapid seven-workspace
burst. It separately warms the three-entry workspace deck LRU and records `Cmd+1` through
`Cmd+3` without waits between keys. Both scenarios report keydown-to-activation latency and
React commits on the same browser clock. Set `PASEO_PROFILE_WORKSPACE_DIGITS`,
`PASEO_PROFILE_WORKSPACE_LRU_SIZE`, or `PASEO_PROFILE_WARM_QUIET_MS` to change the shape. Set
`PASEO_PROFILE_DUMP_COMMITS=1` to include the nested component breakdown for every commit.
Set `PASEO_PROFILE_RETAINED_REPEATS=5` to repeat the retained-LRU burst for a less noisy sample.
Set `PASEO_PROFILE_CPU_PATH=/tmp/workspace-switch.cpuprofile` to run a separate retained-LRU
capture after the latency scenarios and write a raw CDP CPU profile without contaminating their
timings.
Set `PASEO_PROFILE_TRACE_PATH=/tmp/workspace-switch.trace.json` to run another separate retained-LRU
capture and write a Chromium Performance trace with User Timing marks and screenshots. Open the
trace in the Chrome DevTools Performance panel. Set `PASEO_PROFILE_TRACE_INVALIDATIONS=1` only for a
focused invalidation capture; React Native's generated stacks make that mode highly intrusive.
Set `PASEO_PROFILE_TRACE_FOCUS=1` to include focus targets, durations, and JavaScript call stacks in
the scenario report. This mode wraps `HTMLElement.focus`, so use it only for diagnosis.

For the desktop Explorer sidebar toggle, run the app against the root checkout's daemon and use:

```bash
pnpm --filter @getpaseo/app run profile:explorer-toggle
```

The harness verifies port `6768`, opens the Paseo workspace, creates and warms the Explorer pane,
records an idle control, then measures settled and 50 ms burst Cmd+E toggles. It reports
input-to-DOM and input-to-paint latency, React commits, mounts, unmounts, and DOM mutations. Set
`PASEO_PROFILE_TRACE_PATH=/tmp/explorer-toggle.trace.json` or
`PASEO_PROFILE_CPU_PATH=/tmp/explorer-toggle.cpuprofile` for separate Chromium captures. Override
the app URL, daemon port, workspace, or server with the corresponding `PASEO_PROFILE_*` variables.

For sustained composer typing, run the paired composer-versus-textarea benchmark against a seeded
daemon:

```bash
PASEO_PROFILE_APP_URL=http://localhost:19010 \
  pnpm --filter @getpaseo/app run profile:composer-typing
```

The benchmark opens the first workspace, preserves its existing draft, and dispatches 300 printable
keys at a fixed 16 ms cadence without waiting for each key to paint. It measures renderer
`keydown` to the next paint opportunity, verifies that every character survived, alternates the
composer and plain-textarea control across three runs, then restores the original draft. The report
includes percentiles, frame coalescing, input processing, React work, long tasks, slow samples, and
Playwright dispatch lateness. Set `PASEO_PROFILE_TYPING_KEYS`, `PASEO_PROFILE_TYPING_CADENCE_MS`,
`PASEO_PROFILE_TYPING_REPEATS`, or `PASEO_PROFILE_WORKSPACE_DIGIT` to change the scenario. Optional
`PASEO_PROFILE_CPU_PATH` and `PASEO_PROFILE_TRACE_PATH` captures run separately after the latency
measurements so profiling overhead does not contaminate them.

For diff layout, two benchmarks share one corpus
(`packages/app/src/git/diff-document/benchmark-corpus.ts`: a real source file, a changelog with
600-character lines, generated code with ligature punctuation, and JSON). The node bench runs the
shared document model with the web and native measurers replaced by counters, so it reports how
many strings each backend would have to shape, which is the cost that survives the move to canvas
or Skia:

```bash
cd packages/app && npx vitest bench --project unit src/git/diff-document/model.bench.ts
```

The browser benchmark opens the same corpus as a working diff, toggles line wrap from the toolbar,
and reports pointer-down to painted latency, the longest main-thread task, and the `DiffDocument`
React commit time for cold and warm toggles, then scroll frame times in both modes:

```bash
cd packages/app && PASEO_DIFF_PERF_E2E=1 npx playwright test --project=browser \
  e2e/browser/diff-performance.spec.ts -g "toggling line wrap"
```

Set `PASEO_PROFILE_TYPING_SCENARIO=height-growth` to alternate `Shift+Enter` and printable input.
That report includes input and composer height changes plus React work grouped into composer,
stream, and ancestor/root scopes. Ancestor/root timings include descendant work because the Profiler
boundaries are nested. A printable key after an empty newline should not change either height.

### Preview Windows and Linux window controls on macOS

Desktop development can replace native macOS traffic lights with Paseo's custom controls:

```bash
PASEO_DESKTOP_WINDOW_CONTROLS=windows pnpm run dev:desktop
PASEO_DESKTOP_WINDOW_CONTROLS=linux pnpm run dev:desktop
```

The override is rejected in packaged builds. Restart the desktop process when changing it.

### Desktop macOS compositor watchdog

macOS display sleep can leave Chromium's GPU-process display link — the vsync
source that drives frame production — stuck on a stale display. The compositor
then stops producing frames and the window looks frozen: unresponsive to clicks
and keys even though the renderer and every process stay alive. It self-recovers
after a few minutes, which is too long for a foreground app.

`setupDarwinCompositorWatchdog`
(`packages/desktop/src/window/compositor-watchdog/index.ts`) guards against
this. It polls the renderer for frame production every couple of seconds and,
after a sustained stall while the window is visible and unlocked, restarts the
GPU process so Chromium rebuilds the display link. The probe is skipped while
the screen is locked or the window is hidden or minimized, since a window
legitimately stops producing frames then.

The watchdog deliberately leaves background throttling **enabled**. Calling
`webContents.setBackgroundThrottling(false)` would keep the compositor producing
frames non-stop, pinning ProMotion displays at 120Hz forever and draining the
battery while the app is idle — so do not re-add it. The probe's visibility
guards already prevent throttling from causing a false stall.

### Desktop Linux hidden-window fallback

On Wayland (seen on ChromeOS Linux) a window created with `show: false` can sit
forever without a single compositor frame: the renderer loads and runs, but
`ready-to-show` never fires, so the window is never shown and the app looks like
it did not start while every process is alive. `showWindowWhenReady`
(`packages/desktop/src/window/show-when-ready.ts`) shows the main window when
the document finishes loading if the event has not arrived. The fallback is
Linux-only; macOS and Windows keep waiting for `ready-to-show`.

Run the startup regression on Linux with an isolated display:

```bash
xvfb-run -a npm run test:e2e:window-startup --workspace=@getpaseo/desktop
```

### Daemon logs

Check `$PASEO_HOME/daemon.log` for daemon logs. The default level is `info`; set
`PASEO_LOG_LEVEL=trace` before launching the daemon when you need full provider,
session, and agent-manager traces for stuck-state debugging.

#### Turn lifecycle trail

Turn lifecycle and prompt latency log at `info`/`warn`, so a stuck spinner or a
late "thinking" indicator can be diagnosed from a normal `daemon.log` after the
fact. Two lines per turn; trace is not required.

| Line                                                | Level       | Read it for                                                                                                                   |
| --------------------------------------------------- | ----------- | ----------------------------------------------------------------------------------------------------------------------------- |
| `agent.prompt.dispatch` / `_slow`                   | info / warn | Phase breakdown from prompt receipt: `ensureLoadedMs` (cold provider resume), `setModeMs`, `startRunMs`, `totalMs`            |
| `agent.run.replace_cancelled_previous`              | info        | `cancelMs` — how long interrupting the previous turn took when you sent while busy                                            |
| `agent.turn.dispatched` / `_slow`                   | info / warn | `startTurnMs` — provider handshake before the agent shows as running. The spinner appears at the end of this                  |
| `agent.manager.turn.started`                        | info        | The turn Paseo believes it owns. `isForegroundEvent: false` means the provider started a turn Paseo did not                   |
| `agent.manager.turn.started_outside_foreground_run` | warn        | Turn-id desync. Only a terminal event with a matching-or-absent id can settle it                                              |
| `agent.manager.turn.completed` / `.canceled`        | info        | Proof the finished turn settled Paseo's lifecycle. **A spinner that never stops is diagnosed by its absence**                 |
| `agent.manager.turn.completed_held_for_replacement` | warn        | Terminal event arrived but `pendingReplacement` held the agent busy. If the replacement never starts, this is the stuck point |
| `omp.turn.idle_wait_abandoned_terminalizing`        | warn        | OMP's post-`agent_end` idle wait gave up; the terminal event was synthesized rather than lost                                 |

When everything stalls at once (every client, voice audio), look for `event_loop.freeze`. The daemon
writes one for each time its event loop stood still for more than 500 ms, with `startedAt`,
`durationMs` and `running`: stacks taken during the freeze, innermost function first. `atMs` is when
a stack was taken; after one long native call it shows what ran next. `wholeProcess: true` means no
thread ran, so the computer slept or the process got no CPU.

```bash
grep event_loop.freeze "$PASEO_HOME/daemon.log" | jq -c '{startedAt, durationMs, running}'
```

The periodic `ws_runtime_metrics` line carries `agents.running[]`: one row per
running agent with `agentId`, `hasForegroundTurn`, `hasTrackedRun`, and
`staleMs`. A live turn has a small `staleMs`; a zombie's is frozen at its last
stream event. This is how you name the stuck agent and its onset time:

```bash
grep ws_runtime_metrics "$PASEO_HOME/daemon.log" \
  | jq -c '{t:(.time/1000|floor|todate), running:.agents.running}'
```

The supervisor rotates `daemon.log`. Persisted `log.file.rotate` settings in
`$PASEO_HOME/config.json` win first. Without persisted config, the optional
`PASEO_LOG_ROTATE_SIZE` and `PASEO_LOG_ROTATE_COUNT` env vars override the
defaults. The default rotation is `10m` x `3` files everywhere.

#### Complete agent-start span (click to running)

When an agent feels slow to start, reconstruct the full span from the client
click to the lifecycle flip. The pieces live in `daemon.log` (create phases,
pool claim, turn start) plus two off-daemon sources: the omp process log
(`~/.omp/logs/omp.<pid>.log`, model/account init) and the Hindsight service
(docker logs on the host running it, recall cost).

One record per phase, all keyed by `agentId` or `cwd`:

| Line                                           | Level       | Read it for                                                                                                                                                                                                                                                                                        |
| ---------------------------------------------- | ----------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `client.loader.span`                           | info        | Client-side click→running total (`path`, `totalMs`, `startedAt`). Sent only when `features.loaderSpanReport` is advertised                                                                                                                                                                         |
| `creation.timing`                              | info        | One row per workspace/agent create request: `admissionWaitMs` (serial admission queue), `admitMs`, `receiptMs` (creation receipt writes), `provisionMs`, `agentMs`, `runMs`                                                                                                                        |
| `workspace.create.timing`                      | info        | Worktree workspace create: `planCwdMs`, `coreMs`, `provisionMs`, and `phases` with `core.*` (repo root, intent, warm `claim.*` steps or cold fetch/create) and `provision.*` (incl. `registry.persistMs` / `registry.notifyMs`)                                                                    |
| `workspace.mutation.slow`                      | info        | One session took ≥250ms to apply a workspace registry mutation (`observerMs`, `emitMs`); the registry write waits on every session                                                                                                                                                                 |
| `agent.create.session` / `_slow`               | info / warn | Create request total with `intentMs` + `createCommandMs` (session handler)                                                                                                                                                                                                                         |
| `provider.resolve_create_config` / `_slow`     | info / warn | `readyMs` — wait for the provider snapshot before mode resolution                                                                                                                                                                                                                                  |
| `agent.create.resolve_default_model` / `_slow` | info / warn | `modelResolveMs` — cold omp catalog fetch when the create carried no model                                                                                                                                                                                                                         |
| `agent.create.manager` / `_slow`               | info / warn | Phase split inside AgentManager.createAgent: `beforeHookMs` (plugin hook), `deleteStateMs`, `prepareMs` (session config incl. model), `clientReadyMs`, `launchContextMs`, `sessionMs` (pool claim), `register.*` (identity, timeline, runtime info, session state, persist, emit), `createdHookMs` |
| `omp.catalog.fetch` / `_slow`                  | info / warn | Catalog fetch split: `runtimeStartMs` (cold omp boot) vs `modelsMs` (model list RPC)                                                                                                                                                                                                               |
| `omp.runtime.acquire`                          | info / warn | Pool claim: `poolHit`, `claimMs`, `newSessionMs`, `setModelMs`, or cold `bootMs`/`totalMs`                                                                                                                                                                                                         |
| `agent.turn.dispatched` / `_slow`              | info / warn | `startTurnMs` — provider handshake before the agent shows as running                                                                                                                                                                                                                               |
| `agent.manager.turn.started`                   | info        | Lifecycle flip to running — what the UI loader waits for                                                                                                                                                                                                                                           |

Reconstruct with one grep over `$PASEO_HOME/daemon.log` (all lines carry
`agentId` except the provider-snapshot ones, which carry `cwd`):

```bash
AGENT=7c905568-275c-495b-81e5-26922384bc7f
grep -E "$AGENT|client.loader.span" "$PASEO_HOME/daemon.log" | tail -20
```

Then add the off-daemon legs for the same window:

- **omp process** (model/account init, first-prompt warm-up):
  `grep -E "account-routing|Computer tool" ~/.omp/logs/omp.*.log | grep "12:48"`
- **Hindsight recall** (per-prompt memory fetch): on the host running the
  Hindsight container, `docker logs hindsight --since <start> --until <end>` and
  read the `[RECALL omp]` block. The `Complete:` line carries total seconds.

Known cost shape (measured on this fleet): create request ~150-850ms (pool hit
~60ms; the rest is session work), hindsight recall ~200-570ms on the first
prompt of a fresh process (autoRecall), model-client/account init ~50-150ms,
then TTFT. A cold `resolve_default_model` (no model in the create request)
adds a full cold omp boot (~700ms) before the claim.

### Git process pressure

If Git refreshes consume too much CPU, disk, or antivirus capacity, especially on Windows, reduce
the daemon-global Git process limits in `$PASEO_HOME/config.json`:

```json
{
  "daemon": {
    "git": {
      "maxProcessesPerSecond": 5,
      "maxProcessConcurrency": 4
    }
  }
}
```

Reload the daemon with `paseo reload`. Environment-variable overrides still require a restart because
the launch environment remains authoritative. Lower values reduce machine pressure but make Git-backed workspace state and
Git RPCs wait longer. See [Git process limits](data-model.md#git-process-limits) for defaults,
semantics, and environment-variable overrides.

### Agent Tool Catalog Measurement

Measure the MCP `tools/list` payload that Paseo injects into agents with:

```bash
pnpm --filter @getpaseo/server run measure:agent-tools
```

The command reports compact JSON bytes, estimated tokens, field totals, largest
tools, and the browser-tools delta. It defaults to the agent-scoped catalog; use
`-- --scope=top-level` for the top-level catalog and `-- --json`
for machine-readable output.

## Worktree starting refs

A new worktree starts from the current branch's upstream, or the local branch when it has no
upstream. This keeps unpushed local commits out of new workspaces by default. The picker collapses
identical refs; divergent local or non-origin refs remain explicit, qualified choices.

The daemon sends the exact upstream ref because the remote and branch names cannot be inferred.
Worktrees retain that ref for comparisons and updates from base while exposing its branch name to
the UI. Merging into base requires a mutable local target: `origin/main` maps to local `main`, while
another remote fails closed until the worktree records an explicit local target. Older daemons omit
the optional field and retain the previous local-first behavior; older worktree metadata without the
exact ref also resolves through its stored branch name.

Worktrees inherit committed Git state only; uncommitted source-checkout changes are not copied.

### Warm worktree pool

The pool keeps `targetIdle` worktrees provisioned ahead of time, `worktree.setup`
included, so a new workspace only cuts its branch. Each warm tree lives at its final
path under `$PASEO_HOME/worktrees/<project hash>/<random name>`; a marker file in
`.paseo-warm/` beside it hides it from listings until a claim takes it. The claim runs
`git switch -c <branch>` in place and never moves the tree, so repos whose worktrees
carry submodules pool too. Directory names stay random; the workspace title and the
branch carry the task name.

A claim skips `worktree.setup` when the tree is still at the commit setup ran on and
the setup commands are unchanged. When the base ref moves, the pool provisions a tree
at the new tip and then retires the stale one; until then a claim of the stale tree
checks out the new base and reruns setup.

`worktree.warmPool.baseRef` is the git ref the warm pool cuts from (branch, tag,
or `origin/<branch>`). A bare branch name resolves to the local branch before
`origin/<branch>`, the same order a create uses, and a create with no named base
starts from it. Omitted, the pool uses the repository default branch.
Set this to the branch whose `paseo.json` setup the pool should run — a pool
built from `main` will run `main`'s setup, not the current checkout's.

```json
{
  "worktree": {
    "warmPool": {
      "enabled": true,
      "targetIdle": 1,
      "baseRef": "vaibhav/customizations"
    }
  }
}
```

## paseo.json service scripts

`worktree.setup` and `worktree.teardown` accept either a multiline shell script or an array
of commands. Both run sequentially.

Lifecycle commands run in the worktree through a stable script shell: `bash`
resolved from `PATH` on macOS/Linux, and PowerShell with `-NoProfile` on
Windows. They inherit the daemon environment plus Paseo's lifecycle variables;
login and interactive shell startup files are not loaded, and Bash's `BASH_ENV`
hook is unset. ACP single-string terminal commands use the same non-login Bash
behavior on macOS/Linux, but preserve their existing `cmd.exe /c` string semantics
on Windows. Service scripts are separate:
they launch in a terminal and receive the service environment described below.

Because the shell differs per platform, a lifecycle command that must run
everywhere cannot use POSIX-only syntax — `VAR=1 cmd` env prefixes, `$VAR`
expansion, `cp`/`rm`, or a `./scripts/*.sh` entrypoint all fail under PowerShell,
and `bash` is not guaranteed to exist on Windows. Put that logic in a Node script
that reads what it needs from `process.env` and invoke it as
`node ./scripts/<name>.mjs`. This repo's own setup does exactly that in
`scripts/seed-worktree-dev-state.mjs` and `scripts/seed-ios-native-cache.mjs`.

```json
{
  "worktree": {
    "setup": "npm ci\ncp \"$PASEO_SOURCE_CHECKOUT_PATH/.env\" .env\nnpm run db:migrate",
    "teardown": "npm run db:drop || true"
  }
}
```

Every `scripts` entry with `"type": "service"` receives these environment variables:

| Variable                    | Value                                                            |
| --------------------------- | ---------------------------------------------------------------- |
| `PASEO_SERVICE_<NAME>_URL`  | Local `http://localhost:<port>` URL for a declared peer service. |
| `PASEO_SERVICE_<NAME>_PORT` | Allocated port for a declared peer service.                      |
| `PASEO_URL`                 | Self alias for `PASEO_SERVICE_<SELF>_URL`.                       |
| `PASEO_PORT`                | Self alias for `PASEO_SERVICE_<SELF>_PORT`.                      |
| `HOST`                      | Bind host for the service process.                               |

`<NAME>` is normalized from the script name by uppercasing it, replacing each run of non-`A-Z0-9` characters with `_`, and trimming leading or trailing `_`. For example, `app-server` and `app.server` both normalize to `APP_SERVER`; that collision fails at spawn time with an actionable error.

`PORT` is not injected by default. If a framework requires `PORT`, set it in the command:

```json
{
  "scripts": {
    "web": {
      "type": "service",
      "command": "PORT=$PASEO_PORT npm run dev:web"
    }
  }
}
```

Service ports use OS ephemeral allocation by default. Set `worktrees.servicePorts` in
`$PASEO_HOME/config.json`, or replace it for one project with `worktree.servicePorts` in
`paseo.json`. The block accepts an inclusive `range` such as `"3000-4000"` or a `portScript`
executable. Since `portScript` is executed directly without a shell, it must point to a real executable (e.g., a binary or a script with a proper shebang like `#!/bin/sh`) rather than an inline shell command or shell pipeline. For inline shell commands or pipelines, wrap them in a small script. `portScript` runs in the workspace directory with four arguments: service name,
workspace ID, branch name, and worktree path. A missing branch is passed as an empty string. The same
values are available as `PASEO_SCRIPTNAME`, `PASEO_WORKSPACE_ID`, `PASEO_BRANCH_NAME`, and
`PASEO_WORKTREE_PATH`. The script must print one valid TCP port. Paseo trusts the external allocator,
so the port may already be bound. `portScript` takes precedence when both values are present.

## paseo.json commander instructions

Per-project instructions for whoever dispatches work into the project (the Commander role in `OPERATING.md`). Loaded from the **project root** (not each worktree) and returned as `commanderInstructions` on the project's `fleet_list_inventory` row, so a bot reads them before dispatching and applies them to model choice, spawn conventions, and the worker brief.

Resolution order:

1. `paseo.json` → `commander.instructionsFile` (path relative to the project root; must stay inside the root)
2. `paseo.json` → `commander.instructions` or top-level `commanderInstructions` (a relative file path if that file exists, otherwise inline text)
3. Default files: `COMMANDER.md`, `.paseo/COMMANDER.md`, `.paseo/commander.md`, `commander.md`

Missing files, empty or whitespace-only content, and a corrupt `paseo.json` fall through. Path traversal outside the project root is refused.

```json
{
  "commander": {
    "instructionsFile": "docs/COMMANDER.md"
  }
}
```

Or inline:

```json
{
  "commander": {
    "instructions": "Use omp/anthropic/claude-sonnet-5. Always run npm test before reporting done."
  }
}
```

Project Settings round-trips unknown `paseo.json` fields, including `commander`. There is no separate form field.

## Bundled daemon web UI

> The user-facing guide for this feature (enabling it, reverse proxy, TLS, tunnels, security) lives at [public-docs/server/web-ui.md](../public-docs/server/web-ui.md). This section is the contributor/build reference: how the artifact is produced, bundled, and excluded from desktop packaging.

The daemon can optionally serve the browser web client from the same HTTP server. This is disabled by default.

Enable it in persistent configuration:

```bash
paseo daemon config set features.webUi.enabled true
paseo daemon start
```

Or set the environment variable:

```bash
PASEO_WEB_UI_ENABLED=true paseo daemon run
```

Or persist it in `config.json`:

```json
{
  "features": {
    "webUi": {
      "enabled": true
    }
  }
}
```

When enabled, opening the daemon HTTP origin (for example `http://localhost:6767/`) serves the web app. The same HTTP server continues to serve `/api/*`, `/mcp/*`, and the WebSocket upgrade. Static files load without daemon bearer auth; API and WebSocket calls still enforce auth.

The served app auto-bootstraps a connection to the same origin, so opening `http://localhost:6767/` directly usually skips the Add Host step.

Build the artifact for packaging or measurement with:

```bash
pnpm run build:daemon-web-ui
```

This exports the normal browser web app (not the Electron-flavored desktop renderer) and copies it into `packages/server/dist/server/web-ui`, precompressing `.html`, `.js`, `.css`, and JSON assets as `.br` and `.gz`.

Measured bundle size for a standard Expo web export:

- raw: 10.77 MiB
- gzip: 2.55 MiB
- brotli: 1.93 MiB

`npm run build:desktop` runs the same `scripts/precompress-assets.mjs` over `packages/app/dist` before electron-builder copies it to `app-dist`, so the desktop-served UI also gets `.br`/`.gz` siblings.

The desktop-managed daemon disables the bundled web UI by default (`PASEO_WEB_UI_ENABLED=false`) because the desktop app already ships the renderer as `app-dist`. Shipping the same assets again inside `@getpaseo/server` would duplicate the ~10.8 MiB install. Desktop packaging also excludes `node_modules/@getpaseo/server/dist/server/web-ui/**` from the packaged app.

## Built workspace packages

Package imports resolve through package exports to compiled `dist/` output, not sibling `src/` files. This is true in local dev and in published packages: the app, daemon, CLI, and SDK consumers should all exercise the same runtime paths.

`pnpm run dev:server` builds the server-side workspace packages once, then keeps `@getpaseo/protocol` and `@getpaseo/client` fresh with TypeScript watch builds while the daemon runs. If you change protocol schemas or client code outside that watch workflow, rebuild the producer before trusting runtime behavior.

Use the named root build targets instead of remembering workspace dependency chains:

```bash
pnpm run build:client       # protocol -> client
pnpm run build:server-deps  # highlight -> relay -> protocol -> client
pnpm run build:server       # server-deps -> server -> cli
pnpm run build:app-deps     # highlight -> protocol -> client -> expo-two-way-audio
```

Use `pnpm run build:server` whenever you have changed any daemon/server-facing package and need clean cross-package types or runtime behavior.

The app Metro config disables Watchman and uses Metro's node crawler for exports. Keep that invariant unless you have verified production app exports on machines with and without Watchman installed; distro Watchman builds can differ in capabilities and change Metro's crawl behavior.

For tighter loops, you can rebuild a single workspace:

- Changed `packages/protocol/src/*` or `packages/client/src/*`: `pnpm run build:client`.
- Changed `packages/server/src/*`, `packages/cli/src/*`, `packages/relay/src/*`, or `packages/highlight/src/*`: `pnpm run build:server`.
- Changed app build dependencies: `pnpm run build:app-deps`.

## Local desktop builds (unsigned)

`pnpm run build:desktop` is wired for CI, where release signing credentials exist. Run it bare on a dev Mac and two things go wrong:

1. **Signing hangs or fails.** electron-builder auto-discovers whatever Apple identity is in the keychain (e.g. a personal "Apple Development" cert) and, because `electron-builder.yml` sets `notarize: true`, then stalls on notarization credentials that aren't set.
2. **An ad-hoc build with hardened runtime crashes at launch.** `hardenedRuntime: true` survives into ad-hoc-signed builds. Hardened runtime enforces library validation — every loaded framework must share the process's Team ID — and ad-hoc signatures have no Team ID, so dyld aborts loading `Electron Framework` with `mapping process and mapped file (non-platform) have different Team IDs` (SIGABRT at launch). Signed release builds never hit this because everything shares the real team.

For a personal, run-on-this-machine-only build, use the unsigned path (flags baked in):

```bash
CSC_IDENTITY_AUTO_DISCOVERY=false pnpm run build:desktop
```

Never forward `-c` flags through pnpm run layers (`pnpm run build:desktop -- -c...`): pnpm preserves the `--` separator when appending (npm strips it), so the flags arrive behind `--` and electron-builder silently ignores them — producing exactly the ad-hoc hardened crash above. That is how the 2026-09-09 desktop outage happened (PASEO-17's `npm` → `pnpm` conversion kept the old forwarding shape).

Output lands in `packages/desktop/release/` (DMG, zip, and the raw `mac-arm64/Paseo.app`). If the web app hasn't changed since a previous export, you can skip the Expo export and rebuild only the packaging step: `CSC_IDENTITY_AUTO_DISCOVERY=false pnpm --filter @getpaseo/desktop run build:unsigned` (it reuses `packages/app/dist`).

Rescuing an already-built app that has the hardened-runtime flag: `codesign --force --deep --sign - <path to .app>` re-signs everything ad-hoc without the flag.

Two install gotchas:

- **Never copy an unsigned build over the installed signed Paseo.app** (or vice versa). A file-level merge (`cp -R`, `ditto` onto an existing bundle, or replacing while running) leaves a bundle with mixed signatures, which crashes at launch with the same different-Team-IDs dyld abort. Install under a different name (e.g. `Paseo Test.app`) or delete the old bundle first.
- **Don't run two builds into the same `release/` directory concurrently.** electron-builder runs race on the output files and cross-contaminate artifacts.

### App-only changes (no daemon rebuild)

When a change only touches `packages/app` (UI components, styles, markdown rendering, etc.) and does not change any server/daemon/CLI/protocol code, skip the sync script entirely — the daemon doesn't need rebuilding or restarting.

Build and install the test app:

```bash
# Full build (Expo web export + Electron packaging):
CSC_IDENTITY_AUTO_DISCOVERY=false pnpm run build:desktop

# Install as "Paseo Test" alongside the signed production app:
cp -R packages/desktop/release/mac-arm64/Paseo.app "/Applications/Paseo Test.app"
```

If only Electron/desktop-wrapper code changed (not the web app), skip the Expo export and repackage from the existing `packages/app/dist`:

```bash
CSC_IDENTITY_AUTO_DISCOVERY=false pnpm --filter @getpaseo/desktop run build:unsigned
cp -R packages/desktop/release/mac-arm64/Paseo.app "/Applications/Paseo Test.app"
```

**How to tell:** if `git diff` only shows files under `packages/app/src`, `packages/app/package.json`, or root `package-lock.json` (new app deps), it's app-only. If any file under `packages/server`, `packages/cli`, `packages/protocol`, `packages/relay`, or `packages/highlight` changed, use the full sync script instead.

## Dependency patches

pnpm applies `patches/*.patch` itself: each one is listed under `patchedDependencies` in
`pnpm-workspace.yaml`, keyed by the exact `name@version`, and `pnpm-lock.yaml` records its hash.
pnpm patches the package while importing it and stores the result as a separate store entry, so
the shared store's unpatched files are never edited. Also list every patched package under
`allowBuilds`: pnpm reuses the stored patched copy only for packages whose build is allowed, and
otherwise copies and re-patches the whole package in every worktree. An unused key or a patch that no longer
applies fails the install; when you upgrade a patched package, regenerate its patch and rename
the key.

To add or change a patch:

```bash
pnpm patch <name>@<version>            # prints a scratch directory holding the package
# edit the files in that directory
pnpm patch-commit <scratch directory>  # writes patches/, the yaml key and the lockfile
```

To start from an existing patch, `pnpm patch` applies it to the scratch copy first. A header
comment above the first `diff --git` line survives `pnpm install`, but `pnpm patch-commit`
rewrites the file, so copy the header back. Patch every build the consumers use: Metro resolves the `react-native` field of a package
(`src/*.ts` for `react-native-svg`), while Node and Vitest resolve `main`/`module`
(`lib/commonjs`, `lib/module`). Patching only `lib/` leaves the app bundle unfixed.

## Dependency overrides and workspace tooling

Root `package.json` `overrides` pin one Expo SDK across the tree (`expo`, `expo-router`,
`react-native`, …). npm does not apply those overrides to packages it places under a
workspace's own `node_modules`. When `expo-module-scripts` was declared in
`packages/expo-two-way-audio`, npm nested it there and its `jest-expo` peer `expo@*` resolved to
a second, newer Expo SDK and React Native: 200+ duplicate packages nothing imported (#7730).
Declare tooling that peer-depends on `expo` or `react-native` in the root `devDependencies`,
where the overrides apply; workspace scripts still find the binary through the root
`node_modules/.bin`.

## Dependency signature audit

The [pre-release dependency checks](release.md#pre-release-dependency-checks) include
`pnpm audit signatures`. The command verifies registry signatures and, for packages published
with provenance, fetches
`/-/npm/v1/attestations/<name>@<version>` from the registry. Cloudflare caches that document
for a year. An edge that cached it in the seconds before the registry attached the publish
attestation keeps serving a document with only the provenance bundle, and npm fails with:

```
npm error code EMISSINGSIGNATUREKEY
npm error <name>@<version> has attestations but no corresponding public key(s) can be found
```

The same package's registry signature verified a moment earlier with the same keys, so the
key list is intact. The failure names one package and depends on which Cloudflare edge serves
the cached attestation.

To confirm, fetch the URL from several regions and compare `content-length`, the `cf-ray` colo
suffix, and the number of `attestations` entries (#7730 has the probe). To fix, remove or
replace that version in the lockfile. If the dependent’s range cannot be changed, pin a clean
version in root `overrides`. Report the URL to npm so they purge it.

A lockfile regeneration is itself how new bad versions enter: the pkijs fix re-resolved the
electron-builder tree and pulled in `semver` 5.7.3 and 6.3.2, published two days earlier, and
5.7.3 then failed the same way. After editing `overrides` in `pnpm-workspace.yaml`, run
`pnpm install --lockfile-only` and check that the changed resolutions in `pnpm-lock.yaml` are
only the ones you meant.

Key a parent-scoped override by the child's range (`tiny-async-pool>semver@^5: 5.7.2`) so only
edges that request a matching range are replaced, and a dependency that needs a different major
keeps its own resolution.

## ACP provider catalog versions

The in-app ACP provider catalog pins package-runner entries (`npx`, `npm exec`,
and `uvx`) to exact package versions. Run the drift checker regularly — and
before releases — so catalog installs do not sit on stale agent versions:

```bash
pnpm run acp:version-drift        # report stale/non-exact package pins
pnpm run acp:version-drift:check  # same, exits non-zero on drift
pnpm run acp:version-drift:update # rewrite catalog pins to latest exact versions
```

The checker updates only package-runner catalog entries. Providers that use a
preinstalled binary such as `opencode acp`, `cursor-agent acp`, or `goose acp`
are reported as skipped because their versions are owned by the user's local
install.

## CLI reference

Use `pnpm run cli` to run the in-repo CLI from source (`npx tsx packages/cli/src/index.ts`). The script wraps the CLI with `scripts/dev-home.sh`, so it automatically uses this checkout's `.dev/paseo-home` and dev daemon endpoint unless you pass an explicit override. The globally installed `paseo` binary on macOS is a symlink into the installed Paseo desktop app, not this checkout — use it to drive the desktop's built-in daemon, but use `pnpm run cli` when you want to talk to the CLI you are editing.

Canonical automation uses `paseo project create/ls/rename/delete` and `paseo workspace create/ls/rename/archive`. Detach remains an explicit user lifecycle action rather than an agent tool. `paseo run --new-workspace local|worktree` composes workspace creation with agent creation. The old `paseo worktree` and `paseo run --worktree` forms are hidden compatibility aliases.

```bash
pnpm run cli -- ls -a -g              # List all agents globally
pnpm run cli -- ls -a -g --json       # Same, as JSON
pnpm run cli -- inspect <id>          # Show detailed agent info
pnpm run cli -- logs <id>             # View agent timeline
pnpm run cli -- agent open <id>       # Focus an existing agent in Paseo Desktop
pnpm run cli -- daemon status         # Check daemon status
pnpm run cli -- clone owner/repo --dir ~/workspace # Clone GitHub repo and register project
```

`attach <id> --json` (or `--format json` / `-o json`, including `agent attach`)
streams compact NDJSON: one full received timeline item per line, first all
projected history, then live items until SIGINT, SIGTERM, or a closed stdout reader.
Empty history emits no stdout. Non-timeline events such as permission requests
are excluded; use `permit ls` for pending permissions. For a finite snapshot,
use `logs <id> --json`, which emits `{agentId, items}`.

Attach notices and diagnostics go to stderr in JSON mode; keep stderr separate
when parsing stdout. History is projected and live items can be fragments or
updates. The stream is not gap-free or exactly-once: replacement invalidates
earlier output, and reconnection may miss events. Watch stderr for these notices
and use `logs --json` for a fresh snapshot after a discontinuity.

Use the global `--host` option to point the CLI at a different daemon:

```bash
pnpm run cli -- --host localhost:7777 ls -a
pnpm run cli -- --host ssh://user@host ls -a
```

Set `PASEO_HOST` to use the same target across invocations. An explicit
selector overrides both environment selectors. With both `PASEO_HOME` and `PASEO_HOST` set, pass an explicit selector. See [CLI target selection](../public-docs/cli.md#selecting-a-daemon).

In an SSH URI, the URL port is the SSH server port. The remote daemon defaults to `127.0.0.1:6767`; use `?daemonPort=7777` to override it. The transport runs non-interactively through the local OpenSSH client and never installs, starts, or configures the remote daemon. User-facing setup and troubleshooting live in [public-docs/server/remote-access.md](../public-docs/server/remote-access.md#ssh).

Desktop integrations can focus an existing agent without creating one or
sending a message. Use `paseo://h/<server-id>/agent/<agent-id>`, or run
`paseo agent open <agent-id>`. The CLI reads the local daemon's server ID by
default; pass `--server <server-id>` when targeting another server.

## Agent state

Agent records live in the `agents` table of `$PASEO_HOME/paseo.db`. See
[data-model.md](data-model.md#1-agent-record).

Find an agent by ID:

```bash
sqlite3 -readonly $PASEO_HOME/paseo.db "SELECT record_json FROM agents WHERE id = '{agent-id}'"
```

Find by content:

```bash
sqlite3 -readonly $PASEO_HOME/paseo.db "SELECT id FROM agents WHERE record_json LIKE '%some title text%'"
```

## Provider session files

Get the session ID from the agent record (`persistence.sessionId`), then:

**Claude:**

```
~/.claude/projects/{cwd-with-dashes}/{session-id}.jsonl
```

**Codex:**

```
~/.codex/sessions/{YYYY}/{MM}/{DD}/rollout-{timestamp}-{session-id}.jsonl
```

## Testing with Playwright MCP

Point Playwright MCP at the running Expo web target. For root checkout dev, `pnpm run dev:app` reserves `http://localhost:8081`. For Paseo-managed worktree app services, use the service URL or port shown by Paseo for that worktree.

Do NOT use browser history (back/forward). Always navigate by clicking UI elements or using `browser_navigate` with the full URL — the app uses client-side routing and browser history breaks state.

## App web deploys

`packages/app` exports a single-page Expo web app and deploys the `dist/`
directory to Cloudflare Pages with `pnpm --filter @getpaseo/app run deploy:web`.

PWA install metadata lives in `packages/app/public/manifest.json` and is linked
from `packages/app/public/index.html`. Keep the install icons in `public/` so
Cloudflare serves them from stable root URLs after `expo export`.

Do not add service-worker caching casually. Paseo is a live control surface for
agents, and an aggressive service worker can strand installed users on stale web
code. If offline behavior becomes a product requirement, add it deliberately
with an update strategy and test the installed-app upgrade path.

## Expo troubleshooting

```bash
npx expo-doctor
```

Diagnoses version mismatches and native module issues.

## Typecheck

Always run typecheck after changes:

```bash
pnpm run typecheck
```

Every `tsc` and `tsgo` leaf in the package scripts runs through `scripts/cpu-slot.sh`, which holds a machine-wide `flock` under `/tmp/paseo-cpu-slot-<slot>.lock`. Each run takes about a core and 1–4 GB, and several worktrees on a 4-core host used to run them all at once, pinning the CPU and pushing the box into swap. Now at most one typecheck and one build run at a time across every worktree; the rest print `cpu-slot: waiting for the '<slot>' slot` and queue. A run that looks stuck after that line is waiting its turn, not hung.

Wrap only leaf compiler invocations. `flock` is not reentrant across processes, so a wrapped script that calls another wrapped script deadlocks. Watch-mode scripts stay unwrapped because they never release the slot. Hosts without `flock` (macOS) run unqueued.
