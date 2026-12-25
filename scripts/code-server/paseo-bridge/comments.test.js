// Run with: node --test scripts/code-server/paseo-bridge/
const test = require("node:test");
const assert = require("node:assert");
const fs = require("node:fs");
const http = require("node:http");
const os = require("node:os");
const path = require("node:path");
const { PaseoComments, anchorFor, describeThread } = require("./comments.js");
const { followDocThreads, readOwnerSocket, requestDocThreads } = require("./daemon.js");

class Range {
  constructor(startLine, startCharacter, endLine, endCharacter) {
    this.start = { line: startLine, character: startCharacter };
    this.end = { line: endLine, character: endCharacter };
  }
  isEqual(other) {
    return JSON.stringify(this) === JSON.stringify(other);
  }
}

class EventEmitter {
  listeners = new Set();
  event = (listener) => {
    this.listeners.add(listener);
    return { dispose: () => this.listeners.delete(listener) };
  };
  fire(value) {
    for (const listener of this.listeners) listener(value);
  }
  dispose() {}
}

class MarkdownString {
  constructor(value) {
    this.value = value;
  }
  toString() {
    return this.value;
  }
}

const fileUri = (fsPath) => ({ scheme: "file", fsPath, toString: () => `file://${fsPath}` });
const revisionUri = (repo, file, blob) => {
  const query = JSON.stringify({ repo, path: file, blob });
  return { scheme: "paseo-git", query, toString: () => `paseo-git:${query}` };
};

function fakeVsCode({ documents = [], tabs = [] } = {}) {
  const views = [];
  const vscode = {
    Range,
    MarkdownString,
    EventEmitter,
    TextEditorSelectionChangeKind: { Keyboard: 1, Mouse: 2, Command: 3 },
    languages: { registerCodeLensProvider: () => ({ dispose() {} }) },
    CommentMode: { Preview: 1 },
    CommentThreadState: { Unresolved: 0, Resolved: 1 },
    CommentThreadCollapsibleState: { Collapsed: 0, Expanded: 1 },
    Uri: { file: fileUri },
    commands: {
      ran: [],
      executeCommand: async (...command) => {
        vscode.commands.ran.push(command);
      },
    },
    workspace: {
      textDocuments: documents,
      openTextDocument: async (uri) =>
        documents.find((document) => document.uri.toString() === uri.toString()),
    },
    window: {
      onDidChangeTextEditorSelection: () => ({ dispose() {} }),
      onDidChangeActiveTextEditor: () => ({ dispose() {} }),
      tabGroups: { all: [{ tabs }] },
      errors: [],
      showErrorMessage: async (message) => {
        vscode.window.errors.push(message);
      },
      showInformationMessage: async () => {},
      showQuickPick: async (items) => items[1],
    },
    comments: {
      createCommentController: () => ({
        createCommentThread(uri, range, comments) {
          const view = { uri, range, comments, disposed: false };
          view.dispose = () => {
            view.disposed = true;
          };
          views.push(view);
          return view;
        },
        dispose() {},
      }),
    },
  };
  return { vscode, views };
}

const thread = (overrides = {}) => ({
  id: "dth_1",
  agentId: "agent-1",
  agentTitle: "Pricing agent",
  path: "a.py",
  filePath: "/repo/a.py",
  status: "open",
  anchor: { quote: "x", startLine: 3, endLine: 3 },
  placement: { startLine: 3, endLine: 3, outdated: false },
  delivery: { state: "idle" },
  messages: [{ author: "user", body: "Why?", ts: "2026-12-24T00:00:00.000Z" }],
  ...overrides,
});
const answer = { author: "agent", body: "Because.", ts: "2026-12-24T00:01:00.000Z" };

function setUp({ request, ...ui }) {
  const { vscode, views } = fakeVsCode(ui);
  const comments = new PaseoComments({
    vscode,
    projectFolder: () => "/repo",
    log: () => {},
    request,
  });
  comments.scheduleRefresh = () => {};
  comments.createController();
  return { vscode, views, comments };
}

