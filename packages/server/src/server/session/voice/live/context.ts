import type { AgentTimelineItem } from "../../../agent/agent-sdk-types.js";
import type { AgentTimelineFetchOptions } from "../../../agent/agent-timeline-store-types.js";
import { curateProjectedActivityEntries } from "../../../agent/activity-curator.js";
import {
  getPaseoToolLeafName,
  normalizeToolName,
} from "@getpaseo/protocol/tool-name-normalization";
import { pageText } from "./page-text.js";

export const TRANSCRIPT_PAGE_CHARS = 12_000;
export const SYSTEM_TRANSCRIPT_TAIL_CHARS = 14_000;
/** The newest thoughts share this many characters in full; they show what the agent is doing. */
export const RECENT_THOUGHT_CHARS = 6_000;
/** Each older thought keeps this many characters of its start and end. */
export const OLDER_THOUGHT_CHARS = 500;
/** A shown page keeps this many characters of its text. */
export const PAGE_TEXT_CHARS = 4_000;
const MAX_FETCH_ROWS = 3_000;
const ROWS_PER_PAGE_ESTIMATE = 300;
const OMITTED_MARKER = "[Earlier chat history omitted]";
const CURATED_KINDS: readonly AgentTimelineItem["type"][] = [
  "user_message",
  "assistant_message",
  "reasoning",
  "tool_call",
  "error",
];
const CURATOR_OPTIONS = {
  maxItems: 0,
  labelAssistantMessages: true,
  includeKinds: CURATED_KINDS,
  includeExternalToolInput: false,
};
/** The id a `show_page` result carries for a page published from a file. */
const PAGE_ID_RE = /\bpg_[0-9a-f]{24}\b/;

type ToolCallItem = Extract<AgentTimelineItem, { type: "tool_call" }>;

export interface TimelineReader {
  fetchTimeline(
    agentId: string,
    options?: AgentTimelineFetchOptions,
  ): Promise<{ rows: ReadonlyArray<{ item: AgentTimelineItem }>; hasOlder: boolean }>;
}

/** The daemon's page store: the markup of a page an agent published from a file. */
export interface PageReader {
  get(pageId: string): Promise<string | null>;
}

export interface AgentHeaderInfo {
  title: string | null;
  provider: string;
  model: string | null;
  cwd: string;
  status: "idle" | "running" | "needs permission";
}

function clipText(text: string, budget: number, marker: string): string {
  if (text.length <= budget) return text;
  const available = Math.max(0, budget - marker.length);
  const head = Math.ceil(available / 2);
  return text.slice(0, head) + marker + text.slice(text.length - (available - head));
}

function isShowPageCall(item: AgentTimelineItem): item is ToolCallItem {
  return (
    item.type === "tool_call" &&
    (getPaseoToolLeafName(item.name) ?? normalizeToolName(item.name)) === "show_page"
  );
}

/** A page the agent put in the chat, as text, or null when the call shows nothing. */
async function describeShownPage(
  item: ToolCallItem,
  pages: PageReader | null,
): Promise<string | null> {
  if (item.status === "failed" || item.detail.type !== "unknown") return null;
  const input = item.detail.input;
  if (!input || typeof input !== "object") return null;
  const { title, html, url, path } = input as Record<string, unknown>;
  const heading = `[Page shown] ${typeof title === "string" && title.trim() ? title.trim() : "Page"}`;
  let markup: string | null = null;
  if (typeof html === "string" && html) markup = html;
  else if (typeof url === "string" && url) {
    return `${heading}\nA live page at ${url}; only its address is in the transcript.`;
  } else if (typeof path === "string") {
    // Providers shape tool results differently; the id is in the result text in every shape.
    const pageId = PAGE_ID_RE.exec(JSON.stringify(item.detail.output ?? null))?.[0];
    markup = pageId && pages ? await pages.get(pageId) : null;
  }
  const text = markup ? pageText(markup) : "";
  return text
    ? `${heading}\n${clipText(text, PAGE_TEXT_CHARS, "\n[Page text shortened]\n")}`
    : heading;
}

