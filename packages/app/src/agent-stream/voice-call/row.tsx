import { createContext, useCallback, useContext, useMemo, useState } from "react";
import { Text, View } from "react-native";
import Mic from "lucide-react-native/icons/mic";
import { useTranslation } from "react-i18next";
import { StyleSheet } from "react-native-unistyles";
import { useDisclosureHold } from "@/agent-stream/disclosure";
import { MarkdownRenderer } from "@/components/markdown/renderer";
import { ExpandableBadge } from "@/components/message";
import { MessageSelectionMenu } from "@/threads/message-selection-menu";
import { ThreadMarks } from "@/threads/thread-marks";
import type { AssistantMessageItem, UserMessageItem, VoiceCallItem } from "@/types/stream";
import { formatDuration } from "@/utils/time";
import { voiceTaskRequest } from "./model";

interface VoiceRowDisclosure {
  isOpen(rowId: string): boolean;
  setOpen(rowId: string, open: boolean): void;
}

const VoiceRowDisclosureContext = createContext<VoiceRowDisclosure>({
  isOpen: () => false,
  setOpen: () => {},
});

export const VoiceRowDisclosureProvider = VoiceRowDisclosureContext.Provider;

/** Which voice rows the reader opened. Held by the chat, since a row far away unmounts. */
export function useVoiceRowDisclosure(): VoiceRowDisclosure {
  const [openIds, setOpenIds] = useState<ReadonlySet<string>>(new Set());
  const setOpen = useCallback((rowId: string, open: boolean) => {
    setOpenIds((previous) => {
      if (previous.has(rowId) === open) return previous;
      const next = new Set(previous);
      if (open) next.add(rowId);
      else next.delete(rowId);
      return next;
    });
  }, []);
  return useMemo(() => ({ isOpen: (rowId) => openIds.has(rowId), setOpen }), [openIds, setOpen]);
}

function useRowDisclosure(rowId: string) {
  const { isOpen, setOpen } = useContext(VoiceRowDisclosureContext);
  const hold = useDisclosureHold();
  const isExpanded = isOpen(rowId);
  const toggle = useCallback(
    () => hold(() => setOpen(rowId, !isExpanded)),
    [hold, isExpanded, rowId, setOpen],
  );
  return { isExpanded, toggle };
}

/** A voice call: one line with its length and the last words, which opens to the conversation. */
export function VoiceCallRow({ item }: { item: VoiceCallItem }) {
  const { t } = useTranslation();
  const { isExpanded, toggle } = useRowDisclosure(item.id);
  const { lines, notice, durationMs } = item;
  const spoken = lines.filter((line) => line.voiceMirrorKind);
  const length = notice?.length ?? (durationMs >= 1000 ? formatDuration(durationMs) : null);
  const summary = [
    length,
    spoken.length > 0 ? t("voiceCall.messages", { count: spoken.length }) : null,
    spoken.at(-1)?.text.replace(/\s+/g, " "),
  ];
  const renderLines = useCallback(
    () => (
      <View style={styles.lines} testID="voice-call-lines">
        {lines.map((line) => (
          <VoiceCallLine key={line.id} line={line} />
        ))}
        {notice?.detail ? <Text style={styles.speaker}>{notice.detail}</Text> : null}
      </View>
    ),
    [lines, notice],
  );
  const hasDetails = lines.length > 0 || Boolean(notice?.detail);
  return (
    <ExpandableBadge
      testID="voice-call-row"
      icon={Mic}
      label={t(item.isContinued ? "voiceCall.continued" : "voiceCall.title")}
      secondaryLabel={summary.filter(Boolean).join(" · ")}
      isExpanded={isExpanded}
      onToggle={hasDetails ? toggle : undefined}
      renderDetails={hasDetails ? renderLines : undefined}
    />
  );
}

const MESSAGE_TEXT = { messageText: "true" };

/** Carries the line's message id, so that find and threads work on it as on any message. */
function VoiceCallLine({ line }: { line: UserMessageItem | AssistantMessageItem }) {
  const { t } = useTranslation();
  const request = voiceTaskRequest(line);
  // The task has a row of its own with this id.
  const dataSet = useMemo(
    () => (request === null ? { messageId: line.id } : undefined),
    [line.id, request],
  );
  if (request !== null) {
    return (
      <View style={styles.line}>
        <Text style={styles.speaker}>{t("voiceCall.task")}</Text>
        <Text selectable style={styles.taskText}>
          {request}
        </Text>
      </View>
    );
  }
  return (
    <View style={styles.line} dataSet={dataSet} testID="voice-call-line">
      <ThreadMarks messageId={line.id} />
      <Text style={styles.speaker}>
        {t(line.kind === "user_message" ? "voiceCall.you" : "voiceCall.assistant")}
      </Text>
      {line.kind === "user_message" ? (
        <Text selectable style={styles.text} dataSet={MESSAGE_TEXT}>
          {line.text}
        </Text>
      ) : (
        <MessageSelectionMenu item={line}>
          {(selectionActions) => (
            <View dataSet={MESSAGE_TEXT}>
              <MarkdownRenderer text={line.text} compact selectionActions={selectionActions} />
            </View>
          )}
        </MessageSelectionMenu>
      )}
    </View>
  );
}

/** What the voice sent to the agent: the request, which opens to the full text the agent got. */
export function VoiceTaskRow({ item, request }: { item: UserMessageItem; request: string }) {
  const { t } = useTranslation();
  const { isExpanded, toggle } = useRowDisclosure(item.id);
  const renderText = useCallback(
    () => (
      <Text selectable style={styles.sent} dataSet={MESSAGE_TEXT} testID="voice-task-text">
        {item.text}
      </Text>
    ),
    [item.text],
  );
  return (
    <View>
      <ThreadMarks messageId={item.id} />
      <ExpandableBadge
        testID="voice-task-row"
        icon={Mic}
        label={t("voiceCall.taskRow")}
        secondaryLabel={request.replace(/\s+/g, " ")}
        isExpanded={isExpanded}
        onToggle={toggle}
        renderDetails={renderText}
      />
    </View>
  );
}

const styles = StyleSheet.create((theme) => ({
  lines: {
    gap: theme.spacing[3],
    padding: theme.spacing[3],
  },
  line: {
    gap: theme.spacing[0.5],
  },
  speaker: {
    fontFamily: theme.fontFamily.ui,
    fontSize: theme.fontSize.xs,
    color: theme.colors.foregroundMuted,
  },
  text: {
    fontFamily: theme.fontFamily.ui,
    fontSize: theme.fontSize.base,
    lineHeight: Math.round(theme.fontSize.base * 1.5),
    color: theme.colors.foreground,
  },
  taskText: {
    fontFamily: theme.fontFamily.ui,
    fontSize: theme.fontSize.base,
    lineHeight: Math.round(theme.fontSize.base * 1.5),
    color: theme.colors.foregroundMuted,
  },
  sent: {
    fontFamily: theme.fontFamily.ui,
    fontSize: theme.fontSize.sm,
    lineHeight: Math.round(theme.fontSize.sm * 1.5),
    color: theme.colors.foregroundMuted,
    padding: theme.spacing[3],
  },
}));
