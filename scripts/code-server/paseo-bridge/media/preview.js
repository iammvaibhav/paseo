// The page of Paseo's Markdown preview (markdown-preview.js): the threads between the blocks of the
// rendered file, their reply fields, and "Start thread" next to a selection. The words and keys are
// those of a thread in Paseo (packages/app/src/threads).
(() => {
  const vscode = acquireVsCodeApi();
  const prompts = JSON.parse(document.currentScript.dataset.prompts);
  const labels = { e: "Explain", p: "Proof", d: "Do it" };
  const labelFor = (text) => labels[Object.keys(labels).find((key) => prompts[key] === text)];
  // eslint-disable-next-line unicorn/require-post-message-target-origin -- not a window: VS Code's API takes no origin
  const post = (message) => vscode.postMessage(message);
  const LINES = "data-paseo-lines";
  const TEXT_BLOCK = /^(H[1-6]|P|LI|TR|PRE|CODE)$/;
  const NEW_BOX = "new";
  const MAX_SELECTED = 2000;
  const CONTEXT_CHARS = 64;
  const MAX_SUBJECT = 80;
  const DOUBLE_CLICK_MS = 250;
  /** What a click inside commented text is for already. */
  const CONTROL =
    "a, button, input, select, textarea, summary, label, [role=button], .paseo-thread";
  const ICONS = {
    comment: "M2.5 3h11v8H7l-3 2.5V11H2.5z",
    minus: "M3.5 8h9",
    check: "M3.5 8.5l3 3 6-7",
    chevron: "M6 4l4 4-4 4",
    send: "M8 13V3.5M4 7l4-4 4 4",
  };
  /** Formatting an answer may use. Everything else in it shows as text. */
  const MESSAGE_TAGS = new Set(
    (
      "A B BLOCKQUOTE BR CODE DEL DIV EM H1 H2 H3 H4 H5 H6 HR I LI OL P PRE S SPAN STRONG " +
      "TABLE TBODY TD TH THEAD TR UL"
    ).split(" "),
  );

  const body = document.querySelector(".markdown-body");
  const saved = vscode.getState() ?? {};
  /** Thread id or NEW_BOX → its box. Boxes outlive every update, so typed text and focus do. */
  const boxes = new Map();
  let threads = [];
  let folded = new Set(saved.folded ?? []);
  let newThread = null;
  let newDraft = "";
  let recipients = null;
  let active = null;

  const save = () => vscode.setState({ folded: [...folded], scrollY: window.scrollY });

  function element(tag, className, ...children) {
    const node = document.createElement(tag);
    node.className = className;
    node.append(...children.filter(Boolean));
    return node;
  }

  function icon(name) {
    const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
    svg.setAttribute("viewBox", "0 0 16 16");
    svg.setAttribute("aria-hidden", "true");
    const line = document.createElementNS("http://www.w3.org/2000/svg", "path");
    line.setAttribute("d", ICONS[name]);
    svg.append(line);
    return svg;
  }

  function button(className, label, run, ...children) {
    const node = element("button", className, ...children);
    node.type = "button";
    node.title = label;
    node.setAttribute("aria-label", label);
    node.addEventListener("click", (event) => {
      event.stopPropagation();
      run();
    });
    return node;
  }

  // ---- Where things stand in the document ----

  function linesOf(block) {
    const [startLine, endLine] = block.getAttribute(LINES).split("-").map(Number);
    return { startLine, endLine };
  }

  function blocksOnLines({ startLine, endLine }) {
    const hits = [...body.querySelectorAll(`[${LINES}]`)].filter((block) => {
      if (!TEXT_BLOCK.test(block.tagName) || block.closest(".paseo-thread")) {
        return false;
      }
      const lines = linesOf(block);
      return (
        lines.startLine <= endLine &&
        lines.endLine >= startLine &&
        // An item that only contains the commented one is not it.
        (block.tagName !== "LI" || lines.startLine >= startLine)
      );
    });
    return hits.filter((block) => !hits.some((other) => other !== block && other.contains(block)));
  }

  /** The child of the page a block is in: a box never goes into a list or a table. */
  function topLevel(block) {
    let node = block;
    while (node.parentElement && node.parentElement !== body) {
      node = node.parentElement;
    }
    return node;
  }

  function place(box, lines) {
    const marked = blocksOnLines(lines);
    for (const block of marked) {
      block.classList.add("paseo-commented");
    }
    let before = marked.length > 0 ? topLevel(marked.at(-1)).nextSibling : null;
    if (marked.length === 0) {
      // Lines that render nothing of their own, such as a comment: the next block's place.
      const next = [...body.querySelectorAll(`[${LINES}]`)].find(
        (block) => linesOf(block).startLine > lines.endLine,
      );
      before = next ? topLevel(next) : null;
    }
    while (before?.classList?.contains("paseo-thread") && before !== box.root) {
      before = before.nextSibling;
    }
    if (before !== box.root) {
      body.insertBefore(box.root, before);
    }
  }

  /** Moving a field in the page takes its focus away. */
  function keepingFocus(change) {
    const field = document.activeElement?.closest?.(".paseo-thread")
      ? document.activeElement
      : null;
    const [start, end] = field ? [field.selectionStart, field.selectionEnd] : [];
    change();
    if (field?.isConnected && document.activeElement !== field) {
      field.focus({ preventScroll: true });
      field.setSelectionRange?.(start, end);
    }
  }

  function layOut() {
    keepingFocus(() => {
      for (const block of body.querySelectorAll(".paseo-commented")) {
        block.classList.remove("paseo-commented");
      }
      const wanted = new Set(threads.map(({ id }) => id));
      if (newThread) {
        wanted.add(NEW_BOX);
      }
      for (const [id, box] of boxes) {
        if (!wanted.has(id)) {
          box.root.remove();
          boxes.delete(id);
        }
      }
      for (const thread of threads) {
        const box = boxes.get(thread.id) ?? threadBox(thread.id);
        box.update(thread);
        place(box, thread);
      }
      if (newThread) {
        const box = boxes.get(NEW_BOX) ?? newThreadBox();
        box.update();
        place(box, newThread.block);
      }
    });
  }

  // ---- Boxes ----

  function composer({ id, placeholder, send }) {
    const field = element("textarea", "paseo-field");
    field.rows = 1;
    field.placeholder = placeholder;
    field.setAttribute("aria-label", placeholder);
    const submit = button("paseo-send", "Send", () => trySend(), icon("send"));
    const root = element("div", "paseo-composer", field, submit);
    let isSending = false;
    const refresh = () => {
      submit.disabled = isSending || field.value.trim() === "";
    };
    const trySend = () => {
      const text = field.value.trim();
      if (text && !isSending && send(text)) {
        isSending = true;
        field.readOnly = true;
        refresh();
      }
    };
    field.addEventListener("input", refresh);
    field.addEventListener("focus", () => (active = id));
    field.addEventListener("keydown", (event) => {
      if (event.key === "Enter" && !event.shiftKey && !event.isComposing) {
        event.preventDefault();
        event.stopPropagation();
        trySend();
      }
    });
    refresh();
    return {
      root,
      field,
      refresh,
      /** The extension's word on the last send. What was not sent stays in the field. */
      sent(isSent) {
        isSending = false;
        field.readOnly = false;
        if (isSent) {
          field.value = "";
        }
        refresh();
      },
    };
  }

  function threadBox(id) {
    const subject = element("span", "paseo-subject");
    const state = element("span", "paseo-state");
    const line = button("paseo-folded", "Open thread", () => setFolded(id, false));
    line.append(icon("chevron"), subject, state);
    const title = element("span", "paseo-title");
    const header = element(
      "div",
      "paseo-header",
      title,
      button("paseo-icon", "Minimize", () => setFolded(id, true), icon("minus")),
      button(
        "paseo-icon",
        "Close thread",
        () => post({ type: "resolve", thread: id }),
        icon("check"),
      ),
    );
    const messages = element("div", "paseo-messages");
    const progress = element("div", "paseo-progress");
    const reply = composer({
      id,
      placeholder: "Reply",
      send: (text) => {
        post({ type: "reply", box: id, thread: id, body: text });
        return true;
      },
    });
    const open = element("div", "paseo-open", header, messages, progress, reply.root);
    const root = element("section", "paseo-thread", line, open);
    root.dataset.thread = id;
    root.addEventListener("click", () => (active = id));
    let shown = "";
    const box = {
      root,
      reply,
      update(thread) {
        const isFolded = folded.has(id);
        root.classList.toggle("is-folded", isFolded);
        const outdated = thread.isOutdated ? " · Outdated" : "";
        subject.textContent = subjectOf(thread);
        state.textContent = STATES[thread.state] + outdated;
        state.classList.toggle("is-answered", thread.state === "answered");
        title.textContent = thread.agent + outdated;
        title.title = thread.isOutdated ? "These lines have changed since" : "";
        progress.replaceChildren(...progressOf(thread));
        // Kept as they are while nothing was said, so a selection in them stays.
        const next = JSON.stringify(thread.messages);
        if (next !== shown) {
          shown = next;
          messages.replaceChildren(...thread.messages.map(messageElement));
        }
        reply.refresh();
      },
    };
    boxes.set(id, box);
    return box;
  }

  const STATES = {
    answered: "Answered",
    answering: "Answering",
    waiting: "Not answered yet",
  };

  function subjectOf(thread) {
    const first = thread.messages[0];
    const asked =
      (first?.author === "user" && labelFor(first.text)) ||
      first?.text.replace(/\s+/g, " ").trim() ||
      "";
    return asked.length > MAX_SUBJECT ? `${asked.slice(0, MAX_SUBJECT).trimEnd()}…` : asked;
  }

  function progressOf(thread) {
    if (thread.state === "answered") {
      return [];
    }
    const label = element("span", "", thread.error ?? STATES[thread.state]);
    if (thread.state === "answering") {
      return [element("span", "paseo-working"), label];
    }
    const again = () => post({ type: "sendAgain", thread: thread.id });
    return [label, button("paseo-link", "Send again", again, "Send again")];
  }

  function messageElement({ author, text, html }) {
    if (author === "user") {
      const label = labelFor(text);
      const bubble = element("div", "paseo-bubble", label || text);
      if (label) bubble.title = text;
      return bubble;
    }
    const parsed = new DOMParser().parseFromString(html, "text/html");
    const message = element("div", "paseo-answer");
    message.append(...cleanNodes(parsed.body));
    return message;
  }

  /** An answer's formatting without anything a page could run, load or cover the file with. */
  function cleanNodes(parent) {
    return [...parent.childNodes].flatMap((node) => {
      if (node.nodeType === Node.TEXT_NODE) {
        return [document.createTextNode(node.data)];
      }
      if (node.nodeType !== Node.ELEMENT_NODE) {
        return [];
      }
      if (!MESSAGE_TAGS.has(node.tagName)) {
        return [document.createTextNode(node.outerHTML)];
      }
      const copy = document.createElement(node.tagName);
      if (/^(CODE|SPAN)$/.test(node.tagName) && node.className.startsWith("hljs")) {
        copy.className = node.className;
      }
      if (node.tagName === "A") {
        copy.setAttribute(
          "href",
          node.getAttribute("data-href") ?? node.getAttribute("href") ?? "",
        );
      }
      copy.append(...cleanNodes(node));
      return [copy];
    });
  }

  function newThreadBox() {
    const quote = element("span", "paseo-quote");
    const agent = element("select", "paseo-agent");
    agent.setAttribute("aria-label", "Choose the agent that answers");
    const note = element("span", "paseo-title");
    const reply = composer({
      id: NEW_BOX,
      placeholder: "Ask about this",
      send: (text) => {
        if (!recipients?.length) {
          return false;
        }
        post({
          type: "start",
          box: NEW_BOX,
          block: newThread.block,
          selected: newThread.selected,
          around: newThread.around,
          body: text,
          agentId: agent.value,
        });
        return true;
      },
    });
    reply.field.value = newDraft;
    reply.field.addEventListener("input", () => (newDraft = reply.field.value));
    const header = element(
      "div",
      "paseo-header",
      quote,
      note,
      agent,
      button("paseo-icon", "Close", closeNewThread, icon("minus")),
    );
    const root = element(
      "section",
      "paseo-thread",
      element("div", "paseo-open", header, reply.root),
    );
    root.dataset.thread = NEW_BOX;
    let listed = null;
    const box = {
      root,
      reply,
      update() {
        quote.textContent = newThread.selected.replace(/\s+/g, " ").trim();
        agent.hidden = !recipients || recipients.length < 2;
        note.hidden = !agent.hidden || !recipients;
        note.textContent = recipients?.length
          ? `To ${recipients[0].title}`
          : "No agent in this workspace can answer. Start one, then ask.";
        if (listed !== recipients) {
          listed = recipients;
          agent.replaceChildren(
            ...(recipients ?? []).map(({ agentId, title }) => new Option(`To ${title}`, agentId)),
          );
        }
        reply.refresh();
      },
    };
    boxes.set(NEW_BOX, box);
    return box;
  }

  function closeNewThread() {
    newThread = null;
    active = null;
    layOut();
  }

  function setFolded(id, isFolded) {
    if (isFolded) {
      folded.add(id);
    } else {
      folded.delete(id);
    }
    active = isFolded ? null : id;
    layOut();
    save();
  }

  // ---- Start thread ----

  /** The innermost blocks the selection has text of. */
  function selectedBlocks(range) {
    const touched = [...body.querySelectorAll(`[${LINES}]`)].filter((block) => {
      if (!range.intersectsNode(block)) {
        return false;
      }
      const part = document.createRange();
      part.selectNodeContents(block);
      if (range.compareBoundaryPoints(Range.START_TO_START, part) > 0) {
        part.setStart(range.startContainer, range.startOffset);
      }
      if (range.compareBoundaryPoints(Range.END_TO_END, part) < 0) {
        part.setEnd(range.endContainer, range.endOffset);
      }
      return part.toString().trim() !== "";
    });
    return touched.filter(
      (block) => !touched.some((other) => other !== block && block.contains(other)),
    );
  }

  /** What stands before and after the selection, which tells equal words apart. */
  function textAround(range) {
    const before = document.createRange();
    before.setStart(body, 0);
    before.setEnd(range.startContainer, range.startOffset);
    const after = document.createRange();
    after.setStart(range.endContainer, range.endOffset);
    after.setEnd(body, body.childNodes.length);
    return {
      before: before.toString().slice(-CONTEXT_CHARS),
      after: after.toString().slice(0, CONTEXT_CHARS),
    };
  }

  function currentSelection() {
    const selection = window.getSelection();
    if (!selection || selection.isCollapsed || selection.rangeCount === 0) {
      return null;
    }
    const range = selection.getRangeAt(0);
    const inThread = [range.startContainer, range.endContainer].some((node) =>
      (node instanceof Element ? node : node.parentElement)?.closest(".paseo-thread"),
    );
    const blocks = inThread ? [] : selectedBlocks(range).map(linesOf);
    if (blocks.length === 0) {
      return null;
    }
    return {
      range,
      selected: selection.toString().slice(0, MAX_SELECTED),
      around: textAround(range),
      block: {
        startLine: Math.min(...blocks.map(({ startLine }) => startLine)),
        endLine: Math.max(...blocks.map(({ endLine }) => endLine)),
      },
    };
  }

  const chip = element(
    "div",
    "paseo-start",
    button("", "Ask about this text", startThread, icon("comment"), "Start thread"),
  );
  for (const [key, label] of Object.entries(labels)) {
    chip.append(
      button(
        "paseo-quick",
        `${label} · Send now (${key.toUpperCase()})`,
        () => goToThread(prompts[key]),
        key.toUpperCase(),
      ),
    );
  }
  chip.hidden = true;
  // A press would take the selection away before the click arrives.
  chip.addEventListener("mousedown", (event) => event.preventDefault());
  document.body.append(chip);
  let isPressed = false;
  let isKeyHeld = false;
  let rightCommand = false;

  function showChip() {
    const selection = isPressed || isKeyHeld ? null : currentSelection();
    chip.hidden = !selection;
    if (!selection) {
      return;
    }
    const rect = [...selection.range.getClientRects()].findLast(({ width }) => width > 0);
    if (!rect) {
      chip.hidden = true;
      return;
    }
    const left = Math.min(rect.right, document.documentElement.clientWidth - chip.offsetWidth - 8);
    chip.style.left = `${Math.max(8, left) + window.scrollX}px`;
    chip.style.top = `${rect.bottom + 6 + window.scrollY}px`;
  }

  function startThread() {
    const selection = currentSelection();
    if (!selection) {
      return;
    }
    newThread = {
      block: selection.block,
      selected: selection.selected,
      around: selection.around,
    };
    post({ type: "recipients" });
    window.getSelection().removeAllRanges();
    layOut();
    active = NEW_BOX;
    const box = boxes.get(NEW_BOX);
    box.reply.field.focus({ preventScroll: true });
    box.root.scrollIntoView({ block: "nearest" });
  }

  /** The open thread on exactly the selected text, or a new one. */
  function goToThread(prompt) {
    const selection = currentSelection();
    if (!selection) return;
    const { selected, around, block } = selection;
    const isSame = (thread) =>
      thread.selected?.text === selected &&
      thread.selected.before?.slice(-20) === around.before.slice(-20) &&
      thread.startLine >= block.startLine &&
      thread.endLine <= block.endLine;
    const existing = threads.findLast((thread) => !thread.isResolved && isSame(thread));
    if (!existing && !prompt) {
      startThread();
      return;
    }
    window.getSelection().removeAllRanges();
    if (!existing) {
      post({ type: "start", quick: true, block, selected, around, body: prompt });
      return;
    }
    openThread(existing.id);
    if (prompt) post({ type: "reply", thread: existing.id, body: prompt });
  }

  function openThread(id) {
    setFolded(id, false);
    const box = boxes.get(id);
    box.reply.field.focus({ preventScroll: true });
    box.root.scrollIntoView({ block: "nearest" });
  }

  /** A click on commented text: the most recent thread there, then the next with every click. */
  let clickTimer = null;
  body.addEventListener("click", (event) => {
    const hasModifier = event.altKey || event.ctrlKey || event.metaKey || event.shiftKey;
    if (event.detail !== 1 || hasModifier || event.target.closest(CONTROL)) {
      return;
    }
    const isHere = (block) => block.contains(event.target);
    const found = threads
      .filter((thread) => blocksOnLines(thread).some(isHere))
      .map(({ id }) => id)
      .toReversed();
    if (found.length === 0) {
      return;
    }
    const isOpen = found.every((id) => !folded.has(id));
    // A second click selects a word, and opening a thread can move the text from under it.
    clickTimer = setTimeout(
      () => {
        // After a drag, text is selected.
        if (!window.getSelection().isCollapsed) {
          return;
        }
        const at = found.indexOf(active);
        if (at < 0 || found.length > 1) {
          openThread(found[(at + 1) % found.length]);
        }
      },
      isOpen ? 0 : DOUBLE_CLICK_MS,
    );
  });
  document.addEventListener("mousedown", () => clearTimeout(clickTimer), true);

  document.addEventListener("selectionchange", showChip);
  window.addEventListener("pointerdown", () => (rightCommand = false), true);
  document.addEventListener("mousedown", (event) => {
    if (!chip.contains(event.target)) {
      isPressed = true;
      showChip();
    }
  });
  window.addEventListener("mouseup", () => {
    isPressed = false;
    // The click that ends a selection clears it only after this event.
    setTimeout(showChip);
  });
  // The chip waits until the last key is released, Shift and Cmd included. A Mac does not report
  // the release of a letter while Cmd is down.
  const releaseKeys = () => {
    rightCommand = false;
    if (isKeyHeld) {
      isKeyHeld = false;
      showChip();
    }
  };
  window.addEventListener(
    "keydown",
    (event) => {
      isKeyHeld = true;
      if (event.code === "MetaRight" && event.repeat) return;
      rightCommand =
        event.code === "MetaRight" &&
        navigator.platform.startsWith("Mac") &&
        !event.isComposing &&
        !event.altKey &&
        !event.ctrlKey &&
        !event.shiftKey &&
        !event.target.closest?.(".paseo-thread");
    },
    true,
  );
  window.addEventListener(
    "keyup",
    (event) => {
      const alone = rightCommand && event.code === "MetaRight";
      rightCommand = false;
      if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
      releaseKeys();
      if (alone && !event.target.closest?.(".paseo-thread") && currentSelection()) goToThread();
    },
    true,
  );
  window.addEventListener("blur", releaseKeys);

  // ---- Keys, links, messages ----

  function isPromptKey(event) {
    return (
      event.isTrusted &&
      !event.defaultPrevented &&
      !event.repeat &&
      !event.shiftKey &&
      !event.ctrlKey &&
      !event.metaKey &&
      event.keyCode !== 229 &&
      /^[epd]$/i.test(event.key) &&
      !document.activeElement.closest(
        "input,textarea,select,[contenteditable]:not([contenteditable=false]),.monaco-editor,.cm-editor,.xterm,[role=textbox],[role=searchbox]",
      )
    );
  }

  document.addEventListener("keydown", (event) => {
    if (event.isComposing || event.altKey) {
      return;
    }
    const hasCommand = event.metaKey !== event.ctrlKey;
    const isInThread = Boolean(event.target.closest?.(".paseo-thread"));
    const isTab =
      event.key === "Tab" && !event.shiftKey && !event.metaKey && !event.ctrlKey && !isInThread;
    const isShortcut = event.key.toLowerCase() === "m" && event.shiftKey && hasCommand;
    // Not the chip, which can still be on its way.
    const quick = !isInThread && isPromptKey(event);
    const hasSelection = (isTab || isShortcut || quick) && currentSelection() !== null;
    // Without a selection the shortcut is VS Code's and opens Problems, but not from a reply field.
    if (hasSelection || (isShortcut && isInThread)) {
      event.preventDefault();
      event.stopPropagation();
    }
    if (hasSelection) {
      goToThread(quick ? prompts[event.key.toLowerCase()] : undefined);
    }
  });

  document.addEventListener("keydown", (event) => {
    if (event.key !== "Escape" || event.isComposing || active === null) {
      return;
    }
    event.preventDefault();
    event.stopPropagation();
    document.activeElement?.blur?.();
    if (active === NEW_BOX) {
      closeNewThread();
    } else {
      setFolded(active, true);
    }
  });

  document.addEventListener(
    "click",
    (event) => {
      const link = event.target instanceof Element ? event.target.closest("a[href]") : null;
      const href = link?.getAttribute("data-href") ?? link?.getAttribute("href");
      // Headings of this page and addresses with a scheme are VS Code's business.
      if (!href || href.startsWith("#") || /^[a-z][a-z0-9+.-]*:/i.test(href)) {
        return;
      }
      event.preventDefault();
      event.stopPropagation();
      post({ type: "openLink", href });
    },
    true,
  );

  function reveal({ thread, heading, focus }) {
    if (heading) {
      document.getElementById(heading)?.scrollIntoView();
      return;
    }
    if (!threads.some(({ id }) => id === thread)) {
      return;
    }
    if (focus) return openThread(thread);
    setFolded(thread, false);
    const { root } = boxes.get(thread);
    root.scrollIntoView({ block: "center" });
  }

  window.addEventListener("message", ({ data }) => {
    switch (data.type) {
      case "content":
        keepingFocus(() => {
          for (const { root } of boxes.values()) {
            root.remove();
          }
          body.innerHTML = data.html;
          layOut();
        });
        // What scripts of VS Code's preview wait for, such as the ones that draw diagrams.
        window.dispatchEvent(new CustomEvent("vscode.markdown.updateContent"));
        return;
      case "threads":
        threads = data.threads;
        folded = new Set(threads.map(({ id }) => id).filter((id) => folded.has(id)));
        layOut();
        if (data.reveal) {
          reveal(data.reveal);
          return;
        }
        // An answer pushes the field below it down, away from who is typing in it.
        document.activeElement?.closest(".paseo-composer")?.scrollIntoView({ block: "nearest" });
        return;
      case "recipients":
        recipients = data.recipients;
        if (newThread) {
          layOut();
        }
        return;
      case "sent": {
        boxes.get(data.box)?.reply.sent(data.isSent);
        if (data.box === NEW_BOX && data.isSent) {
          newDraft = "";
          newThread = null;
          layOut();
        }
        return;
      }
    }
  });

  let scrollTimer = null;
  window.addEventListener("scroll", () => {
    clearTimeout(scrollTimer);
    scrollTimer = setTimeout(save, 200);
  });
  window.addEventListener("resize", () => chip.hidden || showChip());
  if (saved.scrollY) {
    window.scrollTo(0, saved.scrollY);
  }
  post({ type: "ready" });
})();
