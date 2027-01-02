import { useMemo } from "react";
import { Text, View } from "react-native";
import { StyleSheet } from "react-native-unistyles";
import { useTranslation } from "react-i18next";
import { useShallow } from "zustand/shallow";
import type { AgentWatch } from "@getpaseo/protocol/agent-watches";
import { ScrollView } from "@/components/ui/scroll-view";
import { useAllDirectoryDemand } from "@/hooks/use-directory-demand";
import {
  useHostRuntimeConnectionStatuses,
  useHosts,
  useHostsOnFirstConnection,
} from "@/runtime/host-runtime";
import { useSessionStore } from "@/stores/session-store";
import { resolveSessionAgent } from "@/utils/agent-snapshots";
import { WatchEntry, useFormatWatchTime } from "./watch-details";

interface AgentRef {
  serverId: string;
  agentId: string;
}
interface Row {
  serverId: string;
  owner: string;
  watch: AgentWatch;
  next: number;
}

/** No agent means the whole fleet, including hosts with no cached directory. */
export function WatchesList({ agent, query = "" }: { agent?: AgentRef; query?: string }) {
  const { t } = useTranslation();
  const formatWhen = useFormatWatchTime();
  const hosts = useHosts();
  const scopedServerId = agent?.serverId;
  const agentId = agent?.agentId;
  const serverIds = useMemo(
    () => (scopedServerId ? [scopedServerId] : hosts.map((host) => host.serverId)),
    [hosts, scopedServerId],
  );
  useAllDirectoryDemand({ serverIds, enabled: true });
  const statuses = useHostRuntimeConnectionStatuses(serverIds);
  const connecting = useHostsOnFirstConnection(serverIds);
  // The scoped panel subscribes to just its agent. The fleet needs the unfiltered
  // directories: a watch can belong to an agent hidden from the sidebar.
  const sources = useSessionStore(
    useShallow((state) =>
      serverIds.map((id) => {
        const session = state.sessions[id];
        return agentId ? resolveSessionAgent(session, agentId) : session?.agents;
      }),
    ),
  );
  const loading = useSessionStore((state) =>
    serverIds.some((id) => statuses.get(id) === "online" && !state.sessions[id]?.hasHydratedAgents),
  );
  const list = useMemo(() => {
    const rows: Row[] = [];
    const notices: { id: string; text: string; stale?: boolean }[] = [];
    let title: string | undefined;
    for (const [index, id] of serverIds.entries()) {
      const host = hosts.find((entry) => entry.serverId === id)?.label.trim() || id;
      if (statuses.get(id) !== "online") {
        const status = t(
          connecting.has(id)
            ? "common.connectionStatus.connecting"
            : "common.connectionStatus.offline",
        );
        notices.push({ id, text: t("watches.unavailable", { host, status }) });
        continue;
      }
      const source = sources[index];
      if (!source) continue;
      let staleSince: string | null = null;
      for (const current of source instanceof Map ? source.values() : [source]) {
        if (!current.watches) continue;
        const owner = `${current.title || current.name || current.id} · ${host}`;
        if (agentId) title = owner;
        staleSince ??= current.watches.staleSince;
        for (const watch of current.watches.items) {
          rows.push({
            serverId: id,
            owner,
            watch,
            next: watch.nextAt ? Date.parse(watch.nextAt) : Infinity,
          });
        }
      }
      if (staleSince)
        notices.push({
          id,
          stale: true,
          text: `${host} · ${t("watches.stale", { when: formatWhen(staleSince) })}`,
        });
    }
    if (!agentId) rows.sort((a, b) => a.next - b.next || a.owner.localeCompare(b.owner));
    return { rows, notices, title };
  }, [agentId, connecting, formatWhen, hosts, serverIds, sources, statuses, t]);
  const { rows, notices, title } = list;
  const needle = query.trim().toLowerCase();
  const visible = useMemo(
    () =>
      needle
        ? rows.filter(
            ({ owner, watch }) =>
              owner.toLowerCase().includes(needle) ||
              watch.label.toLowerCase().includes(needle) ||
              watch.source?.toLowerCase().includes(needle),
          )
        : rows,
    [needle, rows],
  );
  const emptyLabel = needle ? "common.empty.noResults" : "watches.empty";

  return (
    <ScrollView style={styles.scroll} keyboardShouldPersistTaps="handled" testID="watches-list">
      <View style={styles.content}>
        {title ? <Text style={styles.title}>{title}</Text> : null}
        {notices.map(({ id, stale, text }) => (
          <Text key={id} testID={stale ? "agent-watch-stale" : undefined} style={styles.meta}>
            {text}
          </Text>
        ))}
        {visible.map(({ serverId, owner, watch }) => (
          <View key={`${serverId}:${watch.agentId}:${watch.id}`} style={styles.row}>
            <WatchEntry
              serverId={serverId}
              agentId={watch.agentId}
              watch={watch}
              owner={agent ? undefined : owner}
            />
          </View>
        ))}
        {loading || (!visible.length && (rows.length > 0 || !notices.length)) ? (
          <Text style={styles.meta}>{t(loading ? "common.loading" : emptyLabel)}</Text>
        ) : null}
      </View>
    </ScrollView>
  );
}

const styles = StyleSheet.create((theme) => ({
  scroll: { flex: 1 },
  content: { padding: theme.spacing[3], gap: theme.spacing[3] },
  title: {
    fontSize: theme.fontSize.base,
    fontWeight: theme.fontWeight.medium,
    color: theme.colors.foreground,
  },
  meta: { fontSize: theme.fontSize.sm, color: theme.colors.foregroundMuted },
  row: {
    borderBottomWidth: 1,
    borderBottomColor: theme.colors.border,
    paddingBottom: theme.spacing[3],
  },
}));
