/** A line the voice was cut off in is short; a whole one must be long to rule out a repeat. */
const MIN_CUT_OFF_WORDS = 3;
const MIN_WHOLE_WORDS = 8;

export interface SpokenLine {
  text: string;
  /** The user cut the voice off, so the transcript holds only its beginning. */
  cutOff: boolean;
}

/**
 * Gemini sometimes writes down its own previous line, unspoken end included, as what the user
 * said, and the user's real words are lost. True when `heard` is such a line.
 */
export function isLeakedLine(heard: string, spoken: SpokenLine | null): boolean {
  if (!spoken) return false;
  const line = wordsOf(spoken.text);
  const words = wordsOf(heard);
  if (!line.every((word, index) => words[index] === word)) return false;
  return spoken.cutOff
    ? line.length >= MIN_CUT_OFF_WORDS && words.length > line.length
    : line.length >= MIN_WHOLE_WORDS && words.length === line.length;
}

function wordsOf(text: string): string[] {
  return text.toLowerCase().match(/[\p{L}\p{N}']+/gu) ?? [];
}
