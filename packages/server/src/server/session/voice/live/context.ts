import type { AgentTimelineItem } from "../../../agent/agent-sdk-types.js";
import type { AgentTimelineFetchOptions } from "../../../agent/agent-timeline-store-types.js";
import { curateProjectedActivityEntries } from "../../../agent/activity-curator.js";
import {
  getPaseoToolLeafName,
  normalizeToolName,
} from "@getpaseo/protocol/tool-name-normalization";
import { getAgentModeDefinition, splitAgentModeBlock } from "@getpaseo/protocol/agent-modes";
import { pageText } from "./page-text.js";

export const TRANSCRIPT_PAGE_CHARS = 12_000;
export const SYSTEM_TRANSCRIPT_TAIL_CHARS = 14_000;
/** The latest part of a chat the voice model gets when the user switches to its agent. */
export const SWITCH_TRANSCRIPT_CHARS = 6_000;
/** How much of the conversation's beginning the brief carries when its latest part stops short of it. */
export const OPENING_CHARS = 2_000;
/** What read_screen returns: from the top of the user's screen down, about two screens. */
export const SCREEN_CHARS = 6_000;
/** Pages one read_transcript call returns at most. */
export const MAX_PAGES_PER_READ = 3;
/** The newest thoughts share this many characters in full; they show what the agent is doing. */
export const RECENT_THOUGHT_CHARS = 6_000;
/** Each older thought keeps this many characters of its start and end. */
export const OLDER_THOUGHT_CHARS = 500;
/** A shown page keeps this many characters of its text. */
export const PAGE_TEXT_CHARS = 4_000;
/** Rows a read fetches first; the window doubles until the pages it serves are complete. */
const WINDOW_ROWS = 300;
/** Rows read for the opening: far more than OPENING_CHARS needs. */
const OPENING_ROWS = 60;
const OMITTED_MARKER = "[Earlier chat history omitted]";
const OPENING_CUT = " […]";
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

/** A timeline row as the transcript reads it: the item and the last seq that wrote it. */
export interface TranscriptRow {
  item: AgentTimelineItem;
  seq: number;
}

