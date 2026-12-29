import type { VoiceLiveScreenAction } from "@getpaseo/protocol/messages";
import { getHostRuntimeStore } from "@/runtime/host-runtime";
import { usePanelStore } from "@/stores/panel-store";
import { useSessionStore, type Agent } from "@/stores/session-store";
import { getIsAppVisible } from "@/utils/app-visibility";
import { navigateToAgent } from "@/utils/navigate-to-agent";
import { isSameAgent, type VoiceAgentRef, type VoiceRuntime } from "@/voice/voice-runtime";
import { readAgent, spokenAgentName } from "@/voice/watch-answer";
import { matchAgent, matchTab, type AgentCandidate, type TabCandidate } from "./match";
import { readOpenTabs } from "./open-tabs";

export { VoiceOpenTabs } from "./open-tabs";

/** What the voice model is told. `callFollows`: the call moved to that agent. */
export type ScreenResult = { status: string } & Record<string, unknown>;

/** The user spoke to the agent within this time: it goes before others of a similar name. */
const TALKED_TO_MS = 14 * 24 * 60 * 60 * 1000;
/** Messages of the call's chat searched for agents they mention. */
const MENTION_MESSAGES = 60;
const AGENT_ID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g;
const TAB_TIMEOUT_MS = 4_000;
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

function statusOf(agent: Agent): AgentCandidate["status"] {
  if (agent.pendingPermissions.length > 0 || agent.attentionReason === "permission") {
    return "needs_you";
  }
  return agent.status === "running" ? "running" : "idle";
}

/** Agents whose ids or links the chat of the call holds, by how late the message is. */
function readMentions({ serverId, agentId }: VoiceAgentRef): Map<string, number> {
  const session = useSessionStore.getState().sessions[serverId];
  const items = [
    ...(session?.agentStreamTail.get(agentId) ?? []),
    ...(session?.agentStreamHead.get(agentId) ?? []),
  ].slice(-MENTION_MESSAGES);
  const mentions = new Map<string, number>();
  let message = 0;
  for (const item of items.toReversed()) {
    if (item.kind !== "assistant_message" && item.kind !== "user_message") continue;
    const ids = (item.text.match(AGENT_ID) ?? []).filter((id) => id !== agentId);
    for (const id of ids) if (!mentions.has(id)) mentions.set(id, message);
    if (ids.length > 0) message += 1;
  }
  return mentions;
}

/** The agents of every host the app is connected to. */
function listAgents(call: VoiceAgentRef, voice: VoiceRuntime): AgentCandidate[] {
  const hosts = new Map(
    getHostRuntimeStore()
      .getHosts()
      .map((host) => [host.serverId, host.label] as const),
  );
  const mentions = readMentions(call);
  const recent = new Set(voice.getRecentAgents().map(({ agentId }) => agentId));
  const since = Date.now() - TALKED_TO_MS;
  return Object.entries(useSessionStore.getState().sessions).flatMap(([serverId, session]) =>
    [...session.agents.values()]
      .filter((agent) => !agent.background)
      .map((agent) => ({
        serverId,
        id: agent.id,
        name: spokenAgentName(agent),
        about: agent.shortDescription ?? "",
        project: agent.projectPlacement?.projectName ?? "",
        host: hosts.get(serverId) ?? "",
        status: statusOf(agent),
        archived: Boolean(agent.archivedAt),
        activityAt: agent.lastActivityAt.getTime(),
        talkedTo: recent.has(agent.id) || (agent.lastUserMessageAt?.getTime() ?? 0) > since,
        mention: mentions.get(agent.id) ?? null,
      })),
  );
}

function offerAgent(agent: AgentCandidate) {
  const { id, name, about, project, host, status } = agent;
  return { id, name, status, project, host, about: about.slice(0, 160) };
}

/** Brings the agent's chat on screen, in the tab it has when it is open already. */
export function showCallAgent(ref: VoiceAgentRef): void {
  // On a phone the agent list or the explorer can cover the chat.
  usePanelStore.getState().showMobileAgent();
  navigateToAgent(ref);
}

/**
 * Moves the call to the agent and shows its chat. The call goes first: it does not need the screen,
 * which is dark when the phone is in a pocket, and an agent that cannot take it is not shown.
 */
