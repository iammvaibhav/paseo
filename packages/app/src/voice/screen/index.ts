import type { VoiceLiveScreenAction } from "@getpaseo/protocol/messages";
import { getHostRuntimeStore } from "@/runtime/host-runtime";
import { useSessionStore, type Agent } from "@/stores/session-store";
import { getIsAppVisible } from "@/utils/app-visibility";
import { navigateToAgent } from "@/utils/navigate-to-agent";
import { matchAgent, matchTab, type AgentCandidate, type TabCandidate } from "./match";
import { readOpenTabs } from "./open-tabs";

export { VoiceOpenTabs } from "./open-tabs";

/** What the voice model is told. `callFollows`: the call moves to the agent that is now on screen. */
export type ScreenResult = { status: string } & Record<string, unknown>;

interface AgentRef {
  serverId: string;
  agentId: string;
}

const SHOWN_TIMEOUT_MS = 4_000;
/** On another host a new call starts, so the voice says so first. */
const SPEECH_START_MS = 4_000;
const SPEECH_MAX_MS = 15_000;
const POLL_MS = 100;

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function until(isTrue: () => boolean, timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (!isTrue()) {
    if (Date.now() > deadline) return false;
    await sleep(POLL_MS);
  }
  return true;
}

/** The agent that was on screen before the one the last action left. */
let previous: AgentRef | null = null;

function statusOf(agent: Agent): AgentCandidate["status"] {
  if (agent.pendingPermissions.length > 0 || agent.attentionReason === "permission") {
    return "needs_you";
  }
  return agent.status === "running" ? "running" : "idle";
}

/** The agents of every host the app is connected to. */
function listAgents(): AgentCandidate[] {
  const hosts = new Map(
    getHostRuntimeStore()
      .getHosts()
      .map((host) => [host.serverId, host.label] as const),
  );
  return Object.entries(useSessionStore.getState().sessions).flatMap(([serverId, session]) =>
    [...session.agents.values()]
      .filter((agent) => !agent.background)
      .map((agent) => ({
        serverId,
        id: agent.id,
        name: agent.title?.trim() || agent.name?.trim() || "(untitled)",
        about: agent.shortDescription ?? "",
        project: agent.projectPlacement?.projectName ?? "",
        host: hosts.get(serverId) ?? "",
        status: statusOf(agent),
        archived: Boolean(agent.archivedAt),
        activityAt: agent.lastActivityAt.getTime(),
      })),
  );
}

function offerAgent(agent: AgentCandidate) {
  const { id, name, about, project, host, status } = agent;
  return { id, name, status, project, host, about: about.slice(0, 160) };
}

function isOnScreen({ serverId, agentId }: AgentRef): boolean {
  return useSessionStore.getState().sessions[serverId]?.focusedAgentId === agentId;
}

async function openAgent(action: VoiceLiveScreenAction, call: AgentRef): Promise<ScreenResult> {
  let agent: AgentCandidate;
  const agents = listAgents();
  if (action.back) {
    const back = agents.find(
      (candidate) => candidate.id === previous?.agentId && candidate.serverId === previous.serverId,
    );
    if (!back) return { status: "nothing_to_go_back_to" };
    agent = back;
  } else {
    const match = matchAgent(action, agents, call.agentId);
    if (match.kind === "none") return { status: "none" };
    if (match.kind === "several") {
      return { status: "several", agents: match.items.map(offerAgent) };
    }
    agent = match.item;
  }
  const target = { serverId: agent.serverId, agentId: agent.id };
  if (isOnScreen(target)) return { status: "already_open", name: agent.name };
  if (agent.serverId !== call.serverId) {
    void openAfterSpeech(target, call);
    return { status: "opening_on_other_host", name: agent.name, host: agent.host };
  }
  navigateToAgent(target);
  if (!(await until(() => isOnScreen(target), SHOWN_TIMEOUT_MS))) return { status: "failed" };
  previous = call;
  return { status: "opened", name: agent.name, callFollows: true };
}

/** Waits for the sentence that says a new call starts, which the switch would cut off. */
async function openAfterSpeech(target: AgentRef, call: AgentRef): Promise<void> {
  const isSpeaking = () =>
    useSessionStore.getState().sessions[call.serverId]?.isPlayingAudio === true;
  if (await until(isSpeaking, SPEECH_START_MS)) await until(() => !isSpeaking(), SPEECH_MAX_MS);
  previous = call;
  navigateToAgent(target);
}

const nameTab = ({ name, kind }: TabCandidate) => ({ name, kind });

function listTabs(): ScreenResult {
  const open = readOpenTabs();
  if (!open) return { status: "no_workspace" };
  return {
    status: "ok",
    tabs: open.pane.map((tab, index) => ({
      position: index + 1,
      ...nameTab(tab),
      ...(tab.tabId === open.activeTabId ? { active: true } : {}),
    })),
    ...(open.others.length > 0 ? { inOtherPanes: open.others.map(nameTab) } : {}),
  };
}

async function selectTab(action: VoiceLiveScreenAction, call: AgentRef): Promise<ScreenResult> {
  const open = readOpenTabs();
  if (!open) return { status: "no_workspace" };
  const match = matchTab(action, open.pane, open.others, open.activeTabId);
  if (match.kind === "none") return { ...listTabs(), status: "none" };
  if (match.kind === "several") return { status: "several", tabs: match.items.map(nameTab) };
  const { tabId, name } = match.item;
  if (tabId === open.activeTabId) return { status: "already_open", name };
  open.reveal(tabId);
  const isShown = await until(() => readOpenTabs()?.activeTabId === tabId, SHOWN_TIMEOUT_MS);
  if (!isShown) return { status: "failed" };
  const agentId = open.agentIdByTab.get(tabId);
  if (!agentId || agentId === call.agentId) return { status: "switched", name };
  previous = call;
  return { status: "switched", name, callFollows: true };
}

/** Does on this device's screen what the user asked for in the call with `call`. */
export async function performVoiceScreenAction(
  action: VoiceLiveScreenAction,
  call: AgentRef,
): Promise<ScreenResult> {
  if (action.kind === "list_tabs") return listTabs();
  if (!getIsAppVisible()) return { status: "app_not_visible" };
  return action.kind === "open_agent" ? openAgent(action, call) : selectTab(action, call);
}
