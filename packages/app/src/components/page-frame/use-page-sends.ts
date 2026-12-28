import { useCallback, useMemo, useRef, useState } from "react";
import {
  PAGE_HOST_SOURCE,
  type PageHostSendResultMessage,
  type PageSending,
  type PageSendMessage,
} from "@getpaseo/protocol/page/kit";
import type { PageFrameProps } from "./types";

function createKey(): string {
  return Array.from({ length: 4 }, () => Math.random().toString(36).slice(2)).join("");
}

/**
 * `paseo.send` of the page in a frame. The page's document carries a key, so nothing else that
 * loads in the frame can send: not a URL page, nor a site the page went to.
 */
export function usePageSends(
  source: PageFrameProps["source"],
  onSend: PageFrameProps["onSend"],
  reply: (message: PageHostSendResultMessage) => void,
): { sending: PageSending | undefined; receiveSend: (message: PageSendMessage) => void } {
  const canSend = source.kind === "html" && onSend !== undefined;
  const [key] = useState(createKey);
  const sending = useMemo(() => (canSend ? { key } : undefined), [canSend, key]);
  const onSendRef = useRef(onSend);
  onSendRef.current = onSend;
  const replyRef = useRef(reply);
  replyRef.current = reply;
  const receiveSend = useCallback(
    async (message: PageSendMessage) => {
      if (!sending || message.key !== sending.key) return;
      const result = await onSendRef.current?.({ data: message.data, label: message.label });
      if (!result) return;
      replyRef.current({
        source: PAGE_HOST_SOURCE,
        type: "send-result",
        id: message.id,
        ...result,
      });
    },
    [sending],
  );
  return { sending, receiveSend };
}
