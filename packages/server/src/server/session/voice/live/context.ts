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
Ground every answer in the transcript below. Never invent what the agent did or found. If you are not sure, say so.
The transcript below is only the most recent part of the conversation. Call read_transcript when you need older parts (page 1, 2, and so on) or anything newer than what you see.
Call ask_agent when the user asks you to think deeply, think harder, ask the bigger, real or main model, or ask the agent, or when the answer needs the agent's own tools (reading code or files, running commands, git, tests) or real reasoning you cannot do from the transcript. Say in a few words that you are asking the agent, and keep talking with the user if they want to. Do not ask the same question again while an answer is pending.
When the agent's reply arrives, give a short spoken summary that leads with the answer, then offer details.
This conversation is saved into the agent's chat, so the agent sees it on its next turn.`;

export function buildSystemInstruction(input: {
  header: AgentHeaderInfo;
  transcriptTail: string;
}): string {
  const { header } = input;
  const lines = [
    `Agent: ${header.title?.trim() || "(untitled)"}`,
    `Provider: ${header.provider}${header.model ? ` / ${header.model}` : ""}`,
    `Directory: ${header.cwd}`,
    `Status: ${header.status}`,
  ];
  return `${VOICE_RULES}\n\n${lines.join("\n")}\n\nTranscript (most recent part):\n${input.transcriptTail}`;
}