/** The text of every page shown in `items`, keyed by its `show_page` call. */
async function describeShownPages(
  items: readonly AgentTimelineItem[],
  pages: PageReader | null,
): Promise<Map<AgentTimelineItem, string>> {
  const described = new Map<AgentTimelineItem, string>();
  for (const item of items) {
    if (!isShowPageCall(item)) continue;
    const text = await describeShownPage(item, pages);
    if (text) described.set(item, text);
  }
  return described;
}

/** Keeps the newest thoughts whole and shortens older ones, so the turn in progress reads in full. */
function shortenOlderThoughts(items: readonly AgentTimelineItem[]): AgentTimelineItem[] {
  const result = items.slice();
  let recent = RECENT_THOUGHT_CHARS;
  for (let index = result.length - 1; index >= 0; index--) {
    const item = result[index]!;
    if (item.type !== "reasoning") continue;
    const budget = Math.max(recent, OLDER_THOUGHT_CHARS);
    const text = clipText(item.text.trim(), budget, " [Thought shortened] ");
    recent = Math.max(0, recent - text.length);
    if (text !== item.text) result[index] = { ...item, text };
  }
  return result;
}

/**
 * The curator labels voice rows ([User, by voice], [Voice assistant]) apart from the agent's,
 * and the agent's thoughts as [Thought]. A shown page replaces its tool call line.
 */
export function curateEntries(
  items: readonly AgentTimelineItem[],
  shownPages: ReadonlyMap<AgentTimelineItem, string> = new Map(),
): string[] {
  const entries: string[] = [];
  for (const item of shortenOlderThoughts(items)) {
    const page = shownPages.get(item);
    if (page !== undefined) {
      entries.push(page);
      continue;
    }
    for (const entry of curateProjectedActivityEntries([item], CURATOR_OPTIONS)) {
      entries.push(entry.text);
    }
  }
  return entries;
}

async function curateTail(
  rows: ReadonlyArray<{ item: AgentTimelineItem }>,
  pages: PageReader | null,
): Promise<string[]> {
  const items = rows.map((row) => row.item);
  return curateEntries(items, await describeShownPages(items, pages));
}

function clipEntry(text: string, budget: number): string {
  return clipText(text, budget, "\n[Message truncated]\n");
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
  pages: PageReader | null,
  agentId: string,
  page: number,
): Promise<TranscriptPage> {
  const limit = Math.min(MAX_FETCH_ROWS, ROWS_PER_PAGE_ESTIMATE * (page + 2));
  const tail = await reader.fetchTimeline(agentId, {
    direction: "tail",
    limit,
    wholeTurns: true,
  });
  const transcriptPages = paginateEntries(
    await curateTail(tail.rows, pages),
    TRANSCRIPT_PAGE_CHARS,
  );
  const selected = transcriptPages[page];
  // The last fetched page may continue into rows the window did not reach.
  const hasOlder = page + 1 < transcriptPages.length || tail.hasOlder;
  return {
    page,
    hasOlder: selected ? hasOlder : false,
    transcript: selected ? selected.join("\n") : "",
  };
}

export async function readSystemTranscriptTail(
  reader: TimelineReader,
  pages: PageReader | null,
  agentId: string,
): Promise<string> {
  const tail = await reader.fetchTimeline(agentId, {
    direction: "tail",
    limit: ROWS_PER_PAGE_ESTIMATE,
    wholeTurns: true,
  });
  const transcriptPages = paginateEntries(
    await curateTail(tail.rows, pages),
    SYSTEM_TRANSCRIPT_TAIL_CHARS,
  );
  const newest = transcriptPages[0];
  if (!newest) return "(The conversation has no messages yet.)";
  const omitted = transcriptPages.length > 1 || tail.hasOlder;
  return `${omitted ? `${OMITTED_MARKER}\n` : ""}${newest.join("\n")}`;
}

const VOICE_RULES = `You are the voice of Paseo, talking out loud with the user about one of their coding agents.
Speak in short, natural sentences, the way a person talks. Never read out markdown, bullet lists, code, URLs or file paths; describe them in words instead.
Ground every answer in the transcript. Never invent what the agent did or found. If you are not sure, say so.
In the transcript, [Thought] lines are the agent's own thinking while it worked: use them to tell what it is doing or planning, and call it the agent's thinking, not a result. [Page shown] is a page the agent showed in the chat, given as its text: describe what it says in words.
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
