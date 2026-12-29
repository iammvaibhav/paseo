/** Finds the agent or the tab the user names in a call. Names are heard, so they are loose. */

export interface AgentCandidate {
  serverId: string;
  id: string;
  name: string;
  /** What it works on. */
  about: string;
  project: string;
  host: string;
  status: "running" | "needs_you" | "idle";
  archived: boolean;
  activityAt: number;
  /** The user talked to it lately, by voice or in its chat. */
  talkedTo: boolean;
  /** Where the chat of the call mentions it: 0 is the latest message that names an agent. */
  mention: number | null;
}

export interface AgentQuery {
  name?: string;
  status?: AgentCandidate["status"];
  archived?: boolean;
}

export interface TabCandidate {
  tabId: string;
  name: string;
  kind: string;
  /** Other words for its kind. */
  words: readonly string[];
}

export interface TabQuery {
  name?: string;
  /** From 1 on the left; negative counts from the right. */
  position?: number;
  /** 1 is the next tab, -1 the previous one. */
  step?: number;
}

export type Match<T> =
  | { kind: "one"; item: T }
  | { kind: "several"; items: T[] }
  | { kind: "none" };

const MAX_OFFERED = 3;
/** The best match is taken when it is this much better than the next one. */
const CLEAR_LEAD = 1.35;
const MIN_SCORE = 0.6;
const FILLER = new Set(
  "a an the my your this that it one agent agents chat tab tabs open show go to of in on for with about and".split(
    " ",
  ),
);

function wordsOf(text: string): string[] {
  return text.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];
}

/** One letter wrong, missing or too many: "Ren" for "Wren". */
function isNearly(heard: string, written: string): boolean {
  if (Math.min(heard.length, written.length) < 3) return false;
  if (Math.abs(heard.length - written.length) > 1) return false;
  let start = 0;
  while (start < heard.length && heard[start] === written[start]) start += 1;
  let end = 0;
  while (
    end < Math.min(heard.length, written.length) - start &&
    heard.at(-1 - end) === written.at(-1 - end)
  ) {
    end += 1;
  }
  return Math.max(heard.length, written.length) - start - end <= 1;
}

/** How a name sounds: "Wren", "Ren" and "Rain" are the same. */
function soundOf(word: string): string {
  return word
    .replace(/^wr/, "r")
    .replace(/^kn/, "n")
    .replace(/ph/g, "f")
    .replace(/[ckq]+/g, "k")
    .replace(/z/g, "s")
    .replace(/(?<=.)[aeiouyhw]/g, "")
    .replace(/(.)\1+/g, "$1");
}

/** `isName`: heard names are also compared by their sound. */
function wordScore(word: string, text: readonly string[], isName: boolean): number {
  if (text.includes(word)) return 1;
  if (
    word.length >= 3 &&
    text.some((other) => other.startsWith(word) || (word.startsWith(other) && other.length >= 4))
  ) {
    return 0.8;
  }
  if (text.some((other) => isNearly(word, other))) return 0.7;
  const sound = soundOf(word);
  return isName && sound.length >= 2 && text.some((other) => soundOf(other) === sound) ? 0.6 : 0;
}

/** Each field, the name first, with how much a word found in it counts. */
function scoreOf(query: string, fields: readonly (readonly [string, number])[]): number {
  const all = wordsOf(query);
  const meaningful = all.filter((word) => !FILLER.has(word));
  const words = meaningful.length > 0 ? meaningful : all;
  if (words.length === 0) return 0;
  const texts = fields.map(([text, weight]) => [wordsOf(text), weight] as const);
  const scores = words.map((word) =>
    Math.max(...texts.map(([text, weight], index) => wordScore(word, text, index === 0) * weight)),
  );
  // Most of what was said has to be found somewhere.
  if (scores.filter((score) => score > 0).length * 2 < words.length) return 0;
  return scores.reduce((sum, score) => sum + score, 0) / words.length;
}

function isSameName(query: string, name: string): boolean {
  return wordsOf(query).join(" ") === wordsOf(name).join(" ");
}

function decide<T>(ranked: readonly { item: T; score: number }[]): Match<T> {
  const [best, second] = ranked;
  if (!best) return { kind: "none" };
  if (!second || best.score >= second.score * CLEAR_LEAD) return { kind: "one", item: best.item };
  const close = ranked.filter(({ score }) => best.score < score * CLEAR_LEAD);
  return { kind: "several", items: close.slice(0, MAX_OFFERED).map(({ item }) => item) };
}

