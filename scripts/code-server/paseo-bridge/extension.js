const http = require("node:http");
const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");
const { execFile } = require("node:child_process");
const { PaseoComments } = require("./comments");
const { PaseoMarkdownPreviews, sourceLinesPlugin } = require("./markdown-preview");

const HOST = "127.0.0.1";
// The trial instance in multiroot-trial.sh sets its own so it never registers
// with the live code-server's broker.
const BROKER_PORT = Number(process.env.PASEO_BRIDGE_BROKER_PORT) || 8766;
// How long the broker holds a request open while a window works on it. Whether a
// window is alive is the heartbeat's call (REGISTRATION_TTL_MS), never this: a
// slow window (a large file, a switch restoring many tabs) is not a dead one.
const WINDOW_REQUEST_TIMEOUT_MS = 60_000;
// How long a diff open waits for its tab to appear (see openDiffInEditor).
const DIFF_TAB_TIMEOUT_MS = 30_000;
const HEARTBEAT_INTERVAL_MS = 1000;
const REGISTRATION_TTL_MS = 10_000;
const SESSION_VERSION = 1;
/** URI scheme for one git revision of one file (the read-only side of a diff). */
const GIT_REVISION_SCHEME = "paseo-git";

let workerServer = null;
let brokerServer = null;
let brokerCandidate = null;
let brokerStarting = false;
let heartbeatTimer = null;
let registerSoonTimer = null;
let windowStateDisposable = null;
let workspaceFoldersDisposable = null;
let gitRevisionDisposable = null;
let sessionDisposables = [];
let extensionContext = null;
let sessionSavePromise = Promise.resolve();
let sessionSaveRequested = false;
let restoringSession = false;
let sessionPersistenceReady = false;
let comments = null;
let previews = null;
let workerPort = null;
let workerId = null;
let workerStartedAt = null;
let registrationSequence = 0;
const brokerRegistrations = new Map();

function writeLog(line) {
  try {
    const os = require("node:os");
    fs.appendFileSync(
      path.join(os.homedir(), ".local", "share", "paseo-bridge.log"),
      `${new Date().toISOString()} pid=${process.pid} ${line}\n`,
    );
  } catch {
    // Logging must never break the bridge.
  }
}

function sendJson(res, status, payload) {
  res.writeHead(status, {
    "Content-Type": "application/json",
    "Access-Control-Allow-Origin": "*",
    "Access-Control-Allow-Methods": "GET,POST,OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type",
  });
  res.end(JSON.stringify(payload));
}

function sendOptions(res) {
  res.writeHead(204, {
    "Access-Control-Allow-Origin": "*",
    "Access-Control-Allow-Methods": "GET,POST,OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type",
  });
  res.end();
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let body = "";
    req.on("data", (chunk) => {
      body += chunk;
      if (body.length > 64 * 1024) {
        reject(new Error("request body too large"));
        req.destroy();
      }
    });
    req.on("end", () => resolve(body));
    req.on("error", reject);
  });
}

function positiveIntegerOrNull(value) {
  return Number.isInteger(value) && value > 0 ? value : null;
}

// Chat links and typed paths use `~`; only this host knows what it expands to.
function expandHomePath(target, homeDir = require("node:os").homedir()) {
  if (target === "~") {
    return homeDir;
  }
  return target.startsWith("~/") ? path.join(homeDir, target.slice(2)) : target;
}

/**
 * Which window a request from a VS Code page is for: the page's own. `windowId`
 * once a reply has told the page which window it has, `pageAgeMs` before that.
 * See selectPageWindow.
 */
function parsePageIdentity(parsed) {
  const identity = {};
  if (Number.isFinite(parsed.pageAgeMs) && parsed.pageAgeMs >= 0) {
    identity.pageAgeMs = parsed.pageAgeMs;
  }
  if (typeof parsed.windowId === "string" && parsed.windowId.trim()) {
    identity.windowId = parsed.windowId.trim();
    identity.windowStartedAt = Number.isFinite(parsed.windowStartedAt) ? parsed.windowStartedAt : 0;
  }
  return identity;
}

function isPageRequest(payload) {
  return payload.windowId !== undefined || payload.pageAgeMs !== undefined;
}

function parseOpenPayload(body) {
  let parsed;
  try {
    parsed = JSON.parse(body);
  } catch {
    return { error: "invalid json" };
  }
  const filePath = typeof parsed.path === "string" ? expandHomePath(parsed.path.trim()) : "";
  if (!filePath) {
    return { error: "missing path" };
  }
  const payload = {
    path: filePath,
    line: positiveIntegerOrNull(parsed.line),
    column: positiveIntegerOrNull(parsed.column),
    mode: parsed.mode === "diff" ? "diff" : "file",
    ...parsePageIdentity(parsed),
  };
  for (const field of [
    "baseRef",
    "baseLabel",
    "comparison",
    "repo",
    "oldPath",
    "folder",
    "thread",
  ]) {
    const value = typeof parsed[field] === "string" ? parsed[field].trim() : "";
    if (value) {
      payload[field] = value;
    }
  }
  return payload;
}

/** App-facing command names → the VS Code commands they run. Nothing else runs. */
const BRIDGE_COMMANDS = {
  quickOpen: "workbench.action.quickOpen",
  openFile: "workbench.action.files.openFile",
};

function parseCommandPayload(body) {
  const parsed = parseFolderPayload(body);
  if (parsed.error) {
    return parsed;
  }
  const command = JSON.parse(body).command;
  if (!Object.hasOwn(BRIDGE_COMMANDS, command)) {
    return { error: "unknown command" };
  }
  return { ...parsed, command };
}

function parseFolderPayload(body) {
  let parsed;
  try {
    parsed = JSON.parse(body);
  } catch {
    return { error: "invalid json" };
  }
  const folder = typeof parsed.folder === "string" ? parsed.folder.trim() : "";
  if (!folder) {
    return { error: "missing folder" };
  }
  return { path: folder, folder, ...parsePageIdentity(parsed) };
}

function parseSwitchPayload(body) {
  const parsed = parseFolderPayload(body);
  if (parsed.error) {
    return parsed;
  }
  const workspaceFile = JSON.parse(body).workspaceFile;
  if (typeof workspaceFile !== "string" || !workspaceFile.trim()) {
    return { error: "missing workspaceFile" };
  }
  return { ...parsed, folder: expandHomePath(parsed.folder), workspaceFile: workspaceFile.trim() };
}

function parseRegistrationPayload(body) {
  let parsed;
  try {
    parsed = JSON.parse(body);
  } catch {
    return { error: "invalid json" };
  }
  const id = typeof parsed.id === "string" ? parsed.id.trim() : "";
  const port = positiveIntegerOrNull(parsed.port);
  if (!id || !port || port > 65_535) {
    return { error: "invalid registration" };
  }
  return {
    id,
    port,
    folders: Array.isArray(parsed.folders)
      ? parsed.folders.filter((folder) => typeof folder === "string" && folder.trim())
      : [],
    focused: parsed.focused === true,
    workspaceFile:
      typeof parsed.workspaceFile === "string" && parsed.workspaceFile.trim()
        ? parsed.workspaceFile.trim()
        : null,
    startedAt: Number.isFinite(parsed.startedAt) ? parsed.startedAt : 0,
    sequence: Number.isFinite(parsed.sequence) ? parsed.sequence : 0,
  };
}

