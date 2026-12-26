// Run with: node --test scripts/code-server/paseo-bridge/extension.test.js
const test = require("node:test");
const assert = require("node:assert");
const { execFileSync } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { Readable } = require("node:stream");
const {
  captureEditorSession,
  createBrokerHandler,
  createRequestHandler,
  hasDiffTab,
  parseOpenPayload,
  parseJsonc,
  resolveDiffSides,
  resolveProjectFolderVariables,
  restoreEditorSession,
  selectBrokerTargets,
} = require("./extension.js");

function mockReq({ method, url, body }) {
  const req = Readable.from(body != null ? [Buffer.from(body)] : []);
  req.method = method;
  req.url = url;
  return req;
}

function runHandler(handler, req) {
  return new Promise((resolve) => {
    let settled = false;
    const res = {
      status: 0,
      headers: null,
      body: "",
      writeHead(status, headers) {
        this.status = status;
        this.headers = headers;
      },
      end(chunk) {
        if (chunk) {
          this.body = String(chunk);
        }
        if (!settled) {
          settled = true;
          resolve(this);
        }
      },
    };
    handler(req, res);
  });
}

test("parseOpenPayload normalizes fields", () => {
  assert.deepEqual(parseOpenPayload(JSON.stringify({ path: "/a", line: 3, column: 2 })), {
    path: "/a",
    line: 3,
    column: 2,
    mode: "file",
  });
  assert.equal(parseOpenPayload("{}").error, "missing path");
  assert.equal(parseOpenPayload("not json").error, "invalid json");
  assert.equal(parseOpenPayload(JSON.stringify({ path: "/a", line: 0 })).line, null);
  assert.deepEqual(
    parseOpenPayload(JSON.stringify({ path: "/a", mode: "diff", baseRef: " master " })),
    { path: "/a", line: null, column: null, mode: "diff", baseRef: "master" },
  );
  assert.equal(parseOpenPayload(JSON.stringify({ path: "/a", thread: "dth_1" })).thread, "dth_1");
});

test("parseOpenPayload expands ~ to the host home, and only a leading ~/", () => {
  const home = require("node:os").homedir();
  const parse = (target) => parseOpenPayload(JSON.stringify({ path: target })).path;
  assert.equal(parse("~/.omp/agent/config.yml"), `${home}/.omp/agent/config.yml`);
  assert.equal(parse("~"), home);
  assert.equal(parse("/srv/~/x"), "/srv/~/x");
  assert.equal(parse("~other/x"), "~other/x");
});

test("POST /open on a directory reveals it in the Explorer instead of opening it", async () => {
  const revealed = [];
  let openedFile = false;
  const handler = createRequestHandler({
    fileExists: () => true,
    isDirectory: (target) => target === "/repo/src",
    revealFolder: async (target) => {
      revealed.push(target);
    },
    openFile: async () => {
      openedFile = true;
    },
    saveSession: async () => {},
  });
  const res = await runHandler(
    handler,
    mockReq({ method: "POST", url: "/open", body: JSON.stringify({ path: "/repo/src" }) }),
  );
  assert.equal(res.status, 200);
  assert.deepEqual(revealed, ["/repo/src"]);
  assert.equal(openedFile, false);
});

test("POST /command runs only the allowlisted commands", async () => {
  const ran = [];
  const handler = createRequestHandler({
    runCommand: (command) => {
      ran.push(command);
    },
  });
  const send = (command) =>
    runHandler(
      handler,
      mockReq({
        method: "POST",
        url: "/command",
        body: JSON.stringify({ folder: "/repo", command }),
      }),
    );
  assert.equal((await send("quickOpen")).status, 200);
  assert.equal((await send("openFile")).status, 200);
  assert.equal((await send("workbench.action.terminal.new")).status, 400);
  assert.equal((await send("toString")).status, 400);
  assert.deepEqual(ran, ["quickOpen", "openFile"]);
});

