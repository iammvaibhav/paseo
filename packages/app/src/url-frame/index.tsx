import { useCallback, useMemo, useRef } from "react";
import { StyleSheet } from "react-native";
import { WebView } from "react-native-webview";
import type { ShouldStartLoadRequest } from "react-native-webview/lib/WebViewTypes";
import type { UrlFrameProps } from "@getpaseo/plugin/client/ui";
import { useRetainedPanelActive } from "@/components/retained-panel";
import { openExternalUrl } from "@/utils/open-external-url";

export function UrlFrame({ url, title, testID, fallback }: UrlFrameProps) {
  // Native keeps hidden panels mounted; a page should not load before it is on screen.
  const active = useRetainedPanelActive();
  const shown = useRef(active);
  const source = useMemo(() => ({ uri: url }), [url]);
  if (active) shown.current = true;

  const handleShouldStartLoad = useCallback(
    (request: ShouldStartLoadRequest) => {
      // Android does not report the frame, so only an explicit `true` is a page change.
      if (request.isTopFrame !== true) return true;
      if (new URL(request.url).origin === new URL(url).origin) return true;
      void openExternalUrl(request.url);
      return false;
    },
    [url],
  );

  const renderError = useMemo(() => (fallback ? () => fallback : undefined), [fallback]);

  if (!shown.current) return null;
  return (
    <WebView
      source={source}
      accessibilityLabel={title}
      testID={testID}
      style={styles.frame}
      onShouldStartLoadWithRequest={handleShouldStartLoad}
      renderError={renderError}
      setSupportMultipleWindows={false}
      allowsInlineMediaPlayback
      nestedScrollEnabled
    />
  );
}

const styles = StyleSheet.create({
  frame: { flex: 1, backgroundColor: "transparent" },
});
