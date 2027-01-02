import type { LineRange } from "../lines";
import { alignPreview, linesOfWords, wordsOfLines, type SourceWord } from "./words";

const WORD = /[\p{L}\p{N}]+/gu;
/** Text the preview adds or draws, which is not in the source as text. */
const IGNORED =
  '[data-paseo-markdown-ignore="true"], .katex-html, annotation, button, [role="button"], svg, script, style';

interface RenderedWord {
  node: Text;
  start: number;
  end: number;
  text: string;
}

/** The words a rendered preview shows, and the source line each came from. */
export class RenderedWords {
  private constructor(
    private readonly words: readonly RenderedWord[],
    private readonly lines: ReadonlyArray<number | null>,
  ) {}

  static read(content: HTMLElement, source: readonly SourceWord[]): RenderedWords | null {
    const words: RenderedWord[] = [];
    const walker = content.ownerDocument.createTreeWalker(content, NodeFilter.SHOW_TEXT);
    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
      const text = node as Text;
      if (text.parentElement?.closest(IGNORED)) continue;
      for (const match of text.data.matchAll(WORD)) {
        const start = match.index;
        words.push({ node: text, start, end: start + match[0].length, text: match[0] });
      }
    }
    const lines = alignPreview(
      source,
      words.map((word) => word.text),
    );
    return lines && new RenderedWords(words, lines);
  }

  linesOf(range: Range): LineRange | null {
    const isSelected = (word: RenderedWord) =>
      range.comparePoint(word.node, word.end) >= 0 &&
      range.comparePoint(word.node, word.start) <= 0 &&
      // Touching an edge is not selecting.
      !isPoint(range.startContainer, range.startOffset, word.node, word.end) &&
      !isPoint(range.endContainer, range.endOffset, word.node, word.start);
    const first = this.words.findIndex(isSelected);
    if (first < 0) return null;
    return linesOfWords(this.lines, first, this.words.findLastIndex(isSelected));
  }

  rangeOf(lines: LineRange): Range | null {
    const found = wordsOfLines(this.lines, lines);
    if (!found) return null;
    const [first, last] = [this.words[found.first]!, this.words[found.last]!];
    const range = first.node.ownerDocument.createRange();
    range.setStart(first.node, first.start);
    range.setEnd(last.node, last.end);
    return range;
  }
}

function isPoint(container: Node, offset: number, node: Node, at: number): boolean {
  return container === node && offset === at;
}
