import {
  useCallback,
  useEffect,
  useMemo,
  useState,
  useSyncExternalStore,
  type ReactElement,
} from "react";
import { useTranslation } from "react-i18next";
import { Text, View } from "react-native";
import { useLocalSearchParams } from "expo-router";
import RefreshCw from "lucide-react-native/icons/refresh-cw";
import SquareKanban from "lucide-react-native/icons/square-kanban";
import { StyleSheet } from "react-native-unistyles";
import { MenuHeader } from "@/components/headers/menu-header";
import { Button } from "@/components/ui/button";
import { LoadingSpinner } from "@/components/ui/loading-spinner";
import { useIsLocalDaemon, useLocalDaemonServerId } from "@/hooks/use-is-local-daemon";
import { getDesktopHost } from "@/desktop/host";
import { useAppSettings } from "@/hooks/use-settings";
import { pickItsaplanEmbedHost, resolveItsaplanEmbedOrigin } from "@/itsaplan/itsaplan-origin";
import {
  getItsaplanSelectedProject,
  setItsaplanSelectedProject,
  subscribeItsaplanSelectedProject,
} from "@/itsaplan/itsaplan-selected-project";
import { ItsaplanEmbed } from "@/itsaplan/itsaplan-webview";
import { useHosts } from "@/runtime/host-runtime";

/**
 * How the load of one target (an origin and a retry of it) ended. It names its target, so a new
 * target reads as loading without anything resetting the old outcome. A reset from an effect ran
 * after the embed's own effect had reported a warm page, and also on every host list change; both
 * times no load event was left to clear the spinner again.
 */
interface LoadOutcome {
  target: string;
  status: "ready" | "error";
}

/** How long a load may take before the screen offers a retry. A later load still clears it. */
const LOAD_TIMEOUT_MS = 10_000;

/**
 * Full-screen embed of itsaplan. The tool runs next to the Paseo daemon, so the
 * origin resolves loopback for a local daemon, host-profile hostname for a
 * remote one, and an explicit Settings override on top of both. When no address
 * can be resolved at all the screen explains itself instead of rendering a dead frame.
 */
