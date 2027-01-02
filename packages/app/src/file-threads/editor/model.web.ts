import {
  Compartment,
  RangeSet,
  StateEffect,
  StateField,
  type ChangeSet,
  type EditorState,
  type Extension,
  type Text,
} from "@codemirror/state";
import {
  Decoration,
  EditorView,
  GutterMarker,
  ViewPlugin,
  WidgetType,
  gutter,
  type DecorationSet,
} from "@codemirror/view";
import { MAX_QUOTE_CHARS, QUOTE_CONTEXT_CHARS } from "@/threads/quote-range";
import type { ThreadLines } from "../lines";

/** Something the React layer shows under a line, in a DOM node the editor lays out. */
export interface EditorBlock {
  key: string;
  line: number;
}

const setBlocks = StateEffect.define<readonly EditorBlock[]>();
const setHoveredLine = StateEffect.define<number | null>();

class BlockWidget extends WidgetType {
  constructor(
    readonly key: string,
    private readonly node: HTMLElement,
  ) {
    super();
  }
  override eq(other: BlockWidget): boolean {
    return other.key === this.key;
  }
  override toDOM(): HTMLElement {
    return this.node;
  }
  /** Typing and clicks in a comment are React's, not the editor's. */
  override ignoreEvent(): boolean {
    return true;
  }
}

class AddMarker extends GutterMarker {
  override eq(): boolean {
    return true;
  }
  override toDOM(): HTMLElement {
    const node = document.createElement("div");
    node.className = "cm-paseo-comment-add";
    node.dataset.testid = "file-thread-add";
    node.textContent = "+";
    return node;
  }
}
const ADD_MARKER = new AddMarker();

/**
 * The editor side of a file's comments: an add button in the gutter of the
 * hovered line, and a DOM node under each commented line that `EditorComments`
 * fills. A block moves with the text while the user edits.
 */
export class EditorCommentsModel {
  private readonly nodes = new Map<string, HTMLElement>();
  private readonly compartment = new Compartment();
  private readonly resize = new ResizeObserver((entries) => {
    for (const entry of entries) {
      EditorView.findFromDOM(entry.target as HTMLElement)?.requestMeasure();
    }
  });
  onAdd: ((range: ThreadLines) => void) | null = null;

  readonly extension: Extension = this.compartment.of([]);

  setEnabled(view: EditorView, enabled: boolean): void {
    view.dispatch({
      effects: this.compartment.reconfigure(enabled ? this.enabledExtension() : []),
    });
  }

  show(view: EditorView, blocks: readonly EditorBlock[]): void {
    view.dispatch({ effects: setBlocks.of(blocks) });
    const keys = new Set(blocks.map((block) => block.key));
    for (const [key, node] of this.nodes) {
      if (keys.has(key)) continue;
      this.resize.unobserve(node);
      this.nodes.delete(key);
    }
  }

  nodeFor(key: string): HTMLElement {
    let node = this.nodes.get(key);
    if (!node) {
      node = document.createElement("div");
      node.className = "cm-paseo-comment";
      this.nodes.set(key, node);
      this.resize.observe(node);
    }
    return node;
  }

  private enabledExtension(): Extension {
    const hoveredLine = StateField.define<number | null>({
      create: () => null,
      update(line, transaction) {
        for (const effect of transaction.effects)
          if (effect.is(setHoveredLine)) return effect.value;
        return transaction.docChanged ? null : line;
      },
    });
    const blocks = StateField.define<DecorationSet>({
      create: () => Decoration.none,
      update: (decorations, transaction) => {
        for (const effect of transaction.effects) {
          if (effect.is(setBlocks)) return this.decorate(transaction.state.doc, effect.value);
        }
        if (!transaction.docChanged) return decorations;
        if (!replacesDocument(transaction.changes, transaction.startState)) {
          return decorations.map(transaction.changes);
        }
        // The file changed on disk: every position is gone, so keep the lines until the host
        // has placed the comments in the new text.
        return this.decorate(
          transaction.state.doc,
          blocksOf(decorations, transaction.startState.doc),
        );
      },
      provide: (field) => EditorView.decorations.from(field),
    });
    const add = (view: EditorView, position: number) => {
      this.onAdd?.(commentedLines(view.state, position));
      return true;
    };
    return [
      hoveredLine,
      blocks,
      gutter({
        class: "cm-paseo-comment-gutter",
        lineMarker(view, line) {
          const hovered = view.state.field(hoveredLine);
          return hovered !== null && view.state.doc.lineAt(line.from).number === hovered
            ? ADD_MARKER
            : null;
        },
        lineMarkerChange: (update) =>
          update.startState.field(hoveredLine) !== update.state.field(hoveredLine),
        domEventHandlers: { mousedown: (view, line) => add(view, line.from) },
      }),
      ViewPlugin.define((view) => {
        const hover = (line: number | null) => {
          if (view.state.field(hoveredLine) !== line) {
            view.dispatch({ effects: setHoveredLine.of(line) });
          }
        };
        const move = (event: PointerEvent) => {
          const overComment = (event.target as Element).closest?.(".cm-paseo-comment");
          const top = event.clientY - view.documentTop;
          const outside = top < 0 || top > view.contentHeight;
          const block = overComment || outside ? null : view.lineBlockAtHeight(top);
          hover(block ? view.state.doc.lineAt(block.from).number : null);
        };
        const leave = (event: PointerEvent) => {
          if (event.pointerType === "mouse") hover(null);
        };
        view.scrollDOM.addEventListener("pointermove", move);
        // A finger does not hover: pressing a line offers its button.
        view.scrollDOM.addEventListener("pointerdown", move);
        view.scrollDOM.addEventListener("pointerleave", leave);
        const measureWidth = () => {
          const gutters = view.scrollDOM.querySelector<HTMLElement>(".cm-gutters");
          const gutterWidth = gutters?.offsetWidth ?? 0;
          const width = view.scrollDOM.clientWidth - gutterWidth;
          view.dom.style.setProperty("--paseo-comment-left", `${gutterWidth}px`);
          view.dom.style.setProperty("--paseo-comment-width", `${width}px`);
        };
        const observer = new ResizeObserver(measureWidth);
        observer.observe(view.scrollDOM);
        measureWidth();
        return {
          update(update) {
            if (update.geometryChanged) measureWidth();
          },
          destroy() {
            observer.disconnect();
            view.scrollDOM.removeEventListener("pointermove", move);
            view.scrollDOM.removeEventListener("pointerdown", move);
            view.scrollDOM.removeEventListener("pointerleave", leave);
          },
        };
      }),
      COMMENT_THEME,
    ];
  }