/**
 * Of agents that fit about as well, the ones the user talked to lately go first, then the ones the
 * conversation mentions, then the rest. Two of the same kind are for the user to choose from.
 */
function decideAgent(
  ranked: readonly { item: AgentCandidate; score: number }[],
  current: string | null,
): Match<AgentCandidate> {
  const best = ranked[0]?.score ?? 0;
  const close = ranked.filter(({ score }) => best < score * CLEAR_LEAD);
  const others = close.filter(({ item }) => item.id !== current);
  const pool = others.length > 0 && close.length > 1 ? others : close;
  const talkedTo = pool.filter(({ item }) => item.talkedTo);
  const mentioned = pool.filter(({ item }) => item.mention !== null);
  const group = [talkedTo, mentioned, pool].find((agents) => agents.length > 0) ?? [];
  if (group.length === 1) return { kind: "one", item: group[0]!.item };
  if (group.length === 0) return { kind: "none" };
  return { kind: "several", items: group.slice(0, MAX_OFFERED).map(({ item }) => item) };
}

/** `current` is the agent the call is with: "the one that's running" means another one. */
export function matchAgent(
  query: AgentQuery,
  agents: readonly AgentCandidate[],
  current: string | null,
): Match<AgentCandidate> {
  const name = query.name?.trim() ?? "";
  const pool = agents
    .filter((agent) => agent.archived === (query.archived === true))
    .filter((agent) => !query.status || agent.status === query.status)
    .toSorted((a, b) => b.activityAt - a.activityAt);
  const exact = pool.filter((agent) => agent.id === name || (name && isSameName(name, agent.name)));
  if (exact.length > 0)
    return decideAgent(
      exact.map((item) => ({ item, score: 1 })),
      current,
    );
  const others = pool.filter((agent) => agent.id !== current);
  if (!name) {
    return query.status ? decide(others.map((item) => ({ item, score: 1 }))) : { kind: "none" };
  }
  if (wordsOf(name).every((word) => FILLER.has(word))) {
    // "That agent": the one the conversation spoke of last.
    const mentioned = others.filter((agent) => agent.mention !== null);
    const latest = Math.min(...mentioned.map((agent) => agent.mention!));
    return decide(
      mentioned.filter((agent) => agent.mention === latest).map((item) => ({ item, score: 1 })),
    );
  }
  const scored = pool
    .map((item) => ({
      item,
      score: scoreOf(name, [
        [item.name, 3],
        [item.about, 1.2],
        [item.project, 1],
        [item.host, 1],
      ]),
    }))
    .filter(({ score }) => score >= MIN_SCORE)
    .toSorted((a, b) => b.score - a.score || b.item.activityAt - a.item.activityAt);
  return decideAgent(scored, current);
}

/** `pane` holds the tabs of the pane in use, left to right; `others` the rest of the workspace. */
export function matchTab(
  query: TabQuery,
  pane: readonly TabCandidate[],
  others: readonly TabCandidate[],
  activeTabId: string | null,
): Match<TabCandidate> {
  if (query.step) {
    if (pane.length === 0) return { kind: "none" };
    const active = pane.findIndex((tab) => tab.tabId === activeTabId);
    const index = (((active + query.step) % pane.length) + pane.length) % pane.length;
    return { kind: "one", item: pane[index]! };
  }
  if (query.position) {
    const item = pane.at(query.position > 0 ? query.position - 1 : query.position);
    return item ? { kind: "one", item } : { kind: "none" };
  }
  const name = query.name?.trim();
  if (!name) return { kind: "none" };
  const tabs = [...pane, ...others];
  const exact = tabs.filter((tab) => isSameName(name, tab.name));
  if (exact.length > 0) return decide(exact.map((item) => ({ item, score: 1 })));
  const scored = tabs
    .map((item) => ({
      item,
      score: scoreOf(name, [
        [item.name, 3],
        [item.words.join(" "), 3],
      ]),
    }))
    .filter(({ score }) => score >= MIN_SCORE)
    .toSorted((a, b) => b.score - a.score);
  return decide(scored);
}
