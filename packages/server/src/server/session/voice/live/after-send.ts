import { sendClaimOf } from "./claims.js";

/** Said right after a send, all of this is about the sending or the waiting, never an answer. */
const WAITING_TALK =
  /\bkeep(ing)? (an|my) (eye|ear)\b|\bmonitoring\b|\bwatching\b|\bstill working on (that|it)\b|\b(passed|sent|forwarded|relayed) (on|along|that|it|this|your|the)\b|\b(let|told|asked|informed|notified) (the|your|that) agent\b|\blet you know\b|\bhear (back|the answer)\b|\bas soon as\b|\bthe moment\b|\bon it\b|\b(has|have|with) (the|your|that) (question|request|agent)\b|\bcheck(ing)? (on )?(that|it|this)\b|\bstand(ing)? by\b|\blistening (for|and ready)\b|\bready whenever\b|\bhang tight\b/i;
/** The model stuck on a word, or talking about its own silence. */
const NOISE = /\b(\p{L}+)(\W+\1\b){3,}|\bno (additional|further) (content|response)\b/iu;
/** Now and then a stray letter or an invisible character comes with a breath of sound. */
const WORDS = /\p{L}{2}|\p{N}/u;
/** The user hears nothing about a send, not even that it was understood. */
const NOD = /^\W*(got it|understood|okay|ok|sure|will do|noted|all right|alright|done)\W*$/i;
const LAST_SENTENCE_END = /[.!?…](?=\s|$)(?![^]*[.!?…](\s|$))/;

export interface Speech {
  audioChunks: readonly string[];
  text: string;
}

const NOTHING: Speech = { audioChunks: [], text: "" };

/**
 * What the voice says after it sent a task, before the user or the agent says anything more. It is
 * told to say nothing, and says "I've passed that on" now and then all the same. This holds each
 * sentence back until it is whole, lets the answer to a question that came with the task through,
 * and drops everything from the first talk about the sending on.
 */
export class AfterSend {
  private audioChunks: string[] = [];
  private text = "";
  private isDropping = false;

  /** What of this may be heard now. */
  take(speech: Speech): Speech {
    if (this.isDropping) return NOTHING;
    this.audioChunks.push(...speech.audioChunks);
    this.text += speech.text;
    const end = this.text.search(LAST_SENTENCE_END);
    return end < 0 ? NOTHING : this.decide(end + 1);
  }

  /** The model's turn is over; what is left without an end of a sentence is judged as it is. */
  endTurn(): Speech {
    const rest = this.isDropping ? NOTHING : this.decide(this.text.length);
    this.audioChunks = [];
    this.text = "";
    this.isDropping = false;
    return rest;
  }

  private decide(end: number): Speech {
    const text = this.text.slice(0, end);
    this.isDropping =
      [WAITING_TALK, NOD, NOISE].some((talk) => talk.test(text)) || sendClaimOf(text) !== null;
    if (this.isDropping || !WORDS.test(text)) return NOTHING;
    const { audioChunks } = this;
    this.audioChunks = [];
    this.text = this.text.slice(end);
    return { audioChunks, text };
  }
}
