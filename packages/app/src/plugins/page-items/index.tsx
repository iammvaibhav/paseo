import type { PluginTheme } from "@getpaseo/plugin";
import type {
  PluginPage,
  PluginPageItemContribution,
  PluginPageItemProps,
} from "@getpaseo/plugin/client";
import { useMemo } from "react";
import { withUnistyles } from "react-native-unistyles";
import { pluginThemeMapping, renderNothing, usePluginItemHost } from "../item-host";
import { PluginEnvironmentProvider } from "../popover";
import { useInstalledPlugins } from "../registry";
import { SurfaceErrorBoundary } from "../surface-error-boundary";
import type { InstalledPlugin } from "../types";

interface PluginPageItemsProps {
  serverId: string;
  agentId: string;
  page: PluginPage;
  dismiss(): void;
}

/** What plugins put in the title row of a `show_page` page, inline and in its full-size view. */
export function PluginPageItems({ serverId, ...props }: PluginPageItemsProps) {
  const installed = useInstalledPlugins();
  return installed
    .filter((plugin) => plugin.serverId === serverId)
    .flatMap((plugin) =>
      plugin.pageItems.map((item) => (
        <ThemedPageItemHost
          key={`${plugin.id}/${item.id}`}
          plugin={plugin}
          item={item}
          {...props}
          uniProps={pluginThemeMapping}
        />
      )),
    );
}

function PageItemHost({
  plugin,
  item,
  agentId,
  page,
  dismiss,
  theme,
}: Omit<PluginPageItemsProps, "serverId"> & {
  plugin: InstalledPlugin;
  item: PluginPageItemContribution;
  theme: PluginTheme;
}) {
  const { environment, props: hostProps } = usePluginItemHost(plugin, theme);
  const props = useMemo<PluginPageItemProps>(
    () => ({ ...hostProps, agentId, page, dismiss }),
    [agentId, dismiss, hostProps, page],
  );
  const Item = item.Component;
  return (
    <SurfaceErrorBoundary installation={plugin} Surface={Item} renderError={renderNothing}>
      <PluginEnvironmentProvider environment={environment}>
        <Item {...props} />
      </PluginEnvironmentProvider>
    </SurfaceErrorBoundary>
  );
}

const ThemedPageItemHost = withUnistyles(PageItemHost);
