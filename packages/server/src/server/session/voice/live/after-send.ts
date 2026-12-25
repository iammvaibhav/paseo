import { sendClaimOf } from "./claims.js";

/** Said right after a send, all of this is about the sending or the waiting, never an answer. */
const WAITING_TALK =
  /\bkeep(ing)? (an|my) (eye|ear)\b|\bmonitoring\b|\bwatching\b|\b(passed|sent|forwarded|relayed) (that|it|this|your|the)\b|\blet you know\b|\bhear (back|the answer)\b|\bas soon as\b|\bthe moment\b|\bon it\b|\b(has|have|with) (the|your|that) (question|request|agent)\b|\bcheck(ing)? (on )?(that|it|this)\b|\bstand by\b|\bhang tight\b/i;
/** Now and then a stray letter or an invisible character comes with a breath of sound. */
const WORDS = /\p{L}{2}|\p{N}/u;
const SENTENCE_END = /[.!?…](\s|$)/;

export interface Speech {
  audioChunks: readonly string[];
  text: string;
}

const NOTHING: Speech = { audioChunks: [], text: "" };

/**
 * What the voice says after it sent a task, before the user or the agent says anything more. It is
 * told to say nothing, and says "I've passed that on" now and then all the same. This holds its
 * words back for one sentence, then drops such talk and lets everything else through: the answer to
 * a question that came with the task.
 */
export class AfterSend {
  private audioChunks: string[] = [];
  private text = "";
  private verdict: "listening" | "drop" | "play" = "listening";

  /** What of this may be heard now. */
  take(speech: Speech): Speech {
    if (this.verdict === "play") return speech;
    if (this.verdict === "drop") return NOTHING;
    this.audioChunks.push(...speech.audioChunks);
    this.text += speech.text;
    return SENTENCE_END.test(this.text) ? this.decide() : NOTHING;
  }

  /** The model's turn is over; what is left without an end of a sentence is judged as it is. */
  endTurn(): Speech {
    const rest = this.verdict === "listening" && this.text ? this.decide() : NOTHING;
    this.audioChunks = [];
    this.text = "";
    this.verdict = "listening";
    return rest;
  }

  private decide(): Speech {
    const isTalk = sendClaimOf(this.text) !== null || WAITING_TALK.test(this.text);
    this.verdict = isTalk || !WORDS.test(this.text) ? "drop" : "play";
    if (this.verdict === "drop") return NOTHING;
    return { audioChunks: this.audioChunks, text: this.text };
  }
}