test("copied settings resolve folder variables to the project, not the window's first folder", () => {
  const resolved = resolveProjectFolderVariables(
    {
      "python.defaultInterpreterPath": "${workspaceFolder}/.venv-ide/bin/python",
      "python.analysis.extraPaths": ["${workspaceRoot}/src", "${workspaceFolder:other}/lib"],
      "window.title": "${workspaceFolderBasename} ${activeEditorShort}",
      "editor.tabSize": 4,
    },
    "/home/u/stackmod",
  );
  assert.deepEqual(resolved, {
    "python.defaultInterpreterPath": "/home/u/stackmod/.venv-ide/bin/python",
    "python.analysis.extraPaths": ["/home/u/stackmod/src", "${workspaceFolder:other}/lib"],
    "window.title": "stackmod ${activeEditorShort}",
    "editor.tabSize": 4,
  });
});

test("parseJsonc reads settings files: comments, trailing commas, look-alikes in strings", () => {
  const text = `{
    // line comment
    "a": "http://x/y", /* block */
    "b": ",}",
    "c": [1, 2,],
    "[python]": { "editor.tabSize": 4, },
  }`;
  assert.deepEqual(parseJsonc(text), {
    a: "http://x/y",
    b: ",}",
    c: [1, 2],
    "[python]": { "editor.tabSize": 4 },
  });
});

test("broker routes a switch to the window of its workspace file, newest first", async () => {
  const calls = [];
  const registration = (id, port, workspaceFile, startedAt) => [
    id,
    { id, port, folders: ["/root", "/repo/a"], workspaceFile, startedAt, lastSeen: 10_000 },
  ];
  const handler = createBrokerHandler({
    registrations: new Map([
      registration("folder-window", 9001, null, 300),
      registration("old", 9002, "/ws/paseo.code-workspace", 100),
      registration("new", 9003, "/ws/paseo.code-workspace", 200),
    ]),
    now: () => 10_000,
    forward: async (input) => {
      calls.push(input);
      return { status: 200, body: JSON.stringify({ ok: true }) };
    },
  });
  const response = await runHandler(
    handler,
    mockReq({
      method: "POST",
      url: "/broker/switch",
      body: JSON.stringify({ folder: "/repo/b", workspaceFile: "/ws/paseo.code-workspace" }),
    }),
  );
  assert.equal(response.status, 200);
  assert.deepEqual(
    calls.map((call) => [call.port, call.route]),
    [[9003, "/switch"]],
  );
});

test("POST /open with mode=diff opens a diff instead of the file", async () => {
  const diffCalls = [];
  let openedFile = false;
  const handler = createRequestHandler({
    fileExists: () => true,
    openFile: async () => {
      openedFile = true;
    },
    openDiff: async ({ path: target, baseRef, comparison }) => {
      diffCalls.push([target, baseRef, comparison]);
    },
  });
  const res = await runHandler(
    handler,
    mockReq({
      method: "POST",
      url: "/open",
      body: JSON.stringify({
        path: "/repo/a.ts",
        mode: "diff",
        baseRef: "master",
        comparison: "all",
      }),
    }),
  );
  assert.equal(res.status, 200);
  assert.deepEqual(diffCalls, [["/repo/a.ts", "master", "all"]]);
  assert.equal(openedFile, false);
});

/**
 * main has a.ts, gone.ts, moved.ts, same.ts and dir/only.ts. `feature` changes a.ts, deletes
 * gone.ts and dir/, renames moved.ts and same.ts, adds added.ts; main then moves on.
 */
