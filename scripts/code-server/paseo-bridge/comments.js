const path = require("node:path");
const { followDocThreads, requestDocThreads } = require("./daemon");
const { StartThreadLens } = require("./start-thread-lens");

const CONTROLLER_ID = "paseo";
/** Read-only sides of the diffs this extension opens (extension.js). */
const GIT_REVISION_SCHEME = "paseo-git";
const COPY_COMMENT = "Copy Comment";
const REFRESH_DELAY_MS = 150;
const EDIT_DELAY_MS = 600;
/** How long a thread asked for by id may take to arrive: a new file or project is listed first. */
const REVEAL_TIMEOUT_MS = 10_000;
const START_COMMAND = "paseo.comments.start";
/** The daemon refuses longer texts; it then places threads in the file on disk. */
const MAX_CONTENT_CHARS = 2_000_000;

/** The file a document shows, or null when Paseo has no threads for such a document. */
function documentFile(uri) {
  if (uri.scheme === "file" || uri.scheme === "vscode-remote") {
    return uri.fsPath;
  }
  if (uri.scheme === GIT_REVISION_SCHEME) {
    const { repo, path: relativePath } = JSON.parse(uri.query);
    return path.join(repo, relativePath);
  }
  return null;
}

/**
 * A diff's left side is what the file used to be: a comment is about what it is
 * now, so only the right side takes one.
 */
function isOldSideOfDiff(vscode, uri) {
  if (uri.scheme !== GIT_REVISION_SCHEME) {
    return false;
  }
  const shown = uri.toString();
  return !(vscode.window.tabGroups.all ?? []).some((group) =>
    (group.tabs ?? []).some((tab) => tab.input?.modified?.toString() === shown),
  );
}

/** The longest selection a host takes. */
const MAX_SELECTED_CHARS = 20000;
const SELECTED_CONTEXT_CHARS = 64;
const UNFOLD_MS = 200;

/** The quoted lines. A blank line is quoted as its line break. */
function anchorFor(text, startLine, endLine) {
  const lines = text.split(/\r?\n/).slice(startLine - 1, endLine);
  return { startLine, endLine, quote: lines.join("\n") || "\n" };
}

/** The lines of a selection, from 1. One that ends at the start of a line does not include it. */
function selectedLines({ start, end }) {
  const endLine = end.character === 0 && end.line > start.line ? end.line : end.line + 1;
  return { startLine: start.line + 1, endLine };
}

/** The selected text and some of what is around it, which tells equal words apart. */
function selectedText(text, { start, end }) {
  const lines = text.split(/\r?\n/);
  const offsetOf = ({ line, character }) =>
    lines.slice(0, line).reduce((sum, { length }) => sum + length + 1, 0) + character;
  const all = lines.join("\n");
  const [from, to] = [offsetOf(start), offsetOf(end)];
  const selected = all.slice(from, Math.min(to, from + MAX_SELECTED_CHARS));
  if (!selected.trim()) {
    return null;
  }
  return {
    text: selected,
    before: all.slice(Math.max(0, from - SELECTED_CONTEXT_CHARS), from),
    after: all.slice(to, to + SELECTED_CONTEXT_CHARS),
  };
}

/** The end of what is before the text says which of several equal words of a line it is. */
function isSameText(left, right) {
  const before = (selected) => (selected.before ?? "").slice(-20);
  return Boolean(left && right) && left.text === right.text && before(left) === before(right);
}

/** What VS Code shows for a thread besides its comments. */
function describeThread(thread) {
  const agent = thread.agentTitle ?? "Agent";
  const waiting = thread.messages.at(-1)?.author === "user" && thread.status === "open";
  const working = waiting && thread.delivery?.state === "working";
  const parts = [agent];
  if (working) {
    parts[0] = `${agent} is working on it…`;
  } else if (waiting) {
    parts.push(thread.delivery?.error ?? "Not answered yet");
  }
  if (thread.placement?.outdated) {
    parts.push("Outdated: these lines have changed");
  }
  let contextValue = thread.status;
  if (waiting && !working) {
    contextValue = "undelivered";
  }
  return { label: parts.join(" · "), contextValue };
}

