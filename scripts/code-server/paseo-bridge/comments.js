const path = require("node:path");
const { followDocThreads, requestDocThreads } = require("./daemon");
const { narrowToSelection, threadsMarkdownItPlugin } = require("./markdown-preview");

const CONTROLLER_ID = "paseo";
/** Read-only sides of the diffs this extension opens (extension.js). */
const GIT_REVISION_SCHEME = "paseo-git";
const COPY_COMMENT = "Copy Comment";
const REFRESH_DELAY_MS = 150;
const EDIT_DELAY_MS = 600;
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

/** The quoted lines. A blank line is quoted as its line break. */
function anchorFor(text, startLine, endLine) {
  const lines = text.split(/\r?\n/).slice(startLine - 1, endLine);
  return { startLine, endLine, quote: lines.join("\n") || "\n" };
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
    /** `<thread id> <document uri>` → the VS Code thread and the daemon thread it shows. */
    this.shown = new Map();
    /** The project's threads as last listed, for the Markdown preview. */
    this.threads = [];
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
      command("paseo.comments.previewComment", (context) => this.commentFromPreview(context)),
      command("paseo.comments.previewReply", (context) => this.replyFromPreview(context)),
      command("paseo.comments.previewResolve", (context) => this.resolveFromPreview(context)),
      command("paseo.comments.previewShow", (context) => this.showFromPreview(context)),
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
    this.controller.options = {
      prompt: "Reply…",
      placeHolder: "Ask about this line, or say what to change",
    };
    this.controller.commentingRangeProvider = {
      provideCommentingRanges: (document) =>
        documentFile(document.uri) && !isOldSideOfDiff(vscode, document.uri)
          ? [new vscode.Range(0, 0, Math.max(0, document.lineCount - 1), 0)]
          : [],
    };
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
    this.updatePreviews(threads);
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
    this.show(wanted);
  }

  /** For VS Code's Markdown preview, which calls it when the first preview opens. */
  extendMarkdownIt = threadsMarkdownItPlugin((file) =>
    this.threads.filter((thread) => thread.filePath === file && thread.status === "open"),
  );

  /** A preview renders its file, not our threads, so it has to be told when one changed. */
  updatePreviews(threads) {
    const markdown = (list) =>
      JSON.stringify(list.filter((thread) => /\.(md|markdown|mdx)$/i.test(thread.filePath)));
    const isChanged = markdown(threads) !== markdown(this.threads);
    this.threads = threads;
    if (isChanged) {
      Promise.resolve(this.vscode.commands.executeCommand("markdown.preview.refresh")).catch(
        (error) => this.log(`preview refresh FAILED: ${String(error?.message ?? error)}`),
      );
    }
  }

  /** `context` is what `media/preview.js` said about the right-clicked place. */
  async commentFromPreview({ paseoFile, paseoStartLine, paseoEndLine, paseoText }) {
    const document = await this.vscode.workspace.openTextDocument(this.vscode.Uri.file(paseoFile));
    const block = { startLine: paseoStartLine, endLine: paseoEndLine };
    const { startLine, endLine } = narrowToSelection(document.getText(), block, paseoText);
    const body = await this.ask("Ask about this passage, or say what to change");
    if (!body) {
      return;
    }
    const cwd = this.projectFolder();
    const agent = await this.pickAgent(cwd);
    if (!agent) {
      return;
    }
    await this.change(
      () =>
        this.request("doc_threads.create.request", {
          cwd,
          agentId: agent.agentId,
          path: paseoFile,
          anchor: anchorFor(document.getText(), startLine, endLine),
          body,
          send: true,
        }),
      body,
    );
  }

  async replyFromPreview({ paseoThread }) {
    const body = await this.ask("Reply…");
    if (body) {
      await this.reply(paseoThread, body);
    }
  }

  async resolveFromPreview({ paseoThread }) {
    await this.changeStatus(paseoThread, true);
  }

  async showFromPreview({ paseoThread }) {
    const { vscode } = this;
    const entry = [...this.shown.values()].find(({ thread }) => thread?.id === paseoThread);
    if (!entry) {
      return;
    }
    const uri = vscode.Uri.file(entry.thread.filePath);
    const selection = this.rangeOf(entry.thread);
    await vscode.commands.executeCommand("vscode.openWith", uri, "default", { selection });
    entry.view.collapsibleState = vscode.CommentThreadCollapsibleState.Expanded;
  }

  async ask(prompt) {
    return (await this.vscode.window.showInputBox({ prompt, ignoreFocusOut: true }))?.trim();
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
        body: new vscode.MarkdownString(message.body),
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
      await this.reply(thread.id, body);
      return;
    }
    await this.create(view, body);
  }

  async reply(threadId, body) {
    await this.change(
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
    const cwd = this.projectFolder();
    const agent = await this.pickAgent(cwd);
    if (!agent) {
      return;
    }
    const document = await this.vscode.workspace.openTextDocument(view.uri);
    const { start, end } = view.range;
    // A selection that ends at the start of a line does not include it.
    const endLine = end.character === 0 && end.line > start.line ? end.line : end.line + 1;
    await this.change(async () => {
      const { thread } = await this.request("doc_threads.create.request", {
        cwd,
        agentId: agent.agentId,
        path: documentFile(view.uri),
        anchor: anchorFor(document.getText(), start.line + 1, endLine),
        body,
        send: true,
      });
      const entry = { view, thread: null };
      this.shown.set(`${thread.id} ${view.uri.toString()}`, entry);
      this.render(entry, thread);
    }, body);
  }

  /** The agent that answers. Asks only when several could; the last used one comes first. */
  async pickAgent(cwd) {
    const { window } = this.vscode;
    let recipients;
    try {
      ({ recipients } = await this.request("doc_threads.recipients.request", { cwd }));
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
      view.collapsibleState = this.vscode.CommentThreadCollapsibleState.Collapsed;
    }
  }

  async changeStatus(threadId, resolved) {
    await this.change(() =>
      this.request("doc_threads.resolve.request", {
        cwd: this.projectFolder(),
        threadId,
        resolved,
      }),
    );
  }

  async sendAgain(view) {
    const thread = this.threadShownBy(view);
    if (!thread) {
      return;
    }
    await this.change(() =>
      this.request("doc_threads.send_all.request", {
        cwd: this.projectFolder(),
        agentId: thread.agentId,
        threadIds: [thread.id],
      }),
    );
  }

  /** Runs one change and shows the result, or why it failed. */
  async change(work, typed = null) {
    try {
      await this.enqueue(work);
    } catch (error) {
      const message = String(error?.message ?? error);
      this.log(`comment FAILED: ${message}`);
      void this.reportFailure(message, typed);
    }
    this.scheduleRefresh(0);
  }

  /** VS Code has already emptied the comment box, so what was typed is offered back. */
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
    this.controller?.dispose();
    this.shown.clear();
  }
}

module.exports = { PaseoComments, anchorFor, describeThread, documentFile };
