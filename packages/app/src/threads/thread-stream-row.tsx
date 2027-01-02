import { useCallback, useState } from "react";
import { Text } from "react-native";
import GitFork from "lucide-react-native/icons/git-fork";
import MessageSquare from "lucide-react-native/icons/message-square-text";
import { useTranslation } from "react-i18next";
import { StyleSheet } from "react-native-unistyles";
import type { DocThread } from "@getpaseo/protocol/doc-threads/types";
import { ExpandableBadge } from "@/components/message";
import type { AgentToolCallItem } from "@/types/stream";
import { useInstalledPlugin } from "@/plugins/registry";
import { pluginWorkspaceLayoutSource } from "@/plugins/workspace-layout";
import { artifactOfRow, type ThreadArtifact } from "./artifact-thread";
import { useChatThreads } from "./context";
import { agentsPartOf } from "./state";
import { promptLabel } from "./quick-prompts";
import { useTopics } from "@/topics/use-topics";
import { openTopic } from "@/topics/navigation";

const ANSWERED = "answered_in_thread";
const SUMMARY = "summary_from_thread";

export function isThreadRow(item: AgentToolCallItem): boolean {
  const { name } = item.payload.data;
  return name === ANSWERED || name === SUMMARY;
}

/**
 * What the chat shows of a thread: one row like a tool call's, never a message. The answer row
 * opens the thread; the summary row opens to what the agent was told.
 */
export function ThreadStreamRow({
  item,
  serverId,
  workspaceId,
  isLastInSequence,
}: {
  item: AgentToolCallItem;
  serverId: string;
  workspaceId: string | null;
  isLastInSequence: boolean;
}) {
  const { t } = useTranslation();
  const chat = useChatThreads();
  const [isExpanded, setIsExpanded] = useState(false);
  const toggle = useCallback(() => setIsExpanded((current) => !current), []);
  const { detail, metadata, name } = item.payload.data;
  const ids: readonly unknown[] = Array.isArray(metadata?.threadIds) ? metadata.threadIds : [];
  const threads = chat?.threads.filter((thread) => ids.includes(thread.id)) ?? [];
  const thread = threads.find(isAgentAnswering) ?? threads[0];
  const openThread = chat?.openThread;
  const threadId = thread?.id;
  const topic = useTopics((s) =>
    ids.length === 1
      ? s.topics.find((row) =>
          row.sources.some(
            (place) => place.fromTopic && place.serverId === serverId && place.threadId === ids[0],
          ),
        )
      : undefined,
  );
  const openLinked = useCallback(() => {
    if (topic) openTopic(topic.id);
  }, [topic]);
  const open = useCallback(() => {
    if (threadId) openThread?.(threadId);
  }, [openThread, threadId]);
  const label = detail.type === "plain_text" ? detail.label : undefined;
  const text = detail.type === "plain_text" ? (detail.text ?? "") : "";
  const renderSummary = useCallback(
    () => (
      <Text selectable style={styles.summary} testID="thread-summary-text">
        {text}
      </Text>
    ),
    [text],
  );
  if (name === SUMMARY) {
    return (
      <ExpandableBadge
        testID="thread-stream-summary"
        icon={GitFork}
        label={t("threads.summaryRow")}
        secondaryLabel={label}
        isExpanded={isExpanded}
        onToggle={toggle}
        renderDetails={renderSummary}
        isLastInSequence={isLastInSequence}
      />
    );
  }
  const artifact = artifactOfRow(item);
  if (artifact) {
    return (
      <ArtifactThreadRow
        artifact={artifact}
        label={label}
        serverId={serverId}
        workspaceId={workspaceId}
        isLastInSequence={isLastInSequence}
      />
    );
  }
  const isRunning = threads.some(isAgentAnswering);
  // Follow-ups have no row of their own, so this one shows the newest question.
  const question = threads.length === 1 ? newestQuestion(threads[0]) : undefined;
  if (topic)
    return (
      <ExpandableBadge
        testID={`topic-question-${topic.id}`}
        icon={MessageSquare}
        label={`Topic: ${topic.title}`}
        secondaryLabel={question ?? label}
        isExpanded={false}
        onToggle={openLinked}
        isLoading={isRunning}
        isLastInSequence={isLastInSequence}
      />
    );
  return (
    <ExpandableBadge
      testID="thread-stream-row"
      icon={MessageSquare}
      label={isRunning ? t("threads.answeringRow") : t("threads.answeredRow")}
      secondaryLabel={question ?? label}
      isExpanded={false}
      onToggle={threadId ? open : undefined}
      isLoading={isRunning}
      isLastInSequence={isLastInSequence}
    />
  );
}

const ARTIFACTS_PLUGIN = "open-artifacts";

/** A comment on an artifact: the answer is there, so the row opens the artifact at the comment. */
function ArtifactThreadRow(props: {
  artifact: ThreadArtifact;
  label: string | undefined;
  serverId: string;
  workspaceId: string | null;
  isLastInSequence: boolean;
}) {
  const { artifact, label, serverId, workspaceId, isLastInSequence } = props;
  const { t } = useTranslation();
  const plugin = useInstalledPlugin(serverId, ARTIFACTS_PLUGIN);
  const { id, comment } = artifact;
  const open = useCallback(() => {
    if (!plugin || !workspaceId) return;
    const layout = pluginWorkspaceLayoutSource(plugin).layout(workspaceId);
    layout.open({ panelId: "artifact", params: comment ? { id, comment } : { id } });
  }, [plugin, workspaceId, id, comment]);
  return (
    <ExpandableBadge
      testID="thread-stream-artifact"
      icon={MessageSquare}
      label={t("threads.answeredArtifactRow")}
      secondaryLabel={label}
      isExpanded={false}
      onToggle={plugin && workspaceId ? open : undefined}
      isLastInSequence={isLastInSequence}
    />
  );
}

/** A thread on a file keeps the label with its line. */
function newestQuestion(thread: DocThread): string | undefined {
  if (!thread.subject) return undefined;
  const { question } = agentsPartOf(thread);
  return question && (promptLabel(question) ?? question.replace(/\s+/g, " ").trim());
}

const isAgentAnswering = (thread: DocThread) => agentsPartOf(thread).isAnswering;

const styles = StyleSheet.create((theme) => ({
  summary: {
    color: theme.colors.foregroundMuted,
    fontSize: theme.fontSize.sm,
    lineHeight: Math.round(theme.fontSize.sm * 1.5),
    padding: theme.spacing[3],
  },
}));
