import { useCallback, useMemo } from "react";
import { Text, View } from "react-native";
import Check from "lucide-react-native/icons/check";
import GitFork from "lucide-react-native/icons/git-fork";
import { useTranslation } from "react-i18next";
import { StyleSheet, withUnistyles } from "react-native-unistyles";
import type { DocThreadState } from "@getpaseo/protocol/doc-threads/state";
import { ToolbarButton } from "@/components/ui/pane-content-toolbar";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import {
  ComposerTrackActions,
  ComposerTrackMark,
  ComposerTrackPill,
  ComposerTrackRow,
  type ComposerTrackPillSegment,
} from "@/composer/tracks";
import { useIsCompactFormFactor } from "@/constants/layout";
import { isNative } from "@/constants/platform";
import type { ArchiveFinishedStatus } from "@/subagents";
import { ArchiveFinishedRow } from "@/subagents/track";
import type { Theme } from "@/styles/theme";

const ThemedCheck = withUnistyles(Check);
const ThemedFork = withUnistyles(GitFork);
const mutedIcon = (theme: Theme) => ({ color: theme.colors.foregroundMuted });

export interface ThreadListItem {
  id: string;
  /** The first message. */
  title: string;
  /** What the thread is about: the start of the selection, a page, or a line of a file. */
  place: string;
  state: DocThreadState;
  answeredByFork: boolean;
}

/** The open threads of a chat, as a pill above the composer. Hidden when there are none. */
export function ThreadList({
  threads,
  onOpen,
  onClose,
  finishedCount,
  archiveFinishedStatus,
  onArchiveFinished,
}: {
  threads: readonly ThreadListItem[];
  onOpen(threadId: string): void;
  onClose(threadId: string): void;
  /** How many of the threads `onArchiveFinished` covers. */
  finishedCount: number;
  archiveFinishedStatus: ArchiveFinishedStatus;
  onArchiveFinished(): void;
}) {
  const { t } = useTranslation();
  const label = t("threads.pill", { count: threads.length });
  const segments = useMemo((): ComposerTrackPillSegment[] => {
    const has = (state: ThreadListItem["state"]) => threads.some((item) => item.state === state);
    if (has("running")) return [{ bucket: "running", text: label }];
    if (has("failed")) return [{ bucket: "failed", text: label }];
    return [{ bucket: has("unread") ? "attention" : null, text: label }];
  }, [label, threads]);
  if (threads.length === 0) return null;
  return (
    <ComposerTrackPill testID="thread-list" segments={segments} panelTitle={t("threads.title")}>
      {finishedCount > 0 || archiveFinishedStatus.kind === "failed" ? (
        <ComposerTrackActions>
          <ArchiveFinishedRow
            label={t("threads.archiveFinishedAction")}
            testIDPrefix="thread-list"
            status={archiveFinishedStatus}
            closesOnSelect={finishedCount === threads.length}
            onPress={onArchiveFinished}
          />
        </ComposerTrackActions>
      ) : null}
      {threads.map((item) => (
        <ThreadRow key={item.id} item={item} onOpen={onOpen} onClose={onClose} />
      ))}
    </ComposerTrackPill>
  );
}

function ThreadRow({
  item,
  onOpen,
  onClose,
}: {
  item: ThreadListItem;
  onOpen(threadId: string): void;
  onClose(threadId: string): void;
}) {
  const { t } = useTranslation();
  const isCompact = useIsCompactFormFactor();
  const open = useCallback(() => onOpen(item.id), [item.id, onOpen]);
  const close = useCallback(() => onClose(item.id), [item.id, onClose]);
  return (
    <ComposerTrackRow
      onPress={open}
      accessibilityLabel={item.title}
      testID={`thread-row-${item.id}`}
    >
      {({ active }) => (
        <>
          <ThreadDot state={item.state} />
          <View style={styles.text}>
            <Text style={styles.title} numberOfLines={1}>
              {item.title}
            </Text>
            <Text style={styles.place} numberOfLines={1}>
              {item.place}
            </Text>
          </View>
          {item.answeredByFork ? <ThemedFork size={12} uniProps={mutedIcon} /> : null}
          <View style={active || isNative || isCompact ? undefined : styles.hidden}>
            <ToolbarButton label={t("threads.close")} onPress={close} tooltipSide="top">
              <ThemedCheck size={14} uniProps={mutedIcon} />
            </ToolbarButton>
          </View>
        </>
      )}
    </ComposerTrackRow>
  );
}

/** Green has two meanings, so its tooltip says which one it is. */
function ThreadDot({ state }: { state: DocThreadState }) {
  const { t } = useTranslation();
  const mark = (
    <View style={styles.mark} testID={`thread-dot-${state}`} collapsable={false}>
      <ComposerTrackMark bucket={BUCKETS[state]} />
    </View>
  );
  if (state !== "unread" && state !== "open") return mark;
  return (
    <Tooltip>
      <TooltipTrigger asChild>{mark}</TooltipTrigger>
      <TooltipContent side="left">
        <Text style={styles.tooltip}>
          {state === "open" ? t("threads.dotOpen") : t("threads.dotUnread")}
        </Text>
      </TooltipContent>
    </Tooltip>
  );
}

const BUCKETS = {
  running: "running",
  unread: "attention",
  open: "attention",
  failed: "failed",
  read: null,
} as const;

const styles = StyleSheet.create((theme) => ({
  // As high as the row, so that the small dot is easy to point at.
  mark: { width: 14, alignSelf: "stretch", alignItems: "center", justifyContent: "center" },
  tooltip: { color: theme.colors.foreground, fontSize: theme.fontSize.sm },
  text: { flex: 1, minWidth: 0, gap: 1, paddingVertical: theme.spacing[1] },
  title: { color: theme.colors.foreground, fontSize: theme.fontSize.base },
  place: { color: theme.colors.foregroundMuted, fontSize: theme.fontSize.sm },
  hidden: { opacity: 0 },
}));
