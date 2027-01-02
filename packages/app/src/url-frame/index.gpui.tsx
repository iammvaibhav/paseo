import { Text, View } from "react-native";
import type { UrlFrameProps } from "@getpaseo/plugin/client/ui";

// GPUI has no web engine to load the page.
export function UrlFrame({ testID }: UrlFrameProps) {
  return (
    <View testID={testID}>
      <Text>Web pages are not available in the GPUI build yet.</Text>
    </View>
  );
}