async function switchCall(
  target: { ref: VoiceAgentRef; name: string; archived: boolean },
  voice: VoiceRuntime,
  options: { task?: string; show: () => void },
): Promise<ScreenResult> {
  const { ref, name } = target;
  if (isSameAgent(ref, activeCall(voice))) {
    options.show();
    return { status: "already_open", name };
  }
  if (target.archived) return { status: "archived", name };
  const readiness = voice.hostReadiness(ref.serverId);
  if (readiness !== "ready") {
    return { status: readiness === "offline" ? "host_offline" : "no_voice", name };
  }
  try {
    await voice.startVoice(
      ref.serverId,
      ref.agentId,
      options.task ? { task: options.task } : undefined,
    );
  } catch (error) {
    console.warn("[Voice] The call could not move:", error);
    return { status: "failed", name };
  }
  options.show();
  return { status: "opened", name, callFollows: true };
}

function activeCall(voice: VoiceRuntime): VoiceAgentRef | null {
  const { activeServerId: serverId, activeAgentId: agentId } = voice.getSnapshot();
  return serverId && agentId ? { serverId, agentId } : null;
}

/** "Switch me back", said or tapped: the agent the user talked to before this one. */
export async function switchCallBack(voice: VoiceRuntime, task?: string): Promise<ScreenResult> {
  const ref = voice.getSnapshot().previousAgent;
  if (!ref) return { status: "nothing_to_go_back_to" };
  const agent = readAgent(ref);
  return switchCall(
    {
      ref,
      name: agent ? spokenAgentName(agent) : "That agent",
      archived: !agent || Boolean(agent.archivedAt),
    },
    voice,
    { task, show: () => showCallAgent(ref) },
  );
}

async function openAgent(
  action: VoiceLiveScreenAction,
  call: VoiceAgentRef,
  voice: VoiceRuntime,
): Promise<ScreenResult> {
  if (action.back) return switchCallBack(voice, action.task);
  const match = matchAgent(action, listAgents(call, voice), call.agentId);
  if (match.kind === "none") return { status: "none" };
  if (match.kind === "several") {
    return { status: "several", agents: match.items.map(offerAgent) };
  }
  const { serverId, id: agentId, name, archived } = match.item;
  const ref = { serverId, agentId };
  if (archived) {
    showCallAgent(ref);
    return { status: "shown_archived", name };
  }
  return switchCall({ ref, name, archived }, voice, {
    task: action.task,
    show: () => showCallAgent(ref),
  });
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

async function selectTab(
  action: VoiceLiveScreenAction,
  call: VoiceAgentRef,
  voice: VoiceRuntime,
): Promise<ScreenResult> {
  const open = readOpenTabs();
  if (!open) return { status: "no_workspace" };
  const match = matchTab(action, open.pane, open.others, open.activeTabId);
  if (match.kind === "none") return { ...listTabs(), status: "none" };
  if (match.kind === "several") return { status: "several", tabs: match.items.map(nameTab) };
  const { tabId, name } = match.item;
  if (tabId === open.activeTabId) return { status: "already_open", name };
  const agentId = open.agentIdByTab.get(tabId);
  if (agentId && agentId !== call.agentId) {
    // The tab of another agent takes the call along, as it does by hand.
    return switchCall({ ref: { serverId: call.serverId, agentId }, name, archived: false }, voice, {
      show: () => open.reveal(tabId),
    });
  }
  open.reveal(tabId);
  const isShown = await until(() => readOpenTabs()?.activeTabId === tabId, TAB_TIMEOUT_MS);
  return isShown ? { status: "switched", name } : { status: "failed" };
}

/** Does on this device what the user asked for in the call with `call`. */
export async function performVoiceScreenAction(
  action: VoiceLiveScreenAction,
  call: VoiceAgentRef,
  voice: VoiceRuntime,
): Promise<ScreenResult> {
  if (action.kind === "list_tabs") return listTabs();
  if (action.kind === "open_agent") return openAgent(action, call, voice);
  if (!getIsAppVisible()) return { status: "app_not_visible" };
  return selectTab(action, call, voice);
}
