/**
 * Gemini now and then writes its plan for a tool call into the transcript of what it says:
 * "* **Action:** Delegate directly to the agent. * **Tool:** `send_task`." Nobody speaks markup or
 * the name of a tool, so a turn with either is no speech.
 */
const PLANNING =
  /^\s*(?:[*#]|-\s)|\n\s*[*-]\s|\*\*|\b(?:send_task|read_transcript|read_screen|search_conversations|switch_agent|switch_back|select_tab|end_call)\b/;

/** `text` is what the voice said so far in its turn. */
export function isPlanning(text: string): boolean {
  return PLANNING.test(text);
}
