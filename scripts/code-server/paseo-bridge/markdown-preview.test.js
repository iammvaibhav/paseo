// Run with: node --test scripts/code-server/paseo-bridge/
const test = require("node:test");
const assert = require("node:assert");
const { PaseoMarkdownPreviews, narrowToSelection, resolveLink } = require("./markdown-preview.js");
const { lensLine } = require("./start-thread-lens.js");

const uri = { fsPath: "/repo/plan.md", toString: () => "file:///repo/plan.md" };
const document = {
  uri,
  getText: () => "# Plan\n\nShip two hosts on Monday, then\nthe rest on Monday.\n",
};

function setUp({ associations, threads = {} } = {}) {
  const updates = [];
  const memory = new Map();
  const vscode = {
    ConfigurationTarget: { Global: 1 },
    commands: { executeCommand: async (_command, value) => `<p>${value}</p>` },
    workspace: {
      getConfiguration: () => ({
        get: () => updates.at(-1) ?? associations,
        inspect: () => ({ globalValue: updates.at(-1) ?? associations }),
        update: async (_key, value) => updates.push(value),
      }),
    },
  };
  const previews = new PaseoMarkdownPreviews({
    vscode,
    state: { get: (key) => memory.get(key), update: async (key, value) => memory.set(key, value) },
    threads,
    projectFolder: () => "/repo",
    log: () => {},
  });
  return { previews, updates };
}

test("files that open in VS Code's preview are switched to this one, once", async () => {
  const chosen = { "*.md": "vscode.markdown.preview.editor", "*.csv": "table" };
  const { previews, updates } = setUp({ associations: chosen });
  await previews.associate();
  assert.deepStrictEqual(updates, [{ "*.md": "paseo.markdownPreview", "*.csv": "table" }]);
  assert.strictEqual(previews.opensInPreview("/repo/plan.md"), true);
  // The user goes back to VS Code's preview, and that stays.
  updates.push(chosen);
  await previews.associate();
  assert.strictEqual(updates.length, 2);
  assert.strictEqual(previews.opensInPreview("/repo/plan.md"), false);
});

test("files that open as text keep doing so", async () => {
  const { previews, updates } = setUp({ associations: { "*.csv": "table" } });
  await previews.associate();
  assert.deepStrictEqual(updates, []);
});

test("a new thread goes to the selected line of its block, and the page hears whether it was sent", async () => {
  const started = [];
  const sent = [];
  const thread = {
    id: "dth_1",
    status: "open",
    anchor: { startLine: 4, endLine: 4 },
    messages: [{ author: "user", body: "Why?", ts: "1" }],
  };
  const results = [thread, null];
  const { previews } = setUp({
    threads: {
      start: async (params) => {
        started.push(params);
        return results.shift();
      },
      inDocument: () => [thread],
    },
  });
  const panel = { webview: { postMessage: async (message) => sent.push(message) } };
  const preview = { document, panel, isReady: true, reveal: null };
  const message = {
    type: "start",
    box: "new",
    block: { startLine: 3, endLine: 4 },
    selected: "the rest",
    around: { before: "a ", after: " b" },
    body: "Why?",
    agentId: "agent-1",
  };
  await previews.receive(preview, message);
  assert.strictEqual(started[0].startLine, 4);
  assert.strictEqual(started[0].endLine, 4);
  assert.deepStrictEqual(started[0].selected, { text: "the rest", before: "a ", after: " b" });
  assert.deepStrictEqual(sent[0], { type: "sent", box: "new", isSent: true });
  assert.deepStrictEqual(sent[1].reveal, { thread: "dth_1" });
  assert.strictEqual(sent[1].threads[0].state, "waiting");
  await previews.receive(preview, message);
  assert.strictEqual(sent[2].isSent, false);
});

test("a selection is narrowed to its lines, and kept whole when it says nothing", () => {
  const text = "one two three\nfour five six\nseven eight nine";
  const block = { startLine: 1, endLine: 3 };
  const lines = (selected) => Object.values(narrowToSelection(text, block, selected));
  assert.deepStrictEqual(lines("three four five six"), [2, 2]);
  assert.deepStrictEqual(lines("two three four five six seven eight"), [1, 3]);
  assert.deepStrictEqual(lines(""), [1, 3]);
  // A word the other line repeats does not make it a selected line.
  const repeated = "hosts on [Monday](x/on/monday), then\nthe rest of the hosts on Thursday.";
  assert.deepStrictEqual(
    narrowToSelection(repeated, { startLine: 1, endLine: 2 }, "the rest of the hosts on Thursday."),
    { startLine: 2, endLine: 2 },
  );
});

test("links lead to files beside the document, or in the project", () => {
  const link = (href) => resolveLink(href, "/repo/docs/plan.md", "/repo");
  assert.deepStrictEqual(link("a%20b.md#second"), {
    file: "/repo/docs/a b.md",
    fragment: "second",
  });
  assert.deepStrictEqual(link("/README.md"), { file: "/repo/README.md", fragment: "" });
  assert.strictEqual(link("https://example.com/a.md"), null);
});

test("the Start thread lens stands under the selection, above it at the end of the file", () => {
  const at = (startLine, line, character) =>
    lensLine({ start: { line: startLine }, end: { line, character } }, 10);
  assert.strictEqual(at(2, 4, 3), 5);
  // Ends at the start of line 4: line 3 is the last selected one.
  assert.strictEqual(at(2, 4, 0), 4);
  assert.strictEqual(at(8, 9, 3), 8);
});
