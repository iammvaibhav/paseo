/**
 * Said that the agent was asked or told, or is being. Models say this without calling send_task,
 * most of all late in a call, whatever the instructions say; the session checks it against what
 * was really sent.
 */
const SENDING =
  /^(asking|sending|passing|forwarding|telling|letting|checking (on|with|into))\b|\bI('m| am) (sending|passing|asking|forwarding|checking (on|with|into)|telling|letting|looking into)\b|\bI('ll| will) (let|tell|ask|pass|send|forward|check (on|with|into)|relay|have)\b|\bI('ll| will) make sure (that )?\S+( \S+)? (knows?|gets?|has|have)\b|\blet me (ask|check with|tell|send)\b/i;
const SENT =
  /\bI(('ve| have)( just| already)?( (sent|told|asked|passed|forwarded|relayed|notified|let))|( just)? (sent|told|asked|passed|forwarded|relayed|let))\b/i;
/** An offer, not a claim: "just tell me and I will send it". */
const OFFER = /\b(if|whenever|when|once|just (say|tell|ask|let)|let me know|anything)\b/i;
/** "I'll let you know": about the user, not the agent. */
const TO_USER = /\b(let|tell|ask|telling|letting|asking) you\b/i;

export type SendClaim = "sending" | "sent";

/** What the voice claims to have done with the user's request, if anything. */
export function sendClaimOf(said: string): SendClaim | null {
  const sentences = said
    .split(/(?<=[.!?…])\s*/)
    .filter((sentence) => !OFFER.test(sentence) && !TO_USER.test(sentence));
  if (sentences.some((sentence) => SENDING.test(sentence))) return "sending";
  return sentences.some((sentence) => SENT.test(sentence)) ? "sent" : null;
}
