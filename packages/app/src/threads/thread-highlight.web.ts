/** Selections with a thread, and the one whose box is open. Named in `ThreadLayer`'s style. */
export const THREAD_HIGHLIGHT = "paseo-thread";
export const OPEN_THREAD_HIGHLIGHT = "paseo-thread-open";

/** Paints the range until the returned function runs. Highlights change no layout. */
export function paintRange(name: string, range: Range): () => void {
  if (typeof Highlight === "undefined") return () => {};
  let highlight = CSS.highlights.get(name);
  if (!highlight) {
    highlight = new Highlight();
    CSS.highlights.set(name, highlight);
  }
  highlight.add(range);
  const owner = highlight;
  return () => void owner.delete(range);
}
