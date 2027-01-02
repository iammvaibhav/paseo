import type {
  Topic,
  TopicAgent,
  TopicProposal,
  TopicSource,
  TopicState,
  TopicVersion,
} from "./types";

export type OpenState = Exclude<TopicState, "settled">;
export type OutcomeKind = Topic["outcomes"][number]["kind"];

export const OPEN_STATES: readonly OpenState[] = ["needs_you", "discussing", "working", "waiting"];

export const STATE_LABELS: Record<TopicState, string> = {
  needs_you: "Needs you",
  discussing: "Discussing",
  working: "Working",
  waiting: "Waiting",
  settled: "Settled",
};

export const OUTCOME_LABELS: Record<OutcomeKind, string> = {
  decided: "Decided",
  done: "Done",
  dropped: "Dropped",
};

// ---- Dates: topics read in one time zone on every device, so a day in the log is the same day
// everywhere. India has no daylight saving, so its days are plain arithmetic.

const TIME_ZONE = "Asia/Kolkata";
const ZONE_OFFSET_MS = 5.5 * 3_600_000;
const DAY_MS = 86_400_000;

const format = (options: Intl.DateTimeFormatOptions) =>
  new Intl.DateTimeFormat("en-GB", { timeZone: TIME_ZONE, ...options });
const shortDate = format({ day: "numeric", month: "short" });
const shortDateWithYear = format({ day: "numeric", month: "short", year: "numeric" });
const longDate = format({ day: "numeric", month: "long" });
const longDateWithYear = format({ day: "numeric", month: "long", year: "numeric" });
const yearOnly = format({ year: "numeric" });
const clock = format({ hour: "numeric", minute: "2-digit", hour12: true });

function parseTime(at: string): number | null {
  const time = Date.parse(at);
  return Number.isNaN(time) ? null : time;
}

/** Days since the epoch, as a calendar in `TIME_ZONE` counts them. */
export function dayNumber(time: number): number {
  return Math.floor((time + ZONE_OFFSET_MS) / DAY_MS);
}

function relativeDay(day: number, today: number): string | null {
  if (day === today) return "Today";
  if (day === today - 1) return "Yesterday";
  if (day === today + 1) return "Tomorrow";
  return null;
}

function isThisYear(time: number, today: number): boolean {
  return yearOnly.format(time) === yearOnly.format(today * DAY_MS);
}

/** "Today", "22 Dec", "22 Dec 2025". */
export function dayLabel(at: string, today: number): string {
  const time = parseTime(at);
  if (time === null) return "";
  const relative = relativeDay(dayNumber(time), today);
  if (relative) return relative;
  return (isThisYear(time, today) ? shortDate : shortDateWithYear).format(time);
}

/** "2:18 pm". */
export function timeLabel(at: string): string {
  const time = parseTime(at);
  return time === null ? "" : clock.format(time);
}

/** "Today, 2:18 pm". */
export function momentLabel(at: string, today: number): string {
  return parseTime(at) === null ? "" : `${dayLabel(at, today)}, ${timeLabel(at)}`;
}

function dayHeading(time: number, today: number): string {
  const date = (isThisYear(time, today) ? longDate : longDateWithYear).format(time);
  const relative = relativeDay(dayNumber(time), today);
  return relative ? `${relative} · ${date}` : date;
}

/** A topic's own date, or when it last changed. */
export function topicDate(topic: Topic, today: number): string {
  return dayLabel(topic.date ?? topic.updatedAt, today);
}

/** What ends a row: a high priority, and the date when the topic has one of its own. */
export function rowDate(topic: Topic, today: number): string {
  if (topic.priority !== "high") return topicDate(topic, today);
  return topic.date ? `High · ${dayLabel(topic.date, today)}` : "High";
}

// ---- People and places

function isSameAgent(
  a: Pick<TopicAgent, "serverId" | "agentId">,
  b: Pick<TopicAgent, "serverId" | "agentId">,
): boolean {
  return a.agentId === b.agentId && a.serverId === b.serverId;
}

/** Everyone on the topic once, its owner first. */
export function participants(topic: Topic): TopicAgent[] {
  const people = [topic.owner];
  for (const agent of [topic.proposal?.asker, topic.assignee, ...topic.agents]) {
    if (agent && !people.some((known) => isSameAgent(known, agent))) people.push(agent);
  }
  return people;
}

/** Who hears a reply: the same order the host uses to send it. */
export function replyRecipient(topic: Topic): TopicAgent {
  return topic.proposal?.asker ?? topic.assignee ?? topic.owner;
}

export function agentLabel(agent: TopicAgent): string {
  return `${agent.name} · ${agent.host}`;
}

/** "Wren · prod · Paseo", with "+2" when others take part. */
export function peopleLine(topic: Topic): string {
  const others = participants(topic).length - 1;
  const owner = `${agentLabel(topic.owner)} · ${topic.owner.project}`;
  return others > 0 ? `${owner} · +${others}` : owner;
}