  private decorate(doc: Text, blocks: readonly EditorBlock[]): DecorationSet {
    return RangeSet.of(
      blocks.map((block) =>
        Decoration.widget({
          widget: new BlockWidget(block.key, this.nodeFor(block.key)),
          block: true,
          side: 1,
        }).range(doc.line(clampLine(doc, block.line)).to),
      ),
      true,
    );
  }
}

function blocksOf(decorations: DecorationSet, doc: Text): EditorBlock[] {
  const blocks: EditorBlock[] = [];
  for (const cursor = decorations.iter(); cursor.value; cursor.next()) {
    const { widget } = cursor.value.spec as { widget: BlockWidget };
    blocks.push({ key: widget.key, line: doc.lineAt(cursor.from).number });
  }
  return blocks;
}

function clampLine(doc: Text, line: number): number {
  return Math.min(Math.max(1, line), doc.lines);
}

function replacesDocument(changes: ChangeSet, before: EditorState): boolean {
  let replaced = false;
  changes.iterChangedRanges((from, to) => {
    if (from === 0 && to === before.doc.length) replaced = true;
  });
  return replaced;
}

/** The selected lines when the pressed line is one of them, else the pressed line. */
function commentedLines(state: EditorState, position: number): ThreadLines {
  const pressed = state.doc.lineAt(position).number;
  if (!state.selection.main.empty) {
    const selected = selectedLines(state);
    if (selected.startLine <= pressed && pressed <= selected.endLine) return selected;
  }
  return { startLine: pressed, endLine: pressed };
}

export function selectedLines(state: EditorState): ThreadLines {
  const { from, to } = state.selection.main;
  const startLine = state.doc.lineAt(from).number;
  const last = state.doc.lineAt(to);
  // A selection that ends at the start of a line does not include it.
  const endLine = last.from === to && last.number > startLine ? last.number - 1 : last.number;
  const selected = {
    text: state.sliceDoc(from, Math.min(to, from + MAX_QUOTE_CHARS)),
    before: state.sliceDoc(Math.max(0, from - QUOTE_CONTEXT_CHARS), from),
    after: state.sliceDoc(to, to + QUOTE_CONTEXT_CHARS),
  };
  return { startLine, endLine, ...(selected.text.trim() ? { selected } : {}) };
}

const COMMENT_THEME = EditorView.baseTheme({
  ".cm-paseo-comment-gutter": { width: "22px", cursor: "pointer" },
  ".cm-paseo-comment-gutter .cm-gutterElement": {
    display: "flex",
    alignItems: "center",
    justifyContent: "center",
  },
  ".cm-paseo-comment-add": {
    width: "18px",
    height: "18px",
    borderRadius: "5px",
    display: "flex",
    alignItems: "center",
    justifyContent: "center",
    fontWeight: "600",
    lineHeight: "1",
  },
  // The comment sits on the visible part of a line that scrolls sideways.
  ".cm-paseo-comment": {
    position: "sticky",
    left: "var(--paseo-comment-left, 0px)",
    width: "var(--paseo-comment-width, 100%)",
    boxSizing: "border-box",
    padding: "6px 12px",
    whiteSpace: "normal",
    cursor: "auto",
    display: "flex",
    flexDirection: "column",
  },
});