async function withTimeout(promise, message, timeoutMs) {
  let timeout;
  try {
    await Promise.race([
      promise,
      new Promise((_resolve, reject) => {
        timeout = setTimeout(() => reject(new Error(message)), timeoutMs);
        timeout.unref?.();
      }),
    ]);
  } finally {
    clearTimeout(timeout);
  }
}

/**
 * Opens a file the way an Explorer click does: `vscode.open` picks the editor
 * (text, image preview, a custom editor, VS Code's own "binary file" notice).
 * `showTextDocument` only opens text, so an image failed, and it also loads the
 * whole document into this extension host first.
 *
 * A link to a line asks for a text position, so it opens the text editor even
 * when the user's `workbench.editorAssociations` sends the file type to a custom
 * editor (Markdown preview has no lines to go to).
 */
async function openFileInEditor(filePath, line, column, thread) {
  const vscode = require("vscode");
  if (thread) {
    // Not waited for: the thread may still have to be listed, and the file is what was asked for.
    void showThread(thread);
    if (previews?.opensInPreview(filePath)) {
      await previews.show(filePath, { thread });
      return;
    }
  }
  const uri = vscode.Uri.file(filePath);
  const options = { preview: false };
  if (!line) {
    await vscode.commands.executeCommand("vscode.open", uri, options);
    return;
  }
  const position = new vscode.Position(line - 1, (column ?? 1) - 1);
  options.selection = new vscode.Range(position, position);
  await vscode.commands.executeCommand("vscode.openWith", uri, "default", options);
}

/** Opens a file thread where its file shows: in the text editor, or in the Markdown preview. */
async function showThread(threadId) {
  try {
    await comments?.reveal(threadId, async (thread) => previews.opensInPreview(thread.filePath));
  } catch (error) {
    writeLog(`thread ${threadId} not shown: ${String(error?.message ?? error)}`);
  }
}

/**
 * Read-only side of a diff: one blob of one repository, served by this extension.
 *
 * The git extension's own `git:` URIs are not usable here. It only resolves paths
 * belonging to a repository it has opened, and a superproject over
 * `git.detectSubmodulesLimit` (10) submodules never opens them — so every
 * SCM-backed command silently fails for files inside a submodule, which is
 * exactly where Paseo's changes come from. Reading the blob needs none of that.
 *
 * The URI names the content, not a ref: VS Code keeps what it read for a URI, so
 * a tab named after `HEAD` would keep showing the old commit after the next one.
 */
function gitRevisionUri(vscode, params) {
  return vscode.Uri.from({
    scheme: GIT_REVISION_SCHEME,
    // Keep the real filename in the path so VS Code picks the language mode.
    path: `/${params.path}`,
    query: JSON.stringify(params),
  });
}

function runGit(cwd, args, { encoding = "utf8", maxBuffer = 1024 * 1024 } = {}) {
  return new Promise((resolve, reject) => {
    execFile("git", ["-C", cwd, ...args], { encoding, maxBuffer }, (error, stdout) => {
      if (error) {
        reject(error);
        return;
      }
      resolve(stdout);
    });
  });
}

/** The commit a revision names, or null when the repository has no such revision. */
async function gitCommit(repo, revision) {
  try {
    const args = ["rev-parse", "--verify", "--quiet", "--end-of-options", `${revision}^{commit}`];
    return (await runGit(repo, args)).trim();
  } catch (error) {
    if (error.code === 1) {
      return null;
    }
    throw error;
  }
}

async function gitMergeBase(repo, left, right) {
  try {
    return (await runGit(repo, ["merge-base", left, right])).trim();
  } catch (error) {
    // 1: unrelated histories.
    if (error.code === 1) {
      return null;
    }
    throw error;
  }
}

/** One path in a commit, or null when the commit does not have it. */
async function committedSide(repo, commit, relativePath) {
  const args = ["ls-tree", "-l", "-z", "--full-tree", commit, "--", relativePath];
  const [meta] = (await runGit(repo, args)).split("\t");
  if (!meta) {
    return null;
  }
  const [, type, blob, size] = meta.split(/ +/);
  return type === "blob" ? { blob, size: Number(size) } : { directory: true };
}

/** The file on disk, or null when it is gone. */
async function worktreeSide(repo, relativePath) {
  const stat = fs.lstatSync(path.join(repo, relativePath), { throwIfNoEntry: false });
  if (!stat) {
    return null;
  }
  if (stat.isDirectory()) {
    return { directory: true };
  }
  const args = ["hash-object", "--", relativePath];
  return { blob: (await runGit(repo, args)).trim(), size: stat.size, onDisk: true };
}

/** A diff there is no point (or no way) to show. `code` picks the app's message. */
class DiffUnavailableError extends Error {
  constructor(code, message) {
    super(message);
    this.code = code;
  }
}

/** The commits a comparison involves; null where the repository has no commit yet. */
async function comparisonCommits(repo, comparison, baseRef) {
  const head = await gitCommit(repo, "HEAD");
  // Without a commit there is nothing to compare against: every file is added.
  if (!head || comparison === "uncommitted") {
    return { head, base: head };
  }
  const baseCommit = baseRef ? await gitCommit(repo, baseRef) : null;
  if (!baseCommit) {
    throw new Error(`comparison base not found: ${baseRef ?? "-"}`);
  }
  return { head, base: (await gitMergeBase(repo, baseCommit, head)) ?? baseCommit };
}

/**
 * The two versions Paseo's Changes pane compares for a file (docs/code-server.md):
 *   uncommitted  HEAD ↔ file on disk
 *   all          merge base of `baseRef` and HEAD ↔ file on disk
 *   base         merge base of `baseRef` and HEAD ↔ HEAD
 * A side is null where the file does not exist: added on the left, deleted on
 * the right. Throws DiffUnavailableError when both sides have the same content.
 */
async function resolveDiffSides(request) {
  const repo =
    request.repo ??
    (await runGit(path.dirname(request.path), ["rev-parse", "--show-toplevel"])).trim();
  const relativePath = path.relative(repo, request.path);
  const oldPath = request.oldPath ?? relativePath;
  // COMPAT(bridge-diff-comparison): added 2026-12-23, remove after 2027-02-23. An
  // app that predates `comparison` sends a base ref for Committed and none otherwise.
  const comparison = request.comparison ?? (request.baseRef ? "base" : "uncommitted");
  const { head, base } = await comparisonCommits(repo, comparison, request.baseRef);
  const committedHead = () => (head ? committedSide(repo, head, relativePath) : null);
  const [left, right] = await Promise.all([
    base ? committedSide(repo, base, oldPath) : null,
    comparison === "base" ? committedHead() : worktreeSide(repo, relativePath),
  ]);
  if (left?.directory || right?.directory) {
    throw new DiffUnavailableError("directory", "a nested repository or folder has no file diff");
  }
  if (left?.blob === right?.blob) {
    throw left && oldPath !== relativePath
      ? new DiffUnavailableError("renamed", `renamed from ${oldPath} with no content changes`)
      : new DiffUnavailableError("unchanged", "no content changes in this comparison");
  }
  return { repo, relativePath, oldPath, comparison, left, right };
}