/**
 * Paseo's file threads in VS Code's comments interface: the `+` in the gutter,
 * threads between the lines, and the Comments panel. The daemon owns them; this
 * mirrors its list for the project and sends what the user writes.
 */
class PaseoComments {
  constructor({ vscode, projectFolder, log, request = requestDocThreads }) {
    this.vscode = vscode;
    this.projectFolder = projectFolder;
    this.log = log;
    this.request = request;
    this.controller = null;
    this.lens = null;
    /** The selection a thread was last started for in the text editor. */
    this.asked = null;
    /** `<thread id> <document uri>` → the VS Code thread and the daemon thread it shows. */
    this.shown = new Map();
    /** The document whose thread box we know to be open. */
    this.openIn = null;
    /** Document URI → its threads as last listed, open and resolved, placed in its text. */
    this.byDocument = new Map();
    this.changed = new vscode.EventEmitter();
    /** The threads were listed again. */
    this.onDidChange = this.changed.event;
    /** Refreshes and sends run one at a time, so a refresh never sees half a send. */
    this.queue = Promise.resolve();
    this.refreshTimer = null;
    this.refreshAt = 0;
    this.disposables = [];
  }

  activate() {
    const { vscode } = this;
    const command = (name, run) => vscode.commands.registerCommand(name, run);
    const refreshSoon = () => this.scheduleRefresh(REFRESH_DELAY_MS);
    this.disposables.push(
      command("paseo.comments.send", (reply) => this.send(reply)),
      command("paseo.comments.resolve", (thread) => this.setResolved(thread, true)),
      command("paseo.comments.reopen", (thread) => this.setResolved(thread, false)),
      command("paseo.comments.sendAgain", (thread) => this.sendAgain(thread)),
      command(START_COMMAND, (source) => this.startAtSelection(source === "keyboard")),
      command("paseo.comments.hide", () => this.hideThreads()),
      vscode.window.onDidChangeActiveTextEditor((editor) => {
        // A comment field is an editor too, of a document of its own.
        const uri = editor?.document.uri;
        if (this.openIn && uri && documentFile(uri) && uri.toString() !== this.openIn) {
          this.setOpenIn(null);
        }
      }),
      vscode.workspace.onDidChangeWorkspaceFolders(refreshSoon),
      vscode.workspace.onDidOpenTextDocument(refreshSoon),
      vscode.workspace.onDidChangeTextDocument((event) => {
        if (event.contentChanges.length > 0 && documentFile(event.document.uri)) {
          this.scheduleRefresh(EDIT_DELAY_MS);
        }
      }),
      followDocThreads({
        log: this.log,
        onConnected: () => {
          // Only now: a daemon without the feature must not leave a dead `+` in the gutter.
          this.createController();
          void vscode.commands.executeCommand("setContext", "paseo.comments", true);
          refreshSoon();
        },
        onChanged: refreshSoon,
      }),
    );
  }

  createController() {
    if (this.controller) {
      return;
    }
    const { vscode } = this;
    this.controller = vscode.comments.createCommentController(CONTROLLER_ID, "Paseo");
    this.controller.options = { prompt: "Reply", placeHolder: "Ask about this" };
    this.controller.commentingRangeProvider = {
      provideCommentingRanges: (document) =>
        this.isCommentable(document)
          ? [new vscode.Range(0, 0, Math.max(0, document.lineCount - 1), 0)]
          : [],
    };
    this.lens = new StartThreadLens({
      vscode,
      isCommentable: (document) => this.isCommentable(document),
      command: START_COMMAND,
    });
    this.disposables.push(this.lens);
  }

