import { useCallback, useMemo, useState, type ReactElement } from "react";
import { View } from "react-native";
import { StyleSheet, withUnistyles } from "react-native-unistyles";
import PanelRightClose from "lucide-react-native/icons/panel-right-close";
import PanelRightOpen from "lucide-react-native/icons/panel-right-open";
import type { Theme } from "@/styles/theme";
import { MenuHeader } from "@/components/headers/menu-header";
import { HeaderToggleButton } from "@/components/headers/header-toggle-button";
import { useIsCompactFormFactor } from "@/constants/layout";
import { InspectorRail } from "@/mission-control/inspector-rail";
import { useHosts } from "@/runtime/host-runtime";
import { useHostFeature } from "@/runtime/host-features";
import { MissionControlBoard } from "@/screens/mission-control/board";
import { useMissionControlActive } from "@/screens/mission-control/focus-context";
import { MissionControlInspector } from "@/screens/mission-control/inspector";
import { useInspectorStore } from "@/screens/mission-control/inspector-store";

const ThemedPanelRightClose = withUnistyles(PanelRightClose);
const ThemedPanelRightOpen = withUnistyles(PanelRightOpen);
const foregroundMapping = (theme: Theme) => ({ color: theme.colors.foreground });
const foregroundMutedMapping = (theme: Theme) => ({ color: theme.colors.foregroundMuted });
const NO_KEYS: string[] = [];

function InspectorToggle({ collapsed, onToggle }: { collapsed: boolean; onToggle: () => void }) {
  const toggleState = useMemo(() => ({ expanded: !collapsed }), [collapsed]);
  const label = collapsed ? "Expand inspector" : "Collapse inspector";
  const Icon = collapsed ? ThemedPanelRightOpen : ThemedPanelRightClose;
  return (
    <HeaderToggleButton
      onPress={onToggle}
      tooltipLabel={label}
      tooltipKeys={NO_KEYS}
      tooltipSide="bottom"
      accessibilityRole="button"
      accessibilityLabel={label}
      accessibilityState={toggleState}
      testID="mission-control-inspector-collapse-toggle"
    >
      {({ hovered, pressed }) => (
        <Icon
          size={16}
          uniProps={hovered || pressed ? foregroundMapping : foregroundMutedMapping}
        />
      )}
    </HeaderToggleButton>
  );
}

export function MissionControlScreen(): ReactElement {
  const isFocused = useMissionControlActive();
  const isCompact = useIsCompactFormFactor();
  const hosts = useHosts();
  const [collapsed, setCollapsed] = useState(false);
  const toggle = useCallback(() => setCollapsed((current) => !current), []);
  const enabled = useHostFeature(hosts[0]?.serverId ?? null, "missionControlV3");
  const target = useInspectorStore((state) => state.target);
  const inspector =
    enabled && target ? <MissionControlInspector target={target} isFocused={isFocused} /> : null;
  const headerAction = useMemo(
    () => (enabled && target ? <InspectorToggle collapsed={collapsed} onToggle={toggle} /> : null),
    [collapsed, enabled, target, toggle],
  );
  if (isCompact && inspector) return <View style={styles.container}>{inspector}</View>;
  return (
    <View style={styles.container}>
      <MenuHeader title="Mission Control" rightContent={headerAction} />
      <View style={styles.body}>
        <View style={styles.boardColumn}>
          <MissionControlBoard testID="mission-control-board" />
        </View>
        {inspector && !collapsed ? (
          <InspectorRail flexFill={false}>{inspector}</InspectorRail>
        ) : null}
      </View>
    </View>
  );
}

const styles = StyleSheet.create((theme) => ({
  container: { flex: 1, backgroundColor: theme.colors.surface0 },
  body: { flex: 1, flexDirection: "row" },
  boardColumn: { flex: 1, minWidth: 0 },
}));
