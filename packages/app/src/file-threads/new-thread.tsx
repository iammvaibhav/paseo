import { useCallback, useState } from "react";
import { Text, View } from "react-native";
import ChevronDown from "lucide-react-native/icons/chevron-down";
import { useTranslation } from "react-i18next";
import { StyleSheet, withUnistyles } from "react-native-unistyles";
import type { DocThread, DocThreadRecipient } from "@getpaseo/protocol/doc-threads/types";
import { Button } from "@/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { InlineReviewEditor } from "@/review/surface";
import type { Theme } from "@/styles/theme";
import { lineLabel, type LineRange } from "./lines";
import type { FileThreads } from "./use-file-threads";

const ThemedChevron = withUnistyles(ChevronDown);
const mutedIcon = (theme: Theme) => ({ color: theme.colors.foregroundMuted });

/** Writes the first comment of a thread and picks the agent that answers it. */
export function NewFileThread({
  range,
  model,
  onClose,
  onCreated,
}: {
  range: LineRange;
  model: FileThreads;
  onClose(): void;
  onCreated?(thread: DocThread): void;
}) {
  const { t } = useTranslation();
  const [body, setBody] = useState("");
  const [pickedId, setPickedId] = useState<string | null>(null);
  const { recipients } = model;
  const recipient = recipients.find((agent) => agent.agentId === pickedId) ?? recipients[0];
  const agentId = recipient?.agentId;
  const save = useCallback(
    async (text: string) => {
      const thread = agentId ? await model.create({ agentId, range, body: text }) : null;
      if (!thread) return;
      onClose();
      onCreated?.(thread);
    },
    [agentId, model, onClose, onCreated, range],
  );
  if (!recipient) {
    return (
      <View style={styles.card} testID="file-thread-no-agent">
        <Text style={styles.context}>{t("fileThreads.noAgent")}</Text>
        <View style={styles.actions}>
          <Button size="sm" variant="ghost" onPress={onClose}>
            {t("common.actions.close")}
          </Button>
        </View>
      </View>
    );
  }
  return (
    <View style={styles.newThread} testID="file-thread-new">
      <View style={styles.newHeader}>
        <Text style={styles.context}>{lineLabel(range, t)}</Text>
        <RecipientPicker recipients={recipients} selected={recipient} onSelect={setPickedId} />
      </View>
      <InlineReviewEditor
        body={body}
        onChangeBody={setBody}
        onCancel={onClose}
        onSave={save}
        testID="file-thread-new-editor"
      />
    </View>
  );
}

function RecipientPicker({
  recipients,
  selected,
  onSelect,
}: {
  recipients: readonly DocThreadRecipient[];
  selected: DocThreadRecipient;
  onSelect(agentId: string): void;
}) {
  const { t } = useTranslation();
  const label = t("fileThreads.to", { agent: selected.title });
  if (recipients.length < 2) {
    return (
      <Text style={styles.recipient} numberOfLines={1}>
        {label}
      </Text>
    );
  }
  return (
    <DropdownMenu compactMode="sheet">
      <DropdownMenuTrigger
        style={styles.recipientTrigger}
        accessibilityLabel={t("fileThreads.chooseAgent")}
        testID="file-thread-recipient"
      >
        <Text style={styles.recipient} numberOfLines={1}>
          {label}
        </Text>
        <ThemedChevron size={14} uniProps={mutedIcon} />
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" sheetTitle={t("fileThreads.chooseAgent")}>
        {recipients.map((recipient) => (
          <RecipientOption
            key={recipient.agentId}
            recipient={recipient}
            selected={recipient.agentId === selected.agentId}
            onSelect={onSelect}
          />
        ))}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

function RecipientOption({
  recipient,
  selected,
  onSelect,
}: {
  recipient: DocThreadRecipient;
  selected: boolean;
  onSelect(agentId: string): void;
}) {
  const select = useCallback(() => onSelect(recipient.agentId), [onSelect, recipient.agentId]);
  return (
    <DropdownMenuItem
      selected={selected}
      onSelect={select}
      testID={`file-thread-recipient-${recipient.agentId}`}
    >
      {recipient.title}
    </DropdownMenuItem>
  );
}

const styles = StyleSheet.create((theme) => ({
  card: {
    backgroundColor: theme.colors.surface1,
    borderWidth: theme.borderWidth[1],
    borderColor: theme.colors.border,
    borderRadius: theme.borderRadius.lg,
    paddingHorizontal: theme.spacing[3],
    paddingVertical: theme.spacing[2],
    gap: theme.spacing[2],
  },
  newThread: { gap: theme.spacing[1] },
  newHeader: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: theme.spacing[2],
    paddingHorizontal: theme.spacing[1],
  },
  context: {
    flexShrink: 1,
    color: theme.colors.foregroundMuted,
    fontSize: theme.fontSize.sm,
  },
  actions: { flexDirection: "row", justifyContent: "flex-end", gap: theme.spacing[2] },
  recipientTrigger: {
    flexShrink: 1,
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[1],
  },
  recipient: {
    flexShrink: 1,
    color: theme.colors.foreground,
    fontSize: theme.fontSize.sm,
  },
}));