  isCommentable({ uri }) {
    return documentFile(uri) !== null && !isOldSideOfDiff(this.vscode, uri);
  }

  scheduleRefresh(delay) {
    const at = Date.now() + delay;
    // Typing pushes its own refresh back, never one that is due sooner.
    if (this.refreshTimer && delay <= REFRESH_DELAY_MS && this.refreshAt <= at) {
      return;
    }
    clearTimeout(this.refreshTimer);
    this.refreshAt = at;
    this.refreshTimer = setTimeout(() => {
      this.refreshTimer = null;
      this.enqueue(() => this.refresh()).catch((error) => {
        this.log(`comments refresh FAILED: ${String(error?.message ?? error)}`);
      });
    }, delay);
    this.refreshTimer.unref?.();
  }

  enqueue(work) {
    const result = this.queue.then(work);
    this.queue = result.catch(() => {});
    return result;
  }

  async refresh() {
    const cwd = this.projectFolder();
    if (!this.controller || !cwd) {
      return;
    }
    const wanted = new Map();
    const want = (thread, uri) => wanted.set(`${thread.id} ${uri.toString()}`, { thread, uri });
    const { threads } = await this.request("doc_threads.list.request", { cwd });
    const open = this.vscode.workspace.textDocuments.filter(
      (document) =>
        documentFile(document.uri) &&
        !document.isClosed &&
        !isOldSideOfDiff(this.vscode, document.uri),
    );
    const openByFile = new Map(
      open.map((document) => [
        document.uri.scheme === GIT_REVISION_SCHEME ? null : document.uri.fsPath,
        document.uri,
      ]),
    );
    for (const thread of threads) {
      want(thread, openByFile.get(thread.filePath) ?? this.vscode.Uri.file(thread.filePath));
    }
    // The daemon placed those in the files on disk. An open document can differ from its file
    // (unsaved edits, another revision), or be a file the project's list does not cover.
    await Promise.all(
      open.map(async (document) => {
        const file = documentFile(document.uri);
        const listed = threads.some((thread) => thread.filePath === file);
        const onDisk = document.uri.scheme !== GIT_REVISION_SCHEME && !document.isDirty;
        const inProject = !path.relative(cwd, file).startsWith("..");
        if (onDisk && (listed || inProject)) {
          return;
        }
        const content = document.getText();
        const placed = await this.request("doc_threads.list.request", {
          cwd,
          path: file,
          ...(content.length <= MAX_CONTENT_CHARS ? { content } : {}),
        });
        for (const thread of placed.threads) {
          want(thread, document.uri);
        }
      }),
    );
    this.byDocument = Map.groupBy(wanted.values(), ({ uri }) => uri.toString());
    this.show(wanted);
    this.changed.fire();
  }

  requestRefresh() {
    this.scheduleRefresh(REFRESH_DELAY_MS);
  }

  inDocument(uri) {
    return (this.byDocument.get(uri.toString()) ?? []).map(({ thread }) => thread);
  }

