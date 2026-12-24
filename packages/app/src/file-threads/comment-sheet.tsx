import { useMemo } from "react";
import { View } from "react-native";
import { useTranslation } from "react-i18next";
import { StyleSheet } from "react-native-unistyles";
import { AdaptiveModalSheet } from "@/components/adaptive-modal-sheet";
import { ThreadView } from "@/threads/thread-view";
import { lineLabel, rangeOf } from "./lines";
import { NewFileThread } from "./new-thread";
import type { FileComments } from "./use-file-comments";

/**
 * The comments of the pressed line, for a source view that cannot lay them out
 * between its lines (native): its threads, or a new one when it has none.
 */
export function FileCommentSheet({ comments }: { comments: FileComments }) {
  const { t } = useTranslation();
  const { composing, visible, model, cancelCompose } = comments;
  const title = composing ? lineLabel(composing, t) : "";
  const header = useMemo(() => ({ title }), [title]);
  if (!composing) return null;
  const threads = visible.filter((thread) => rangeOf(thread).endLine === composing.endLine);
  return (
    <AdaptiveModalSheet
      visible
      header={header}
      onClose={cancelCompose}
      snapPoints={SNAP_POINTS}
      testID="file-comment-sheet"
    >
      <View style={styles.threads}>
        {threads.length > 0 ? (
          threads.map((thread) => <ThreadView key={thread.id} thread={thread} actions={model} />)
        ) : (
          <NewFileThread range={composing} model={model} onClose={cancelCompose} />
        )}
      </View>
    </AdaptiveModalSheet>
  );
}

const SNAP_POINTS = ["60%", "92%"];

const styles = StyleSheet.create((theme) => ({
  threads: { gap: theme.spacing[3] },
}));