function diffFixture(t) {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), "paseo-bridge-"));
  t.after(() => fs.rmSync(repo, { recursive: true, force: true }));
  const git = (...args) => execFileSync("git", ["-C", repo, ...args], { encoding: "utf8" }).trim();
  const write = (name, text) => {
    fs.mkdirSync(path.dirname(path.join(repo, name)), { recursive: true });
    fs.writeFileSync(path.join(repo, name), text);
  };
  const commit = () => {
    git("add", "-A");
    git("-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "c");
    return git("rev-parse", "HEAD");
  };
  git("init", "-qb", "main");
  for (const name of ["a.ts", "gone.ts", "moved.ts", "same.ts", "dir/only.ts"]) {
    write(name, `${name}\none\ntwo\nthree\n`);
  }
  const forkPoint = commit();
  git("checkout", "-qb", "feature");
  write("a.ts", "committed\n");
  write("added.ts", "added\n");
  fs.rmSync(path.join(repo, "dir"), { recursive: true });
  git("rm", "-q", "gone.ts");
  git("mv", "moved.ts", "renamed.ts");
  git("mv", "same.ts", "only-renamed.ts");
  write("renamed.ts", "moved.ts\none\ntwo\nTHREE\n");
  commit();
  git("checkout", "-q", "main");
  write("a.ts", "main moved on\n");
  commit();
  git("checkout", "-q", "feature");
  const sides = async (name, extra) => {
    const resolved = await resolveDiffSides({ repo, path: path.join(repo, name), ...extra });
    const text = (side) => side && git("cat-file", "blob", side.blob);
    return {
      left: text(resolved.left),
      right: resolved.right?.onDisk
        ? fs.readFileSync(path.join(repo, name), "utf8").trim()
        : text(resolved.right),
    };
  };
  return { repo, git, write, sides, forkPoint };
}

test("a diff compares the versions the Changes pane compares, not always HEAD", async (t) => {
  const { sides, write, forkPoint } = diffFixture(t);
  const original = "a.ts\none\ntwo\nthree";
  // Committed and clean: "All changes" still has the change; HEAD has none.
  assert.deepEqual(await sides("a.ts", { comparison: "all", baseRef: "main" }), {
    left: original,
    right: "committed",
  });
  await assert.rejects(sides("a.ts", { comparison: "uncommitted" }), { code: "unchanged" });

  write("a.ts", "edited\n");
  assert.deepEqual(await sides("a.ts", { comparison: "all", baseRef: forkPoint }), {
    left: original,
    right: "edited",
  });
  assert.deepEqual(await sides("a.ts", { comparison: "base", baseRef: "main" }), {
    left: original,
    right: "committed",
  });
  assert.deepEqual(await sides("a.ts", { comparison: "uncommitted" }), {
    left: "committed",
    right: "edited",
  });
  await assert.rejects(sides("a.ts", { comparison: "all", baseRef: "nope" }), /base not found/);
});

test("a diff has an empty side for an added or deleted file, and follows a rename", async (t) => {
  const { repo, sides, write } = diffFixture(t);
  const all = { comparison: "all", baseRef: "main" };
  assert.deepEqual(await sides("added.ts", all), { left: null, right: "added" });
  assert.equal((await sides("gone.ts", all)).right, null);
  // Its directory is gone too.
  assert.equal((await sides("dir/only.ts", all)).left, "dir/only.ts\none\ntwo\nthree");
  assert.deepEqual(await sides("renamed.ts", { ...all, oldPath: "moved.ts" }), {
    left: "moved.ts\none\ntwo\nthree",
    right: "moved.ts\none\ntwo\nTHREE",
  });
  await assert.rejects(sides("only-renamed.ts", { ...all, oldPath: "same.ts" }), {
    code: "renamed",
  });
  write("untracked.ts", "new\n");
  assert.deepEqual(await sides("untracked.ts", { comparison: "uncommitted" }), {
    left: null,
    right: "new",
  });
  fs.mkdirSync(path.join(repo, "nested"));
  await assert.rejects(sides("nested", all), { code: "directory" });
});

test("a repository without commits diffs every file as added", async (t) => {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), "paseo-bridge-"));
  t.after(() => fs.rmSync(repo, { recursive: true, force: true }));
  execFileSync("git", ["-C", repo, "init", "-q"]);
  fs.writeFileSync(path.join(repo, "a.ts"), "x\n");
  const { left, right } = await resolveDiffSides({
    repo,
    path: path.join(repo, "a.ts"),
    comparison: "uncommitted",
  });
  assert.equal(left, null);
  assert.equal(right.onDisk, true);
});