  /**
   * Opens the comment box on the selected lines. VS Code's own command also puts the cursor into
   * the box, but where a thread already stands it opens that thread instead. The shortcut goes on
   * with a thread the selected text already has.
   */
  async startAtSelection(continues = false) {
    const { vscode } = this;
    const editor = vscode.window.activeTextEditor;
    if (!editor || !this.controller) {
      return;
    }
    const { document, selection } = editor;
    if (!this.isCommentable(document)) {
      // What the shortcut does in VS Code without this extension.
      if (continues) {
        await vscode.commands.executeCommand("workbench.actions.view.problems");
      }
      return;
    }
    const { startLine, endLine } = selectedLines(selection);
    this.lens.use(selection);
    const existing = continues && this.openThreadOn(document, selection);
    if (existing) {
      this.setExpanded(existing.view, true);
      // VS Code passes an unfolded thread on a moment later, which would take the focus again.
      await new Promise((resolve) => setTimeout(resolve, UNFOLD_MS));
      // The nearest an extension gets to the thread's reply field.
      await vscode.commands.executeCommand("workbench.action.focusCommentOnCurrentLine");
      return;
    }
    // The box VS Code opens knows only the lines.
    this.asked = { uri: document.uri.toString(), selection };
    const isTaken = this.inDocument(document.uri).some(
      (thread) => (thread.placement ?? thread.anchor).endLine === endLine,
    );
    if (!isTaken) {
      const endColumn = document.lineAt(endLine - 1).text.length + 1;
      await vscode.commands.executeCommand("workbench.action.addComment", {
        range: { startLineNumber: startLine, endLineNumber: endLine, endColumn },
      });
      return;
    }
    const range = new vscode.Range(startLine - 1, 0, endLine - 1, 0);
    const view = this.controller.createCommentThread(document.uri, range, []);
    view.label = "Start thread";
    view.collapsibleState = vscode.CommentThreadCollapsibleState.Expanded;
  }

  /** The open thread on exactly this text. */
  openThreadOn(document, selection) {
    const uri = document.uri.toString();
    const { startLine, endLine } = selectedLines(selection);
    const wanted = selectedText(document.getText(), selection);
    return [...this.shown.values()].findLast(({ view, thread }) => {
      const at = thread && (thread.placement ?? thread.anchor);
      return (
        at &&
        thread.status === "open" &&
        view.uri.toString() === uri &&
        at.startLine === startLine &&
        at.endLine === endLine &&
        isSameText(thread.anchor.selected, wanted)
      );
    });
  }

  /** Escape in the file. */
  async hideThreads() {
    this.setOpenIn(null);
    // Includes a box for a new comment, and asks first when it holds unsent text.
    await this.vscode.commands.executeCommand("workbench.action.collapseVisibleComments");
    // It leaves out a thread whose line is out of view, although its box can still be in view.
    const file = this.vscode.window.activeTextEditor?.document.uri.toString();
    for (const { view } of this.shown.values()) {
      if (view.uri.toString() === file) {
        this.setExpanded(view, false);
      }
    }
  }

  /** VS Code's own `commentWidgetVisible` misses a box that was opened to write a new comment. */
  setOpenIn(uri) {
    this.openIn = uri?.toString() ?? null;
    void this.vscode.commands.executeCommand("setContext", "paseo.threadOpen", uri !== null);
  }

  /**
   * Opens a thread by its id, once it is listed. `showPreview` takes it for files that open as a
   * Markdown preview; it returns false for the others.
   */
  async reveal(threadId, showPreview = async () => false) {
    const entry = await this.whenShown(threadId);
    if (!entry || (await showPreview(entry.thread))) {
      return;
    }
    this.setExpanded(entry.view, true);
  }

  async whenShown(threadId) {
    const find = () => [...this.shown.values()].find(({ thread }) => thread?.id === threadId);
    const found = find();
    if (found) {
      return found;
    }
    this.requestRefresh();
    const { promise, resolve } = Promise.withResolvers();
    const timer = setTimeout(() => resolve(null), REVEAL_TIMEOUT_MS);
    timer.unref?.();
    const listener = this.onDidChange(() => {
      const entry = find();
      if (entry) {
        resolve(entry);
      }
    });
    try {
      return await promise;
    } finally {
      clearTimeout(timer);
      listener.dispose();
    }
  }

  /** VS Code does not say when the user folds a thread, so the state we last set may be wrong. */
  setExpanded(view, isExpanded) {
    const { Collapsed, Expanded } = this.vscode.CommentThreadCollapsibleState;
    view.collapsibleState = isExpanded ? Collapsed : Expanded;
    view.collapsibleState = isExpanded ? Expanded : Collapsed;
  }

