import { useCallback, useMemo } from "react";
import { Text, View } from "react-native";
import GitFork from "lucide-react-native/icons/git-fork";
import { useTranslation } from "react-i18next";
import { StyleSheet, withUnistyles } from "react-native-unistyles";
import { TOOLBAR_DISC_SIZE } from "@/components/ui/control-geometry";
import { PressHighlight } from "@/components/ui/press-highlight";
import { Shortcut } from "@/components/ui/shortcut";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { useShortcutKeys } from "@/keyboard";
import type { Theme } from "@/styles/theme";

const ThemedFork = withUnistyles(GitFork);
const mutedIcon = (theme: Theme) => ({ color: theme.colors.foregroundMuted });
const onIcon = (theme: Theme) => ({ color: theme.colors.foreground });

/** Who answers a new thread: off, the agent itself; on, a fork that leaves the agent alone. */
export function ForkToggle({
  value,
  onChange,
}: {
  value: boolean;
  onChange(value: boolean): void;
}) {
  const { t } = useTranslation();
  const toggle = useCallback(() => onChange(!value), [onChange, value]);
  const sendKeys = useShortcutKeys("paseo/thread.message-to-fork");
  const accessibilityState = useMemo(() => ({ checked: value }), [value]);
  return (
    <Tooltip delayDuration={500} enabledOnDesktop enabledOnMobile={false}>
      <TooltipTrigger asChild>
        <PressHighlight
          accessibilityRole="switch"
          accessibilityState={accessibilityState}
          accessibilityLabel={t("threads.forkToggle")}
          onPress={toggle}
          style={[styles.toggle, value && styles.toggleOn]}
          testID="thread-fork-toggle"
        >
          <ThemedFork size={14} uniProps={value ? onIcon : mutedIcon} />
          <Text style={[styles.label, value && styles.labelOn]} numberOfLines={1}>
            {value ? t("threads.forkAnswers") : t("threads.fork")}
          </Text>
        </PressHighlight>
      </TooltipTrigger>
      <TooltipContent side="bottom" align="start" offset={8} maxWidth={260}>
        <View style={styles.tooltipContent}>
          <Text style={styles.tooltip}>
            {value ? t("threads.forkOnHint") : t("threads.forkOffHint")}
          </Text>
          {sendKeys ? (
            <View style={styles.shortcut}>
              <Text style={styles.label}>{t("threads.forkSend")}</Text>
              <Shortcut chord={sendKeys} />
            </View>
          ) : null}
        </View>
      </TooltipContent>
    </Tooltip>
  );
}

const styles = StyleSheet.create((theme) => ({
  toggle: {
    alignSelf: "flex-start",
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[1.5],
    height: TOOLBAR_DISC_SIZE,
    paddingHorizontal: theme.spacing[2],
    // The glyph, not the pill, stands on the text's edge.
    marginLeft: -theme.spacing[2],
    borderRadius: theme.borderRadius.full,
  },
  toggleOn: { backgroundColor: theme.colors.surface3, marginLeft: 0 },
  label: { color: theme.colors.foregroundMuted, fontSize: theme.fontSize.sm },
  labelOn: { color: theme.colors.foreground },
  tooltipContent: { gap: theme.spacing[2] },
  tooltip: { color: theme.colors.foreground, fontSize: theme.fontSize.sm },
  shortcut: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: theme.spacing[2],
  },
}));
