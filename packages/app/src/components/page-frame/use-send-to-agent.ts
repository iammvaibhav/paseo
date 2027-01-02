import { useCallback } from "react";
import { useTranslation } from "react-i18next";
import { FORKED_AT_LABEL } from "@getpaseo/protocol/agent-labels";
import { dispatchComposerAgentMessage } from "@/composer/actions";
import { createMessageSubmissionWriter } from "@/composer/submission/writer";
import { useOptionalToast } from "@/contexts/toast-context";
import { useAppSettings } from "@/hooks/use-settings";
import { getHostRuntimeStore, useHostRuntimeClient } from "@/runtime/host-runtime";
import { getSessionAgentBase, type Agent } from "@/stores/session-store";
import { buildPageDataAttachment, createSendLimit, describePageData } from "./page-message";
import type { PageFrameSend, PageFrameSendResult } from "./types";

const withinLimit = createSendLimit();

/** A fork carries the pages of the chat it came from, and that chat's agent showed them. */
function isFromForkedChat(agent: Agent, shownAt: Date): boolean {
  const forkedAt = Date.parse(agent.labels[FORKED_AT_LABEL] ?? "");
  return shownAt.getTime() < forkedAt;
}

/**
 * Sends what the reader entered in a page to the agent that showed it, as a message of his in
 * this chat. When that fails he is told, whether or not the page shows it.
 */
export function useSendToAgent(input: {
  serverId: string;
  agentId: string;
  pageTitle: string;
  pageId: string | null;
  shownAt: Date;
}): (send: PageFrameSend) => Promise<PageFrameSendResult> {
  const { serverId, agentId, pageTitle, pageId, shownAt } = input;
  const { t } = useTranslation();
  const toast = useOptionalToast();
  const client = useHostRuntimeClient(serverId);
  const { settings } = useAppSettings();
  const { sendBehavior } = settings;
  return useCallback(
    async ({ data, label }) => {
      const deliver = async (): Promise<void> => {
        const agent = getSessionAgentBase(serverId, agentId);
        if (!client || !agent) throw new Error(t("workspace.terminal.hostDisconnected"));
        if (agent.archivedAt) throw new Error(t("message.page.sendArchived"));
        if (isFromForkedChat(agent, shownAt)) throw new Error(t("message.page.sendForked"));
        const line = describePageData(label, JSON.parse(data));
        if (!withinLimit(`${serverId}:${agentId}`)) throw new Error(t("message.page.sendTooMany"));
        await dispatchComposerAgentMessage({
          client,
          serverId,
          agentId,
          text: t("message.page.sent", { title: pageTitle, line }),
          attachments: [
            {
              kind: "agent_attachment",
              attachment: buildPageDataAttachment({
                name: t("message.page.sentData"),
                pageTitle,
                pageId,
                data,
              }),
            },
          ],
          submission: createMessageSubmissionWriter(serverId),
          // A queue is for what the user types; an answer in a page does not stop the turn either.
          activeTurnBehavior: sendBehavior === "interrupt" ? "interrupt" : "steer",
          waitForAgentArchiveSettled: () =>
            getHostRuntimeStore().whenAgentArchiveSettled(serverId, agentId),
        });
      };
      try {
        await deliver();
        return { ok: true };
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        toast?.error(message);
        return { ok: false, error: message };
      }
    },
    [agentId, client, pageId, pageTitle, sendBehavior, serverId, shownAt, t, toast],
  );
}
