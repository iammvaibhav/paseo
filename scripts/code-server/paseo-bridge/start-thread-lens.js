const SETTLE_MS = 300;

/**
 * "Start thread" at a selection in the text editor. A code lens is the only clickable thing an
 * extension can put into VS Code's editor. It goes under the selection, so the selected text and
 * everything above it stay where they are; only a selection at the end of the file has it above.
 */
class StartThreadLens {
  constructor({ vscode, isCommentable, command }) {
    this.vscode = vscode;
    this.isCommentable = isCommentable;
    this.command = command;
    this.shown = null;
    this.timer = null;
    /** The selection a thread was started for. VS Code reports it again when the box opens. */
    this.used = null;
    this.changed = new vscode.EventEmitter();
    this.onDidChangeCodeLenses = this.changed.event;
    this.disposables = [
      this.changed,
      vscode.languages.registerCodeLensProvider({ pattern: "**/*" }, this),
      vscode.window.onDidChangeTextEditorSelection((event) => this.follow(event)),
      vscode.window.onDidChangeActiveTextEditor(() => this.set(null)),
    ];
  }

  follow({ textEditor, selections, kind }) {
    clearTimeout(this.timer);
    const { Keyboard, Mouse } = this.vscode.TextEditorSelectionChangeKind;
    const [selection] = selections;
    const isAsked =
      selections.length === 1 &&
      !selection.isEmpty &&
      // Search results and "Go to" select text too, without anyone wanting to ask about it.
      (kind === Mouse || kind === Keyboard) &&
      this.isCommentable(textEditor.document) &&
      !(this.used && selection.isEqual(this.used));
    if (selection.isEmpty) {
      this.used = null;
    }
    if (!isAsked) {
      this.set(null);
      return;
    }
    this.timer = setTimeout(() => {
      const { document } = textEditor;
      this.set({ uri: document.uri.toString(), line: lensLine(selection, document.lineCount) });
    }, SETTLE_MS);
  }

  use(selection) {
    clearTimeout(this.timer);
    this.used = selection;
    this.set(null);
    // VS Code misses a change that arrives while the comment box is opening.
    this.timer = setTimeout(() => this.changed.fire(), 2 * SETTLE_MS);
  }

  set(place) {
    if (place?.uri === this.shown?.uri && place?.line === this.shown?.line) {
      return;
    }
    this.shown = place;
    this.changed.fire();
  }

  provideCodeLenses(document) {
    if (this.shown?.uri !== document.uri.toString()) {
      return [];
    }
    const { line } = this.shown;
    const { CodeLens, Range } = this.vscode;
    return [
      new CodeLens(new Range(line, 0, line, 0), {
        title: "$(comment)\u00a0Start thread",
        tooltip: "Ask about this text",
        command: this.command,
      }),
    ];
  }

  dispose() {
    clearTimeout(this.timer);
    for (const disposable of this.disposables) {
      disposable.dispose();
    }
  }
}

/** A lens stands above its line: the line after the selection puts it right under the text. */
function lensLine({ start, end }, lineCount) {
  const lastLine = end.character === 0 && end.line > start.line ? end.line - 1 : end.line;
  return lastLine + 1 < lineCount ? lastLine + 1 : start.line;
}

module.exports = { StartThreadLens, lensLine };