function createGitRevisionProvider(vscode) {
  const emitter = new vscode.EventEmitter();
  return {
    onDidChangeFile: emitter.event,
    watch: () => new vscode.Disposable(() => {}),
    stat: (uri) => ({
      type: vscode.FileType.File,
      ctime: 0,
      mtime: 0,
      size: JSON.parse(uri.query).size,
      permissions: vscode.FilePermission.Readonly,
    }),
    async readFile(uri) {
      const { repo, blob, size } = JSON.parse(uri.query);
      if (!blob) {
        return Buffer.alloc(0);
      }
      return runGit(repo, ["cat-file", "blob", blob], { encoding: "buffer", maxBuffer: size + 1 });
    },
    readDirectory: () => [],
    createDirectory: () => {},
    writeFile: () => {
      throw vscode.FileSystemError.NoPermissions();
    },
    delete: () => {
      throw vscode.FileSystemError.NoPermissions();
    },
    rename: () => {
      throw vscode.FileSystemError.NoPermissions();
    },
  };
}

/**
 * An image's diff is a pair of custom editors, which the tab API describes with no
 * `input` at all: only its label tells it apart.
 */
function hasDiffTab(vscode, left, right, title) {
  for (const group of vscode.window.tabGroups.all ?? []) {
    for (const tab of group.tabs ?? []) {
      const input = tab.input;
      if (input === undefined && tab.label === title) {
        return true;
      }
      if (
        input?.original?.toString() === left.toString() &&
        input?.modified?.toString() === right.toString()
      ) {
        return true;
      }
    }
  }
  return false;
}

/** Diff tabs opened earlier for the same file and comparison whose versions have moved on. */
function supersededDiffTabs(vscode, view, left, right) {
  return (vscode.window.tabGroups.all ?? [])
    .flatMap((group) => group.tabs ?? [])
    .filter((tab) => {
      const { original, modified } = tab.input ?? {};
      return (
        !tab.isDirty &&
        original?.scheme === GIT_REVISION_SCHEME &&
        JSON.parse(original.query).view === view &&
        (original.toString() !== left.toString() || modified.toString() !== right.toString())
      );
    });
}

/** Says "diff" and what it compares with: the plain file's tab has just the name. */
function diffTitle({ relativePath, oldPath, comparison, left, right }, baseLabel) {
  const name = path.basename(relativePath);
  const oldName = path.basename(oldPath);
  const renamed = left && oldName !== name ? `${oldName} → ` : "";
  let kind = comparison === "base" ? "committed diff" : "diff";
  if (!left) {
    kind = `added, ${kind}`;
  } else if (!right) {
    kind = `deleted, ${kind}`;
  }
  return `${renamed}${name} (${kind} vs ${comparison === "uncommitted" ? "HEAD" : baseLabel})`;
}

/**
 * VS Code's native diff editor for a changed file, on the two versions the
 * Changes pane compares (resolveDiffSides). The file on disk is the real file, so
 * that side stays editable — the same shape as the SCM view's "Open Changes".
 *
 * Success is "the diff tab exists", not "the `vscode.diff` command resolved".
 * That command settles only once the diff has been *computed*, and VS Code caps
 * its own diff algorithm at `diffEditor.maxComputationTime` (5s by default), so
 * waiting for it would report a diff that is already on screen as slow.
 */
async function openDiffInEditor(request) {
  const vscode = require("vscode");
  const sides = await resolveDiffSides(request);
  const { repo, relativePath, oldPath, comparison } = sides;
  const view = `${comparison}:${request.path}`;
  const revision = (sidePath, side) =>
    gitRevisionUri(vscode, {
      repo,
      path: sidePath,
      blob: side?.blob ?? null,
      size: side?.size ?? 0,
      view,
    });
  const left = revision(oldPath, sides.left);
  const right = sides.right?.onDisk
    ? vscode.Uri.file(request.path)
    : revision(relativePath, sides.right);
  const superseded = supersededDiffTabs(vscode, view, left, right);
  if (superseded.length > 0) {
    await vscode.window.tabGroups.close(superseded, true);
  }

  const title = diffTitle(sides, request.baseLabel ?? request.baseRef);
  let failure = null;
  vscode.commands
    .executeCommand("vscode.diff", left, right, title, { preview: false })
    .then(undefined, (error) => {
      failure = error;
    });

  const deadline = Date.now() + DIFF_TAB_TIMEOUT_MS;
  while (Date.now() < deadline) {
    if (failure) {
      throw failure;
    }
    if (hasDiffTab(vscode, left, right, title)) {
      return;
    }
    await new Promise((resolve) => {
      const timer = setTimeout(resolve, 50);
      timer.unref?.();
    });
  }
  throw new Error("openDiff timed out");
}

/**
 * Closes every editor that has no unsaved changes. Closing a dirty editor makes
 * VS Code ask whether to save, and a project switch runs while nobody may be
 * looking at the window, so it would wait on that question forever. Dirty
 * editors stay open across the switch instead.
 */
async function closeSavedEditors(vscode = require("vscode")) {
  const tabs = (vscode.window.tabGroups.all ?? [])
    .flatMap((group) => group.tabs ?? [])
    .filter((tab) => !tab.isDirty);
  if (tabs.length > 0) {
    await vscode.window.tabGroups.close(tabs, true);
  }
}

// Shows the folder in VS Code's Explorer (which also makes the sidebar visible).
async function revealFolderInExplorer(folderPath) {
  const vscode = require("vscode");
  await vscode.commands.executeCommand("revealInExplorer", vscode.Uri.file(folderPath));
}

// Not awaited: Quick Open and the Open File dialog settle only when the user
// closes them, which would hold the request open until then.
function runBridgeCommand(command) {
  const vscode = require("vscode");
  Promise.resolve(vscode.commands.executeCommand(BRIDGE_COMMANDS[command])).catch((error) => {
    writeLog(`command ${command} FAILED: ${String(error?.message ?? error)}`);
  });
}

function editorSessionStorageKey(folder) {
  const digest = crypto.createHash("sha256").update(path.resolve(folder)).digest("hex");
  return `paseoBridge.editorSession.v${SESSION_VERSION}.${digest}`;
}

function captureEditorSession(vscode = require("vscode")) {
  const activeTab = vscode.window.tabGroups.activeTabGroup?.activeTab ?? null;
  const files = [];
  for (const group of vscode.window.tabGroups.all ?? []) {
    for (const tab of group.tabs ?? []) {
      const uri = tab.input?.uri;
      if (!uri || typeof uri.fsPath !== "string" || !uri.fsPath) {
        continue;
      }
      files.push({
        path: uri.fsPath,
        viewColumn: positiveIntegerOrNull(group.viewColumn),
        active: tab === activeTab,
      });
    }
  }
  return { version: SESSION_VERSION, files };
}

