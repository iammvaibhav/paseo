import { useCallback, useMemo } from "react";
import { Text } from "react-native";
import MessageSquare from "lucide-react-native/icons/message-square";
import { useTranslation } from "react-i18next";
import { StyleSheet, withUnistyles } from "react-native-unistyles";
import type { DocThread } from "@getpaseo/protocol/doc-threads/types";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import type { Theme } from "@/styles/theme";
import { lineLabel, rangeOf } from "./lines";

const ThemedMessage = withUnistyles(MessageSquare);
const mutedIcon = (theme: Theme) => ({ color: theme.colors.foregroundMuted });

/**
 * Every thread of the file, in the file's toolbar. Picking one shows it at its
 * line; it is the only way to a resolved thread, and to one from the Preview.
 */
export function FileThreadMenu({
  threads,
  onShow,
}: {
  threads: readonly DocThread[];
  onShow(thread: DocThread): void;
}) {
  const { t } = useTranslation();
  const ordered = useMemo(
    () =>
      [...threads].sort(
        (left, right) =>
          Number(left.status === "resolved") - Number(right.status === "resolved") ||
          rangeOf(left).startLine - rangeOf(right).startLine,
      ),
    [threads],
  );
  if (ordered.length === 0) return null;
  const open = threads.filter((thread) => thread.status === "open").length;
  const label = t("fileThreads.count", { count: open });
  return (
    <DropdownMenu compactMode="sheet">
      <DropdownMenuTrigger
        style={styles.trigger}
        accessibilityLabel={label}
        testID="file-thread-menu"
      >
        <ThemedMessage size={14} uniProps={mutedIcon} />
        <Text style={styles.count}>{open}</Text>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" sheetTitle={label} maxHeight={360}>
        {ordered.map((thread) => (
          <ThreadOption key={thread.id} thread={thread} onShow={onShow} />
        ))}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

function ThreadOption({ thread, onShow }: { thread: DocThread; onShow(thread: DocThread): void }) {
  const { t } = useTranslation();
  const show = useCallback(() => onShow(thread), [onShow, thread]);
  const state = threadStateLabel(thread, t);
  const line = lineLabel(rangeOf(thread), t);
  return (
    <DropdownMenuItem
      onSelect={show}
      description={state ? `${line} · ${state}` : line}
      testID={`file-thread-option-${thread.id}`}
    >
      {thread.messages[0]?.body.split("\n")[0] ?? ""}
    </DropdownMenuItem>
  );
}

function threadStateLabel(thread: DocThread, t: (key: string) => string): string | null {
  if (thread.status === "resolved") return t("fileThreads.resolved");
  if (thread.placement?.outdated) return t("fileThreads.outdated");
  return null;
}

const styles = StyleSheet.create((theme) => ({
  trigger: { flexDirection: "row", alignItems: "center", gap: theme.spacing[1] },
  count: { color: theme.colors.foregroundMuted, fontSize: theme.fontSize.sm },
}));
