import { Text, View } from "react-native";
import { StyleSheet } from "react-native-unistyles";
import { sidebarGroupStyles } from "@/components/sidebar/sidebar-group-header";

/** A bucket heading of the agent view, also used for the search bar's Archived section. */
export function SidebarAgentViewSectionHeader({
  title,
  count,
  testID,
}: {
  title: string;
  count: number;
  testID: string;
}) {
  return (
    <View style={[sidebarGroupStyles.header, styles.sectionHeader]} testID={testID}>
      <Text style={sidebarGroupStyles.name} numberOfLines={1}>
        {title}
      </Text>
      <Text style={styles.sectionCount} numberOfLines={1}>
        {count}
      </Text>
    </View>
  );
}

// A bucket heading is the agent view's group header: it takes the workspaces view's group header
// shape (sidebarGroupStyles), so a bucket starts and ends where a project does.
const styles = StyleSheet.create((theme) => ({
  sectionHeader: {
    justifyContent: "space-between",
  },
  sectionCount: {
    color: theme.colors.foregroundExtraMuted,
    fontSize: theme.fontSize.sm,
    fontWeight: theme.fontWeight.normal,
    flexShrink: 0,
  },
}));