async function restoreEditorSession(
  session,
  vscode = require("vscode"),
  fileExists = (target) => fs.existsSync(target),
) {
  const files = Array.isArray(session?.files)
    ? session.files.filter((file) => typeof file?.path === "string" && file.path.trim())
    : [];
  await closeSavedEditors(vscode);
  const activeFile = files.find((file) => file.active === true) ?? null;
  const orderedFiles = activeFile
    ? [...files.filter((file) => file !== activeFile), activeFile]
    : files;
  let restored = 0;
  let failed = 0;
  for (const file of orderedFiles) {
    // `vscode.open` shows an error editor for a path that is gone; skip it instead.
    if (!fileExists(file.path)) {
      failed += 1;
      writeLog(`session restore skipped path=${file.path}: not on disk`);
      continue;
    }
    try {
      await vscode.commands.executeCommand("vscode.open", vscode.Uri.file(file.path), {
        preview: false,
        preserveFocus: file !== activeFile,
        ...(positiveIntegerOrNull(file.viewColumn)
          ? { viewColumn: positiveIntegerOrNull(file.viewColumn) }
          : {}),
      });
      restored += 1;
    } catch (error) {
      failed += 1;
      writeLog(`session restore skipped path=${file.path}: ${String(error?.message ?? error)}`);
    }
  }
  return { restored, failed };
}

// In a multi-root window (opened from a `.code-workspace` file) folder 0 is the
// fixed root that keeps the window alive across switches and the project is the
// last folder; a plain folder window has just the one.
function currentWorkspaceFolder() {
  const vscode = require("vscode");
  const folders = vscode.workspace.workspaceFolders ?? [];
  const project = vscode.workspace.workspaceFile ? folders.at(-1) : folders[0];
  return project?.uri.fsPath ?? null;
}

async function persistCurrentEditorSession(folder) {
  if (!extensionContext || restoringSession) {
    return;
  }
  const targetFolder = folder ?? currentWorkspaceFolder();
  if (!targetFolder) {
    return;
  }
  sessionPersistenceReady = true;
  const session = captureEditorSession();
  await extensionContext.globalState.update(editorSessionStorageKey(targetFolder), session);
  writeLog(`session saved folder=${targetFolder} files=${session.files.length}`);
}

function scheduleSessionPersistence() {
  if (!sessionPersistenceReady || restoringSession) {
    return;
  }
  sessionSaveRequested = true;
  sessionSavePromise = sessionSavePromise
    .catch(() => {})
    .then(async () => {
      while (sessionSaveRequested) {
        sessionSaveRequested = false;
        await persistCurrentEditorSession();
      }
      return undefined;
    })
    .catch((error) => {
      writeLog(`session save FAILED: ${String(error?.message ?? error)}`);
    });
}

async function restoreSavedEditorSession(folder) {
  if (!extensionContext) {
    throw new Error("extension context unavailable");
  }
  const session = extensionContext.globalState.get(editorSessionStorageKey(folder));
  sessionPersistenceReady = true;
  if (!session) {
    writeLog(`session restore skipped folder=${folder}: no saved session`);
    return { found: false, restored: 0, failed: 0 };
  }
  restoringSession = true;
  try {
    const result = await restoreEditorSession(session);
    writeLog(`session restored folder=${folder} files=${result.restored} failed=${result.failed}`);
    return { found: true, ...result };
  } finally {
    restoringSession = false;
  }
}

/**
 * Swaps the project folder of a multi-root window in place: no page reload, no
 * new extension host. Folder 0 (the fixed root) never changes, because changing
 * the first workspace folder restarts every extension. The project's editor
 * tabs are saved and restored the same way a reload would.
 */
async function switchProjectFolder(nextFolder) {
  const vscode = require("vscode");
  if (!vscode.workspace.workspaceFile) {
    throw new Error("switch needs a multi-root (.code-workspace) window");
  }
  const started = Date.now();
  // Per-phase milliseconds, returned and logged: a slow switch says where.
  const phases = {};
  let mark = started;
  const lap = (name) => {
    const now = Date.now();
    phases[name] = now - mark;
    mark = now;
  };
  const folders = vscode.workspace.workspaceFolders ?? [];
  const previous = folders.length > 1 ? currentWorkspaceFolder() : null;
  if (previous && path.resolve(previous) === path.resolve(nextFolder)) {
    // The app asks for the open project after every window load. A fresh
    // window opens with no editors (code-server's web session restore is
    // unreliable), so bring back the saved tabs; otherwise leave them alone.
    const hasTabs = vscode.window.tabGroups.all.some((group) => group.tabs.length > 0);
    const restored = hasTabs ? { restored: 0 } : await restoreSavedEditorSession(nextFolder);
    lap("restoreTabs");
    return { switched: false, ms: Date.now() - started, restored: restored.restored, phases };
  }
  if (previous) {
    await persistCurrentEditorSession(previous);
  }
  lap("save");
  restoringSession = true;
  try {
    await closeSavedEditors(vscode);
    lap("closeEditors");
    let subscription = null;
    const changed = new Promise((resolve) => {
      subscription = vscode.workspace.onDidChangeWorkspaceFolders(resolve);
    });
    try {
      writeProjectIntoWorkspace(nextFolder, { swapFolder: true });
      await withTimeout(changed, "workspace folder change timed out", 10_000);
    } finally {
      subscription?.dispose();
    }
    lap("swapFolderAndSettings");
  } finally {
    restoringSession = false;
  }
  await restartTypeScriptServer();
  lap("restartTsServer");
  const restored = await restoreSavedEditorSession(nextFolder);
  lap("restoreTabs");
  return { switched: true, ms: Date.now() - started, restored: restored.restored, phases };
}

/**
 * Gives the new project a fresh TypeScript server, as a `?folder=` reload did. One server kept
 * across in-place switches holds on to every project it loaded, and a few checkouts of a large
 * monorepo push it past `typescript.tsserver.maxTsServerMemory` until V8 aborts it ("The JS/TS
 * language service crashed"). Runs with no editors open, so the restart is cheap; skipped while
 * the TypeScript extension is not active, since then no server is running.
 */
async function restartTypeScriptServer() {
  const vscode = require("vscode");
  if (!vscode.extensions.getExtension("vscode.typescript-language-features")?.isActive) return;
  try {
    await vscode.commands.executeCommand("typescript.restartTsServer");
  } catch (error) {
    writeLog(`tsserver restart failed: ${error instanceof Error ? error.message : String(error)}`);
  }
}

const MIRRORED_SETTINGS_KEY = "paseoBridge.mirroredProjectSettingKeys";

