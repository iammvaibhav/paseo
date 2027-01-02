/** The selected text and what stood around it, so it is found again after a re-render. */
export interface QuoteAnchor {
  quote: string;
  before?: string;
  after?: string;
}

const SPACE = /\s/;
/** How much text around a selection is kept to tell two equal quotes apart. */
export const QUOTE_CONTEXT_CHARS = 64;
/** The longest quote a host takes. */
export const MAX_QUOTE_CHARS = 20_000;

function squash(text: string): string {
  return text.replace(/\s+/g, "");
}

function commonSuffix(left: string, right: string): number {
  let length = 0;
  while (
    length < left.length &&
    length < right.length &&
    left[left.length - 1 - length] === right[right.length - 1 - length]
  ) {
    length += 1;
  }
  return length;
}

function commonPrefix(left: string, right: string): number {
  let length = 0;
  while (length < left.length && length < right.length && left[length] === right[length]) {
    length += 1;
  }
  return length;
}

/**
 * Where the quote starts in `text`, both without whitespace. Of several equal passages, the one
 * whose surroundings match best.
 */
export function findQuote(text: string, anchor: QuoteAnchor): number {
  const quote = squash(anchor.quote);
  if (!quote) return -1;
  const before = squash(anchor.before ?? "");
  const after = squash(anchor.after ?? "");
  let best = -1;
  let bestScore = -1;
  for (let at = text.indexOf(quote); at >= 0; at = text.indexOf(quote, at + 1)) {
    const end = at + quote.length;
    const score =
      commonSuffix(text.slice(Math.max(0, at - before.length), at), before) +
      commonPrefix(text.slice(end, end + after.length), after);
    if (score > bestScore) {
      best = at;
      bestScore = score;
    }
  }
  return best;
}

/**
 * The quote as a DOM range in the rows of one message, in document order. Whitespace is ignored:
 * blocks have none between them.
 */
export function quoteRange(rows: readonly HTMLElement[], anchor: QuoteAnchor): Range | null {
  const document = rows[0]?.ownerDocument;
  if (!document) return null;
  const runs: Array<{ node: Text; start: number }> = [];
  let text = "";
  for (const row of rows) {
    const walker = document.createTreeWalker(row, NodeFilter.SHOW_TEXT);
    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
      runs.push({ node: node as Text, start: text.length });
      text += squash((node as Text).data);
    }
  }
  const start = findQuote(text, anchor);
  if (start < 0) return null;
  const from = position(runs, start);
  const to = position(runs, start + squash(anchor.quote).length - 1);
  if (!from || !to) return null;
  const range = document.createRange();
  range.setStart(from.node, from.offset);
  range.setEnd(to.node, to.offset + 1);
  return range;
}

function position(
  runs: ReadonlyArray<{ node: Text; start: number }>,
  at: number,
): { node: Text; offset: number } | null {
  const run = runs.findLast((candidate) => candidate.start <= at && squash(candidate.node.data));
  if (!run) return null;
  let left = at - run.start;
  for (let offset = 0; offset < run.node.data.length; offset += 1) {
    if (SPACE.test(run.node.data[offset]!)) continue;
    if (left === 0) return { node: run.node, offset };
    left -= 1;
  }
  return null;
}

/** What a selection in the rows of one message quotes, with its surroundings. */
export function anchorOfRange(rows: readonly HTMLElement[], range: Range): QuoteAnchor | null {
  const first = rows[0];
  const last = rows.at(-1);
  const quote = range.toString().trim();
  if (!first || !last || !quote) return null;
  const before = range.cloneRange();
  before.setStart(first, 0);
  before.setEnd(range.startContainer, range.startOffset);
  const after = range.cloneRange();
  after.setStart(range.endContainer, range.endOffset);
  after.setEnd(last, last.childNodes.length);
  return {
    quote,
    before: before.toString().slice(-QUOTE_CONTEXT_CHARS),
    after: after.toString().slice(0, QUOTE_CONTEXT_CHARS),
  };
}
