/**
 * Said that the agent was asked or told, or is being. Models say this without calling send_task,
 * most of all late in a call, whatever the instructions say; the session checks it against what
 * was really sent.
 */
const SENDING =
  /^(asking|sending|passing|forwarding|telling|letting|checking (on|with|into))\b|\bI('m| am) (sending|passing|asking|forwarding|checking (on|with|into)|telling|letting|looking into)\b|\bI('ll| will) (let|tell|ask|pass|send|forward|check (on|with|into)|relay|have)\b|\bI('ll| will) make sure (that )?(?!you\b|we\b|I\b|it\b)\w+|\blet me (ask|check with|tell|send)\b/i;
const SENT =
  /\bI(('ve| have)( just| already| also| now)*( (sent|told|asked|passed|forwarded|relayed|notified|let|noted|saved|recorded|updated (your|the)))|( just| also)? (sent|told|asked|passed|forwarded|relayed|let|noted|saved|recorded|updated (your|the)))\b/i;
/** Looks up how things are now, which only the agent can: "I'm checking the live status now." */
const CHECKING =
  /\bI('m| am|'ll| will) (now )?(check|look|find|pull|get)(ing)?\b.*\b(now|status|live|progress|latest)\b/i;
/** A promise to come back, which only an open task keeps: "I'll alert you the moment it is done." */
const PROMISE =
  /\bI('ll| will) (let you know|tell you|alert you|update you|notify you|keep you (posted|updated|informed)|report back)\b/i;
/** An offer, not a claim: "just tell me and I will send it". */
const OFFER = /\b(if|whenever|when|once|just (say|tell|ask|let)|let me know|anything)\b/i;
/** "I'll let you know": about the user, not the agent. */
const TO_USER = /\b(let|tell|ask|telling|letting|asking) you\b/i;

export type SendClaim = "sending" | "sent" | "promised";

/** What the voice claims to have done with the user's request, if anything. */
export function sendClaimOf(said: string): SendClaim | null {
  const all = said.split(/(?<=[.!?…])\s*/);
  const sentences = all.filter((sentence) => !OFFER.test(sentence) && !TO_USER.test(sentence));
  if (sentences.some((sentence) => SENDING.test(sentence) || CHECKING.test(sentence))) {
    return "sending";
  }
  if (sentences.some((sentence) => SENT.test(sentence))) return "sent";
  return all.some((sentence) => PROMISE.test(sentence)) ? "promised" : null;
}
