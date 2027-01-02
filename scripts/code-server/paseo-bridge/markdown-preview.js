const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");

/**
 * Markdown files rendered by VS Code's own Markdown engine, in an editor of this extension
 * (docs/threads.md). VS Code's preview has no way for a script to send anything out, and it loads
 * its page again for every change that is not in the file, so threads cannot live in it.
 */
const PREVIEW_VIEW_TYPE = "paseo.markdownPreview";
const VSCODE_PREVIEW_VIEW_TYPE = "vscode.markdown.preview.editor";
const MARKDOWN_EXTENSION_ID = "vscode.markdown-language-features";
const ASSOCIATED_KEY = "markdownPreviewAssociated";
const EDIT_DELAY_MS = 150;

/** Says which source lines each rendered block came from. */
function sourceLinesPlugin(md) {
  md.core.ruler.push("paseo_source_lines", (state) => {
    for (const token of state.tokens) {
      if (token.map && token.nesting >= 0) {
        token.attrSet("data-paseo-lines", `${token.map[0] + 1}-${token.map[1]}`);
      }
    }
  });
  return md;
}

/**
 * The lines of a multi-line block the selected text is on. The preview knows only the block, and
 * a paragraph can be many lines.
 */
function narrowToSelection(text, { startLine, endLine }, selected) {
  const words = (value) => value.match(/[\p{L}\p{N}]+/gu) ?? [];
  const wanted = new Set(words(selected));
  if (wanted.size === 0) {
    return { startLine, endLine };
  }
  const lines = text.split(/\r?\n/).slice(startLine - 1, endLine);
  // The first and last selected line are often cut, so the run around the best line counts.
  const shares = lines.map((line) => {
    const own = words(line);
    const shared = own.filter((word) => wanted.has(word));
    // Of the selection, a word counts once, however often the line repeats it.
    const covered = new Set(shared).size / wanted.size;
    return own.length === 0 ? 0 : Math.max(shared.length / own.length, covered);
  });
  const best = shares.indexOf(Math.max(...shares));
  if (shares[best] < 0.5) {
    return { startLine, endLine };
  }
  let [first, last] = [best, best];
  while (first > 0 && shares[first - 1] >= 0.5) first -= 1;
  while (last < shares.length - 1 && shares[last + 1] >= 0.5) last += 1;
  return { startLine: startLine + first, endLine: startLine + last };
}

