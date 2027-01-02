import type { MarkdownSelection } from "@/components/markdown/selection-actions";
import { findPassage } from "@/threads/message-quote";
import type { LineRange } from "../lines";
import {
  alignPreview,
  findSelection,
  linesOfWords,
  sourceWords,
  wordsBetween,
  wordsOf,
} from "./words";

/** The source lines of what was chosen in the native preview, as the web finds them. */
export function linesOfSelection(source: string, selected: MarkdownSelection): LineRange | null {
  const words = sourceWords(source);
  const passage = findPassage(source, selected);
  const shown = passage && wordsBetween(passage.text, passage.start, passage.end);
  const lines = shown && alignPreview(words, wordsOf(passage.text));
  if (lines) return linesOfWords(lines, shown.first, shown.last);
  const position = passage ? passage.start / passage.text.length : 0;
  return findSelection(words, selected.text, position);
}
