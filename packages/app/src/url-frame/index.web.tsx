import type { CSSProperties } from "react";
import type { UrlFrameProps } from "@getpaseo/plugin/client/ui";

// The page is a real app on another origin: it keeps its own storage and dialogs, and its links
// open in the reader's browser.
const SANDBOX =
  "allow-scripts allow-same-origin allow-forms allow-modals allow-downloads allow-popups allow-popups-to-escape-sandbox";

const style: CSSProperties = {
  display: "block",
  flex: 1,
  width: "100%",
  minHeight: 0,
  border: 0,
};

function isOwnOrigin(url: string): boolean {
  return new URL(url, window.location.href).origin === window.location.origin;
}

export function UrlFrame({ url, title, testID }: UrlFrameProps) {
  // allow-same-origin on the app's own origin would hand the page this document.
  if (isOwnOrigin(url)) return null;
  return (
    <iframe
      src={url}
      title={title}
      data-testid={testID}
      sandbox={SANDBOX}
      allow="clipboard-read; clipboard-write; fullscreen"
      referrerPolicy="no-referrer"
      style={style}
    />
  );
}