test("a diff of a deleted file opens, and one with nothing to show says why", async (t) => {
  const { repo } = diffFixture(t);
  const opened = [];
  const handler = createRequestHandler({
    fileExists: () => false,
    openDiff: async (request) => {
      if (request.path === "/repo/same.ts") {
        await resolveDiffSides({ repo, path: path.join(repo, "a.ts"), comparison: "uncommitted" });
      }
      opened.push(request.path);
    },
    saveSession: async () => {},
    log: () => {},
  });
  const post = (target) =>
    runHandler(
      handler,
      mockReq({
        method: "POST",
        url: "/open",
        body: JSON.stringify({ path: target, mode: "diff" }),
      }),
    );
  assert.equal((await post("/repo/deleted.ts")).status, 200);
  assert.deepEqual(opened, ["/repo/deleted.ts"]);
  const res = await post("/repo/same.ts");
  assert.equal(res.status, 422);
  assert.equal(JSON.parse(res.body).code, "unchanged");
});

test("hasDiffTab matches only the exact revision pair on screen", () => {
  const uri = (value) => ({ toString: () => value });
  const left = uri('paseo-git:/a.sh?{"ref":"main"}');
  const right = uri('paseo-git:/a.sh?{"ref":"HEAD"}');
  const withTabs = (tabs) => ({ window: { tabGroups: { all: [{ tabs }] } } });

  assert.equal(
    hasDiffTab(withTabs([{ input: { original: left, modified: right } }]), left, right),
    true,
  );
  // Same file, different base — a stale tab must not pass for a new request.
  assert.equal(
    hasDiffTab(
      withTabs([{ input: { original: uri('paseo-git:/a.sh?{"ref":"dev"}'), modified: right } }]),
      left,
      right,
    ),
    false,
  );
  // A plain editor for the same file is not a diff.
  assert.equal(hasDiffTab(withTabs([{ input: { uri: right } }]), left, right), false);
  assert.equal(hasDiffTab({ window: { tabGroups: {} } }, left, right), false);
  // The tab API gives an image's diff no input.
  const image = withTabs([{ input: undefined, label: "a.png (diff vs main)" }]);
  assert.equal(hasDiffTab(image, left, right, "a.png (diff vs main)"), true);
  assert.equal(hasDiffTab(image, left, right, "b.png (diff vs main)"), false);
});

test("GET /health returns ok", async () => {
  const handler = createRequestHandler({ openFile: async () => {} });
  const res = await runHandler(handler, mockReq({ method: "GET", url: "/health" }));
  assert.equal(res.status, 200);
  assert.match(res.body, /paseo-bridge/);
});

test("POST /open calls openFile with parsed args", async () => {
  const calls = [];
  const handler = createRequestHandler({
    fileExists: () => true,
    openFile: async (target, line, column) => {
      calls.push([target, line, column]);
    },
  });
  const res = await runHandler(
    handler,
    mockReq({
      method: "POST",
      url: "/open",
      body: JSON.stringify({ path: "/repo/a.ts", line: 5, column: 1 }),
    }),
  );
  assert.equal(res.status, 200);
  assert.deepEqual(calls, [["/repo/a.ts", 5, 1]]);
});

test("POST /open with a missing path returns 400 and does not open", async () => {
  let called = false;
  const handler = createRequestHandler({
    openFile: async () => {
      called = true;
    },
  });
  const res = await runHandler(
    handler,
    mockReq({ method: "POST", url: "/open", body: JSON.stringify({}) }),
  );
  assert.equal(res.status, 400);
  assert.equal(called, false);
});

test("POST /open for a path that is not on disk returns 404 and does not open", async () => {
  let called = false;
  const handler = createRequestHandler({
    fileExists: () => false,
    openFile: async () => {
      called = true;
    },
  });
  const res = await runHandler(
    handler,
    mockReq({
      method: "POST",
      url: "/open",
      body: JSON.stringify({ path: "/repo/gone.ts" }),
    }),
  );
  assert.equal(res.status, 404);
  assert.equal(called, false);
});