export function sourceLabel(topic: Topic, source: TopicSource): string {
  const agent = participants(topic).find((person) => isSameAgent(person, source));
  return agent ? agentLabel(agent) : "Conversation";
}

export function sourceKey(source: TopicSource): string {
  return [source.serverId, source.agentId, source.threadId, source.commentId, source.itemId]
    .filter(Boolean)
    .join(":");
}

/** Each linked message once: topics that were merged can both have linked the same one. */
export function linkedDiscussions(topic: Topic): TopicSource[] {
  return [...new Map(topic.sources.map((source) => [sourceKey(source), source])).values()];
}

/** People on the topic that none of its linked discussions names. */
export function unlinkedPeople(topic: Topic): TopicAgent[] {
  return participants(topic).filter(
    (person) => !topic.sources.some((source) => isSameAgent(source, person)),
  );
}

// ---- Finding

/** By id, or by the id of a topic that was merged into it. */
export function findTopic(topics: readonly Topic[], id: string | null | undefined): Topic | null {
  if (!id) return null;
  return (
    topics.find((topic) => topic.id === id) ??
    topics.find((topic) => topic.aliases.includes(id)) ??
    null
  );
}

export interface TopicFilters {
  project: string | null;
  host: string | null;
  outcome: OutcomeKind | null;
}

export const NO_FILTERS: TopicFilters = { project: null, host: null, outcome: null };

// Topics are replaced, never edited, so what one contains is worked out once.
const searchTexts = new WeakMap<Topic, string>();

function searchText(topic: Topic): string {
  const known = searchTexts.get(topic);
  if (known !== undefined) return known;
  const text = [
    topic.title,
    topic.line,
    topic.proposal?.question,
    ...topic.facts,
    ...(topic.mergedFacts ?? []),
    ...topic.outcomes.map((outcome) => `${outcome.kind} ${outcome.line}`),
    ...participants(topic).map((agent) => `${agent.name} ${agent.host} ${agent.project}`),
  ]
    .filter(Boolean)
    .join("\n")
    .toLowerCase();
  searchTexts.set(topic, text);
  return text;
}

/** Every word of the query, in any order, and a participant in the chosen project and host. */
export function filterTopics(
  topics: readonly Topic[],
  query: string,
  { project, host }: TopicFilters,
): readonly Topic[] {
  const words = query.toLowerCase().split(/\s+/).filter(Boolean);
  if (words.length === 0 && !project && !host) return topics;
  return topics.filter((topic) => {
    if (project || host) {
      const matches = participants(topic).some(
        (agent) => (!project || agent.project === project) && (!host || agent.host === host),
      );
      if (!matches) return false;
    }
    return words.every((word) => searchText(topic).includes(word));
  });
}

export function filterChoices(topics: readonly Topic[]): { projects: string[]; hosts: string[] } {
  const projects = new Set<string>();
  const hosts = new Set<string>();
  for (const topic of topics) {
    for (const agent of participants(topic)) {
      projects.add(agent.project);
      hosts.add(agent.host);
    }
  }
  const sorted = (names: Set<string>) => [...names].sort((a, b) => a.localeCompare(b));
  return { projects: sorted(projects), hosts: sorted(hosts) };
}

// ---- Order

const PRIORITY_ORDER: Record<Topic["priority"], number> = { high: 0, normal: 1, low: 2 };

function dueTime(topic: Topic): number {
  return (topic.date && parseTime(topic.date)) || Number.MAX_SAFE_INTEGER;
}

/** Priority, then the earliest date, then the topic that has waited longest. */
export function compareByPriority(a: Topic, b: Topic): number {
  return (
    PRIORITY_ORDER[a.priority] - PRIORITY_ORDER[b.priority] ||
    dueTime(a) - dueTime(b) ||
    a.createdAt.localeCompare(b.createdAt) ||
    a.id.localeCompare(b.id)
  );
}

/**
 * One group in the order it is shown. Topics the user placed keep that order; a newer one without a
 * place goes before the first placed topic it outranks, so an urgent ask is never left at the end.
 */
export function orderGroup(topics: readonly Topic[], state: TopicState): Topic[] {
  const group = topics.filter((topic) => topic.state === state);
  const placed = group
    .filter((topic) => topic.rank !== null)
    .sort((a, b) => (a.rank ?? 0) - (b.rank ?? 0) || compareByPriority(a, b));
  const waiting = group.filter((topic) => topic.rank === null).sort(compareByPriority);
  const ordered: Topic[] = [];
  let next = 0;
  for (const topic of placed) {
    while (next < waiting.length && compareByPriority(waiting[next], topic) < 0) {
      ordered.push(waiting[next]);
      next += 1;
    }
    ordered.push(topic);
  }
  return [...ordered, ...waiting.slice(next)];
}

