import type { ReactNode } from "react";
import { View } from "react-native";
import { useTranslation } from "react-i18next";
import {
  SidebarSectionBody,
  SidebarSectionHeader,
} from "@/components/sidebar/sidebar-section-header";
import type { SidebarItemKind } from "@/components/sidebar/sidebar-metrics";
import { useSidebarCollapsedSectionsStore } from "@/stores/sidebar-collapsed-sections-store";

/**
 * The sidebar's Pinned section: its heading, collapse state and spacing. The agent view and both
 * workspaces groupings render this one component, so switching views leaves the section exactly
 * where and how it was. Each view passes its own rows.
 *
 * Folded, the section shows only `peek`: the open workspace's row when it is pinned, as every
 * folded sidebar section does.
 */
export function SidebarPinnedSection({
  children,
  peek = null,
  last = "row",
  testID = "sidebar-pinned-section",
  headerTestID = "sidebar-pinned-section-header",
}: {
  children: ReactNode;
  peek?: ReactNode;
  /** The kind of the section's last item when open, which sets the space below it. */
  last?: SidebarItemKind;
  testID?: string;
  headerTestID?: string;
}) {
  const { t } = useTranslation();
  const collapsed = useSidebarCollapsedSectionsStore((state) => state.collapsedPinned);
  const toggleCollapsed = useSidebarCollapsedSectionsStore((state) => state.togglePinnedCollapsed);
  let body: ReactNode = null;
  if (!collapsed) {
    body = (
      <SidebarSectionBody first="row" last={last}>
        {children}
      </SidebarSectionBody>
    );
  } else if (peek) {
    body = (
      <SidebarSectionBody first="row" last="row">
        {peek}
      </SidebarSectionBody>
    );
  }
  return (
    <View testID={testID}>
      <SidebarSectionHeader
        title={t("sidebar.pinned.title")}
        collapsed={collapsed}
        onToggle={toggleCollapsed}
        ruled={false}
        testID={headerTestID}
      />
      {body}
    </View>
  );
}