test("POST /close-all closes every editor in the worker window", async () => {
  let called = false;
  const savedFolders = [];
  const handler = createRequestHandler({
    closeEditors: async () => {
      called = true;
    },
    saveSession: async (folder) => savedFolders.push(folder),
  });
  const response = await runHandler(
    handler,
    mockReq({
      method: "POST",
      url: "/close-all",
      body: JSON.stringify({ folder: "/repo" }),
    }),
  );

  assert.equal(response.status, 200);
  assert.equal(called, true);
  assert.deepEqual(savedFolders, ["/repo"]);
});

test("captureEditorSession records file order, groups, and the globally active tab", () => {
  const first = { input: { uri: { fsPath: "/repo/a.ts" } } };
  const second = { input: { uri: { fsPath: "/repo/b.ts" } } };
  const ignored = { input: {} };
  const session = captureEditorSession({
    window: {
      tabGroups: {
        activeTabGroup: { activeTab: second },
        all: [
          { viewColumn: 1, tabs: [first, ignored] },
          { viewColumn: 2, tabs: [second] },
        ],
      },
    },
  });

  assert.deepEqual(session, {
    version: 1,
    files: [
      { path: "/repo/a.ts", viewColumn: 1, active: false },
      { path: "/repo/b.ts", viewColumn: 2, active: true },
    ],
  });
});

test("restoreEditorSession keeps unsaved editors, skips missing files, and focuses the active file last", async () => {
  const calls = [];
  const saved = { input: { uri: { fsPath: "/repo/stale.ts" } }, isDirty: false };
  const dirty = { input: { uri: { fsPath: "/repo/editing.ts" } }, isDirty: true };
  const vscode = {
    Uri: { file: (filePath) => ({ fsPath: filePath }) },
    commands: {
      executeCommand: async (command, uri, options) =>
        calls.push(["command", command, uri?.fsPath, options]),
    },
    window: {
      tabGroups: {
        all: [{ tabs: [saved, dirty] }],
        close: async (tabs) => calls.push(["close", tabs.map((tab) => tab.input.uri.fsPath)]),
      },
    },
  };

  const result = await restoreEditorSession(
    {
      files: [
        { path: "/repo/active.ts", viewColumn: 1, active: true },
        { path: "/repo/gone.ts", viewColumn: 1, active: false },
        { path: "/repo/other.ts", viewColumn: 2, active: false },
      ],
    },
    vscode,
    (target) => target !== "/repo/gone.ts",
  );

  assert.deepEqual(result, { restored: 2, failed: 1 });
  // Closing a dirty editor would ask whether to save, in a window nobody may be watching.
  assert.deepEqual(calls[0], ["close", ["/repo/stale.ts"]]);
  assert.deepEqual(
    calls.slice(1).map((call) => [call[1], call[2], call[3].preserveFocus]),
    [
      ["vscode.open", "/repo/other.ts", true],
      ["vscode.open", "/repo/active.ts", false],
    ],
  );
});

test("POST /restore restores the saved session for the worker folder", async () => {
  const folders = [];
  const handler = createRequestHandler({
    restoreSession: async (folder) => {
      folders.push(folder);
      return { found: true, restored: 2, failed: 0 };
    },
  });
  const response = await runHandler(
    handler,
    mockReq({
      method: "POST",
      url: "/restore",
      body: JSON.stringify({ folder: "/repo" }),
    }),
  );

  assert.equal(response.status, 200);
  assert.deepEqual(folders, ["/repo"]);
  assert.deepEqual(JSON.parse(response.body), {
    ok: true,
    found: true,
    restored: 2,
    failed: 0,
  });
});

test("unknown route returns 404", async () => {
  const handler = createRequestHandler({ openFile: async () => {} });
  const res = await runHandler(handler, mockReq({ method: "GET", url: "/nope" }));
  assert.equal(res.status, 404);
});

function liveRegistrations(now, entries) {
  return new Map(
    entries.map(([id, startedAt, extra = {}]) => [
      id,
      { id, port: 9000 + startedAt, folders: ["/repo"], startedAt, lastSeen: now, ...extra },
    ]),
  );
}

