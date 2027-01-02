// COMPAT(agentModes): the Approach feature (removed 2026-12-05) prepended a
// `<paseo-mode name="…">…</paseo-mode>` block to user messages. Transcripts and
// stored messages from before the removal still carry it; readers strip it so
// old history shows what the user typed. Remove after 2027-06-05.
const LEGACY_AGENT_MODE_BLOCK_PATTERN =
  /^<paseo-mode name="[a-z-]+">\n[\s\S]*?\n<\/paseo-mode>\n\n?/;

/** The user message without a leading legacy `<paseo-mode>` block. */
export function stripLegacyAgentModeBlock(text: string): string {
  const match = LEGACY_AGENT_MODE_BLOCK_PATTERN.exec(text);
  return match ? text.slice(match[0].length) : text;
}