/**
 * Writes the project into the window's `.code-workspace` file in one write:
 * optionally the project folder (folder 1; folder 0 never changes), and the
 * project's `.vscode/settings.json` copied into the workspace settings.
 *
 * Why the copy: a multi-root window applies only resource-scoped settings from
 * a folder's own settings file and ignores window-scoped ones (and some
 * extension settings). In the workspace settings all of it applies, as in a
 * plain folder window. Only keys this bridge copied are ever removed again.
 *
 * Why one direct write: `updateWorkspaceFolders` and every
 * `WorkspaceConfiguration.update` each rewrite and reload the workspace file
 * (150–450 ms apiece, measured), so a switch cost one cycle per settings key.
 * VS Code watches the file and applies folders and settings from it together.
 */
function writeProjectIntoWorkspace(projectFolder, { swapFolder }) {
  const vscode = require("vscode");
  const workspacePath = vscode.workspace.workspaceFile?.fsPath;
  if (!workspacePath) {
    throw new Error("no .code-workspace file for this window");
  }
  let projectSettings = {};
  try {
    projectSettings = parseJsonc(
      fs.readFileSync(path.join(projectFolder, ".vscode", "settings.json"), "utf8"),
    );
  } catch (error) {
    if (error?.code !== "ENOENT") {
      writeLog(
        `settings mirror: unreadable settings in ${projectFolder}: ${error?.message ?? error}`,
      );
    }
  }
  const current = fs.readFileSync(workspacePath, "utf8");
  const workspace = parseJsonc(current);
  const settings = { ...workspace.settings };
  for (const key of extensionContext?.workspaceState.get(MIRRORED_SETTINGS_KEY) ?? []) {
    delete settings[key];
  }
  Object.assign(settings, resolveProjectFolderVariables(projectSettings, projectFolder));
  const next = {
    ...workspace,
    folders: swapFolder ? [workspace.folders[0], { path: projectFolder }] : workspace.folders,
    settings,
  };
  const text = `${JSON.stringify(next, null, 2)}\n`;
  if (text !== current) {
    fs.writeFileSync(workspacePath, text);
  }
  void extensionContext?.workspaceState.update(MIRRORED_SETTINGS_KEY, Object.keys(projectSettings));
}

function mirrorProjectSettings(folder) {
  try {
    writeProjectIntoWorkspace(folder, { swapFolder: false });
  } catch (error) {
    writeLog(`settings mirror FAILED for ${folder}: ${error?.message ?? error}`);
  }
}

/**
 * Rewrites `${workspaceFolder}` (and its deprecated alias `${workspaceRoot}`)
 * and `${workspaceFolderBasename}` in copied project settings to the project
 * itself. In the project's own folder settings they mean that folder; copied
 * into workspace settings of a two-folder window they are ambiguous, and
 * extensions resolve them against the first folder (the fixed root) or not at
 * all. Scoped `${workspaceFolder:name}` is already unambiguous and stays.
 */
function resolveProjectFolderVariables(value, projectFolder) {
  if (typeof value === "string") {
    return value
      .replace(/\$\{(?:workspaceFolder|workspaceRoot)\}/g, projectFolder)
      .replace(/\$\{workspaceFolderBasename\}/g, path.basename(projectFolder));
  }
  if (Array.isArray(value)) {
    return value.map((item) => resolveProjectFolderVariables(item, projectFolder));
  }
  if (value !== null && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value).map(([key, item]) => [
        key,
        resolveProjectFolderVariables(item, projectFolder),
      ]),
    );
  }
  return value;
}

/** JSON with comments and trailing commas, the format of VS Code settings files. */
function parseJsonc(text) {
  let out = "";
  let inString = false;
  for (let index = 0; index < text.length; index += 1) {
    const char = text[index];
    if (inString) {
      out += char;
      if (char === "\\") {
        index += 1;
        out += text[index] ?? "";
      } else if (char === '"') {
        inString = false;
      }
    } else if (char === '"') {
      inString = true;
      out += char;
    } else if (char === "/" && text[index + 1] === "/") {
      while (index < text.length && text[index] !== "\n") index += 1;
      out += "\n";
    } else if (char === "/" && text[index + 1] === "*") {
      const end = text.indexOf("*/", index + 2);
      index = end < 0 ? text.length : end + 1;
    } else if (char === ",") {
      // Drop a trailing comma: one followed only by blanks/comments and a closer.
      if (!/^(\s|\/\/[^\n]*\n|\/\*[\s\S]*?\*\/)*[}\]]/.test(text.slice(index + 1))) {
        out += char;
      }
    } else {
      out += char;
    }
  }
  return JSON.parse(out);
}

async function handleWorkerSwitch({ res, parsed, switchFolder, log }) {
  try {
    const result = await switchFolder(parsed.folder);
    log(
      `worker switch OK folder=${parsed.folder} ms=${result.ms} restored=${result.restored} phases=${JSON.stringify(result.phases ?? {})}`,
    );
    sendJson(res, 200, { ok: true, ...result });
  } catch (error) {
    const message = String(error?.message ?? error);
    log(`worker switch FAILED folder=${parsed.folder}: ${message}`);
    sendJson(res, 500, { ok: false, error: message });
  }
}

async function handleWorkerCloseAll({ res, parsed, closeEditors, saveSession, log }) {
  try {
    await closeEditors();
    await saveSession(parsed.folder);
    log(`worker close-all OK folder=${parsed.folder}`);
    sendJson(res, 200, { ok: true });
  } catch (error) {
    const message = String(error?.message ?? error);
    log(`worker close-all FAILED folder=${parsed.folder}: ${message}`);
    sendJson(res, 500, { ok: false, error: message });
  }
}

async function handleWorkerOpen({ res, parsed, deps, log }) {
  log(
    `worker ${parsed.mode} path=${parsed.path} line=${parsed.line ?? "-"} col=${parsed.column ?? "-"} comparison=${parsed.comparison ?? "-"} base=${parsed.baseRef ?? "-"}`,
  );
  // Opening a path that does not exist would leave VS Code showing an empty
  // editor named after it. Report it instead. A deleted file still has a diff.
  if (parsed.mode !== "diff" && !deps.fileExists(parsed.path)) {
    log(`worker ${parsed.mode} MISSING path=${parsed.path}`);
    sendJson(res, 404, { ok: false, error: "file not found" });
    return;
  }
  const started = Date.now();
  try {
    if (parsed.mode === "diff") {
      await deps.openDiff(parsed);
    } else if (deps.isDirectory(parsed.path)) {
      await deps.revealFolder(parsed.path);
    } else {
      await deps.openFile(parsed.path, parsed.line, parsed.column, parsed.thread);
    }
    log(`worker ${parsed.mode} OK path=${parsed.path} ms=${Date.now() - started}`);
    sendJson(res, 200, { ok: true });
    // After the reply: the editor is already on screen, and saving the window's
    // tabs is a round trip to the page that the user should not wait for.
    void deps.saveSession().catch((error) => {
      log(`session save FAILED: ${String(error?.message ?? error)}`);
    });
  } catch (error) {
    const message = String(error?.message ?? error);
    log(`worker ${parsed.mode} FAILED path=${parsed.path}: ${message}`);
    if (error instanceof DiffUnavailableError) {
      sendJson(res, 422, { ok: false, code: error.code, error: message });
      return;
    }
    sendJson(res, 500, { ok: false, error: message });
  }
}