test("a page's first request never reaches a window that started before the page", () => {
  const now = 100_000;
  // The previous page's extension host is still heartbeating, and it is the newest one there.
  const onlyStale = liveRegistrations(now, [["previous-page", 90_000]]);
  assert.deepEqual(
    selectBrokerTargets(onlyStale, { path: "/repo/a.ts", folder: "/repo", pageAgeMs: 5_000 }, now),
    [],
  );

  const withOwn = liveRegistrations(now, [
    ["previous-page", 90_000],
    ["this-page", 97_000],
  ]);
  assert.deepEqual(
    selectBrokerTargets(withOwn, { path: "/repo/a.ts", pageAgeMs: 5_000 }, now).map(
      (target) => target.id,
    ),
    ["this-page"],
  );
});

test("a page that knows its window keeps it, and finds its restarted extension host", () => {
  const now = 100_000;
  const registrations = liveRegistrations(now, [
    ["own", 50_000],
    ["other-page", 80_000],
  ]);
  const known = { path: "/repo/a.ts", windowId: "own", windowStartedAt: 50_000, pageAgeMs: 60_000 };
  assert.deepEqual(
    selectBrokerTargets(registrations, known, now).map((target) => target.id),
    ["own"],
  );

  // The page's extension host restarted: its new worker is the one newer than the old.
  const restarted = liveRegistrations(now, [
    ["older-page", 40_000],
    ["own-restarted", 70_000],
  ]);
  assert.deepEqual(
    selectBrokerTargets(restarted, known, now).map((target) => target.id),
    ["own-restarted"],
  );

  // Nothing newer: the window's session is gone, and the page must not be sent elsewhere.
  const gone = liveRegistrations(now, [["older-page", 40_000]]);
  assert.deepEqual(selectBrokerTargets(gone, known, now), []);
});

test("broker sends a page's request to its own window only, and names that window", async () => {
  const now = 100_000;
  const registrations = liveRegistrations(now, [["own", 97_000]]);
  const calls = [];
  const handler = createBrokerHandler({
    registrations,
    now: () => now,
    forward: async (input) => {
      calls.push(input);
      return { status: 409, body: JSON.stringify({ ok: false, error: "no workspace file" }) };
    },
  });
  const response = await runHandler(
    handler,
    mockReq({
      method: "POST",
      url: "/broker/switch",
      body: JSON.stringify({
        folder: "/repo",
        workspaceFile: "/ws.code-workspace",
        pageAgeMs: 5_000,
      }),
    }),
  );

  // A window that does not have the workspace open answers for the page; nothing else is tried.
  assert.equal(response.status, 409);
  assert.equal(calls.length, 1);
  assert.equal(registrations.has("own"), true);
  assert.deepEqual(JSON.parse(response.body).window, { id: "own", startedAt: 97_000 });
});

test("broker answers 504 for a slow window and keeps it registered", async () => {
  const now = 100_000;
  const registrations = liveRegistrations(now, [["own", 97_000]]);
  const handler = createBrokerHandler({
    registrations,
    now: () => now,
    forward: async () => {
      const error = new Error("no answer within 60000ms");
      error.timedOut = true;
      throw error;
    },
  });
  const response = await runHandler(
    handler,
    mockReq({
      method: "POST",
      url: "/broker/open",
      body: JSON.stringify({ path: "/repo/big.log", windowId: "own", windowStartedAt: 97_000 }),
    }),
  );

  assert.equal(response.status, 504);
  assert.equal(registrations.has("own"), true);
});

