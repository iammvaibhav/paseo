// Run with: node --test scripts/code-server/paseo-bridge/
const test = require("node:test");
const assert = require("node:assert");
const fs = require("node:fs");
const http = require("node:http");
const os = require("node:os");
const path = require("node:path");
const { PaseoComments, anchorFor, describeThread } = require("./comments.js");
const { narrowToSelection, threadsMarkdownItPlugin } = require("./markdown-preview.js");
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
    CommentMode: { Preview: 1 },
    CommentThreadState: { Unresolved: 0, Resolved: 1 },
    CommentThreadCollapsibleState: { Collapsed: 0, Expanded: 1 },
    Uri: { file: fileUri },
    commands: {
      ran: [],
      executeCommand: async (command) => {
        vscode.commands.ran.push(command);
      },
    },
    workspace: {
      textDocuments: documents,
      openTextDocument: async (uri) =>
        documents.find((document) => document.uri.toString() === uri.toString()),
    },
    window: {
      tabGroups: { all: [{ tabs }] },
      errors: [],
      showErrorMessage: async (message) => {
        vscode.window.errors.push(message);
      },
      showInformationMessage: async () => {},
      showQuickPick: async (items) => items[1],
      showInputBox: async () => " Why? ",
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

test("a comment from the Markdown preview goes to the selected line of its block", async () => {
  const uri = fileUri("/repo/a.md");
  const text = "# Plan\n\nShip two hosts on Monday, then\nthe rest on Thursday.\n";
  const requests = [];
  const { vscode, comments } = setUp({
    documents: [{ uri, isDirty: false, getText: () => text }],
    request: async (type, params) => {
      requests.push({ type, params });
      if (type === "doc_threads.list.request")
        return { threads: [thread({ filePath: "/repo/a.md" })] };
      return { recipients: [{ agentId: "agent-1", title: "Pricing agent" }] };
    },
  });
  await comments.commentFromPreview({
    paseoFile: "/repo/a.md",
    paseoStartLine: 3,
    paseoEndLine: 4,
    paseoText: "the rest on",
  });
  const { params } = requests.find(({ type }) => type === "doc_threads.create.request");
  assert.deepStrictEqual(params.anchor, {
    startLine: 4,
    endLine: 4,
    quote: "the rest on Thursday.",
  });
  assert.strictEqual(params.body, "Why?");
  // The preview is told once per change, not per refresh.
  await comments.refresh();
  await comments.refresh();
  assert.deepStrictEqual(vscode.commands.ran, ["markdown.preview.refresh"]);
});

test("a selection is narrowed to its lines, and kept whole when it says nothing", () => {
  const text = "one two three\nfour five six\nseven eight nine";
  const block = { startLine: 1, endLine: 3 };
  assert.deepStrictEqual(narrowToSelection(text, block, "three four five six"), {
    startLine: 2,
    endLine: 2,
  });
  assert.deepStrictEqual(
    narrowToSelection(text, block, "two three four five six seven eight"),
    block,
  );
  assert.deepStrictEqual(narrowToSelection(text, block, ""), block);
});

test("raw HTML in a message stays text in the preview", () => {
  const md = {
    utils: { escapeHtml: (value) => value.replace(/"/g, "&quot;").replace(/</g, "&lt;") },
    render: (value) => value,
    renderer: { rules: {}, render: (tokens) => tokens.map((token) => token.content).join("") },
  };
  const messages = [{ author: "agent", body: "<img src=x onerror=alert(1)>" }];
  threadsMarkdownItPlugin(() => [thread({ messages })])(md);
  const html = md.renderer.render([], {}, { currentDocument: fileUri("/repo/a.md") });
  assert.ok(html.includes("&lt;img") && !html.includes("<img"));
});

test("a failed send says why and offers the text back", async () => {
  const { vscode, comments } = setUp({
    request: async () => {
      throw new Error("no daemon");
    },
  });
  const entry = { view: {}, thread: thread() };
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
