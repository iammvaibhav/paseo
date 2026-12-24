import type { PluginTheme } from "@getpaseo/plugin";
import { Icon } from "@getpaseo/plugin/client/ui";
import { Pressable } from "react-native";

const styles = { button: { padding: 6, borderRadius: 6 } };

export function IconButton(props: {
  icon: string;
  label: string;
  theme: PluginTheme;
  active?: boolean;
  onPress(): void;
}) {
  const { icon, label, theme, active, onPress } = props;
  const color = active ? theme.colors.accent : theme.colors.foregroundMuted;
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={label}
      hitSlop={6}
      onPress={onPress}
      style={styles.button}
    >
      <Icon name={icon} size={14} color={color} />
    </Pressable>
  );
}
