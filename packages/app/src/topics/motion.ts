import { Platform } from "react-native";
import { FadeIn, ReduceMotion } from "react-native-reanimated";
import { useResourceSaver } from "@/hooks/use-resource-saver";

// Entering animations stay off on Android: react-native-reanimated#8422, see agent-stream/view.tsx.
const fade =
  Platform.OS === "android" ? undefined : FadeIn.duration(160).reduceMotion(ReduceMotion.System);

/** The short fade of something that just changed place or content. */
export function useTopicFade() {
  return useResourceSaver() ? undefined : fade;
}