test("an answer updates the shown thread in place", async () => {
  let threads = [thread({ delivery: { state: "working" } })];
  const { views, comments } = setUp({ request: async () => ({ threads }) });
  await comments.refresh();
  assert.strictEqual(views.length, 1);
  assert.match(views[0].label, /Pricing agent is working/);
  threads = [
    thread({
      messages: [...threads[0].messages, answer],
      placement: { startLine: 9, endLine: 10, outdated: false },
    }),
  ];
  await comments.refresh();
  assert.strictEqual(views.length, 1);
  assert.strictEqual(views[0].label, "Pricing agent");
  assert.deepStrictEqual(
    views[0].comments.map((comment) => comment.body.value),
    ["Why?", "Because."],
  );
  assert.deepStrictEqual(views[0].range, new Range(8, 0, 9, 0));
  threads = [];
  await comments.refresh();
  assert.strictEqual(views[0].disposed, true);
});

test("a new comment keeps VS Code's own thread, sent to the picked agent", async () => {
  const uri = fileUri("/repo/a.py");
  const requests = [];
  const created = thread();
  const { views, comments } = setUp({
    documents: [{ uri, isDirty: false, getText: () => "one\ntwo\nthree\nfour" }],
    request: async (type, params) => {
      requests.push({ type, params });
      if (type === "doc_threads.recipients.request") {
        return {
          recipients: [
            { agentId: "agent-2", title: "Other" },
            { agentId: "agent-1", title: "Pricing agent" },
          ],
        };
      }
      return type === "doc_threads.create.request" ? { thread: created } : { threads: [created] };
    },
  });
  // A selection made elsewhere in the file says nothing about these lines.
  comments.asked = { uri: uri.toString(), selection: new Range(0, 0, 0, 3) };
  // Lines 2 and 3 selected, ending at the start of line 4.
  const view = { uri, range: new Range(1, 0, 3, 0), dispose() {} };
  await comments.send({ thread: view, text: " Why? " });
  const { params } = requests.find(({ type }) => type === "doc_threads.create.request");
  assert.deepStrictEqual(params, {
    cwd: "/repo",
    agentId: "agent-1",
    path: "/repo/a.py",
    anchor: { startLine: 2, endLine: 3, quote: "two\nthree" },
    body: "Why?",
    send: true,
  });
  await comments.refresh();
  assert.strictEqual(views.length, 0);
  assert.strictEqual(view.comments.length, 1);
});

test("a thread started on a word says which word of its line it is", async () => {
  const uri = fileUri("/repo/a.py");
  const text = "one\r\ntwo two\r\nthree";
  const document = {
    uri,
    isDirty: false,
    getText: () => text,
    lineAt: () => ({ text: "two two" }),
  };
  const created = [];
  const { vscode, comments } = setUp({
    documents: [document],
    request: async (type, params) => {
      if (type === "doc_threads.recipients.request") return { recipients: [{ agentId: "a" }] };
      if (type === "doc_threads.create.request") created.push(params.anchor);
      return { thread: thread(), threads: [] };
    },
  });
  vscode.window.activeTextEditor = { document, selection: new Range(1, 4, 1, 7) };
  await comments.startAtSelection();
  await comments.send({
    thread: { uri, range: new Range(1, 0, 1, 7), dispose() {} },
    text: "Why?",
  });
  const lines = { startLine: 2, endLine: 2, quote: "two two" };
  const selected = { text: "two", before: "one\ntwo ", after: "\nthree" };
  assert.deepStrictEqual(created, [{ ...lines, selected }]);
});

