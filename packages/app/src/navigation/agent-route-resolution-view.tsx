import type { DaemonHelloRejection } from "@getpaseo/client/internal/daemon-client";
import { Text, View } from "react-native";
import ArrowLeftToLine from "lucide-react-native/icons/arrow-left-to-line";
import RotateCw from "lucide-react-native/icons/rotate-cw";
import Settings from "lucide-react-native/icons/settings";
import { useTranslation } from "react-i18next";
import { StyleSheet, withUnistyles } from "react-native-unistyles";
import { AgentEmbed } from "@/agent-embed";
import { useOpeningAgent } from "@/utils/navigate-to-agent";
import { Button } from "@/components/ui/button";
import { LoadingSpinner } from "@/components/ui/loading-spinner";
import { HostRefusalEmptyState } from "@/hosts/host-refusal-alert";
import type { AgentRouteResolution } from "@/navigation/agent-route-resolution";
import { formatConnectionStatus } from "@/utils/daemons";
import type { Theme } from "@/styles/theme";

type VisibleAgentRouteResolution = Extract<
  AgentRouteResolution,
  { kind: "waitingForHost" | "fetchingAgent" | "lookupError" | "notFound" }
>;

const ThemedLoadingSpinner = withUnistyles(LoadingSpinner);
const foregroundMutedColorMapping = (theme: Theme) => ({
  color: theme.colors.foregroundMuted,
});

/** Occupies only the content column during the frame before the navigation dispatch. */
export function AgentOpenTransition() {
  const target = useOpeningAgent((state) => state.target);
  if (!target) return null;
  return (
    <View testID="agent-route-opening" style={styles.transition}>
      <LoadingHeader title={target.title} />
    </View>
  );
}

