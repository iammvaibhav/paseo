import { useCallback, useState } from "react";
import { useToast } from "@/contexts/toast-context";
import { toErrorMessage } from "@/utils/error-messages";
import { toVersion } from "./model";
import type { Topic, TopicCommand, TopicProposal } from "./types";
import { useTopics } from "./use-topics";

export type TopicChoice = Extract<TopicCommand, { op: "answer" }>["choice"];
export type TopicSendKind = TopicChoice | "message" | "close";

interface SendState {
  /** The request in flight, or accepted for the revision still on screen. */
  kind: TopicSendKind | null;
  revision: number;
  error: string | null;
}

export interface TopicSender {
  /** What is being sent. Everything that sends is off until the topic shows the result. */
  sending: TopicSendKind | null;
  error: string | null;
  answer(proposal: TopicProposal, choice: TopicChoice): void;
  close(): void;
  /** Resolves false when the host refused the text, which then stays with the writer. */
  message(text: string): Promise<boolean>;
}

/**
 * Sends the user's word on one topic. An accepted answer keeps its controls off until the next
 * revision arrives, so a slow refresh cannot invite a second press on the same decision.
 */
export function useTopicSend(
  topic: Topic,
  prepareDecision?: (choice: TopicChoice) => (() => void) | undefined,
): TopicSender {
  const send = useTopics((state) => state.send);
  const toast = useToast();
  const [state, setState] = useState<SendState>({ kind: null, revision: 0, error: null });
  const sending = state.revision === topic.revision ? state.kind : null;

  const run = useCallback(
    async (kind: TopicSendKind, command: TopicCommand): Promise<boolean> => {
      const { revision } = topic;
      setState({ kind, revision, error: null });
      try {
        await send(command);
        // A question leaves the decision and its revision untouched.
        if (kind === "message") setState({ kind: null, revision, error: null });
        return true;
      } catch (error) {
        const reason = toErrorMessage(error);
        // Close topic is in the header, which can be far from where the page shows errors.
        if (kind === "close") toast.error(reason);
        setState({ kind: null, revision, error: kind === "close" ? null : reason });
        return false;
      }
    },
    [send, toast, topic],
  );

  const answer = useCallback(
    (proposal: TopicProposal, choice: TopicChoice) => {
      const accepted = prepareDecision?.(choice);
      void run(choice, { op: "answer", ...toVersion(topic), proposalId: proposal.id, choice }).then(
        (ok) => {
          if (ok) accepted?.();
          return ok;
        },
      );
    },
    [prepareDecision, run, topic],
  );
  const close = useCallback(
    () => void run("close", { op: "close", ...toVersion(topic) }),
    [run, topic],
  );
  const message = useCallback(
    (text: string) => run("message", { op: "message", ...toVersion(topic), text }),
    [run, topic],
  );
  return { sending, error: state.error, answer, close, message };
}
