import { useIsFocused } from "expo-router/react-navigation";
import { useCallback, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { View } from "react-native";
import { StyleSheet } from "react-native-unistyles";
import { WatchesList } from "@/agent-watches/watches-list";
import { MenuHeader } from "@/components/headers/menu-header";
import { HostRouteBootstrapBoundary } from "@/components/host-route-bootstrap-boundary";
import { SearchField } from "@/components/ui/search-field";
import type { EditingTextInputHandle } from "@/components/ui/text-input";
import { usePaneFindShortcut } from "@/pane-find";

export default function WatchesRoute() {
  const { t } = useTranslation();
  const isFocused = useIsFocused();
  const [query, setQuery] = useState("");
  const search = useRef<EditingTextInputHandle>(null);
  const focusSearch = useCallback(() => {
    if (!search.current) return false;
    search.current.focus();
    return true;
  }, []);
  usePaneFindShortcut({ active: isFocused, onShortcut: focusSearch });
  return (
    <HostRouteBootstrapBoundary>
      <View style={styles.screen} testID="watches-screen">
        <MenuHeader title={t("watches.title")} borderless />
        <View style={styles.column}>
          <View style={styles.search}>
            <SearchField
              ref={search}
              value={query}
              onChangeText={setQuery}
              placeholder={t("common.placeholders.search")}
              clearAccessibilityLabel={t("shell.commandCenter.clearSearch")}
              clearOnEscape
              fullWidth
              testID="watches-search"
              clearTestID="watches-search-clear"
            />
          </View>
          {isFocused ? <WatchesList query={query} /> : null}
        </View>
      </View>
    </HostRouteBootstrapBoundary>
  );
}

const styles = StyleSheet.create((theme) => ({
  screen: { flex: 1, backgroundColor: theme.colors.surface0 },
  column: { flex: 1, width: "100%", maxWidth: 760, alignSelf: "center" },
  search: { paddingHorizontal: theme.spacing[3], paddingVertical: theme.spacing[2] },
}));
