import { createPointTest } from "./thread-clicks.web";

/** Selections with a thread, and the one whose box is open. Named in `ThreadLayer`'s style. */
export const THREAD_HIGHLIGHT = "paseo-thread";
export const OPEN_THREAD_HIGHLIGHT = "paseo-thread-open";

const litTexts = new Map<Range, string>();

/** The threads whose lit text in `root` is at this point of the window. */
export function litThreadsAt(root: HTMLElement | null, x: number, y: number): string[] {
  if (!root || litTexts.size === 0) return [];
  const isAt = createPointTest(x, y);
  return [...litTexts].flatMap(([range, threadId]) =>
    root.contains(range.startContainer) && isAt(range) ? [threadId] : [],
  );
}

/** Lights the text of a thread until the returned function runs. Highlights change no layout. */
export function lightText(name: string, range: Range, threadId: string): () => void {
  if (typeof Highlight === "undefined") return () => {};
  let highlight = CSS.highlights.get(name);
  if (!highlight) {
    highlight = new Highlight();
    CSS.highlights.set(name, highlight);
  }
  highlight.add(range);
  litTexts.set(range, threadId);
  const owner = highlight;
  return () => {
    owner.delete(range);
    litTexts.delete(range);
  };
}
