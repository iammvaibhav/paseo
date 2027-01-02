import type { PaseoAgentQueueItem } from "@getpaseo/client";
import type { AgentQueueModel } from "@/agent-queue";
import type { UserComposerAttachment } from "@/attachments/types";
import type { SendBehavior } from "@/composer/input/state";
import { toStagedProviderSwitch, type StagedProviderSwitch } from "@/composer/provider-switch";

export interface RestoredQueuedMessage {
  text: string;
  attachments: UserComposerAttachment[];
  /** The switch the message was queued with, to stage again. */
  providerSwitch: StagedProviderSwitch | null;
}

interface WithdrawInput {
  model: Pick<AgentQueueModel, "withdraw">;
  messageId: string;
  /** The message left the queue before the host got the request. */
  alreadySending: () => void;
}

function toRestoredMessage(item: PaseoAgentQueueItem): RestoredQueuedMessage {
  return {
    text: item.text,
    attachments: (item.attachments ?? []).map((attachment) => ({
      kind: "agent_attachment",
      attachment,
    })),
    providerSwitch: item.providerSwitch ? toStagedProviderSwitch(item.providerSwitch) : null,
  };
}

/** Moves a queued message back into the composer. Only the host can say it is still queued. */
export async function editQueuedMessage(
  input: WithdrawInput & { restore: (message: RestoredQueuedMessage) => void },
): Promise<void> {
  const result = await input.model.withdraw(input.messageId);
  if (!result) return;
  if (!result.withdrawn) {
    input.alreadySending();
    return;
  }
  input.restore(toRestoredMessage(result.item));
}

/**
 * Forks a queued message into a new sibling agent instead of letting it drain to the running
 * agent. The message leaves the host's queue first, so it cannot also be sent when the agent
 * goes idle; if the fork fails it returns to the composer and the error is rethrown.
 */
export async function forkQueuedMessage(
  input: WithdrawInput & {
    fork: (message: RestoredQueuedMessage) => Promise<void>;
    restore: (message: RestoredQueuedMessage) => void;
  },
): Promise<void> {
  const result = await input.model.withdraw(input.messageId);
  if (!result) return;
  if (!result.withdrawn) {
    input.alreadySending();
    return;
  }
  const message = toRestoredMessage(result.item);
  try {
    await input.fork(message);
  } catch (error) {
    input.restore(message);
    throw error;
  }
}

export async function cancelQueuedMessage(input: WithdrawInput): Promise<void> {
  const result = await input.model.withdraw(input.messageId, { optimistic: true });
  if (result && !result.withdrawn) input.alreadySending();
}

export async function sendQueuedMessageNow(input: {
  model: Pick<AgentQueueModel, "promote">;
  messageId: string;
  sendBehavior: SendBehavior;
  /** Subscribes to newly delivered live queue IDs so scroll pins on the exact commit they land. */
  subscribeDelivered?: (onDelivered: () => void) => () => void;
  onMessageSent?: () => void;
}): Promise<void> {
  let notifiedSent = false;
  const notifySent = () => {
    if (notifiedSent) return;
    notifiedSent = true;
    input.onMessageSent?.();
  };
  const unsubscribe =
    input.onMessageSent && input.subscribeDelivered ? input.subscribeDelivered(notifySent) : null;
  try {
    const result = await input.model.promote(
      input.messageId,
      input.sendBehavior === "interrupt" ? "interrupt" : "steer",
    );
    if (!result?.promoted) return;
    // COMPAT(agentQueuePromoteDispatchedIds): added in v0.20.2, remove after 2027-06-01.
    // Hosts that return `dispatchedIds` report exact admission: empty means stopped/failed before
    // admission, so do not jump the scroll position; older hosts omit the field.
    if (result.dispatchedIds !== undefined && result.dispatchedIds.length === 0) return;
    notifySent();
  } finally {
    unsubscribe?.();
  }
}