function LoadingHeader({ title, onBack }: { title?: string | null; onBack?: () => void }) {
  const { t } = useTranslation();
  return (
    <View style={styles.header}>
      <Button
        variant="ghost"
        leftIcon={ArrowLeftToLine}
        onPress={onBack}
        disabled={!onBack}
        accessibilityLabel={t("common.actions.back")}
      />
      <Text style={styles.chatTitle} numberOfLines={1}>
        {title || t("agentPanel.states.loadingAgent")}
      </Text>
      <ThemedLoadingSpinner size="small" uniProps={foregroundMutedColorMapping} />
    </View>
  );
}
export function AgentRouteResolutionView({
  serverId,
  agentId,
  title: agentTitle,
  showChat,
  resolution,
  hostName,
  lastHostError,
  helloRejection,
  onRetry,
  onManageHost,
  onBack,
}: {
  serverId: string;
  agentId: string;
  title?: string | null;
  showChat: boolean;
  resolution: VisibleAgentRouteResolution;
  hostName: string;
  lastHostError: string | null;
  helloRejection?: DaemonHelloRejection | null;
  onRetry: () => void;
  onManageHost: () => void;
  onBack: () => void;
}) {
  const { t } = useTranslation();

  if (resolution.kind === "fetchingAgent") {
    return (
      <View style={styles.chat} testID="agent-route-fetching">
        <LoadingHeader title={agentTitle} onBack={onBack} />
        {showChat ? <AgentEmbed serverId={serverId} agentId={agentId} composer={null} /> : null}
      </View>
    );
  }

  if (resolution.kind === "notFound") {
    return (
      <View style={styles.emptyState} testID="agent-route-not-found">
        <Text style={styles.title}>{t("agentPanel.states.notFound")}</Text>
        <Button variant="outline" leftIcon={ArrowLeftToLine} onPress={onBack}>
          {t("common.actions.back")}
        </Button>
      </View>
    );
  }

  if (resolution.kind === "lookupError") {
    return (
      <View style={styles.emptyState} testID="agent-route-lookup-error">
        <View style={styles.textStack}>
          <Text style={styles.title}>{t("agentPanel.states.failedToLoad")}</Text>
          <Text style={styles.error}>{resolution.error}</Text>
        </View>
        <View style={styles.actions}>
          <Button variant="default" leftIcon={RotateCw} onPress={onRetry}>
            {t("common.actions.retry")}
          </Button>
          <Button variant="outline" leftIcon={ArrowLeftToLine} onPress={onBack}>
            {t("common.actions.back")}
          </Button>
        </View>
      </View>
    );
  }

  const isConnecting =
    resolution.connectionStatus === "connecting" || resolution.connectionStatus === "idle";

  if (!isConnecting && helloRejection) {
    return (
      <HostRefusalEmptyState
        serverId={serverId}
        hostName={hostName}
        rejection={helloRejection}
        onManageHost={onManageHost}
        testID="agent-route-refusal"
        testIDPrefix="agent-route-refusal"
      />
    );
  }

  let title = t("workspace.route.cannotReachHost", { hostName });
  if (isConnecting) {
    title = t("agentPanel.unavailable.connecting", { serverLabel: hostName });
  } else if (resolution.connectionStatus === "offline") {
    title = t("workspace.route.hostOffline", { hostName });
  }

  return (
    <View style={styles.emptyState} testID="agent-route-waiting-for-host">
      {isConnecting ? (
        <ThemedLoadingSpinner size="small" uniProps={foregroundMutedColorMapping} />
      ) : null}
      <View style={styles.textStack}>
        <Text style={styles.title}>{title}</Text>
        <Text style={styles.description}>
          {isConnecting
            ? t("agentPanel.unavailable.showWhenOnline", { serverLabel: hostName })
            : t("workspace.route.hostStatus", {
                status: formatConnectionStatus(resolution.connectionStatus),
              })}
        </Text>
        {lastHostError ? <Text style={styles.error}>{lastHostError}</Text> : null}
      </View>
      <View style={styles.actions}>
        <Button variant="outline" leftIcon={ArrowLeftToLine} onPress={onBack}>
          {t("common.actions.back")}
        </Button>
        {!isConnecting ? (
          <>
            <Button variant="default" leftIcon={RotateCw} onPress={onRetry}>
              {t("common.actions.retry")}
            </Button>
            <Button variant="outline" leftIcon={Settings} onPress={onManageHost}>
              {t("workspace.route.manageHost")}
            </Button>
          </>
        ) : null}
      </View>
    </View>
  );
}

const styles = StyleSheet.create((theme) => ({
  chat: { flex: 1 },
  transition: {
    position: "absolute",
    top: 0,
    bottom: 0,
    left: 0,
    right: 0,
    backgroundColor: theme.colors.surfaceContent,
  },
  header: {
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[2],
    paddingVertical: theme.spacing[2],
    paddingHorizontal: theme.spacing[4],
  },
  chatTitle: {
    flex: 1,
    fontSize: theme.fontSize.base,
    fontWeight: theme.fontWeight.semibold,
    color: theme.colors.foreground,
  },
  emptyState: {
    flex: 1,
    alignItems: "center",
    justifyContent: "center",
    paddingHorizontal: theme.spacing[6],
    gap: theme.spacing[4],
  },
  textStack: {
    alignItems: "center",
    gap: theme.spacing[2],
    maxWidth: 420,
  },
  title: {
    fontSize: theme.fontSize.lg,
    fontWeight: theme.fontWeight.semibold,
    color: theme.colors.foreground,
    textAlign: "center",
  },
  description: {
    fontSize: theme.fontSize.sm,
    color: theme.colors.foregroundMuted,
    textAlign: "center",
  },
  error: {
    fontSize: theme.fontSize.sm,
    color: theme.colors.destructive,
    textAlign: "center",
  },
  actions: {
    flexDirection: "row",
    flexWrap: "wrap",
    alignItems: "center",
    justifyContent: "center",
    gap: theme.spacing[2],
  },
}));