async function handleWorkerRestore({ res, parsed, restoreSession, log }) {
  try {
    const result = await restoreSession(parsed.folder);
    log(
      `worker restore OK folder=${parsed.folder} found=${result.found} files=${result.restored} failed=${result.failed}`,
    );
    sendJson(res, 200, { ok: true, ...result });
  } catch (error) {
    const message = String(error?.message ?? error);
    log(`worker restore FAILED folder=${parsed.folder}: ${message}`);
    sendJson(res, 500, { ok: false, error: message });
  }
}

function createRequestHandler({
  openFile = openFileInEditor,
  openDiff = openDiffInEditor,
  revealFolder = revealFolderInExplorer,
  runCommand = runBridgeCommand,
  fileExists = (target) => fs.existsSync(target),
  isDirectory = (target) => fs.statSync(target, { throwIfNoEntry: false })?.isDirectory() === true,
  closeEditors = closeSavedEditors,
  saveSession = persistCurrentEditorSession,
  restoreSession = restoreSavedEditorSession,
  switchFolder = switchProjectFolder,
  acceptsPayload = () => true,
  log = writeLog,
} = {}) {
  const parsersByRoute = {
    "/open": parseOpenPayload,
    "/close-all": parseFolderPayload,
    "/restore": parseFolderPayload,
    "/command": parseCommandPayload,
    "/switch": parseSwitchPayload,
  };
  return async (req, res) => {
    if (req.method === "OPTIONS") {
      sendOptions(res);
      return;
    }
    if (req.method === "GET" && req.url === "/health") {
      sendJson(res, 200, { ok: true, service: "paseo-bridge-worker", workerId });
      return;
    }
    const parsePayload = req.method === "POST" ? parsersByRoute[req.url] : undefined;
    if (!parsePayload) {
      sendJson(res, 404, { ok: false, error: "not found" });
      return;
    }
    let parsed;
    try {
      parsed = parsePayload(await readBody(req));
    } catch (error) {
      sendJson(res, 400, { ok: false, error: String(error?.message ?? error) });
      return;
    }
    if (parsed.error) {
      sendJson(res, 400, { ok: false, error: parsed.error });
      return;
    }
    if (!acceptsPayload(parsed)) {
      log(`worker rejected path=${parsed.path} folder=${parsed.folder ?? "-"}`);
      sendJson(res, 409, {
        ok: false,
        error: parsed.workspaceFile
          ? "this window does not have the workspace file open"
          : "workspace folder mismatch",
      });
      return;
    }
    switch (req.url) {
      case "/close-all":
        await handleWorkerCloseAll({ res, parsed, closeEditors, saveSession, log });
        return;
      case "/restore":
        await handleWorkerRestore({ res, parsed, restoreSession, log });
        return;
      case "/command":
        log(`worker command ${parsed.command} folder=${parsed.folder}`);
        runCommand(parsed.command);
        sendJson(res, 200, { ok: true });
        return;
      case "/switch":
        await handleWorkerSwitch({ res, parsed, switchFolder, log });
        return;
      default:
        await handleWorkerOpen({
          res,
          parsed,
          deps: { openFile, openDiff, revealFolder, fileExists, isDirectory, saveSession },
          log,
        });
    }
  };
}

function workerAcceptsPayload(payload) {
  const registration = currentRegistration();
  // A switch needs a window opened on its workspace file, whoever asks.
  if (payload.workspaceFile) {
    return (
      registration.workspaceFile !== null &&
      path.resolve(registration.workspaceFile) === path.resolve(payload.workspaceFile)
    );
  }
  // A page's request is for its own window, whatever project that window shows.
  if (isPageRequest(payload)) {
    return true;
  }
  // COMPAT(bridge-page-routing): added 2026-12-17, remove after 2027-02-01. A request
  // without page identity comes from an app that predates it, routed by folder.
  const folders = registration.folders;
  if (payload.folder) {
    return folders.some((folder) => path.resolve(folder) === path.resolve(payload.folder));
  }
  return folders.some((folder) => pathIsInside(folder, payload.path));
}

function pathIsInside(root, candidate) {
  const relative = path.relative(path.resolve(root), path.resolve(candidate));
  return relative === "" || (!relative.startsWith("..") && !path.isAbsolute(relative));
}

/**
 * The window of the VS Code page that sent the request: at most one target.
 *
 * An extension host outlives its page. After a reload the old one keeps
 * heartbeating for minutes (for hours after the client slept) with no page left
 * to show an editor, so anything routed to it hangs. Folder and recency cannot
 * tell it from the page's own window: right after a reload it is the only
 * window there is. So the page names its window. Before a reply has told it
 * which window it has, it sends its age, and only a worker that started after
 * the page did can belong to it. After that it sends the worker's id. If that
 * worker is gone, the page's extension host restarted (its new worker started
 * later than the old one did) or the window's session is gone (nothing: 503).
 */
function selectPageWindow(live, payload, now) {
  const newestFirst = (left, right) => right.startedAt - left.startedAt;
  if (payload.windowId) {
    const own = live.find((registration) => registration.id === payload.windowId);
    if (own) {
      return [own];
    }
    return live
      .filter((registration) => registration.startedAt > payload.windowStartedAt)
      .sort(newestFirst)
      .slice(0, 1);
  }
  const pageStartedAt = now - payload.pageAgeMs;
  return live
    .filter((registration) => registration.startedAt >= pageStartedAt)
    .sort(newestFirst)
    .slice(0, 1);
}

function selectBrokerTargets(registrations, payload, now = Date.now()) {
  const live = Array.from(registrations.values()).filter(
    (registration) => now - registration.lastSeen <= REGISTRATION_TTL_MS,
  );
  if (isPageRequest(payload)) {
    return selectPageWindow(live, payload, now);
  }
  // COMPAT(bridge-page-routing): added 2026-12-17, remove after 2027-02-01, with
  // the rest of this function. Requests without page identity come from an app
  // that predates it; they go to the newest window showing the folder.
  //
  // A switch targets the window by its workspace file: the folder it is about
  // to show is not in any window yet.
  if (payload.workspaceFile) {
    return live
      .filter(
        (registration) =>
          registration.workspaceFile &&
          path.resolve(registration.workspaceFile) === path.resolve(payload.workspaceFile),
      )
      .sort((left, right) => right.startedAt - left.startedAt);
  }
  const scored = live.map((registration) => {
    const exactFolder =
      payload.folder &&
      registration.folders.some((folder) => path.resolve(folder) === path.resolve(payload.folder));
    const containsFile = registration.folders.some((folder) => pathIsInside(folder, payload.path));
    let folderScore = 0;
    if (exactFolder) {
      folderScore = 2;
    } else if (containsFile) {
      folderScore = 1;
    }
    return Object.assign({}, registration, { folderScore });
  });
  const eligible = scored.filter((registration) =>
    payload.folder ? registration.folderScore === 2 : registration.folderScore === 1,
  );
  return eligible.sort(
    (left, right) =>
      right.folderScore - left.folderScore ||
      right.startedAt - left.startedAt ||
      Number(right.focused) - Number(left.focused) ||
      right.lastSeen - left.lastSeen,
  );
}

