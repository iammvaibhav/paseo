import { useCallback, useMemo } from "react";
import { useTranslation } from "react-i18next";
import { AdaptiveModalSheet } from "@/components/adaptive-modal-sheet";
import { ChatThreadBox } from "./chat-thread-box";
import { takesCursor, useChatThreads } from "./context";

/** The active thread on a phone, where nothing floats beside the text. */
export function ThreadSheet() {
  const { t } = useTranslation();
  const chat = useChatThreads();
  const box = chat?.boxes.find(({ key }) => key === chat.activeKey);
  const minimise = chat?.minimise;
  const key = box?.key;
  const close = useCallback(() => {
    if (key) minimise?.(key);
  }, [key, minimise]);
  const header = useMemo(() => ({ title: t("threads.one") }), [t]);
  return (
    <AdaptiveModalSheet
      visible={box !== undefined}
      header={header}
      onClose={close}
      testID="thread-sheet"
    >
      {chat && box ? (
        <ChatThreadBox
          key={box.key}
          chat={chat}
          box={box}
          autoFocus={takesCursor(chat, box)}
          closeSheet={close}
        />
      ) : null}
    </AdaptiveModalSheet>
  );
}
