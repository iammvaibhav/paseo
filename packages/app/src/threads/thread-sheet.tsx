import { useCallback, useMemo } from "react";
import { useTranslation } from "react-i18next";
import { AdaptiveModalSheet } from "@/components/adaptive-modal-sheet";
import { ChatThreadBox } from "./chat-thread-box";
import { useChatThreads } from "./context";

/** The open thread on a phone, where nothing floats beside the text. */
export function ThreadSheet() {
  const { t } = useTranslation();
  const chat = useChatThreads();
  const setOpen = chat?.setOpen;
  const close = useCallback(() => setOpen?.(null), [setOpen]);
  const header = useMemo(() => ({ title: t("threads.one") }), [t]);
  return (
    <AdaptiveModalSheet
      visible={Boolean(chat?.open)}
      header={header}
      onClose={close}
      testID="thread-sheet"
    >
      {chat ? <ChatThreadBox chat={chat} /> : null}
    </AdaptiveModalSheet>
  );
}