function escapeHtml(value) {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

/** Where a link in `document` leads: a file with an optional heading, or null for another scheme. */
function resolveLink(href, documentPath, projectFolder) {
  if (/^[a-z][a-z0-9+.-]*:/i.test(href)) {
    return null;
  }
  const [encodedPath, fragment = ""] = href.split("#", 2);
  let linked;
  try {
    linked = decodeURIComponent(encodedPath.split("?")[0]);
  } catch {
    linked = encodedPath;
  }
  if (linked.startsWith("/")) {
    // As in VS Code's preview, and on a forge: "/" is the project.
    return { file: path.join(projectFolder ?? "/", linked), fragment };
  }
  return { file: path.resolve(path.dirname(documentPath), linked), fragment };
}

class PaseoMarkdownPreviews {
  /** `threads` is the part of PaseoComments a preview needs; `state` is the global memento. */
  constructor({ vscode, extensionUri, state, threads, projectFolder, log }) {
    this.vscode = vscode;
    this.extensionUri = extensionUri;
    this.state = state;
    this.threads = threads;
    this.projectFolder = projectFolder;
    this.log = log;
    /** Every open preview: `{ document, panel, isReady, reveal }`. */
    this.open = new Set();
    /** Heading or thread to go to, for a file whose preview is about to open. */
    this.pending = new Map();
    this.disposables = [];
  }

  activate() {
    const { vscode } = this;
    const command = (name, run) => vscode.commands.registerCommand(name, run);
    this.disposables.push(
      vscode.window.registerCustomEditorProvider(PREVIEW_VIEW_TYPE, this, {
        // Coming back to a tab shows the page as it was left, instead of loading it again.
        webviewOptions: { retainContextWhenHidden: true, enableFindWidget: true },
        supportsMultipleEditorsPerDocument: true,
      }),
      command("paseo.markdown.showPreview", () =>
        vscode.commands.executeCommand("reopenActiveEditorWith", PREVIEW_VIEW_TYPE),
      ),
      command("paseo.markdown.showSource", () =>
        vscode.commands.executeCommand("reopenActiveEditorWith", "default"),
      ),
      vscode.workspace.onDidChangeTextDocument(({ document, contentChanges }) => {
        if (contentChanges.length > 0) {
          this.renderSoon(document);
        }
      }),
      this.threads.onDidChange(() => {
        for (const preview of this.open) {
          void this.sendThreads(preview);
        }
      }),
    );
    // VS Code hides its own preview buttons when an extension brings one.
    void vscode.commands.executeCommand("setContext", "hasCustomMarkdownPreview", true);
    void this.associate();
    this.warmUp();
  }

  /** Starts VS Code's Markdown engine, so the first file does not wait for it. */
  warmUp() {
    this.vscode.commands.executeCommand("markdown.api.render", "").then(undefined, (error) => {
      this.log(`Markdown engine FAILED: ${String(error?.message ?? error)}`);
    });
  }

  /**
   * Files that open in VS Code's preview open in this one. Once only: choosing VS Code's preview
   * again afterwards is the user's decision.
   */
  async associate() {
    if (this.state.get(ASSOCIATED_KEY)) {
      return;
    }
    const configuration = this.vscode.workspace.getConfiguration("workbench");
    const chosen = configuration.inspect("editorAssociations")?.globalValue ?? {};
    const isPreview = ([, viewType]) => viewType === VSCODE_PREVIEW_VIEW_TYPE;
    try {
      if (Object.entries(chosen).some(isPreview)) {
        const changed = Object.entries(chosen).map((entry) =>
          isPreview(entry) ? [entry[0], PREVIEW_VIEW_TYPE] : entry,
        );
        await configuration.update(
          "editorAssociations",
          Object.fromEntries(changed),
          this.vscode.ConfigurationTarget.Global,
        );
      }
      await this.state.update(ASSOCIATED_KEY, true);
    } catch (error) {
      this.log(`Markdown preview association FAILED: ${String(error?.message ?? error)}`);
    }
  }

  /** Whether a file opens in this preview when nothing else is asked for. */
  opensInPreview(file) {
    const chosen =
      this.vscode.workspace.getConfiguration("workbench").get("editorAssociations") ?? {};
    return chosen[`*${path.extname(file)}`] === PREVIEW_VIEW_TYPE;
  }

  /** Opens a file's preview, or the one already open, at a thread or a heading. */
  async show(file, reveal) {
    const existing = [...this.open].find(({ document }) => document.uri.fsPath === file);
    if (existing) {
      existing.reveal = reveal;
      existing.panel.reveal();
      await this.sendThreads(existing);
      return;
    }
    this.pending.set(file, reveal);
    await this.vscode.commands.executeCommand(
      "vscode.openWith",
      this.vscode.Uri.file(file),
      PREVIEW_VIEW_TYPE,
      { preview: false },
    );
  }

  async resolveCustomTextEditor(document, panel) {
    const { webview } = panel;
    const file = document.uri.fsPath;
    const preview = { document, panel, reveal: this.pending.get(file) ?? null, isReady: false };
    this.pending.delete(file);
    this.open.add(preview);
    panel.onDidDispose(() => {
      clearTimeout(preview.timer);
      this.open.delete(preview);
    });
    webview.onDidReceiveMessage((message) => {
      this.receive(preview, message).catch((error) => {
        this.log(`preview ${message?.type} FAILED: ${String(error?.message ?? error)}`);
      });
    });
    const contributed = this.contributedMedia();
    webview.options = { enableScripts: true, localResourceRoots: this.resourceRoots(document) };
    webview.html = this.page(preview, contributed, await this.renderDocument(document));
  }

  async renderDocument(document) {
    return this.vscode.commands.executeCommand("markdown.api.render", document);
  }

  renderSoon(document) {
    for (const preview of this.open) {
      if (preview.document === document) {
        clearTimeout(preview.timer);
        preview.timer = setTimeout(async () => {
          const html = await this.renderDocument(document);
          this.post(preview, { type: "content", html });
        }, EDIT_DELAY_MS);
      }
    }
  }

  resourceRoots(document) {
    const { extensions, workspace, Uri } = this.vscode;
    return [
      ...(workspace.workspaceFolders ?? []).map((folder) => folder.uri),
      Uri.joinPath(document.uri, ".."),
      ...extensions.all.map((extension) => extension.extensionUri),
    ];
  }

  /** What other extensions add to VS Code's preview, such as math and diagrams. */
  contributedMedia() {
    const styles = [];
    const scripts = [];
    for (const { id, extensionUri, packageJSON } of this.vscode.extensions.all) {
      // Its styles are in the page already, and its script runs VS Code's own preview.
      if (id === MARKDOWN_EXTENSION_ID) {
        continue;
      }
      const { contributes } = packageJSON;
      const at = (file) => this.vscode.Uri.joinPath(extensionUri, file);
      for (const file of contributes?.["markdown.previewStyles"] ?? []) {
        styles.push(at(file));
      }
      for (const entry of contributes?.["markdown.previewScripts"] ?? []) {
        const script = typeof entry === "string" ? { path: entry } : entry;
        if (typeof script?.path === "string") {
          scripts.push({ uri: at(script.path), type: script.type });
        }
      }
    }
    return { styles, scripts };
  }

  /**
   * Everything the text needs to look right is in the page itself. What other extensions add comes
   * after the text and does not hold it back: each file is a round trip to this host, and until the
   * first paint the user looks at an empty editor.
   */
  page({ document, panel: { webview } }, contributed, html) {
    const { workspace } = this.vscode;
    const nonce = crypto.randomBytes(16).toString("base64url");
    const url = (uri) => escapeHtml(webview.asWebviewUri(uri).toString());
    this.media ??= this.readMedia();
    const { style, script } = this.media;
    const settings = workspace.getConfiguration("markdown", document.uri);
    const prompts = workspace.getConfiguration("paseo.threadPrompts");
    const prompt = (name) => prompts.get(name)?.trim() || prompts.inspect(name).defaultValue;
    const keys = { e: prompt("explain"), p: prompt("proof"), d: prompt("doIt") };
    const fontSize = settings.get("preview.fontSize");
    const lineHeight = settings.get("preview.lineHeight");
    const fontFamily = settings.get("preview.fontFamily");
    const font = [
      fontFamily ? `--markdown-font-family: ${fontFamily};` : "",
      fontSize ? `--markdown-font-size: ${fontSize}px;` : "",
      lineHeight ? `--markdown-line-height: ${lineHeight};` : "",
    ].join(" ");
    const source = webview.cspSource;
    const policy = [
      "default-src 'none'",
      `img-src ${source} https: data:`,
      `media-src ${source} https: data:`,
      `font-src ${source} https: data:`,
      `style-src ${source} 'unsafe-inline' https: data:`,
      `script-src 'nonce-${nonce}'`,
    ].join("; ");
    return `<!DOCTYPE html>
<html style="${escapeHtml(font)}">
<head>
<meta charset="UTF-8">
<meta http-equiv="Content-Security-Policy" content="${escapeHtml(policy)}">
<base href="${url(document.uri)}">
<style>${style}</style>
</head>
<body class="vscode-body wordWrap">
<div class="markdown-body">${html}</div>
<script nonce="${nonce}" data-prompts="${escapeHtml(JSON.stringify(keys))}">${script}</script>
${contributed.styles.map((uri) => `<link rel="stylesheet" href="${url(uri)}">`).join("\n")}
${contributed.scripts
  .map(
    ({ uri, type }) =>
      `<script async nonce="${nonce}" src="${url(uri)}" charset="UTF-8"${type ? ` type="${escapeHtml(type)}"` : ""}></script>`,
  )
  .join("\n")}
</body>
</html>`;
  }

  /** VS Code's Markdown styles and this preview's own style and script. */
  readMedia() {
    const read = (directory, file) =>
      fs.readFileSync(path.join(directory.fsPath, "media", file), "utf8");
    const { extensionUri } = this.vscode.extensions.getExtension(MARKDOWN_EXTENSION_ID);
    return {
      style: [
        read(extensionUri, "markdown.css"),
        read(extensionUri, "highlight.css"),
        read(this.extensionUri, "preview.css"),
      ].join("\n"),
      script: read(this.extensionUri, "preview.js"),
    };
  }

  async receive(preview, message) {
    const { document } = preview;
    const file = document.uri.fsPath;
    const { threads } = this;
    switch (message.type) {
      case "ready":
        preview.isReady = true;
        threads.requestRefresh();
        await this.sendThreads(preview);
        return;
      case "recipients":
        this.post(preview, { type: "recipients", ...(await threads.recipients()) });
        return;
      case "start": {
        const text = document.getText();
        const lines = narrowToSelection(text, message.block, message.selected);
        let agentId = message.agentId;
        if (message.quick) {
          const { recipients } = await threads.recipients();
          if (!recipients.length) {
            void this.vscode.window.showInformationMessage(
              "No agent in this workspace can answer. Start one, then ask.",
            );
            return;
          }
          agentId = recipients[0].agentId;
        }
        const thread = await threads.start({
          file,
          text,
          ...lines,
          selected: message.selected && { text: message.selected, ...message.around },
          body: message.body,
          agentId,
        });
        preview.reveal = thread
          ? { thread: thread.id, ...(message.quick ? { focus: true } : {}) }
          : null;
        if (!message.quick) this.reportSent(preview, message, thread !== null);
        await this.sendThreads(preview);
        return;
      }
      case "reply":
        this.reportSent(preview, message, await threads.reply(message.thread, message.body));
        return;
      case "resolve":
        await threads.changeStatus(message.thread, true);
        return;
      case "sendAgain":
        await threads.deliverAgain(message.thread);
        return;
      case "openLink":
        await this.openLink(document, message.href);
        return;
      default:
        throw new Error("unknown message");
    }
  }

  post({ panel }, message) {
    // eslint-disable-next-line unicorn/require-post-message-target-origin -- not a window: VS Code's API takes no origin
    void panel.webview.postMessage(message);
  }

  /** The page keeps what was typed until it knows it was sent. */
  reportSent(preview, { box }, isSent) {
    this.post(preview, { type: "sent", box, isSent });
  }

  async sendThreads(preview) {
    if (!preview.isReady) {
      return;
    }
    const { reveal } = preview;
    const shown = this.threads
      .inDocument(preview.document.uri)
      .filter(({ id, status }) => status === "open" || id === reveal?.thread);
    const threads = await Promise.all(
      shown.map(async (thread) => {
        const { startLine, endLine } = thread.placement ?? thread.anchor;
        return {
          id: thread.id,
          startLine,
          endLine,
          selected: thread.anchor.selected ?? null,
          agent: thread.agentTitle ?? "Agent",
          state: threadState(thread),
          error: thread.delivery?.error ?? null,
          isOutdated: Boolean(thread.placement?.outdated),
          isResolved: thread.status === "resolved",
          messages: await Promise.all(
            thread.messages.map(async ({ author, body, ts }) => ({
              author,
              ts,
              text: body,
              // The page keeps only plain formatting of it.
              html: await this.vscode.commands.executeCommand("markdown.api.render", body),
            })),
          ),
        };
      }),
    );
    this.post(preview, { type: "threads", threads, reveal });
    // A thread that is not listed yet is waited for: the list follows shortly.
    if (!reveal?.thread || shown.some(({ id }) => id === reveal.thread)) {
      preview.reveal = null;
    }
  }

  async openLink(document, href) {
    const target = resolveLink(href, document.uri.fsPath, this.projectFolder());
    if (!target) {
      return;
    }
    if (target.fragment && this.opensInPreview(target.file)) {
      await this.show(target.file, { heading: target.fragment });
      return;
    }
    const { Range, Uri, commands } = this.vscode;
    const line = Number(/^L?(\d+)/.exec(target.fragment)?.[1] ?? 0);
    const options = line > 0 ? { selection: new Range(line - 1, 0, line - 1, 0) } : {};
    await commands.executeCommand("vscode.open", Uri.file(target.file), options);
  }

  dispose() {
    for (const disposable of this.disposables) {
      disposable.dispose();
    }
  }
}

/** Where the thread stands: answered, being answered, or waiting for a send that did not happen. */
function threadState(thread) {
  if (thread.messages.at(-1)?.author !== "user") {
    return "answered";
  }
  return thread.delivery?.state === "working" ? "answering" : "waiting";
}

module.exports = {
  PaseoMarkdownPreviews,
  narrowToSelection,
  resolveLink,
  sourceLinesPlugin,
  threadState,
};
