# Always-on VS Code Web (code-server)

Paseo's desktop **Open → VS Code Web** entry opens the current workspace folder in an in-app tab against a per-host code-server URL (`HostProfile.browserEditorUrl`). That tab reuses the browser webview with no address bar / toolbar (`BrowserRecord.chrome = "embedded"`).

## URLs used in this fork

Every host runs code-server on its inventory `codeServerPort` ([deploy docs](deploy.md#inventory-paseofleet-hostsjson)): 8765, except `prod`, where aside-broker holds 8765. The MacBook binds `127.0.0.1` (the app opens it locally), every other host its NetBird IPv4 address. Put the URL in Settings → host → **VS Code Web URL**:

| Host          | URL                          |
| ------------- | ---------------------------- |
| MacBook       | `http://127.0.0.1:8765`      |
| `iammvaibhav` | `http://100.123.178.38:8765` |
| `blrofc3`     | `http://100.123.36.124:8765` |
| `prod`        | `http://100.123.97.105:8775` |
| `dell-server` | `http://100.123.88.247:8765` |

Auth is `none` because the listeners are VPN/loopback-only.

## Install / service units

Artifacts live in `scripts/code-server/`:

- `install.sh <bind-addr>` — install/update the standalone binary, write `~/.config/code-server/config.yaml` for that address + settings, install the bridge extension and the Python language extensions, restart the service
- `sh.paseo.code-server.plist` — macOS LaunchAgent
- `paseo-code-server.service` — Linux user systemd unit
- `user-settings.json` — shared defaults (trust off, no welcome, hidden activity bar, language-server + watcher/search excludes)
- `paseo-bridge/` — the in-place file-open extension (see below)
- `sync-user-data.sh` — manual tool: rsync User/ + extensions/ from this machine to the remotes

Binary: standalone install under `~/.local/bin/code-server` (latest, or pin with `CODE_SERVER_VERSION`). Upstream does not publish every arch for every release — 4.131.0 has no `macos-arm64` tarball — so a failed binary update logs `Binary update FAILED` and keeps the installed binary instead of aborting; config, settings, and the bridge extension still deploy.

### Deploy / update (preferred)

`./scripts/deploy.sh` installs code-server on every host with `"code-server"` in its inventory `services`, including hosts without a checkout: deploy ships these files to `~/.local/share/paseo/kit` with a prebuilt `paseo-bridge.vsix` (targets have no `npx`). It reinstalls when `scripts/code-server` changes, or on `--force`. **User settings** from the deploy host's live `~/.local/share/code-server/User/settings.json` merge into the other Linux hosts on every deploy, without a restart: VS Code applies a changed `settings.json` live, and a restart would drop every open window's session. The repo `user-settings.json` is only a bootstrap fallback when no live file exists yet.

Or install one host directly (on that host):

```bash
./scripts/code-server/install.sh 127.0.0.1:8765        # the MacBook
./scripts/code-server/install.sh 100.123.97.105:8765    # a NetBird host: its own address
```

Workspace trust / Restricted Mode is disabled by default (`--disable-workspace-trust` on the service, plus `security.workspace.trust.enabled: false` in `User/settings.json`) so folders open in full mode.

Startup chrome defaults (also in `User/settings.json`):

- `workbench.startupEditor: "none"` — no Welcome tab
- `workbench.activityBar.location: "hidden"` — no activity bar
- `workbench.secondarySideBar.defaultVisibility: "hidden"` — no secondary side bar (chat/copilot panel)

There is no VS Code setting to start with the **primary** Explorer sidebar closed; close it once with ⌘B / Ctrl+B and that layout is remembered per folder.

## Desktop app wiring

1. Settings → each host → **VS Code Web URL** (values in the table above).
2. Restart Paseo once after setting URLs so Chromium picks up `--unsafely-treat-insecure-origin-as-secure` for those origins (needed for VS Code webviews/service workers over plain HTTP on VPN IPs). Origins are persisted under the app `userData` dir as `browser-editor-insecure-origins.json` and applied in `packages/desktop/src/features/browser-editor-origins.ts` before `app.whenReady()`.
3. Open a workspace → **Open** dropdown → **VS Code Web** → in-app tab at `http://…:8765/?workspace=<home>/.paseo/vscode/paseo.code-workspace` with the workspace swapped in (chrome-less; not a normal browser tab). See [Instant project switching](#instant-project-switching); a host whose daemon predates it gets `?folder=<workspacePath>`.

### File opens from Paseo

Settings → Editor → **Default file opener** decides where ordinary file opens go on a host with a **VS Code Web URL**: chat links, tool paths, Files sidebar clicks, Changes clicks, and paths outside the workspace (`/etc/hosts`, `~/.omp/…`). **VS Code Web** (the default) opens them in that host's code-server tab, shows it, and gives it keyboard focus; **Paseo** keeps them in Paseo's own file viewer and Changes diff, and Cmd+P stays Paseo's file search. **Open → VS Code Web** opens VS Code either way. The choice exists only in the desktop app; without the URL, on web, and on mobile, files open in Paseo. The setting is stored as `fileOpener`; the older `defaultFileOpener` key was ignored whenever a host had a URL, so it is not read.

- **Folders.** A folder link inside the workspace reveals the folder in VS Code's Explorer (the bridge sees a directory and runs `revealInExplorer`). A folder outside the workspace opens in the Paseo **Files** sidebar, rooted at that folder. A chat token is a folder link when it ends in `/` or has three or more plain segments (`packages/app/src`); an extension-less link is checked against the host's filesystem when you click it (`agent-stream/view.tsx`).
- **`~` paths** stay unexpanded in the app: only the host knows its home. The bridge expands them (`expandHomePath`).
- **Images and other non-text files** open the way an Explorer click does (`vscode.open`): image preview, a custom editor, or VS Code's own binary-file notice. The same goes for your `workbench.editorAssociations` (a `.md` file opens in Paseo's [Markdown preview](threads.md#markdown-previews) if you set that). A link with a line number opens the text editor at that line instead, because a custom editor has no line to go to.
- **Cmd+P / Ctrl+P** opens VS Code's own Quick Open while the file opener is VS Code Web. On a workspace, the app shell's `paseo/command-center.files` run dispatches `paseo/workspace.editor.quick-open` first (`packages/app/src/core-actions/internal/app-shell-runs.ts`); the workspace's handler (`screens/workspace/use-editor-quick-open-shortcut.ts`) shows the VS Code tab, focuses it, and asks the bridge to run `workbench.action.quickOpen`. With no VS Code URL the handler declines and Paseo's files command center opens. Inside the VS Code page the key never leaves VS Code: the browser keyboard policy carries `editorOrigins` and `editorPrefixes`, and the guest preload does not forward those keys from a page on one of those origins. **Cmd+O / Ctrl+O** works the same way inside VS Code (the bridge binds it to **Open File…**); outside VS Code it stays Paseo's Open project.
- **Tab keys.** Inside VS Code, Cmd+Shift+[ / ] stay VS Code's previous/next editor (`paseo/workspace.tab.previous` and `paseo/workspace.tab.next` are in `EDITOR_NATIVE_ACTIONS`, `packages/app/src/keyboard/internal/sources/electron-browser.ts`). Paseo's tab history (Cmd+[ / ]), the recently used tab (Ctrl+Tab, Ctrl+Shift+Tab), and the workspace switcher (no default key in the desktop app; bind one in Settings → Shortcuts) go the other way: they are in `EDITOR_PASEO_ACTIONS`, so the guest preload forwards them in the capture phase and VS Code never sees them. Ctrl+Tab therefore leaves VS Code for the tab you came from. VS Code's own Cmd+[ / ] (outdent/indent) and Ctrl+Tab editor switcher are unavailable inside Paseo; use Shift+Tab / Tab to outdent and indent.
- **Typing paths.** Quick Open opens an absolute or `~/…` path to a _file_, but it does not list folders. **Open File…** (Cmd+O inside VS Code) is the path browser: it expands `~`, lists a folder when you type `/`, and completes with Tab, on the host's filesystem.
- **Downloads.** Explorer → **Download…**, and the editor tab's context menu → **Download…** (contributed by the bridge, so an image can be downloaded from its own tab). The tab version reveals the file in VS Code's Explorer and runs `explorer.download`, because that command takes no argument and acts on the Explorer selection. It therefore works only for files inside a workspace folder; for any other file it says so and points to **Download** in Paseo's Files sidebar.

Implementation notes (easy to forget later):

- URL builder: `packages/app/src/workspace/browser-editor-url.ts`
- Open routing: `packages/app/src/workspace/open-file-in-browser-editor.ts` (`openBrowserEditorTab` / `tryOpenFileInBrowserEditor` / `runBrowserEditorCommand`, called from `workspace/use-workspace-browser-editor.ts`). Creates/reuses tabs with `chrome: "embedded"` so `BrowserPane` hides the toolbar.
- The persistent webview is shown while its tab is the **visible tab of its pane** (`BrowserPanel` passes `isWorkspaceFocused && useRetainedPanelActive()`), not only while its pane has focus.
- A page load is a main-frame `did-navigate` (a committed document), not `did-start-navigation`: a navigation that turns into a download (VS Code's **Download…**) starts but never commits, and the page stays. `did-start-loading` also fires for VS Code's own iframes (previews, extension webviews) with no `dom-ready` after it.
- While a window boots, nothing listens on the broker port yet and code-server's proxy answers **500** with its own page, not 503. The guest scripts (`buildBridgePostScript`) retry until a reply carries the bridge's boolean `ok`.
- code-server has no `?file=` query, and its `?payload` open map is read only at workbench startup. Files therefore open only through the bridge, never by loading a URL.
- The Changes and Diff panes name files relative to the **repository they show**, which is a nested one when the repository picker has one selected — not the workspace root that everything downstream resolves against. `resolveFileTargetPath` (`git/diff-pane.tsx`) re-anchors plain opens and add-to-chat, and `git/use-vscode-diff.ts` sends VS Code absolute paths. Miss that and every open in a nested repository targets a path that does not exist.
- A path that is not on disk gets a **404** from the bridge; the app toasts "File not found on the host". Opening it anyway would leave VS Code showing a blank editor named after the missing file, which reads like the open half-worked.
- **Changes** rows open three things. Their menu has **Open file** (the default file opener), **Open diff** (Paseo's Diff tab, scrolled to the file) and **Open diff in VS Code**; the last one needs the desktop app and a host **VS Code Web URL**, and **Open file in VS Code** joins it only while the default file opener is Paseo. A plain click in the sidebar opens VS Code's diff while the file opener is VS Code Web, and Paseo's Diff tab otherwise. In the Diff tab a click on a file header only folds the file.
- VS Code's diff compares the two versions the pane compares, for the repository the pane shows. The app sends the commit the daemon's own diff started from (`git/use-vscode-diff.ts`), so a base such as `main` is never resolved a second time with a different answer. **All changes** is merge base ↔ file on disk, **Uncommitted** is `HEAD` ↔ file on disk, **Committed** is merge base ↔ `HEAD`. The file on disk is the real file, so that side stays editable. The tab says `(diff vs main)`, `(diff vs HEAD)` or `(committed diff vs main)`; the plain file's tab is only the name, and both can be open.
- An added or deleted file has an empty side, and a renamed file's left side is its old path. When there is no content change to show (unchanged, only renamed, or a nested repository's own row), the bridge answers **422** with a `code` and the app says so instead of showing an empty diff.
- The diff does not use the git extension. `git:` URIs only resolve for a repository that extension has opened, and it never opens submodules here — `git.detectSubmodules` is off, and these superprojects exceed `git.detectSubmodulesLimit` anyway — so every SCM-backed command silently fails for exactly the files Paseo lists. The bridge serves read-only sides itself under its own `paseo-git:` scheme (`registerFileSystemProvider` in `extension.js`). Those URIs name a blob, not a ref: VS Code keeps what it read for a URI, so a tab on `HEAD` would show the old commit after the next one. Opening a file again after its versions moved replaces its earlier diff tab.
- `diffEditor.hideUnchangedRegions.enabled` (in `user-settings.json` and this Mac's live settings) makes those diffs open collapsed to the changed hunks instead of the whole file.
- The bridge reports a diff open as soon as the **tab exists** (`hasDiffTab`), never by awaiting `vscode.diff`. That command settles only once the diff has been _computed_, and VS Code caps its own algorithm at `diffEditor.maxComputationTime` (5s). Expect VS Code's own "diff algorithm was stopped early" notice on heavily rewritten files; that is its compute cap, not a failure.
- HTTPS is not required on VPN IPs **if** the insecure-origin allowlist includes those origins (see above). Tailscale Serve is optional, not required for this fork's setup.

## Theme

VS Code keeps its own color theme. In Paseo's glass theme (Mono in the macOS app) the browser pane injects a style into the VS Code page (`packages/app/src/desktop/browser/pane/browser-editor-glass.electron.ts`): regions become transparent, so the pane's own tint is the only layer; the command box, tabs, and rows get Paseo's washes; popups, sticky headers, and the minimap get the dense overlay fill, because text runs under them. It reads and writes no VS Code setting, follows the Appearance → Glass sliders, and goes away when you leave the glass theme.

- **Light VS Code themes stay opaque.** The glass is dark, so dark text on it would be unreadable.
- **A VS Code update can bring the blocks back.** 1.151 turned on a redesign ("modern UI") that paints the side bar, the tab strip, and the terminal through new color keys and `!important` rules. The style's selectors now carry an id's specificity, so new class-based rules cannot win, but a new color key or canvas still needs an entry. After a code-server update, run `node scripts/verify/run.mjs vscode-glass-theme --up`: it screenshots a private code-server without a page background and fails on any region that is mostly opaque.
- **Three canvases are out of CSS's reach.** The minimap, the overview ruler, and the terminal's WebGL renderer paint the theme background as pixels, so the script clears it as they draw.

## Snappy opens: preload + in-place bridge

Two mechanisms make VS Code Web feel instant (Electron desktop only):

**Preload.** When a workspace whose host has a VS Code Web URL becomes active, the app warms one chrome-less `<webview>` per code-server origin in the background. `workspace/preload-browser-editor.ts` is its only owner: it creates the webview, decides the URL it loads, and makes every bridge call to it. `BrowserPane` only shows it (it waits on `subscribePersistentBrowserWebviews` and never creates one), because a pane restored from a saved layout used to create the webview first, with the URL the record held from an earlier session: the window came up in the wrong mode, or a second window joined the first. The owner creates nothing until the saved browser records have loaded (it adopts the newest embedded record for the origin and removes the others) and the host has sent `server_info` (which says workspace or folder mode), so the window loads once. The webview is appended once to a permanent `document.body` wrapper. Opening, closing, resizing, and switching workspaces only change that wrapper's geometry; they must never detach or reparent the `<webview>`, because Electron recreates its guest `WebContents` when a webview leaves the DOM. Each workspace retains its own Paseo tab descriptor while inactive. Switching workspaces parks the guest and swaps the project in place (or re-roots it with `?folder=` on an older host) without closing editors, and the bridge restores that project's editor session when the user returns. Explicitly closing the VS Code Web tab is different: it asks the bridge to close that project's editors before parking the wrapper. Opens of files outside the workspace stay rooted at the active workspace.

**Calls go through one queue per window.** Switches, opens, and commands run one at a time, in order, and only on a page that has loaded and been put on the current project. An open never races the switch before it, and a click during a cold load waits for the load instead of failing. A failed call is reported (a toast with the reason) and never answered with a reload: a reload costs the window 3–9 s and all its editor state, and reloading after a failure used to turn one slow reply into a run of reloads.

**In-place file open and session restore (paseo-bridge).** Every VS Code window's `paseo-bridge` extension owns an ephemeral loopback worker that opens files in that window with `vscode.open`. Exactly one extension host also acts as the **broker** on `127.0.0.1:8766`; all workers heartbeat their port, workspace folders, workspace file, focus state, and start time to it. A request goes to the window of the page that made it (`selectPageWindow` in `extension.js`). An extension host outlives its page: after a reload the old one keeps heartbeating for minutes (hours after the Mac slept) with no page left to show an editor, and routing by folder and recency sent the first requests after every reload there, where they hung until they timed out. So the page names its window. Its first request sends the page's age, and only a worker that started after the page did can be its window; the reply names that worker (`window`), the page keeps it in `window.__paseoBridgeWindow`, and sends its id from then on. Whether a worker is alive is the heartbeat's call. The broker holds a request open for up to 60 s and answers 504 for a slow window without dropping it.

`POST /broker/open {path,line,column,folder,thread}` opens a file, at a [file thread](threads.md#vs-code-web) if one is named; a directory path is revealed in the Explorer instead. `POST /broker/command {folder,command}` runs one allowlisted command (`quickOpen`, `openFile`) in that window and does not wait for it, because Quick Open and the Open File dialog settle only when the user closes them. The extension saves each folder's open file tabs, editor groups, and active tab in VS Code extension global state whenever tabs change. After a `?folder=` load, the app calls `POST /broker/restore {folder}`; the new worker closes stale startup editors and reopens that saved session. `POST /broker/close-all {folder}` closes the project's editors and persists the session when Paseo closes its tab. Closing never touches an editor with unsaved changes: VS Code would ask whether to save, in a window nobody may be watching, and the call would wait on that question forever. If the broker exits, the workers elect a replacement and re-register automatically. Requests without page identity come from an app that predates it and are routed by folder (`COMPAT(bridge-page-routing)`).

The app calls the broker **same-origin** from the workbench page via code-server's built-in reverse proxy — `fetch("/proxy/8766/broker/open", …)` run through `webview.executeJavaScript` — so there is no new VPN-exposed port and no CORS/insecure-origin change. Keep `BROKER_PORT` in `extension.js` in sync with `CODE_SERVER_BRIDGE_PORT` in `packages/app/src/workspace/browser-editor-url.ts`.

The extension is plain CommonJS (no build step). **Copying the folder into `extensions/` is not enough** — code-server only loads extensions registered in `~/.local/share/code-server/extensions/extensions.json`, so a plain copy is silently ignored (`code-server --list-extensions` won't show it and nothing binds `8766`). `install.sh` therefore packages a `.vsix` with `vsce` and runs `code-server --install-extension …vsix --force`, then restarts the service (skip the whole step with `PASEO_SKIP_CODE_SERVER_EXTENSION=1`). It activates on `onStartupFinished` while a code-server window is open. Verify with `code-server --list-extensions` (expect `paseo.paseo-bridge`) and `curl http://127.0.0.1:8765/proxy/8766/health` while a window is open; health should report `paseo-bridge-broker`.

The same extension shows Paseo's threads on file lines: see [threads.md](threads.md#vs-code-web).

## Reloads and reconnects

The window reloads in these cases only:

- **App launch.** A cold load, about 9 s until the first file shows.
- **A project change on a host in folder mode** (no workspace file; see below).
- **The page left the workspace**, through VS Code's own Open Folder…: the next switch answers 409 and the app loads the workspace URL again.
- **The window's VS Code session is gone.** code-server restarted, or the client stayed away past the reconnection grace. VS Code ends its reconnect loop with a line ending "Will give up now!" (logged to the page console), or the bridge no longer finds the page's window (`windowLost`). The app reloads the page once and runs the interrupted open on the new page; the project's tabs come back with it.

code-server keeps a disconnected window's session for `reconnection-grace-time` (`install.sh` writes 7 days into `config.yaml`; the default 3 h was shorter than a night of the Mac asleep). A window that is gone for good does not hold its session that long: the next window that connects cuts the wait to 5 minutes. Deploy restarts code-server only when the binary, the bridge, or `config.yaml` change (an install from `scripts/code-server`); settings are pushed without a restart.

## Code navigation (Python / TypeScript)

Two different owners, and mixing them up is what makes navigation silently regress
after a deploy:

| Layer                                               | Owner                                       | Lives in                                                                                |
| --------------------------------------------------- | ------------------------------------------- | --------------------------------------------------------------------------------------- |
| Language extensions, host-agnostic editor keys      | **Paseo** — every host                      | `install.sh`, this Mac's `User/settings.json`, `scripts/code-server/user-settings.json` |
| Anything describing a repo's content or interpreter | **That repo** — only where it's checked out | e.g. stackmod's `pyrightconfig.json` + `scripts/setup-ide.sh`                           |

**Paseo installs the language servers, on every host.** A repo's `pyrightconfig.json` is
inert without a language server, and **Pylance is Microsoft-licensed and is not on Open
VSX**, so code-server can never install it. `deploy_language_extensions()` installs
`ms-python.python` + `detachhead.basedpyright` (the maintained pyright fork that _is_ on
Open VSX), `grep -qx` against `--list-extensions` making reruns a true no-op. Skip with
`PASEO_SKIP_LANGUAGE_EXTENSIONS=1`.

The installer owns this because running `sync-user-data.sh` manually
does `rsync -az --delete` on `extensions/` — pushing this Mac's set over the
remotes and wiping anything the Mac lacks. Installing from `install.sh` makes
that self-healing and a brand-new remote navigable out of the box. **Keep both
extensions installed on the Mac** too, or a user-data sync opens a
window where the remotes lose them.

**The settings push merges; it does not clobber.** `sync_code_server_settings_to_remotes()`
used to `rsync` this Mac's whole `settings.json` over every remote, so any key the Mac
lacked was _deleted_ there. That silently reverted stackmod's `make setup-ide` on every
deploy — including `python.defaultInterpreterPath`, without which basedpyright cannot find
the venv. It now reads the remote's current file, merges (`jq -s '.[0] * .[1]'`, so nested
`files.watcherExclude` / `search.exclude` objects merge key-by-key) and pushes the result.
The merge runs on the Mac, so no remote `jq` is required.

Consequences, both intended:

- This Mac stays authoritative for every key it **defines**; a remote's own host-level
  keys survive.
- Deploy can no longer **delete** a key from a remote. Removing a key here stops
  overriding it, it does not unset it. Unset it on the remote directly.

**Keep repo-shaped keys off the Mac.** They would be pushed to every host, where they are
wrong: `search.exclude: {"data": true}` tuned for stackmod's 94 GB `data/` dir would hide
`~/openalgo/data` on `iammvaibhav`, and `python.defaultInterpreterPath` is a Linux path
that no Mac should broadcast. Those belong to the repo, which merges them into its own
host's settings and is now preserved. Only host-agnostic keys go on the Mac and in
`scripts/code-server/user-settings.json` (the bootstrap fallback for a remote with no live
file yet) — merge them in, never hand-edit:

```bash
jq -s '.[0] * .[1]' ~/.local/share/code-server/User/settings.json patch.json > /tmp/x \
  && mv /tmp/x ~/.local/share/code-server/User/settings.json
```

`python.languageServer: "None"` earns its place there: `install.sh` now puts basedpyright
on every host, and this stops `ms-python` from starting its own (absent) server and
fighting it. Generic `files.watcherExclude` entries matter more than they look — the
watcher does **not** respect `.gitignore`, so an unexcluded build/cache dir gets fully
walked by the extension host.

Per-repo prerequisite, not Paseo's job: the venv a repo's `pyrightconfig.json` points at
(e.g. `~/.venvs/stackmod-ide`, created by that repo's `make setup-ide`) must exist on the
host.

## Browsing outside the workspace

The **Files** sidebar is not limited to the workspace. The folder menu at its top lists every ancestor up to `/`, and a chat link to a folder outside the workspace roots the view at that folder (`~/…` roots it at `~`). The root lives in the panel store (`explorerBrowseRootByWorkspace`, session-only), so a chat click can set it before the sidebar mounts. The server already accepts an arbitrary `cwd` and only sandboxes navigation _within_ it (`file-explorer/service.ts` `resolveScopedPath`). A file clicked there opens in VS Code Web by absolute path; the per-row **Download** action works as elsewhere.

Outside the workspace root the explorer state is keyed by the folder (`workspaceId: null` in `buildWorkspaceExplorerStateKey`). Every reader and writer in `FileExplorerPane` must use that same scope: when `useFileExplorerActions` kept the workspace key, listings for a parent folder landed under one key while the tree read the other, so every ancestor looked empty.

**Drop to upload:** drag local files onto the **Files** pane. The desktop app streams them to the host daemon via `file.explorer.write.request` + binary transfer frames (not SSH/scp). Writes are sandboxed to the explorer root and land in the selected directory (or its parent if a file is selected, else the root). Existing same-named files are overwritten.

## Instant project switching

Re-rooting the one VS Code window with a new `?folder=` is a full workbench reload: a new extension host, new language servers, and 3–7 s until the bridge answers again. A reload is not required. In a multi-root window (a `.code-workspace` file), `vscode.workspace.updateWorkspaceFolders` swaps any folder except the first one in place, with the same page and the same extension host. Changing the **first** folder reloads the page and starts a new extension host (measured: 3 of 4 swaps; swapping the second folder: 0 of 4), so folder 0 stays fixed and the project is folder 1. VS Code cannot hide a root folder, so folder 0 shows in the Explorer as **⚙ configs**.

Folder 0 is `~/.paseo/vscode/root`, which `install.sh` (`deploy_vscode_root`, run by `deploy.sh` on each host it deploys code-server to) fills with symlinks to the omp config (`config.yml`), the omp `agents/` folder, and `account-routing.yml`. A target missing on a host is skipped. Keep the list small: VS Code watches, searches, and follows symlinks into everything in a root folder. Leave `~/.paseo/config.json` out, because a running daemon writes back its in-memory copy on its next settings change.

How the desktop app uses it:

- The daemon sends its user's home in `server_info` (`homeDirectory`). The app opens `?workspace=<home>/.paseo/vscode/paseo.code-workspace` (`browserEditorWorkspaceFile`); `?workspace=` needs an absolute path, and `~` does not load. `install.sh` creates that file once with only folder 0; after that the bridge owns it, so a deploy never resets the open project.
- On a workspace change the app runs `POST /broker/switch {folder, workspaceFile}` inside the parked page (`switchProjectOnPage` in `packages/app/src/workspace/preload-browser-editor.ts`), queued with the window's other calls.
- After every page load (warm-up, load recovery, a session reload) the app asks for the current project again before any other call, because the page opens whatever project the file last held. The bridge answers at once when it already shows that project, and brings back the saved tabs in a window that has none.
- A switch keeps editors with unsaved changes open (see close-all above), so they show in the next project until you save or close them.
- Each switch restarts the TypeScript server (`restartTypeScriptServer`) before restoring tabs. A `?folder=` reload used to give every project a fresh tsserver; one server kept across in-place switches holds every project it has loaded, and a few checkouts of this monorepo hit `typescript.tsserver.maxTsServerMemory` and V8 aborts it ("The JS/TS language service crashed").
- Each workspace keeps its own tab for the one VS Code webview, so a pane may hide it only while it is the pane showing it (`hidePersistentBrowserWebview(browserId, owner)`). An unconditional hide let the outgoing workspace's cleanup park the webview right after the incoming workspace showed it, leaving an empty tab.
- The page URL carries no `?folder=`, so every bridge request names its project: the app sends the workspace directory as `folder` (`buildBridgePostScript`).
- The app stays on `?folder=` re-rooting when the daemon's `server_info` has no `homeDirectory`, and drops to it for the rest of the session only on an answer that says the host cannot switch in place: 404 (a bridge without the switch route), or 409 from a window that loaded the workspace URL yet has no workspace file open. A slow, failed, or booting switch (500, 503, 504) is not about the host; the next switch tries again. Falling back on those turned one slow reply into a reload on every project change for the rest of the session.

`scripts/code-server/multiroot-trial.sh` runs the same setup as a separate code-server (own port, user data, extensions, and bridge broker port through `PASEO_BRIDGE_BROKER_PORT`), so the live instance is not touched. `switch <dir>` calls the bridge's `POST /broker/switch {folder, workspaceFile}`. The bridge saves the old project's editor tabs, swaps the folder, and restores the new project's tabs, with no page load and the same extension host process. The reply and the bridge log carry a per-phase breakdown (`phases`) for a slow switch.

Per-project settings: a multi-root window applies only resource-scoped settings from a folder's `.vscode/settings.json` and ignores window-scoped ones. The bridge copies the project's settings file into the workspace settings on every switch and whenever the file changes, so all of it applies, as in a plain folder window. It removes only the keys it copied. Copied values have `${workspaceFolder}`, `${workspaceRoot}`, and `${workspaceFolderBasename}` replaced with the project itself (`resolveProjectFolderVariables`): in workspace settings of a two-folder window they are ambiguous and resolve against the fixed root, which would break stackmod's `python.defaultInterpreterPath`. Scoped `${workspaceFolder:name}` stays as written.

The bridge writes the folder and the settings into the `.code-workspace` file itself, in one write (`writeProjectIntoWorkspace`); VS Code watches that file and applies both. Do not switch through `updateWorkspaceFolders` plus `WorkspaceConfiguration.update`: each call rewrites and reloads the workspace file, 150–450 ms apiece, so a switch paid one cycle per settings key (measured 400–1,070 ms with two keys, 3 s on a busy window). With the single write a switch measured 230–420 ms, including to and from this repo.

## Syncing settings & extensions across the three hosts

code-server stores user data under `~/.local/share/code-server/` by default:

- `User/settings.json`, `User/keybindings.json`
- `extensions/`

**Native VS Code Settings Sync (Microsoft/GitHub login) does not work in code-server** — it is intentionally omitted from OSS builds. Copilot / GitHub sign-in is a separate auth flow and does **not** sync settings or extensions across hosts.

Practical options:

1. **rsync from whichever machine you just configured** (script included):

   ```bash
   ./scripts/code-server/sync-user-data.sh
   # or set CODE_SERVER_DATA=/path/to/share/code-server if not using the default
   ```

   Restart code-server on the remotes after a big extension sync (`systemctl --user restart paseo-code-server`).

2. **Git-backed User folder** — keep `User/settings.json` + `keybindings.json` in a private git repo and pull on each host. Extensions still need rsync or a scripted `code-server --install-extension` list.

3. **Syncthing** on `User/` + `extensions/` — live sync, but risky if three code-servers write the same files concurrently.
