import { useEffect } from "react";
import { useTranslation } from "react-i18next";
import { Text, View } from "react-native";
import { StyleSheet } from "react-native-unistyles";
import { placeOf } from "@/threads/chat-thread-box";
import { useChatThreads, usePagePlaces } from "@/threads/context";
import { ThreadTranscript } from "@/threads/thread-box";
import { revealQuote } from "@/threads/thread-reveal.web";
import { ThreadSurface } from "@/threads/thread-surface";
import type { ThreadLayerProps } from "@/threads/thread-layer-props";

const SCROLLER = { overflowY: "auto", overscrollBehavior: "contain", minHeight: 0 } as const;

/** Use the existing chat subscription only for the selected box. Never mount its read observer or composer. */
export function ThreadPreview({
  threadId,
  getRoot,
  getStream,
}: {
  threadId: string;
  getRoot(): HTMLElement | null;
  getStream(): Omit<ThreadLayerProps, "children">;
}) {
  const { t } = useTranslation();
  const chat = useChatThreads();
  const pages = usePagePlaces();
  const thread = chat?.threads.find((candidate) => candidate.id === threadId);
  const subject = thread?.subject;
  const itemId = subject?.itemId;
  useEffect(() => {
    if (!chat || !thread || !subject || !itemId) return;
    const abort = new AbortController();
    const { anchor } = thread;
    // The answer is still useful if a rewind removed the anchor.
    void revealQuote({
      root: getRoot(),
      agentId: chat.agentId,
      serverId: chat.serverId,
      getStream,
      subject,
      anchor,
      signal: abort.signal,
      findInPage: () => pages?.find(itemId, threadId, anchor) ?? null,
      isPagePending: () => subject.kind === "page" && pages?.isPending(itemId) === true,
    }).catch((error: unknown) => {
      if (!abort.signal.aborted) console.warn("[Chat find] Could not show thread anchor", error);
    });
    return () => abort.abort();
    // A live answer must not scroll the chat back to this selection.
    // oxlint-disable-next-line react-hooks/exhaustive-deps
  }, [threadId, itemId, getRoot, getStream, pages]);
  if (!thread) return null;
  return (
    <View style={styles.frame}>
      <ThreadSurface>
        <View style={styles.box} testID="thread-box">
          <Text style={styles.title} numberOfLines={1}>
            {thread.status === "resolved" ? `${t("threads.closed")} · ` : ""}
            {placeOf(thread, t)}
          </Text>
          <div data-find-thread={threadId} style={SCROLLER}>
            <View style={styles.messages}>
              <ThreadTranscript messages={thread.messages} forFind />
            </View>
          </div>
        </View>
      </ThreadSurface>
    </View>
  );
}

const styles = StyleSheet.create((theme) => ({
  frame: { width: 0, minWidth: "100%", flexShrink: 1, minHeight: 0, marginTop: theme.spacing[2] },
  box: { flexShrink: 1, minHeight: 0, padding: theme.spacing[3], gap: theme.spacing[2] },
  messages: { gap: theme.spacing[3], paddingHorizontal: theme.spacing[2] },
  title: { color: theme.colors.foregroundMuted, fontSize: theme.fontSize.sm },
}));
