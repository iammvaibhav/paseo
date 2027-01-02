/**
 * Switching agents, read out of the user's own words. Relay mode has no voice model that takes
 * commands, so there this is what makes one; in assistant mode it settles "switch me back".
 */
export type SwitchCommand = { back: true } | { name: string };

export interface SwitchChoice {
  id: string;
  name: string;
}

// The whole utterance has to be the command: "switch me back to the old layout, and then ..." and
// "take me to the login page" are for the agent.
const LEAD =
  "^(?:(?:ok|okay|hey|hi|now|please|alright|all right|so|and|then|paseo|(?:can|could|would) you)[,.!]?\\s+)*";
const BACK = new RegExp(
  `${LEAD}(?:(?:switch|take|bring|put|hand|get|connect|transfer) me (?:right )?back(?: again)?|switch back|(?:switch me|go) back to the (?:last|previous|other) agent)(?:,? (?:please|now))*$`,
  "i",
);
const TO = new RegExp(
  `${LEAD}(?:(?:switch|hand|transfer|connect|put) me(?: (?:back|over|off|through))? (?:to|with) (.+)|switch(?: over)? to (.+ agent))$`,
  "i",
);
const TRAILING = /(?:,? (?:please|now|agent))+$/i;
const MAX_NAME_WORDS = 5;
const LEADING = /^(?:the|my) /i;

export function switchCommandOf(said: string): SwitchCommand | null {
  const text = said
    .trim()
    .replace(/[.!?…\s]+$/, "")
    .replace(/\s+/g, " ");
  if (BACK.test(text)) return { back: true };
  const match = TO.exec(text);
  const target = match?.[1] ?? match?.[2];
  if (!target) return null;
  const name = target.replace(TRAILING, "").replace(LEADING, "");
  // Nobody says a longer name; this is something for the agent.
  return name.split(" ").length > MAX_NAME_WORDS ? null : { name: name || target };
}

const MOVES_ME =
  /\b(switch|hand|transfer|connect|put|take|bring|move|get|send|pass) (me|us)\b|\b(talk|speak|chat) (to|with)\b/i;
const MOVES =
  /\b(switch|go|change|move|jump|head|over|back)( \w+)? to\b|\b(go|switch|head) back\b|\bopen\b|\bshow (me )?(the|my)?\b/i;
/** A message for an agent or a question about one, which can speak of switching too. */
const FOR_AGENT = new RegExp(
  `${LEAD}(?:tell|ask|let|remind|check|what|when|why|how|who|is|are|did|does|has|have|was)\\b`,
  "i",
);
const SHORT_WORDS = 3;

/**
 * The model takes "is the Guitar agent still running?" for a switch now and then. Without words
 * that ask for one there is none; a bare name is one.
 */
export function asksToSwitch(said: string): boolean {
  const words = said.trim();
  if (wordsOf(words).length <= SHORT_WORDS) return true;
  return MOVES_ME.test(words) || (MOVES.test(words) && !FOR_AGENT.test(words));
}

const ORDINALS = [/\b(first|number one)\b/i, /\b(second|two)\b/i, /\b(third|three)\b/i];
const MAX_CHOICE_WORDS = 6;

function wordsOf(text: string): string[] {
  return text.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];
}

/** Which of the agents just named the user means; "unclear" when it fits several, null when none. */
export function choiceOf(
  said: string,
  choices: readonly SwitchChoice[],
): SwitchChoice | "unclear" | null {
  const words = wordsOf(said);
  if (words.length === 0 || words.length > MAX_CHOICE_WORDS) return null;
  const hits = choices.map((choice) => {
    const name = wordsOf(choice.name);
    return words.filter((word) => name.includes(word)).length;
  });
  const most = Math.max(...hits);
  if (most > 0) {
    const best = choices.filter((_, index) => hits[index] === most);
    return best.length === 1 ? best[0]! : "unclear";
  }
  const ordinal = ORDINALS.findIndex((pattern) => pattern.test(said));
  return choices[ordinal] ?? null;
}