export function isSortedByPriority(group: readonly Topic[]): boolean {
  return group.every(
    (topic, index) => index === 0 || compareByPriority(group[index - 1], topic) < 0,
  );
}

export function toVersion({ id, revision }: Topic): TopicVersion {
  return { id, revision };
}

/** The topic's whole group with it one place up or down, or null at the end of the group. */
export function movedGroup(
  topics: readonly Topic[],
  topic: Topic,
  step: -1 | 1,
): TopicVersion[] | null {
  if (topic.state === "settled") return null;
  const group = orderGroup(topics, topic.state);
  const from = group.findIndex((candidate) => candidate.id === topic.id);
  const to = from + step;
  if (from < 0 || to < 0 || to >= group.length) return null;
  const order = group.map(toVersion);
  [order[from], order[to]] = [order[to], order[from]];
  return order;
}

/** The topics this one can become part of. The host refuses to join two open decisions. */
export function mergeTargets(topics: readonly Topic[], from: Topic): Topic[] {
  return topics
    .filter(
      (topic) =>
        topic.id !== from.id && topic.state !== "settled" && !(from.proposal && topic.proposal),
    )
    .sort(
      (a, b) =>
        Number(b.owner.project === from.owner.project) -
          Number(a.owner.project === from.owner.project) || a.title.localeCompare(b.title),
    );
}

// ---- The log

export interface LogEntry {
  key: string;
  topic: Topic;
  kind: OutcomeKind;
  line: string;
  at: string;
  time: number;
  /** The topic was opened again after this, and is not settled now. */
  reopened: boolean;
}

/** Every outcome of every topic, newest first. One topic can hold several, across its rounds. */
export function outcomeLog(topics: readonly Topic[], kind: OutcomeKind | null): LogEntry[] {
  const entries: LogEntry[] = [];
  for (const topic of topics) {
    topic.outcomes.forEach((outcome, index) => {
      if (kind && outcome.kind !== kind) return;
      entries.push({
        key: `${topic.id}:${index}`,
        topic,
        kind: outcome.kind,
        line: outcome.line,
        at: outcome.at,
        time: parseTime(outcome.at) ?? 0,
        reopened: topic.state !== "settled" && index === topic.outcomes.length - 1,
      });
    });
  }
  return entries.sort((a, b) => b.time - a.time);
}

export type LogItem =
  | { type: "day"; key: string; label: string }
  | { type: "entry"; key: string; entry: LogEntry };

export function groupLogByDay(entries: readonly LogEntry[], today: number): LogItem[] {
  const items: LogItem[] = [];
  let currentDay: number | null = null;
  for (const entry of entries) {
    const day = dayNumber(entry.time);
    if (day !== currentDay) {
      items.push({ type: "day", key: `day:${day}`, label: dayHeading(entry.time, today) });
      currentDay = day;
    }
    items.push({ type: "entry", key: entry.key, entry });
  }
  return items;
}

const RECENT_COUNT = 3;

export interface RecentlySettled {
  title: string;
  topics: Topic[];
}

/** What settled today, or the last few decisions when nothing is open. */
export function recentlySettled(
  topics: readonly Topic[],
  today: number,
  hasOpen: boolean,
): RecentlySettled {
  const settled = topics
    .filter((topic) => topic.state === "settled")
    .map((topic) => ({ topic, time: parseTime(topic.outcomes.at(-1)?.at ?? topic.updatedAt) ?? 0 }))
    .sort((a, b) => b.time - a.time);
  const fromToday = settled.filter(({ time }) => dayNumber(time) === today);
  if (fromToday.length > 0 || hasOpen) {
    return { title: "Settled today", topics: fromToday.map(({ topic }) => topic) };
  }
  return {
    title: "Recently settled",
    topics: settled.slice(0, RECENT_COUNT).map(({ topic }) => topic),
  };
}

/** The kind before the outcome, unless the agent already wrote it there. */
export function outcomePrefix(kind: OutcomeKind, line: string): string {
  const label = OUTCOME_LABELS[kind];
  return line.toLowerCase().startsWith(label.toLowerCase()) ? "" : `${label}: `;
}

// ---- The decision

/** The ask, while it is the user's to answer. Without one, "Needs you" reports a failure. */
export function pendingProposal(topic: Topic): TopicProposal | null {
  return topic.state === "needs_you" ? topic.proposal : null;
}

const CARD_TEXT_LIMIT = 360;
const CARD_LINE_LIMIT = 6;
const CARD_STEP_LIMIT = 4;

/** Whether the exact action can stand in a chat card in full. It is never cut to fit. */
export function fitsInCard({ action }: TopicProposal): boolean {
  if ("steps" in action) {
    const length = action.steps.reduce((total, step) => total + step.length, 0);
    return action.steps.length <= CARD_STEP_LIMIT && length <= CARD_TEXT_LIMIT;
  }
  return action.text.length <= CARD_TEXT_LIMIT && action.text.split("\n").length <= CARD_LINE_LIMIT;
}