test("broker prefers the newest worker for the page's exact workspace folder", () => {
  const now = 10_000;
  const registrations = new Map([
    [
      "old-hidden",
      {
        id: "old-hidden",
        port: 9001,
        folders: ["/repo/old"],
        focused: true,
        startedAt: 100,
        lastSeen: now,
      },
    ],
    [
      "current",
      {
        id: "current",
        port: 9002,
        folders: ["/repo/current"],
        focused: false,
        startedAt: 200,
        lastSeen: now,
      },
    ],
    [
      "stale-same-folder",
      {
        id: "stale-same-folder",
        port: 9003,
        folders: ["/repo/current"],
        focused: false,
        startedAt: 150,
        lastSeen: now,
      },
    ],
  ]);

  const targets = selectBrokerTargets(
    registrations,
    { path: "/outside/file.ts", folder: "/repo/current" },
    now,
  );

  assert.equal(targets[0].id, "current");
  assert.equal(targets[1].id, "stale-same-folder");
  assert.equal(targets.length, 2);
});

test("broker drops expired workers and uses file containment without a folder hint", () => {
  const now = 20_000;
  const registrations = new Map([
    [
      "expired",
      {
        id: "expired",
        port: 9001,
        folders: ["/repo"],
        focused: true,
        startedAt: 300,
        lastSeen: 1,
      },
    ],
    [
      "matching",
      {
        id: "matching",
        port: 9002,
        folders: ["/repo"],
        focused: false,
        startedAt: 100,
        lastSeen: now,
      },
    ],
  ]);

  const targets = selectBrokerTargets(registrations, { path: "/repo/src/file.ts" }, now);

  assert.deepEqual(
    targets.map((target) => target.id),
    ["matching"],
  );
});

test("broker forwards its dedicated open route to the matching worker", async () => {
  const calls = [];
  const registrations = new Map([
    [
      "current",
      {
        id: "current",
        port: 9002,
        folders: ["/repo/current"],
        focused: false,
        startedAt: 200,
        sequence: 1,
        lastSeen: 10_000,
      },
    ],
  ]);
  const handler = createBrokerHandler({
    registrations,
    now: () => 10_000,
    forward: async (input) => {
      calls.push(input);
      return { status: 200, body: JSON.stringify({ ok: true }) };
    },
  });

  const response = await runHandler(
    handler,
    mockReq({
      method: "POST",
      url: "/broker/open",
      body: JSON.stringify({
        path: "/outside/file.ts",
        folder: "/repo/current",
      }),
    }),
  );

  assert.equal(response.status, 200);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].port, 9002);
});

test("broker does not expose the legacy fixed-port open route", async () => {
  const handler = createBrokerHandler();
  const response = await runHandler(
    handler,
    mockReq({
      method: "POST",
      url: "/open",
      body: JSON.stringify({ path: "/repo/file.ts", folder: "/repo" }),
    }),
  );

  assert.equal(response.status, 404);
});

test("broker routes close-all to the matching worker", async () => {
  const calls = [];
  const registrations = new Map([
    [
      "current",
      {
        id: "current",
        port: 9002,
        folders: ["/repo/current"],
        focused: false,
        startedAt: 200,
        sequence: 1,
        lastSeen: 10_000,
      },
    ],
  ]);
  const handler = createBrokerHandler({
    registrations,
    now: () => 10_000,
    forward: async (input) => {
      calls.push(input);
      return { status: 200, body: JSON.stringify({ ok: true }) };
    },
  });
  const response = await runHandler(
    handler,
    mockReq({
      method: "POST",
      url: "/broker/close-all",
      body: JSON.stringify({ folder: "/repo/current" }),
    }),
  );

  assert.equal(response.status, 200);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].route, "/close-all");
});

test("broker routes restore to the matching worker", async () => {
  const calls = [];
  const registrations = new Map([
    [
      "current",
      {
        id: "current",
        port: 9002,
        folders: ["/repo/current"],
        focused: false,
        startedAt: 200,
        sequence: 1,
        lastSeen: 10_000,
      },
    ],
  ]);
  const handler = createBrokerHandler({
    registrations,
    now: () => 10_000,
    forward: async (input) => {
      calls.push(input);
      return { status: 200, body: JSON.stringify({ ok: true, restored: 2 }) };
    },
  });
  const response = await runHandler(
    handler,
    mockReq({
      method: "POST",
      url: "/broker/restore",
      body: JSON.stringify({ folder: "/repo/current" }),
    }),
  );

  assert.equal(response.status, 200);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].route, "/restore");
});