export function ItsaplanScreen(): ReactElement {
  const { t } = useTranslation();
  const hosts = useHosts();
  const localServerId = useLocalDaemonServerId();
  const { settings } = useAppSettings();
  const params = useLocalSearchParams<{ project?: string; projectKey?: string }>();
  const rawParam = typeof params.project === "string" ? params.project : params.projectKey;
  const routeProject = typeof rawParam === "string" ? rawParam.trim() : "";
  const storedProject = useSyncExternalStore(
    subscribeItsaplanSelectedProject,
    getItsaplanSelectedProject,
    getItsaplanSelectedProject,
  );
  const projectParam = storedProject || routeProject;
  useEffect(() => {
    if (routeProject && getItsaplanSelectedProject().length === 0) {
      setItsaplanSelectedProject(routeProject);
    }
  }, [routeProject]);

  const [attempt, setAttempt] = useState(0);
  const [outcome, setOutcome] = useState<LoadOutcome | null>(null);

  // Inside the Electron shell, subframes cannot trust itsaplan's self-signed
  // TLS certificate — the frame silently stays white. The desktop embed loads
  // plain HTTP instead and counts on Chromium's insecure-origin allowlist
  // (syncInsecureOrigins) for a secure context. Only enable that transport
  // when the bridge that maintains the allowlist actually exists; elsewhere
  // keep speaking HTTPS to the resolved origin.
  const useDesktopEmbed = useMemo(
    () => typeof getDesktopHost()?.browserEditor?.setInsecureOrigins === "function",
    [],
  );

  // itsaplan is a per-machine service: prefer the local daemon's machine, else
  // the first registered host.
  const targetHost = useMemo(
    () => pickItsaplanEmbedHost(hosts, localServerId),
    [hosts, localServerId],
  );
  const isLocalDaemon = useIsLocalDaemon(targetHost?.serverId ?? "");

  const resolved = useMemo(
    () =>
      targetHost
        ? resolveItsaplanEmbedOrigin({
            isLocalDaemon,
            configuredOrigin: settings.itsaplanOrigin,
            browserEditorUrl: targetHost.browserEditorUrl ?? null,
            hostProfile: targetHost,
            insecureHttp: useDesktopEmbed,
          })
        : null,
    [targetHost, isLocalDaemon, settings.itsaplanOrigin, useDesktopEmbed],
  );
  const origin = resolved?.origin ?? null;
  const target = `${attempt}:${origin}`;
  const status = outcome?.target === target ? outcome.status : "loading";
  const markLoaded = useCallback(() => setOutcome({ target, status: "ready" }), [target]);
  const markFailed = useCallback(() => setOutcome({ target, status: "error" }), [target]);
  const retry = useCallback(() => setAttempt((value) => value + 1), []);

  useEffect(() => {
    if (!origin || status !== "loading") {
      return undefined;
    }
    const timer = setTimeout(markFailed, LOAD_TIMEOUT_MS);
    return () => clearTimeout(timer);
  }, [origin, status, markFailed]);

  return (
    <View style={styles.container}>
      <MenuHeader title={t("sidebar.sections.itsaplan")} />
      {resolved === null ? (
        <View style={styles.centered}>
          <SquareKanban size={styles.emptyIcon.width} color={styles.emptyIcon.color} />
          <Text style={styles.emptyTitle}>{t("itsaplan.notConfigured.title")}</Text>
          <Text style={styles.emptyDescription}>{t("itsaplan.notConfigured.description")}</Text>
        </View>
      ) : (
        <View style={styles.embedContainer}>
          <ItsaplanEmbed
            origin={resolved.origin}
            project={projectParam}
            attempt={attempt}
            onLoaded={markLoaded}
            onFailed={markFailed}
            testID="itsaplan-embed"
          />
          {status !== "ready" ? (
            <View style={styles.overlay} pointerEvents={status === "error" ? "auto" : "none"}>
              {status === "loading" ? (
                <LoadingSpinner size="large" color={styles.spinner.color} />
              ) : (
                <>
                  <Text style={styles.emptyTitle}>{t("itsaplan.unreachable.title")}</Text>
                  <Text style={styles.emptyDescription}>
                    {t("itsaplan.unreachable.description", { origin: resolved.origin })}
                  </Text>
                  <Button
                    variant="outline"
                    leftIcon={RefreshCw}
                    onPress={retry}
                    testID="itsaplan-retry"
                  >
                    {t("itsaplan.retry")}
                  </Button>
                </>
              )}
            </View>
          ) : null}
        </View>
      )}
    </View>
  );
}

const styles = StyleSheet.create((theme) => ({
  container: {
    flex: 1,
    backgroundColor: theme.colors.surfaceSidebar,
  },
  embedContainer: {
    flex: 1,
  },
  overlay: {
    position: "absolute",
    top: 0,
    right: 0,
    bottom: 0,
    left: 0,
    alignItems: "center",
    justifyContent: "center",
    gap: theme.spacing[3],
    padding: theme.spacing[6],
    backgroundColor: theme.colors.surfaceSidebar,
  },
  centered: {
    flex: 1,
    alignItems: "center",
    justifyContent: "center",
    gap: theme.spacing[3],
    maxWidth: 420,
    alignSelf: "center",
    padding: theme.spacing[6],
  },
  emptyIcon: {
    color: theme.colors.foregroundMuted,
    width: theme.iconSize.lg,
  },
  spinner: {
    color: theme.colors.foregroundMuted,
  },
  emptyTitle: {
    color: theme.colors.foreground,
    fontSize: theme.fontSize.base,
    fontWeight: theme.fontWeight.normal,
    textAlign: "center",
  },
  emptyDescription: {
    color: theme.colors.foregroundMuted,
    fontSize: theme.fontSize.sm,
    textAlign: "center",
  },
}));