test("the shortcut goes on with the thread on the same word, and starts one on another", async () => {
  const uri = fileUri("/repo/a.py");
  const document = { uri, getText: () => "two two", lineAt: () => ({ text: "two two" }) };
  const existing = thread({
    anchor: {
      quote: "two two",
      startLine: 1,
      endLine: 1,
      selected: { text: "two", before: "two " },
    },
    placement: { startLine: 1, endLine: 1, outdated: false },
  });
  const { vscode, views, comments } = setUp({ request: async () => ({ threads: [existing] }) });
  await comments.refresh();
  vscode.window.activeTextEditor = { document, selection: new Range(0, 4, 0, 7) };
  await comments.startAtSelection(true);
  assert.strictEqual(views.length, 1);
  assert.deepStrictEqual(vscode.commands.ran, [["workbench.action.focusCommentOnCurrentLine"]]);
  vscode.window.activeTextEditor.selection = new Range(0, 0, 0, 3);
  await comments.startAtSelection(true);
  assert.strictEqual(views.length, 2);
});

test("the shortcut opens Problems, as usual, where no thread can start", async () => {
  const { vscode, comments } = setUp({ request: async () => ({ threads: [] }) });
  const document = { uri: { scheme: "output", toString: () => "output:tasks" } };
  vscode.window.activeTextEditor = { document, selection: new Range(0, 0, 0, 3) };
  await comments.startAtSelection(true);
  assert.deepStrictEqual(vscode.commands.ran, [["workbench.actions.view.problems"]]);
});

test("Start thread opens VS Code's box under the selected lines, and a second one beside a thread", async () => {
  const uri = fileUri("/repo/a.py");
  const document = { uri, isDirty: false, lineAt: (line) => ({ text: "x".repeat(line + 1) }) };
  const { vscode, views, comments } = setUp({ request: async () => ({ threads: [thread()] }) });
  await comments.refresh();
  // Lines 1 and 2, ending at the start of line 3.
  vscode.window.activeTextEditor = { document, selection: new Range(0, 0, 2, 0) };
  await comments.startAtSelection();
  assert.deepStrictEqual(vscode.commands.ran, [
    [
      "workbench.action.addComment",
      { range: { startLineNumber: 1, endLineNumber: 2, endColumn: 3 } },
    ],
  ]);
  // VS Code's command would only fold and unfold the thread that ends on line 3.
  vscode.window.activeTextEditor.selection = new Range(2, 0, 2, 1);
  await comments.startAtSelection();
  assert.strictEqual(vscode.commands.ran.length, 1);
  assert.strictEqual(views[1].label, "Start thread");
  assert.strictEqual(views[1].collapsibleState, 1);
});

test("a thread asked for by id is opened once it is listed, resolved or not", async () => {
  let threads = [];
  const { views, comments } = setUp({ request: async () => ({ threads }) });
  const revealed = comments.reveal("dth_1");
  await comments.refresh();
  threads = [thread({ status: "resolved" })];
  await comments.refresh();
  await revealed;
  assert.strictEqual(views[0].collapsibleState, 1);
});

test("Escape closes the open threads of the file, and only of that file", async () => {
  const other = thread({ id: "dth_2", filePath: "/repo/b.py" });
  const { vscode, views, comments } = setUp({
    request: async () => ({ threads: [thread(), other] }),
  });
  await comments.refresh();
  // The user opened both, which VS Code does not tell.
  const changes = views.map((view) => {
    const states = [];
    Object.defineProperty(view, "collapsibleState", { set: (state) => states.push(state) });
    return states;
  });
  vscode.window.activeTextEditor = { document: { uri: fileUri("/repo/a.py") } };
  await comments.hideThreads();
  assert.strictEqual(changes[0].at(-1), 0);
  assert.deepStrictEqual(changes[1], []);
});

test("the line breaks of a user's message stay", async () => {
  const messages = [{ ...answer, author: "user", body: "one\ntwo" }];
  const { views, comments } = setUp({ request: async () => ({ threads: [thread({ messages })] }) });
  await comments.refresh();
  assert.strictEqual(views[0].comments[0].body.value, "one  \ntwo");
});

