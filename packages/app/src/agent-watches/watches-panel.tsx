import { useMemo } from "react";
import AlarmClock from "lucide-react-native/icons/alarm-clock";
import { withUnistyles } from "react-native-unistyles";
import invariant from "tiny-invariant";
import { usePaneContext, usePaneTarget } from "@/panels/pane-context";
import { definePanel } from "@/panels/panel-registry";
import { WatchesList } from "./watches-list";

function WatchesPanel() {
  const { serverId } = usePaneContext().workspace;
  const target = usePaneTarget();
  invariant(target.kind === "watches", "Watches requires an agent target");
  const { agentId } = target;
  const agent = useMemo(() => ({ serverId, agentId }), [serverId, agentId]);
  return <WatchesList key={agentId} agent={agent} />;
}

export const watchesPanelRegistration = definePanel("watches", {
  component: WatchesPanel,
  presentation: {
    label: (t) => t("watches.title"),
    subtitle: (t) => t("watches.subtitle"),
    tooltip: (t) => t("watches.subtitle"),
    icon: withUnistyles(AlarmClock),
  },
});