  /** Updates threads in place, so one the user is replying in keeps its text and focus. */
  show(wanted) {
    for (const [key, entry] of this.shown) {
      if (!wanted.has(key)) {
        entry.view.dispose();
        this.shown.delete(key);
      }
    }
    for (const [key, { thread, uri }] of wanted) {
      let entry = this.shown.get(key);
      if (!entry) {
        const view = this.controller.createCommentThread(uri, this.rangeOf(thread), []);
        view.collapsibleState = this.vscode.CommentThreadCollapsibleState.Collapsed;
        entry = { view, thread: null };
        this.shown.set(key, entry);
      }
      this.render(entry, thread);
    }
  }

  render(entry, thread) {
    const { vscode } = this;
    const { view } = entry;
    const range = this.rangeOf(thread);
    if (!view.range?.isEqual(range)) {
      view.range = range;
    }
    const { label, contextValue } = describeThread(thread);
    if (view.label !== label) {
      view.label = label;
    }
    if (view.contextValue !== contextValue) {
      view.contextValue = contextValue;
    }
    const state =
      thread.status === "resolved"
        ? vscode.CommentThreadState.Resolved
        : vscode.CommentThreadState.Unresolved;
    if (view.state !== state) {
      view.state = state;
    }
    if (entry.thread?.messages.length !== thread.messages.length) {
      view.comments = thread.messages.map((message) => ({
        // The user's line breaks are meant; Markdown would join the lines.
        body: new vscode.MarkdownString(
          message.author === "user" ? message.body.replace(/\n/g, "  \n") : message.body,
        ),
        mode: vscode.CommentMode.Preview,
        author: { name: message.author === "user" ? "You" : (thread.agentTitle ?? "Agent") },
        timestamp: new Date(message.ts),
      }));
    }
    entry.thread = thread;
  }

  rangeOf(thread) {
    const { startLine, endLine } = thread.placement ?? thread.anchor;
    return new this.vscode.Range(startLine - 1, 0, endLine - 1, 0);
  }

  threadShownBy(view) {
    for (const { view: shownView, thread } of this.shown.values()) {
      if (shownView === view) {
        return thread;
      }
    }
    return null;
  }

  /** The Comment button, under a new thread and under one with messages. */
  async send({ thread: view, text }) {
    const body = text.trim();
    if (!body) {
      return;
    }
    const thread = this.threadShownBy(view);
    if (thread) {
      this.focusFile(view.uri);
      await this.reply(thread.id, body);
      return;
    }
    await this.create(view, body);
  }

  /** Sending takes the comment field away and leaves the focus nowhere, so Escape would do nothing. */
  focusFile(uri) {
    this.setOpenIn(uri);
    void this.vscode.commands.executeCommand("workbench.action.focusActiveEditorGroup");
  }

  reply(threadId, body) {
    return this.change(
      () =>
        this.request("doc_threads.reply.request", {
          cwd: this.projectFolder(),
          threadId,
          body,
          send: true,
        }),
      body,
    );
  }

  async create(view, body) {
    const agent = await this.pickAgent();
    if (!agent) {
      void this.reportFailure("The comment was not sent.", body);
      return;
    }
    this.focusFile(view.uri);
    const document = await this.vscode.workspace.openTextDocument(view.uri);
    const text = document.getText();
    const lines = selectedLines(view.range);
    await this.change(async () => {
      const { thread } = await this.requestCreate({
        file: documentFile(view.uri),
        text,
        ...lines,
        selected: this.askedText(view.uri, text, lines),
        body,
        agentId: agent.agentId,
      });
      this.asked = null;
      const entry = { view, thread: null };
      this.shown.set(`${thread.id} ${view.uri.toString()}`, entry);
      this.render(entry, thread);
    }, body);
  }

  /** What was selected when the box on these lines was opened; null for one opened by its lines. */
  askedText(uri, text, { startLine, endLine }) {
    if (this.asked?.uri !== uri.toString()) {
      return null;
    }
    const { selection } = this.asked;
    const lines = selectedLines(selection);
    const isSame = lines.startLine === startLine && lines.endLine === endLine;
    return isSame ? selectedText(text, selection) : null;
  }

