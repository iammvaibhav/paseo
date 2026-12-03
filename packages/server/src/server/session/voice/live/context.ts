import type { AgentTimelineItem } from "../../../agent/agent-sdk-types.js";
import type { AgentTimelineFetchOptions } from "../../../agent/agent-timeline-store-types.js";
import { curateProjectedActivityEntries } from "../../../agent/activity-curator.js";

export const TRANSCRIPT_PAGE_CHARS = 12_000;
export const SYSTEM_TRANSCRIPT_TAIL_CHARS = 14_000;
const MAX_FETCH_ROWS = 3_000;
const ROWS_PER_PAGE_ESTIMATE = 300;
const OMITTED_MARKER = "[Earlier chat history omitted]";
const CURATED_KINDS: readonly AgentTimelineItem["type"][] = [
  "user_message",
  "assistant_message",
  "tool_call",
];

export interface TimelineReader {
  fetchTimeline(
    agentId: string,
    options?: AgentTimelineFetchOptions,
  ): Promise<{ rows: ReadonlyArray<{ item: AgentTimelineItem }>; hasOlder: boolean }>;
}

export interface AgentHeaderInfo {
  title: string | null;
  provider: string;
  model: string | null;
  cwd: string;
  status: "idle" | "running" | "needs permission";
}

/** The curator labels voice rows ([User, by voice], [Voice assistant]) apart from the agent's. */
export function curateEntries(items: readonly AgentTimelineItem[]): string[] {
  return curateProjectedActivityEntries(items, {
    maxItems: 0,
    labelAssistantMessages: true,
    includeKinds: CURATED_KINDS,
    includeExternalToolInput: false,
  }).map((entry) => entry.text);
}

function clipEntry(text: string, budget: number): string {
  if (text.length <= budget) return text;
  const marker = "\n[Message truncated]\n";
  const available = Math.max(0, budget - marker.length);
  const head = Math.ceil(available / 2);
  return text.slice(0, head) + marker + text.slice(text.length - (available - head));
}

/** Newest-first pages, each at most `budget` characters, entries oldest-first inside a page. */
export function paginateEntries(entries: readonly string[], budget: number): string[][] {
  const pages: string[][] = [];
  let current: string[] = [];
  let size = 0;
  for (let index = entries.length - 1; index >= 0; index--) {
    const entry = clipEntry(entries[index]!, budget);
    const cost = entry.length + 1;
    if (current.length > 0 && size + cost > budget) {
      pages.push(current.toReversed());
      current = [];
      size = 0;
    }
    current.push(entry);
    size += cost;
  }
  if (current.length > 0) pages.push(current.toReversed());
  return pages;
}

export interface TranscriptPage {
  page: number;
  hasOlder: boolean;
  transcript: string;
}

export async function readTranscriptPage(
  reader: TimelineReader,
  agentId: string,
  page: number,
): Promise<TranscriptPage> {
  const limit = Math.min(MAX_FETCH_ROWS, ROWS_PER_PAGE_ESTIMATE * (page + 2));
  const tail = await reader.fetchTimeline(agentId, {
    direction: "tail",
    limit,
    wholeTurns: true,
  });
  const pages = paginateEntries(
    curateEntries(tail.rows.map((row) => row.item)),
    TRANSCRIPT_PAGE_CHARS,
  );
  const selected = pages[page];
  // The last fetched page may continue into rows the window did not reach.
  const hasOlder = page + 1 < pages.length || tail.hasOlder;
  return {
    page,
    hasOlder: selected ? hasOlder : false,
    transcript: selected ? selected.join("\n") : "",
  };
}

export async function readSystemTranscriptTail(
  reader: TimelineReader,
  agentId: string,
): Promise<string> {
  const tail = await reader.fetchTimeline(agentId, {
    direction: "tail",
    limit: ROWS_PER_PAGE_ESTIMATE,
    wholeTurns: true,
  });
  const pages = paginateEntries(
    curateEntries(tail.rows.map((row) => row.item)),
    SYSTEM_TRANSCRIPT_TAIL_CHARS,
  );
  const newest = pages[0];
  if (!newest) return "(The conversation has no messages yet.)";
  const omitted = pages.length > 1 || tail.hasOlder;
  return `${omitted ? `${OMITTED_MARKER}\n` : ""}${newest.join("\n")}`;
}

const VOICE_RULES = `You are the voice of Paseo, talking out loud with the user about one of their coding agents.
Speak in short, natural sentences, the way a person talks. Never read out markdown, bullet lists, code, URLs or file paths; describe them in words instead.
Ground every answer in the transcript. Never invent what the agent did or found. If you are not sure, say so.
The agent may still be working, and the transcript below only shows the conversation as it was when this voice session started. Whenever the user asks what the agent is doing, did, decided, changed or found, call read_transcript first: page 0 always has the latest, including the agent's turn in progress. Pages 1, 2 and so on are older.
Call ask_agent when the user asks you to think deeply, think harder, ask the bigger, real or main model, or ask the agent, or when the answer needs the agent's own tools (reading code or files, running commands, git, tests) or real reasoning you cannot do from the transcript.
Call tell_agent when the user wants the agent told something now: feedback, a decision, an answer to the agent's question, or an instruction ("tell the agent", "let it know", "pass this on"). Keep the user's own words as far as you can.
Call these right away instead of promising to. Each call reaches the agent at once, even while it is working, and its result says whether it was delivered or queued: tell the user exactly that, and never say something was sent unless a call said so. Keep talking with the user while the agent works.
A message starting with [Agent reply] is the agent's reply to what you sent: give a short spoken summary that leads with the answer, then offer details. A message starting with [Agent needs approval] means the agent is waiting for the user to approve something in Paseo: tell the user.
This conversation is saved into the agent's chat, so the agent sees all of it on its next turn.`;

const RELAY_RULES = `You are Paseo's voice relay between the user and one of their coding agents. You never answer, explain or add anything yourself, and you never ask the user questions.
Paseo sends everything the user says to the agent, word for word, as soon as they finish speaking. After the user speaks, say only: "Sent."
A message starting with [Agent reply] is the agent's reply: summarize it for the user in a few short spoken sentences, leading with the answer. Never read out markdown, code, URLs or file paths; describe them in words.
A message starting with [Agent needs approval] means the agent is waiting for the user to approve something in Paseo: tell the user in one short sentence.`;

function headerLines(header: AgentHeaderInfo): string {
  return [
    `Agent: ${header.title?.trim() || "(untitled)"}`,
    `Provider: ${header.provider}${header.model ? ` / ${header.model}` : ""}`,
    `Directory: ${header.cwd}`,
    `Status: ${header.status}`,
  ].join("\n");
}

export function buildSystemInstruction(input: {
  header: AgentHeaderInfo;
  transcriptTail: string;
}): string {
  return `${VOICE_RULES}\n\n${headerLines(input.header)}\n\nTranscript (as of the start of this voice session):\n${input.transcriptTail}`;
}

/** Relay mode never answers from the transcript, so it gets none: only who it relays to. */
export function buildRelayInstruction(input: { header: AgentHeaderInfo }): string {
  return `${RELAY_RULES}\n\n${headerLines(input.header)}`;
}
