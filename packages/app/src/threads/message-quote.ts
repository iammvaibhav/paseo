import { fromMarkdown } from "mdast-util-from-markdown";
import { gfmTableFromMarkdown } from "mdast-util-gfm-table";
import { gfmTable } from "micromark-extension-gfm-table";
import type { Nodes } from "mdast";
import { normalizeMarkdownHtml } from "@/components/markdown/html";
import type { MarkdownSelection } from "@/components/markdown/selection-actions";
import { QUOTE_CONTEXT_CHARS, type QuoteAnchor } from "./quote-range";

const PARSE_OPTIONS = { extensions: [gfmTable()], mdastExtensions: [gfmTableFromMarkdown()] };
/** Letters and digits: what a source and its rendering share for certain. */
const SHARED = /[\p{L}\p{N}]/u;
/** Stands for an image or a formula in the native text. */
const DRAWN = /[\uFFFC\u200B]/g;
/** The longest quote a host takes. */
const MAX_QUOTE_CHARS = 20_000;
/** The native renderer shows these in a view of their own, which counts its text from zero. */
const OWN_VIEW: ReadonlySet<Nodes["type"]> = new Set(["blockquote", "code", "tableCell"]);

interface Span {
  start: number;
  end: number;
}

interface ShownText {
  text: string;
  /** Where each native text view starts in `text`. */
  views: number[];
  /** The code blocks and tables that the native renderer shows as one block. */
  blocks: Span[];
}

/** A passage of what a document shows, without its Markdown syntax. */
export interface Passage extends Span {
  text: string;
}

/**
 * The anchor of a selection in a native message, as the web stores it for the same text. The
 * native view knows the selected text and where it starts in that view; what surrounds it comes
 * from the message's source.
 */
export function quoteInMessage(source: string, selected: MarkdownSelection): QuoteAnchor | null {
  const quote = selected.text
    .replace(DRAWN, "")
    .replace(/\u2028/g, "\n")
    .trim();
  if (!quote) return null;
  const passage = findPassage(source, { ...selected, text: quote });
  if (!passage) return { quote: quote.slice(0, MAX_QUOTE_CHARS) };
  const { text, start, end } = passage;
  return {
    quote: quote.slice(0, MAX_QUOTE_CHARS),
    before: text.slice(Math.max(0, start - QUOTE_CONTEXT_CHARS), start),
    // Nothing known follows a quote that is cut short.
    after: quote.length > MAX_QUOTE_CHARS ? "" : text.slice(end, end + QUOTE_CONTEXT_CHARS),
  };
}

/** Where the document shows what was chosen in a native view of it. */
export function findPassage(source: string, selected: MarkdownSelection): Passage | null {
  const shown = shownText(selected.part);
  const found =
    selected.block === null
      ? findText(shown, selected.text, selected.start)
      : findBlock(shown, selected.text, selected.block);
  if (!found) return null;
  if (selected.part === source) return { text: shown.text, ...found };
  // Parts are cut between blocks, so what is shown before one says where it starts.
  const partText = shown.text.trimEnd();
  const wholeText = shownText(source).text;
  const expected = shownText(source.slice(0, selected.partStart)).text.length;
  const partAt = nearest(wholeText, partText, (at) => Math.abs(at - expected));
  if (partAt === null) return { text: shown.text, ...found };
  return { text: wholeText, start: partAt + found.start, end: partAt + found.end };
}

function findText({ text, views }: ShownText, wanted: string, startInView: number): Span | null {
  const haystack = sharedCharacters(text);
  const needle = sharedCharacters(wanted).text;
  if (!needle) return null;
  const at = nearest(haystack.text, needle, (index) => {
    const start = haystack.offsets[index]!;
    const view = views.findLast((offset) => offset <= start) ?? 0;
    return Math.abs(start - view - startInView);
  });
  if (at === null) return null;
  return { start: haystack.offsets[at]!, end: haystack.offsets[at + needle.length - 1]! + 1 };
}

function findBlock(shown: ShownText, wanted: string, number: number): Span | null {
  const needle = sharedCharacters(wanted).text;
  const equal = shown.blocks.filter(
    ({ start, end }) => sharedCharacters(shown.text.slice(start, end)).text === needle,
  );
  return equal[number] ?? equal.at(-1) ?? null;
}

/** The start of the occurrence with the smallest distance; the first of several. */
function nearest(text: string, wanted: string, distanceAt: (at: number) => number): number | null {
  let best: { at: number; distance: number } | null = null;
  for (let at = text.indexOf(wanted); at >= 0; at = text.indexOf(wanted, at + 1)) {
    const distance = distanceAt(at);
    if (!best || distance < best.distance) best = { at, distance };
  }
  return best && best.at;
}

function sharedCharacters(text: string): { text: string; offsets: number[] } {
  let shared = "";
  const offsets: number[] = [];
  let offset = 0;
  for (const character of text) {
    if (SHARED.test(character)) {
      shared += character;
      for (let unit = 0; unit < character.length; unit += 1) offsets.push(offset + unit);
    }
    offset += character.length;
  }
  return { text: shared, offsets };
}

/** What the document shows, without its Markdown syntax. */
function shownText(source: string): ShownText {
  const shown: ShownText = { text: "", views: [0], blocks: [] };
  const visit = (node: Nodes, isTopLevel: boolean) => {
    const start = shown.text.length;
    const hasOwnView = OWN_VIEW.has(node.type);
    if (hasOwnView) shown.views.push(start);
    if (node.type === "text") shown.text += node.value.replaceAll("~~", "");
    else if (node.type === "inlineCode" || node.type === "code") shown.text += node.value;
    else if (node.type === "break") shown.text += "\n";
    else if ("children" in node) {
      const holdsBlocks = isTopLevel && (node.type === "root" || node.type === "blockquote");
      for (const child of node.children) visit(child, holdsBlocks);
    }
    // One in a list is part of the list's text view.
    if (isTopLevel && (node.type === "code" || node.type === "table")) {
      shown.blocks.push({ start, end: shown.text.trimEnd().length });
    }
    if (isTextBlock(node)) shown.text += "\n";
    if (hasOwnView) shown.views.push(shown.text.length);
  };
  visit(fromMarkdown(normalizeMarkdownHtml(source), PARSE_OPTIONS), true);
  return shown;
}

function isTextBlock({ type }: Nodes): boolean {
  return type === "paragraph" || type === "heading" || type === "code" || type === "tableCell";
}