  requestCreate({ file, text, startLine, endLine, selected, body, agentId }) {
    return this.request("doc_threads.create.request", {
      cwd: this.projectFolder(),
      agentId,
      path: file,
      anchor: { ...anchorFor(text, startLine, endLine), ...(selected ? { selected } : {}) },
      body,
      send: true,
    });
  }

  /** Starts a thread for the Markdown preview. Null when it failed, which the user was told. */
  async start(params) {
    let created = null;
    await this.change(async () => {
      ({ thread: created } = await this.requestCreate(params));
    });
    return created;
  }

  recipients() {
    return this.request("doc_threads.recipients.request", { cwd: this.projectFolder() });
  }

  /** The agent that answers. Asks only when several could; the last used one comes first. */
  async pickAgent() {
    const { window } = this.vscode;
    let recipients;
    try {
      ({ recipients } = await this.recipients());
    } catch (error) {
      void window.showErrorMessage(`Paseo: ${String(error?.message ?? error)}`);
      return null;
    }
    if (recipients.length === 0) {
      void window.showInformationMessage(
        "No Paseo agent works in this folder. Start one in Paseo, then comment.",
      );
      return null;
    }
    if (recipients.length === 1) {
      return recipients[0];
    }
    const picked = await window.showQuickPick(
      recipients.map((recipient) => ({
        label: recipient.title,
        description: recipient.running ? "working" : "",
        recipient,
      })),
      { title: "Which agent answers this comment?" },
    );
    return picked?.recipient ?? null;
  }

  async setResolved(view, resolved) {
    const thread = this.threadShownBy(view);
    if (!thread) {
      return;
    }
    await this.changeStatus(thread.id, resolved);
    if (resolved) {
      this.setExpanded(view, false);
    }
  }

  changeStatus(threadId, resolved) {
    return this.change(() =>
      this.request("doc_threads.resolve.request", {
        cwd: this.projectFolder(),
        threadId,
        resolved,
      }),
    );
  }

  async sendAgain(view) {
    const thread = this.threadShownBy(view);
    if (thread) {
      await this.deliverAgain(thread.id);
    }
  }

  deliverAgain(threadId) {
    const thread = [...this.byDocument.values()]
      .flat()
      .find((entry) => entry.thread.id === threadId)?.thread;
    return this.change(() =>
      this.request("doc_threads.send_all.request", {
        cwd: this.projectFolder(),
        agentId: thread.agentId,
        threadIds: [threadId],
      }),
    );
  }

  /**
   * Runs one change and shows the result, or why it failed. `typed` is offered back then, for a
   * box that VS Code has already emptied. Says whether it worked.
   */
  async change(work, typed = null) {
    let isDone = true;
    try {
      await this.enqueue(work);
    } catch (error) {
      isDone = false;
      const message = String(error?.message ?? error);
      this.log(`comment FAILED: ${message}`);
      void this.reportFailure(message, typed);
    }
    this.scheduleRefresh(0);
    return isDone;
  }

  /** VS Code has already emptied its comment box by then. */
  async reportFailure(message, typed) {
    const { window, env } = this.vscode;
    const actions = typed ? [COPY_COMMENT] : [];
    const chosen = await window.showErrorMessage(`Paseo: ${message}`, ...actions);
    if (chosen === COPY_COMMENT) {
      await env.clipboard.writeText(typed);
    }
  }

  dispose() {
    clearTimeout(this.refreshTimer);
    for (const disposable of this.disposables) {
      disposable.dispose();
    }
    this.changed.dispose();
    this.controller?.dispose();
    this.shown.clear();
  }
}

module.exports = { PaseoComments, anchorFor, describeThread, documentFile, isSameText };
