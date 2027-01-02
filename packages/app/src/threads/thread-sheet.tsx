import { useCallback, useMemo } from "react";
import { useTranslation } from "react-i18next";
import { AdaptiveModalSheet } from "@/components/adaptive-modal-sheet";
import { useIsCompactFormFactor } from "@/constants/layout";
import { ThreadSheetMode } from "./thread-box";
import { ChatThreadBox } from "./chat-thread-box";
import { takesCursor, useChatThreads } from "./context";

const SHEET_BODY = { padding: 0 };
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
  const compact = useIsCompactFormFactor();
  const header = useMemo(() => ({ title: t("threads.one"), compact }), [compact, t]);
  return (
    <AdaptiveModalSheet
      visible={box !== undefined}
      header={header}
      scrollable={!compact}
      desktopHeight={undefined}
      contentStyle={compact ? SHEET_BODY : undefined}
      onClose={close}
      testID="thread-sheet"
    >
      {chat && box ? (
        <ThreadSheetMode.Provider value={compact}>
          <ChatThreadBox
            key={box.key}
            chat={chat}
            box={box}
            autoFocus={takesCursor(chat, box)}
            closeSheet={close}
          />
        </ThreadSheetMode.Provider>
      ) : null}
    </AdaptiveModalSheet>
  );
}