test("a failed send says why and offers the text back", async () => {
  const { vscode, comments } = setUp({
    request: async () => {
      throw new Error("no daemon");
    },
  });
  const entry = { view: { uri: fileUri("/repo/a.py") }, thread: thread() };
  comments.shown.set("dth_1 file:///repo/a.py", entry);
  await comments.send({ thread: entry.view, text: "Again?" });
  assert.deepStrictEqual(vscode.window.errors, ["Paseo: no daemon"]);
});

test("unsaved text and the new side of a diff are placed by their own text", async () => {
  const dirty = { uri: fileUri("/repo/a.py"), isDirty: true, getText: () => "edited" };
  const oldSide = { uri: revisionUri("/repo", "b.py", "1"), isDirty: false, getText: () => "old" };
  const newSide = { uri: revisionUri("/repo", "b.py", "2"), isDirty: false, getText: () => "new" };
  const contents = [];
  const { views, comments } = setUp({
    documents: [dirty, oldSide, newSide],
    tabs: [{ input: { original: oldSide.uri, modified: newSide.uri } }],
    request: async (_type, params) => {
      if (!params.path) return { threads: [thread()] };
      contents.push([params.path, params.content]);
      return {
        threads: [thread({ placement: { startLine: 1, endLine: 1, outdated: true } })],
      };
    },
  });
  await comments.refresh();
  assert.deepStrictEqual(contents, [
    ["/repo/a.py", "edited"],
    ["/repo/b.py", "new"],
  ]);
  assert.match(views[0].label, /Outdated/);
  const ranges = (document) =>
    comments.controller.commentingRangeProvider.provideCommentingRanges({
      ...document,
      lineCount: 1,
    }).length;
  assert.deepStrictEqual([ranges(dirty), ranges(oldSide), ranges(newSide)], [1, 0, 1]);
});

test("an unanswered comment can be sent again; a blank line is quoted as its break", () => {
  assert.deepStrictEqual(describeThread(thread()), {
    label: "Pricing agent · Not answered yet",
    contextValue: "undelivered",
  });
  assert.strictEqual(anchorFor("a\n\nb", 2, 2).quote, "\n");
});

test("talks to the daemon over its owner socket and reconnects the feed", async (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "bridge-"));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const socket = path.join(home, "owner.sock");
  fs.writeFileSync(path.join(home, "paseo.pid"), JSON.stringify({ ownerEndpoint: socket }));
  const ownerSocket = () => readOwnerSocket({ PASEO_HOME: home });
  let feeds = 0;
  const server = http.createServer((req, res) => {
    if (req.url === "/api/doc-threads/events") {
      feeds += 1;
      res.write('\n{"type":"doc_threads.changed"}\n');
      if (feeds === 1) setTimeout(() => res.destroy(), 20);
      return;
    }
    let body = "";
    req.on("data", (chunk) => (body += chunk));
    req.on("end", () => {
      const { cwd } = JSON.parse(body);
      res.end(
        JSON.stringify({ payload: cwd ? { error: null, threads: [cwd] } : { error: "bad cwd" } }),
      );
    });
  });
  await new Promise((resolve) => server.listen(socket, resolve));
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  const list = (cwd) => requestDocThreads("doc_threads.list.request", { cwd }, { ownerSocket });
  assert.deepStrictEqual((await list("/repo")).threads, ["/repo"]);
  await assert.rejects(list(""), /bad cwd/);

  const seen = { connected: 0, changed: 0 };
  const feed = followDocThreads({
    ownerSocket,
    log: () => {},
    onConnected: () => (seen.connected += 1),
    onChanged: () => (seen.changed += 1),
  });
  t.after(() => feed.dispose());
  const deadline = Date.now() + 5_000;
  while (seen.connected < 2 && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  assert.strictEqual(seen.connected, 2);
  assert.ok(seen.changed >= 1);
});
