import { useCallback, useMemo, useState } from "react";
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
import { isWeb } from "@/constants/platform";
import type { Theme } from "@/styles/theme";
import { ForkToggle } from "@/threads/fork-toggle";
import { useForkRefusal } from "@/threads/use-fork-refusal";
import { ThreadBox, type ThreadBoxMessage } from "@/threads/thread-box";
import { lineLabel, type ThreadLines } from "./lines";
import { FileThreadCard } from "./thread-view";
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
  range: ThreadLines;
  model: FileThreads;
  onClose(): void;
  onCreated?(thread: DocThread): void;
}) {
  const { t } = useTranslation();
  const [pickedId, setPickedId] = useState<string | null>(null);
  const { recipients } = model;
  const recipient = recipients.find((agent) => agent.agentId === pickedId) ?? recipients[0];
  const agentId = recipient?.agentId;
  // Where the cursor was before this box took it.
  const [before] = useState(() => (isWeb ? document.activeElement : null));
  const dismiss = useCallback(() => {
    onClose();
    if (before instanceof HTMLElement && before.isConnected) before.focus({ preventScroll: true });
  }, [before, onClose]);
  const forkRefusal = useForkRefusal(model.serverId, agentId, "chatThreads");
  const [wantsFork, setWantsFork] = useState(false);
  const asksFork = wantsFork && forkRefusal === null;
  const send = useCallback(
    async (body: string, options: { toFork: boolean }) => {
      const toFork = asksFork || options.toFork;
      const thread = agentId ? await model.create({ agentId, range, body, toFork }) : null;
      if (!thread) return false;
      onClose();
      onCreated?.(thread);
      return true;
    },
    [agentId, asksFork, model, onClose, onCreated, range],
  );
  const picker = useMemo(
    () =>
      recipient && (
        <View style={styles.leading}>
          {forkRefusal === null ? <ForkToggle value={asksFork} onChange={setWantsFork} /> : null}
          <RecipientPicker recipients={recipients} selected={recipient} onSelect={setPickedId} />
        </View>
      ),
    [asksFork, forkRefusal, recipient, recipients],
  );
  if (!recipient) {
    return (
      <FileThreadCard testID="file-thread-no-agent">
        <View style={styles.noAgent}>
          <Text style={styles.context}>{t("fileThreads.noAgent")}</Text>
          <Button size="sm" variant="ghost" onPress={onClose}>
            {t("common.actions.close")}
          </Button>
        </View>
      </FileThreadCard>
    );
  }
  return (
    <FileThreadCard testID="file-thread-new">
      <ThreadBox
        quote={null}
        title={lineLabel(range, t)}
        messages={NO_MESSAGES}
        progress={null}
        answeredByFork={asksFork}
        closed={false}
        autoFocus
        composerLeading={picker}
        forkRefusal={forkRefusal}
        onSend={send}
        onSendAgain={noop}
        onSetClosed={null}
        onDismiss={dismiss}
      />
    </FileThreadCard>
  );
}

const NO_MESSAGES: readonly ThreadBoxMessage[] = [];
const noop = () => {};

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
  leading: { flexDirection: "row", alignItems: "center", gap: theme.spacing[2], minWidth: 0 },
  noAgent: { padding: theme.spacing[3], gap: theme.spacing[2], alignItems: "flex-end" },
  context: {
    alignSelf: "stretch",
    color: theme.colors.foregroundMuted,
    fontSize: theme.fontSize.sm,
  },
  recipientTrigger: {
    flexShrink: 1,
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[1],
  },
  recipient: {
    flexShrink: 1,
    // The menu's trigger is a button element, which does not inherit the app's font.
    fontFamily: theme.fontFamily.ui,
    color: theme.colors.foreground,
    fontSize: theme.fontSize.sm,
  },
}));