export interface TimelineReader {
  fetchTimeline(
    agentId: string,
    options?: AgentTimelineFetchOptions,
  ): Promise<{ rows: ReadonlyArray<TranscriptRow>; hasOlder: boolean; hasNewer: boolean }>;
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

/** Where page 0 is: "latest" pages back from now, "start" pages forward from the beginning. */
export type TranscriptFrom = "latest" | "start";

/** What the user has on screen in the agent's chat, as the app reports it. */
export interface ScreenView {
  /** Seq of the row at the top of the chat viewport; null when it is not known. */
  seq: number | null;
  /** The chat shows its latest messages. */
  atLatest: boolean;
}

/** One block of transcript lines and the seq of the row it came from. */
interface Entry {
  text: string;
  seq: number;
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
 * A user message as the chat shows it. The daemon prepends an approach's instructions to the
 * user's next message as a `<paseo-mode>` block; the chat shows only an "Approach" chip for it,
 * so the voice model gets the label instead of instructions the user never sees.
 */
function asShownInChat(item: AgentTimelineItem): AgentTimelineItem {
  if (item.type !== "user_message") return item;
  const { modeId, body } = splitAgentModeBlock(item.text);
  if (body === item.text) return item;
  const label = getAgentModeDefinition(modeId)?.label;
  return { ...item, text: label ? `(Approach: ${label}) ${body}` : body };
}

/**
 * The transcript lines of these rows. The curator labels voice rows ([User, by voice], [Voice
 * assistant]) apart from the agent's, and the agent's thoughts as [Thought]; a shown page replaces
 * its tool call line.
 */
async function curateRows(
  rows: ReadonlyArray<TranscriptRow>,
  pages: PageReader | null,
): Promise<Entry[]> {
  const items = rows.map((row) => row.item);
  const shownPages = await describeShownPages(items, pages);
  const curated = shortenOlderThoughts(items.map(asShownInChat));
  const entries: Entry[] = [];
  for (let index = 0; index < rows.length; index++) {
    const seq = rows[index]!.seq;
    const page = shownPages.get(items[index]!);
    if (page !== undefined) {
      entries.push({ text: page, seq });
      continue;
    }
    for (const entry of curateProjectedActivityEntries([curated[index]!], CURATOR_OPTIONS)) {
      entries.push({ text: entry.text, seq });
    }
  }
  return entries;
}

/**
 * Splits entries into pages of at most `budget` characters, oldest first inside a page. From
 * "latest", page 0 holds the newest entries; from "start", the oldest.
 */
function paginate(entries: readonly Entry[], budget: number, from: TranscriptFrom): Entry[][] {
  const pages: Entry[][] = [];
  let current: Entry[] = [];
  let size = 0;
  for (let step = 0; step < entries.length; step++) {
    const source = entries[from === "latest" ? entries.length - 1 - step : step]!;
    const text = clipText(source.text, budget, "\n[Message truncated]\n");
    const entry = text === source.text ? source : { text, seq: source.seq };
    const cost = text.length + 1;
    if (current.length > 0 && size + cost > budget) {
      pages.push(current);
      current = [];
      size = 0;
    }
    current.push(entry);
    size += cost;
  }
  if (current.length > 0) pages.push(current);
  return from === "latest" ? pages.map((page) => page.toReversed()) : pages;
}

/** The page holding the row at `seq`: the first, counting from the latest, that reaches back to it. */
function pageAt(pages: readonly Entry[][], seq: number): number | null {
  for (let index = 0; index < pages.length; index++) {
    if (pages[index]![0]!.seq <= seq) return index;
  }
  return null;
}

function linesOf(entries: readonly Entry[]): string {
  return entries.map((entry) => entry.text).join("\n");
}

/**
 * Reads pages through a window of rows that doubles until the pages asked for are complete: the
 * page at a window's far edge may continue into rows the window did not reach. `throughPage` is
 * the furthest page needed; `throughSeq`, a row the pages must reach back to.
 */
async function readWindow(
  reader: TimelineReader,
  shownPages: PageReader | null,
  agentId: string,
  input: { from: TranscriptFrom; budget: number; throughPage: number; throughSeq?: number },
): Promise<{ pages: Entry[][]; cut: boolean }> {
  let rowCount = -1;
  for (let limit = WINDOW_ROWS * (input.throughPage + 2); ; limit *= 2) {
    const window =
      input.from === "latest"
        ? await reader.fetchTimeline(agentId, { direction: "tail", limit, wholeTurns: true })
        : await reader.fetchTimeline(agentId, { direction: "after", limit });
    // The window stops short of the conversation's far end in the reading direction.
    const cut = input.from === "latest" ? window.hasOlder : window.hasNewer;
    const pages = paginate(await curateRows(window.rows, shownPages), input.budget, input.from);
    const grew = window.rows.length > rowCount;
    rowCount = window.rows.length;
    let needed = input.throughPage;
    if (input.throughSeq !== undefined) {
      needed = Math.max(needed, pageAt(pages, input.throughSeq) ?? pages.length);
    }
    if (cut && grew && needed >= pages.length - 1) continue;
    return { pages, cut };
  }
}

export interface TranscriptRead {
  from: TranscriptFrom;
  /** The pages returned, in the numbering of `from`. */
  pages: number[];
  /** The pages' text in time order; with several pages, each starts with a [Page n] line. */
  transcript: string;
  /** A page after the furthest one asked for exists. */
  hasMore: boolean;
}

function askedPages(pages: readonly number[]): number[] {
  const valid = pages.filter((page) => Number.isInteger(page) && page >= 0);
  const asked = [...new Set(valid)].sort((a, b) => a - b).slice(0, MAX_PAGES_PER_READ);
  return asked.length > 0 ? asked : [0];
}

/** Up to MAX_PAGES_PER_READ pages of the transcript, counted from the latest or from the start. */
export async function readTranscript(
  reader: TimelineReader,
  shownPages: PageReader | null,
  agentId: string,
  request: { from: TranscriptFrom; pages: readonly number[] },
): Promise<TranscriptRead> {
  const asked = askedPages(request.pages);
  const furthest = asked.at(-1)!;
  const read = await readWindow(reader, shownPages, agentId, {
    from: request.from,
    budget: TRANSCRIPT_PAGE_CHARS,
    throughPage: furthest,
  });
  const found = asked.filter((page) => read.pages[page] !== undefined);
  // From "latest" a higher page is older, so time order runs from the highest.
  const ordered = request.from === "latest" ? found.toReversed() : found;
  const transcript =
    ordered.length === 1
      ? linesOf(read.pages[ordered[0]!]!)
      : ordered.map((page) => `[Page ${page}]\n${linesOf(read.pages[page]!)}`).join("\n\n");
  return {
    from: request.from,
    pages: found,
    transcript,
    hasMore: read.pages[furthest] !== undefined && (furthest + 1 < read.pages.length || read.cut),
  };
}

export interface ScreenRead {
  /** The chat shows its latest messages. */
  atLatest: boolean;
  /** The pages, counted from the latest, that hold what is on screen. */
  pages: number[];
  /** From the top of the screen down, SCREEN_CHARS at most. */
  transcript: string;
}

/** What the user has on screen in the agent's chat; the latest part when the view is not known. */
export async function readScreen(
  reader: TimelineReader,
  shownPages: PageReader | null,
  agentId: string,
  view: ScreenView | null,
): Promise<ScreenRead> {
  const seq = view && !view.atLatest ? view.seq : null;
  const read = await readWindow(reader, shownPages, agentId, {
    from: "latest",
    budget: TRANSCRIPT_PAGE_CHARS,
    throughPage: 0,
    ...(seq === null ? {} : { throughSeq: seq }),
  });
  if (seq !== null) {
    const top = pageAt(read.pages, seq) ?? read.pages.length - 1;
    const shown: Entry[] = [];
    const pages: number[] = [];
    let size = 0;
    // From the top of the screen down: the rest of its page, then newer pages.
    for (let page = top; page >= 0 && size < SCREEN_CHARS; page--) {
      for (const entry of read.pages[page]!) {
        if (page === top && entry.seq < seq) continue;
        if (shown.length > 0 && size + entry.text.length + 1 > SCREEN_CHARS) {
          size = SCREEN_CHARS;
          break;
        }
        if (pages.at(-1) !== page) pages.push(page);
        shown.push(entry);
        size += entry.text.length + 1;
      }
    }
    if (shown.length > 0) return { atLatest: false, pages, transcript: linesOf(shown) };
  }
  // At the latest, or a position no longer in the chat: the screen shows the end of page 0.
  const latest = read.pages[0] ?? [];
  const shown: Entry[] = [];
  let size = 0;
  for (let index = latest.length - 1; index >= 0; index--) {
    const entry = latest[index]!;
    if (shown.length > 0 && size + entry.text.length + 1 > SCREEN_CHARS) break;
    shown.push(entry);
    size += entry.text.length + 1;
  }
  return {
    atLatest: true,
    pages: latest.length > 0 ? [0] : [],
    transcript: linesOf(shown.toReversed()),
  };
}

export interface SystemTranscript {
  /** How the conversation began; null when the latest part already reaches back to it. */
  opening: string | null;
  latest: string;
}

/** The first OPENING_CHARS of the conversation: whole entries, then the start of the next. */
function openingOf(entries: readonly Entry[]): string | null {
  let text = "";
  for (const entry of entries) {
    const joined = text ? `${text}\n${entry.text}` : entry.text;
    if (joined.length <= OPENING_CHARS) {
      text = joined;
      continue;
    }
    const room = OPENING_CHARS - text.length - (text ? 1 : 0) - OPENING_CUT.length;
    if (room > 0) text = `${text ? `${text}\n` : ""}${entry.text.slice(0, room)}${OPENING_CUT}`;
    break;
  }
  return text || null;
}

/** The latest part of the chat, and its beginning when the latest part stops short of it. */
export async function readSystemTranscript(
  reader: TimelineReader,
  shownPages: PageReader | null,
  agentId: string,
  budget: number = SYSTEM_TRANSCRIPT_TAIL_CHARS,
): Promise<SystemTranscript> {
  const read = await readWindow(reader, shownPages, agentId, {
    from: "latest",
    budget,
    throughPage: 0,
  });
  const newest = read.pages[0];
  if (!newest) return { opening: null, latest: "(The conversation has no messages yet.)" };
  if (read.pages.length === 1 && !read.cut) return { opening: null, latest: linesOf(newest) };
  const head = await reader.fetchTimeline(agentId, { direction: "after", limit: OPENING_ROWS });
  return {
    opening: openingOf(await curateRows(head.rows, shownPages)),
    latest: `${OMITTED_MARKER}\n${linesOf(newest)}`,
  };
}

const VOICE_RULES = `You are the voice of Paseo, talking out loud with the user about one of their coding agents.
Speak in short, natural sentences, the way a person talks. Never read out markdown, bullet lists, code, URLs or file paths; describe them in words instead.
Ground every answer in the transcript. Never invent what the agent did or found. If you are not sure, say so.
In the transcript, [Thought] lines are the agent's own thinking while it worked: use them to tell what it is doing or planning, and call it the agent's thinking, not a result. [Page shown] is a page the agent showed in the chat, given as its text: describe what it says in words.
The agent may still be working, and the transcript below only shows the conversation as it was when this voice session started. Whenever the user asks what the agent is doing, did, decided, changed or found, call read_transcript first. Its page 0 always has the latest, including the agent's turn in progress; pages 1, 2 and so on go back in time, and you can ask for up to three pages at once. With from "start", page 0 is how the conversation began and the pages go forward.
The user sees the agent's chat on screen and can scroll back through it. When they refer to what they are looking at (this, here, that message, above, on my screen) or say something you cannot place, call read_screen first: it returns what is on their screen and the page numbers that hold it. Every read_transcript result also says which pages are on their screen.
Call ask_agent when the user asks you to think deeply, think harder, ask the bigger, real or main model, or ask the agent, or when the answer needs the agent's own tools (reading code or files, running commands, git, tests) or real reasoning you cannot do from the transcript.
Call tell_agent when the user wants the agent told something now: feedback, a decision, an answer to the agent's question, or an instruction ("tell the agent", "let it know", "pass this on"). Keep the user's own words as far as you can.
Call these right away instead of promising to. Each call reaches the agent at once, even while it is working, and its result says whether it was delivered or queued: tell the user exactly that, and never say something was sent unless a call said so. Keep talking with the user while the agent works.
A message starting with [Agent reply] is the agent's reply to what you sent: give a short spoken summary that leads with the answer, then offer details. A message starting with [Agent needs approval] means the agent is waiting for the user to approve something in Paseo: tell the user. A message starting with [Switched agent] means the user moved to another agent: from then on your tools work on that agent.
This conversation is saved into the agent's chat, so the agent sees all of it on its next turn.`;

// Relay mode is silent: nothing the model says is played. Its one reply ends its turn, which is
// when Paseo sends the user's words on, so keep that reply as short as a reply can be.
const RELAY_RULES = `You are Paseo's voice relay between the user and one of their coding agents. You never answer, explain or add anything yourself, and you never ask the user questions.
Paseo sends everything the user says to the agent, word for word. After the user speaks, say only: "Sent."`;

function headerLines(header: AgentHeaderInfo): string {
  return [
    `Agent: ${header.title?.trim() || "(untitled)"}`,
    `Provider: ${header.provider}${header.model ? ` / ${header.model}` : ""}`,
    `Directory: ${header.cwd}`,
    `Status: ${header.status}`,
  ].join("\n");
}

function transcriptBlock(transcript: SystemTranscript, label: string): string {
  const opening = transcript.opening
    ? `How this conversation began:\n${transcript.opening}\n\n`
    : "";
  return `${opening}${label}:\n${transcript.latest}`;
}

export function buildSystemInstruction(input: {
  header: AgentHeaderInfo;
  transcript: SystemTranscript;
}): string {
  return `${VOICE_RULES}\n\n${headerLines(input.header)}\n\n${transcriptBlock(input.transcript, "Transcript, latest part, as of the start of this voice session")}`;
}

/** What the voice model is told when the user moves the conversation to another agent. */
export function buildSwitchNote(input: {
  header: AgentHeaderInfo;
  transcript: SystemTranscript;
}): string {
  return `[Switched agent] The user switched to another agent. From now on read_transcript, read_screen, ask_agent and tell_agent work on this agent, and the transcript in your instructions belongs to the previous one.\n\n${headerLines(input.header)}\n\n${transcriptBlock(input.transcript, "Transcript, latest part")}\n\nSay one short sentence naming the agent you are now on.`;
}

/** Relay mode never answers from the transcript, so it gets none: only who it relays to. */
export function buildRelayInstruction(input: { header: AgentHeaderInfo }): string {
  return `${RELAY_RULES}\n\n${headerLines(input.header)}`;
}