function requestLoopback({ port, method, route, body, timeoutMs = WINDOW_REQUEST_TIMEOUT_MS }) {
  return new Promise((resolve, reject) => {
    const request = http.request(
      {
        hostname: HOST,
        port,
        path: route,
        method,
        headers: body
          ? {
              "Content-Type": "application/json",
              "Content-Length": Buffer.byteLength(body),
            }
          : undefined,
      },
      (response) => {
        let responseBody = "";
        response.setEncoding("utf8");
        response.on("data", (chunk) => {
          responseBody += chunk;
        });
        response.on("end", () => {
          resolve({ status: response.statusCode ?? 500, body: responseBody });
        });
      },
    );
    request.setTimeout(timeoutMs, () => {
      const error = new Error(`no answer within ${timeoutMs}ms`);
      error.timedOut = true;
      request.destroy(error);
    });
    request.on("error", reject);
    if (body) {
      request.write(body);
    }
    request.end();
  });
}

async function handleBrokerRegistration({ req, res, registrations, now, log }) {
  let parsed;
  try {
    parsed = parseRegistrationPayload(await readBody(req));
  } catch (error) {
    sendJson(res, 400, { ok: false, error: String(error?.message ?? error) });
    return;
  }
  if (parsed.error) {
    sendJson(res, 400, { ok: false, error: parsed.error });
    return;
  }
  const existing = registrations.get(parsed.id);
  const isNew = !existing;
  if (!existing || parsed.sequence >= existing.sequence) {
    registrations.set(parsed.id, { ...parsed, lastSeen: now() });
  } else {
    registrations.set(parsed.id, { ...existing, lastSeen: now() });
  }
  if (isNew) {
    log(
      `broker registered worker=${parsed.id} port=${parsed.port} folders=${parsed.folders.join(",") || "-"}`,
    );
  }
  sendJson(res, 200, { ok: true });
}

async function handleBrokerOpen({
  req,
  res,
  registrations,
  now,
  forward,
  log,
  parsePayload = parseOpenPayload,
  workerRoute = "/open",
  action = "open",
}) {
  let payload;
  try {
    payload = parsePayload(await readBody(req));
  } catch (error) {
    sendJson(res, 400, { ok: false, error: String(error?.message ?? error) });
    return;
  }
  if (payload.error) {
    sendJson(res, 400, { ok: false, error: payload.error });
    return;
  }

  const pageRequest = isPageRequest(payload);
  const targets = selectBrokerTargets(registrations, payload, now());
  if (targets.length === 0) {
    log(
      `broker ${action} FAILED path=${payload.path}: no window${pageRequest ? " for the page" : "s"}`,
    );
    sendJson(res, 503, {
      ok: false,
      error: pageRequest ? "no VS Code window for this page" : "no registered VS Code windows",
    });
    return;
  }
  await forwardToWindows({
    res,
    targets,
    payload,
    pageRequest,
    registrations,
    forward,
    log,
    workerRoute,
    action,
  });
}

async function forwardToWindows({
  res,
  targets,
  payload,
  pageRequest,
  registrations,
  forward,
  log,
  workerRoute,
  action,
}) {
  for (const target of targets) {
    log(
      `broker ${action} path=${payload.path} folder=${payload.folder ?? "-"} worker=${target.id} port=${target.port}${pageRequest ? ` page=${payload.windowId ? "known" : `age:${payload.pageAgeMs}ms`}` : ""}`,
    );
    try {
      const result = await forward({ port: target.port, payload, route: workerRoute });
      // COMPAT(bridge-page-routing): only a request without page identity may
      // move on to another window; a page's request is for its own.
      if (!pageRequest && result.status === 409) {
        registrations.delete(target.id);
        log(`broker worker rejected workspace worker=${target.id}`);
        continue;
      }
      // Tell the page which window answered, so it names that one from now on.
      const reply = JSON.parse(result.body);
      sendJson(res, result.status, {
        ...reply,
        window: { id: target.id, startedAt: target.startedAt },
      });
      return;
    } catch (error) {
      const message = String(error?.message ?? error);
      if (error?.timedOut) {
        // Busy is not dead: the heartbeat keeps deciding whether it is alive.
        log(`broker worker slow worker=${target.id}: ${message}`);
        sendJson(res, 504, { ok: false, error: `the VS Code window gave ${message}` });
        return;
      }
      registrations.delete(target.id);
      log(`broker worker unavailable worker=${target.id}: ${message}`);
    }
  }
  sendJson(res, 503, { ok: false, error: "all registered VS Code windows are unavailable" });
}

function createBrokerHandler({
  registrations = brokerRegistrations,
  now = Date.now,
  forward = ({ port, payload, route }) =>
    requestLoopback({ port, method: "POST", route, body: JSON.stringify(payload) }),
  log = writeLog,
} = {}) {
  return async (req, res) => {
    if (req.method === "OPTIONS") {
      sendOptions(res);
      return;
    }
    if (req.method === "GET" && req.url === "/health") {
      sendJson(res, 200, {
        ok: true,
        service: "paseo-bridge-broker",
        registrations: registrations.size,
      });
      return;
    }
    if (req.method === "POST" && req.url === "/register") {
      await handleBrokerRegistration({ req, res, registrations, now, log });
      return;
    }
    if (req.method === "POST" && req.url === "/broker/open") {
      await handleBrokerOpen({ req, res, registrations, now, forward, log });
      return;
    }
    if (req.method === "POST" && req.url === "/broker/close-all") {
      await handleBrokerOpen({
        req,
        res,
        registrations,
        now,
        forward,
        log,
        parsePayload: parseFolderPayload,
        workerRoute: "/close-all",
        action: "close-all",
      });
      return;
    }
    if (req.method === "POST" && req.url === "/broker/restore") {
      await handleBrokerOpen({
        req,
        res,
        registrations,
        now,
        forward,
        log,
        parsePayload: parseFolderPayload,
        workerRoute: "/restore",
        action: "restore",
      });
      return;
    }
    if (req.method === "POST" && req.url === "/broker/switch") {
      await handleBrokerOpen({
        req,
        res,
        registrations,
        now,
        forward,
        log,
        parsePayload: parseSwitchPayload,
        workerRoute: "/switch",
        action: "switch",
      });
      return;
    }
    if (req.method === "POST" && req.url === "/broker/command") {
      await handleBrokerOpen({
        req,
        res,
        registrations,
        now,
        forward,
        log,
        parsePayload: parseCommandPayload,
        workerRoute: "/command",
        action: "command",
      });
      return;
    }
    sendJson(res, 404, { ok: false, error: "not found" });
  };
}

function currentRegistration(sequence = registrationSequence) {
  const vscode = require("vscode");
  return {
    id: workerId,
    port: workerPort,
    folders: (vscode.workspace.workspaceFolders ?? []).map((folder) => folder.uri.fsPath),
    workspaceFile: vscode.workspace.workspaceFile?.fsPath ?? null,
    focused: vscode.window.state.focused,
    startedAt: workerStartedAt,
    sequence,
  };
}

