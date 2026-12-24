/**
 * Paseo's threads in VS Code's Markdown preview, through the preview's own extension points
 * (docs/file-threads.md): a markdown-it plugin that says which source lines a block came from and
 * draws the threads, and `media/preview.js`, which hands the selected lines to the context menu.
 */

/** Blocks that show text of their own, so one of them can be the commented one. */
const TEXT_BLOCKS = new Set([
  "heading_open",
  "paragraph_open",
  "list_item_open",
  "tr_open",
  "fence",
  "code_block",
]);
const THREAD_TOKEN = "paseo_thread";

/**
 * `threadsFor(fsPath)` gives the open threads of a file, placed in its current text. Works on the
 * renderer, not the parser: VS Code parses without telling which document it is.
 */
function threadsMarkdownItPlugin(threadsFor) {
  return (md) => {
    const render = md.renderer.render;
    md.renderer.rules[THREAD_TOKEN] = (tokens, index) => tokens[index].content;
    md.renderer.render = function renderWithThreads(tokens, options, env) {
      const uri = env?.currentDocument;
      if (uri?.scheme !== "file" && uri?.scheme !== "vscode-remote") {
        return render.call(this, tokens, options, env);
      }
      const file = `<div hidden data-paseo-file="${md.utils.escapeHtml(uri.fsPath)}"></div>`;
      const shown = withThreads(md, tokens, threadsFor(uri.fsPath));
      return file + render.call(this, shown, options, env);
    };
    return md;
  };
}

function withThreads(md, tokens, threads) {
  const waiting = threads.map((thread) => ({ thread, ...linesOf(thread), isMarked: false }));
  const shown = [];
  for (const token of tokens) {
    if (token.map && token.nesting >= 0) {
      const [startLine, endLine] = [token.map[0] + 1, token.map[1]];
      token.attrSet("data-paseo-lines", `${startLine}-${endLine}`);
      const isCommented = waiting.some((entry) => {
        const isHit =
          TEXT_BLOCKS.has(token.type) &&
          !token.hidden &&
          startLine <= entry.endLine &&
          endLine >= entry.startLine &&
          // An item that only contains the commented one is not it.
          (token.type !== "list_item_open" || startLine >= entry.startLine);
        entry.isMarked ||= isHit;
        return isHit;
      });
      mark(token, isCommented);
      if (token.level === 0) {
        drawThreads(md, shown, waiting, startLine);
      }
    }
    shown.push(token);
  }
  drawThreads(md, shown, waiting, Infinity);
  return shown;
}

/** The parsed tokens are kept between renders, so an earlier mark has to go. */
function mark(token, isCommented) {
  const classes = (token.attrGet("class") ?? "").split(" ").filter(Boolean);
  const others = classes.filter((name) => name !== "paseo-commented");
  if (isCommented) {
    others.push("paseo-commented");
  }
  if (isCommented || others.length !== classes.length) {
    token.attrSet("class", others.join(" "));
  }
}

/** Threads whose lines end before `line`, which is where the next block starts. */
function drawThreads(md, shown, waiting, line) {
  for (let index = 0; index < waiting.length; ) {
    if (waiting[index].endLine >= line) {
      index += 1;
      continue;
    }
    const [{ thread }] = waiting.splice(index, 1);
    shown.push({
      type: THREAD_TOKEN,
      content: threadHtml(md, thread),
      level: 0,
      nesting: 0,
      hidden: false,
      map: null,
    });
  }
}

function linesOf(thread) {
  const { startLine, endLine } = thread.placement ?? thread.anchor;
  return { startLine, endLine };
}

function threadHtml(md, thread) {
  const { escapeHtml } = md.utils;
  const agent = thread.agentTitle ?? "Agent";
  const isWorking = thread.delivery?.state === "working";
  const state = [
    thread.placement?.outdated ? "Outdated: these lines have changed" : null,
    isWorking ? `${agent} is working on it…` : null,
  ].filter(Boolean);
  const messages = thread.messages.map((message) => {
    const name = message.author === "user" ? "You" : agent;
    // Raw HTML in a message stays text. The file's own HTML is the preview's business.
    const body = md.render(message.body.replace(/</g, "&lt;"));
    return `<div class="paseo-thread-message"><strong>${escapeHtml(name)}</strong>${body}</div>`;
  });
  const context = escapeHtml(
    JSON.stringify({ paseoThread: thread.id, preventDefaultContextMenuItems: true }),
  );
  return [
    `<details open class="paseo-thread" data-vscode-context="${context}">`,
    `<summary>${escapeHtml([agent, ...state].join(" · "))}</summary>`,
    ...messages,
    `<p class="paseo-thread-hint">Right-click to reply or resolve</p>`,
    "</details>\n",
  ].join("");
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
    const shared = own.filter((word) => wanted.has(word)).length;
    return own.length === 0 ? 0 : Math.max(shared / own.length, shared / wanted.size);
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

module.exports = { narrowToSelection, threadsMarkdownItPlugin };
