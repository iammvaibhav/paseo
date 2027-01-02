import { Text, View } from "react-native";
import { StyleSheet } from "react-native-unistyles";
import { Button } from "@/components/ui/button";

/** A list or pane with nothing to show: what that means, and the one thing to do about it. */
export function TopicsNotice({
  title,
  detail,
  action,
  onAction,
  testID,
}: {
  title: string;
  detail?: string;
  action?: string;
  onAction?: () => void;
  testID: string;
}) {
  return (
    <View style={styles.notice} testID={testID}>
      <View style={styles.text}>
        <Text style={styles.title} accessibilityRole="header">
          {title}
        </Text>
        {detail ? <Text style={styles.detail}>{detail}</Text> : null}
      </View>
      {action && onAction ? (
        <Button variant="secondary" onPress={onAction} testID={`${testID}-action`}>
          {action}
        </Button>
      ) : null}
    </View>
  );
}

const TEXT_MAX_WIDTH = 320;
const LINE_RATIO = 1.45;

const styles = StyleSheet.create((theme) => ({
  notice: {
    alignItems: "flex-start",
    gap: theme.spacing[4],
    paddingHorizontal: theme.spacing[2] + theme.spacing[3],
    paddingVertical: theme.spacing[8],
  },
  text: {
    gap: theme.spacing[1],
    maxWidth: TEXT_MAX_WIDTH,
  },
  title: {
    color: theme.colors.foreground,
    fontSize: theme.fontSize.base,
  },
  detail: {
    color: theme.colors.foregroundMuted,
    fontSize: theme.fontSize.base,
    lineHeight: Math.round(theme.fontSize.base * LINE_RATIO),
  },
}));
