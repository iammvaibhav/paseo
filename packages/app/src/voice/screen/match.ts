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
  "a an the my your this that one agent agents chat tab tabs open show go to of in on for with about and".split(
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

function wordScore(word: string, text: readonly string[]): number {
  if (text.includes(word)) return 1;
  if (
    word.length >= 3 &&
    text.some((other) => other.startsWith(word) || (word.startsWith(other) && other.length >= 4))
  ) {
    return 0.8;
  }
  return text.some((other) => isNearly(word, other)) ? 0.7 : 0;
}

/** Each field with how much a word found in it counts. */
function scoreOf(query: string, fields: readonly (readonly [string, number])[]): number {
  const all = wordsOf(query);
  const meaningful = all.filter((word) => !FILLER.has(word));
  const words = meaningful.length > 0 ? meaningful : all;
  if (words.length === 0) return 0;
  const texts = fields.map(([text, weight]) => [wordsOf(text), weight] as const);
  const scores = words.map((word) =>
    Math.max(...texts.map(([text, weight]) => wordScore(word, text) * weight)),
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

/** `current` is the agent on screen: "the one that's running" means another one. */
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
  if (exact.length > 0) return decide(exact.map((item) => ({ item, score: 1 })));
  if (!name) {
    const others = pool.filter((agent) => agent.id !== current);
    return query.status ? decide(others.map((item) => ({ item, score: 1 }))) : { kind: "none" };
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
  return decide(scored);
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