function attemptBrokerElection() {
  if (brokerServer || brokerStarting) {
    return;
  }
  brokerStarting = true;
  const candidate = http.createServer(createBrokerHandler());
  brokerCandidate = candidate;
  brokerRegistrations.clear();
  candidate.once("error", (error) => {
    brokerStarting = false;
    if (brokerCandidate === candidate) {
      brokerCandidate = null;
    }
    if (error?.code !== "EADDRINUSE") {
      writeLog(`broker election FAILED: ${String(error?.message ?? error)}`);
    }
  });
  candidate.listen(BROKER_PORT, HOST, () => {
    if (!workerId) {
      candidate.close();
      return;
    }
    brokerStarting = false;
    brokerCandidate = null;
    brokerServer = candidate;
    writeLog(`broker elected port=${BROKER_PORT}`);
    void registerWorker();
  });
}

async function registerWorker() {
  if (!workerId || !workerPort) {
    return;
  }
  try {
    const sequence = ++registrationSequence;
    const result = await requestLoopback({
      port: BROKER_PORT,
      method: "POST",
      route: "/register",
      body: JSON.stringify(currentRegistration(sequence)),
      timeoutMs: 1000,
    });
    if (result.status < 200 || result.status >= 300) {
      throw new Error(`broker registration returned ${result.status}`);
    }
  } catch {
    attemptBrokerElection();
  }
}

function scheduleRegistration() {
  clearTimeout(registerSoonTimer);
  registerSoonTimer = setTimeout(() => {
    registerSoonTimer = null;
    void registerWorker();
  }, 50);
  registerSoonTimer.unref?.();
}

function activate(context) {
  const vscode = require("vscode");
  extensionContext = context;
  sessionPersistenceReady = false;
  workerId = crypto.randomUUID();
  workerStartedAt = Date.now();
  workerServer = http.createServer(createRequestHandler({ acceptsPayload: workerAcceptsPayload }));
  workerServer.on("error", (error) => {
    writeLog(`worker server FAILED: ${String(error?.message ?? error)}`);
  });
  workerServer.listen(0, HOST, () => {
    const address = workerServer?.address();
    workerPort = typeof address === "object" && address ? address.port : null;
    writeLog(
      `activate worker=${workerId} port=${workerPort} folders=${currentRegistration().folders.join(",") || "-"}`,
    );
    attemptBrokerElection();
    scheduleRegistration();
    heartbeatTimer = setInterval(() => void registerWorker(), HEARTBEAT_INTERVAL_MS);
    heartbeatTimer.unref?.();
  });
  windowStateDisposable = vscode.window.onDidChangeWindowState(scheduleRegistration);
  workspaceFoldersDisposable = vscode.workspace.onDidChangeWorkspaceFolders(scheduleRegistration);
  gitRevisionDisposable = vscode.workspace.registerFileSystemProvider(
    GIT_REVISION_SCHEME,
    createGitRevisionProvider(vscode),
    { isReadonly: true, isCaseSensitive: true },
  );
  sessionDisposables = [
    vscode.window.tabGroups.onDidChangeTabs(scheduleSessionPersistence),
    vscode.window.tabGroups.onDidChangeTabGroups(scheduleSessionPersistence),
    vscode.window.onDidChangeActiveTextEditor(scheduleSessionPersistence),
  ];
  context.subscriptions.push(
    vscode.commands.registerCommand("paseo.downloadFile", downloadFileToBrowser),
  );
  comments = new PaseoComments({
    vscode,
    projectFolder: currentWorkspaceFolder,
    log: writeLog,
  });
  comments.activate();
  previews = new PaseoMarkdownPreviews({
    vscode,
    extensionUri: context.extensionUri,
    state: context.globalState,
    threads: comments,
    projectFolder: currentWorkspaceFolder,
    log: writeLog,
  });
  previews.activate();
  context.subscriptions.push(comments, previews);
  if (vscode.workspace.workspaceFile) {
    const project = currentWorkspaceFolder();
    if (project && (vscode.workspace.workspaceFolders?.length ?? 0) > 1) {
      void mirrorProjectSettings(project);
    }
    const watcher = vscode.workspace.createFileSystemWatcher("**/.vscode/settings.json");
    const remirror = (uri) => {
      const current = currentWorkspaceFolder();
      if (current && path.dirname(path.dirname(uri.fsPath)) === path.resolve(current)) {
        void mirrorProjectSettings(current);
      }
    };
    context.subscriptions.push(
      watcher,
      watcher.onDidChange(remirror),
      watcher.onDidCreate(remirror),
      watcher.onDidDelete(remirror),
    );
  }
  // VS Code's Markdown engine takes its plugins from here.
  return { extendMarkdownIt: sourceLinesPlugin };
}

/**
 * Download for an editor tab (images included). VS Code only offers Download in
 * the Explorer context menu, and `explorer.download` takes no argument: it acts
 * on the Explorer selection. Revealing the file selects it first, which only
 * works for a file inside a workspace folder.
 */
async function downloadFileToBrowser(uri) {
  const vscode = require("vscode");
  const target = uri ?? vscode.window.tabGroups.activeTabGroup?.activeTab?.input?.uri;
  if (!target) {
    return;
  }
  if (!vscode.workspace.getWorkspaceFolder(target)) {
    void vscode.window.showInformationMessage(
      "Download... works for files inside the workspace. For this file, use Download in Paseo's Files sidebar.",
    );
    return;
  }
  await vscode.commands.executeCommand("revealInExplorer", target);
  await vscode.commands.executeCommand("explorer.download");
}

function deactivate() {
  clearInterval(heartbeatTimer);
  clearTimeout(registerSoonTimer);
  heartbeatTimer = null;
  registerSoonTimer = null;
  windowStateDisposable?.dispose();
  workspaceFoldersDisposable?.dispose();
  gitRevisionDisposable?.dispose();
  for (const disposable of sessionDisposables) {
    disposable.dispose();
  }
  sessionDisposables = [];
  windowStateDisposable = null;
  workspaceFoldersDisposable = null;
  gitRevisionDisposable = null;
  extensionContext = null;
  comments = null;
  previews = null;
  sessionSavePromise = Promise.resolve();
  sessionSaveRequested = false;
  restoringSession = false;
  sessionPersistenceReady = false;
  workerServer?.close();
  brokerServer?.close();
  brokerCandidate?.close();
  workerServer = null;
  brokerServer = null;
  brokerCandidate = null;
  brokerStarting = false;
  brokerRegistrations.clear();
  writeLog(`deactivate worker=${workerId ?? "-"}`);
  workerPort = null;
  workerId = null;
  workerStartedAt = null;
  registrationSequence = 0;
}

module.exports = {
  activate,
  createBrokerHandler,
  createRequestHandler,
  parseJsonc,
  resolveProjectFolderVariables,
  captureEditorSession,
  deactivate,
  hasDiffTab,
  parseOpenPayload,
  resolveDiffSides,
  restoreEditorSession,
  selectBrokerTargets,
};
