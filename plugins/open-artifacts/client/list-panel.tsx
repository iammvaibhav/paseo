import type { PluginTheme } from "@getpaseo/plugin";
import { type PluginWorkspacePanelProps, useWorkspaceLayout } from "@getpaseo/plugin/client";
import {
  copyText,
  FlatList,
  Icon,
  Loading,
  TextInput,
  useToast,
} from "@getpaseo/plugin/client/ui";
import { useMemo, useState } from "react";
import { Pressable, Text, View } from "react-native";
import {
  type Artifact,
  isInWorkspace,
  TYPE_ICONS,
  useArtifacts,
  useUpdateArtifact,
} from "./artifacts.js";
import { IconButton } from "./icon-button.js";

type Scope = "workspace" | "all";

/** The Artifacts tab beside Files and Changes: what this workspace's agents made. */
export function ArtifactListPanel(props: PluginWorkspacePanelProps) {
  const { theme, host, workspaceId } = props;
  const [scope, setScope] = useState<Scope>("workspace");
  const [search, setSearch] = useState("");
  const styles = useMemo(() => createStyles(theme), [theme]);
  const layout = useWorkspaceLayout(workspaceId);
  const { data, error, isPending } = useArtifacts();

  const words = search.trim().toLowerCase();
  const inScope = (data ?? []).filter(
    (artifact) => scope === "all" || isInWorkspace(artifact, host.id, workspaceId),
  );
  const artifacts = inScope.filter((artifact) =>
    `${artifact.title} ${artifact.typeTitle} ${artifact.maker?.name ?? ""}`
      .toLowerCase()
      .includes(words),
  );

  function open(artifact: Artifact): void {
    layout.open({ panelId: "artifact", params: { id: artifact.id } });
  }

  function empty(): string {
    if (error) return `Cannot reach the artifacts service. ${error.message}`;
    if (words) return "Nothing matches.";
    if (scope === "all") return "No artifacts yet.";
    return "No artifacts in this workspace yet. Ask an agent to make a page, document, board, sheet or slides.";
  }

  return (
    <View style={styles.screen}>
      <View style={styles.header}>
        <TextInput
          accessibilityLabel="Search artifacts"
          placeholder="Search artifacts"
          placeholderTextColor={theme.colors.foregroundMuted}
          value={search}
          onChangeText={setSearch}
          style={styles.search}
        />
        <Pressable
          accessibilityRole="switch"
          accessibilityState={{ checked: scope === "all" }}
          onPress={() => setScope(scope === "all" ? "workspace" : "all")}
          style={styles.scope}
        >
          <Text style={styles.meta}>{scope === "all" ? "All" : "This workspace"}</Text>
        </Pressable>
      </View>
      {isPending && !error ? (
        <Loading />
      ) : (
        <FlatList
          data={artifacts}
          keyExtractor={(artifact) => artifact.id}
          renderItem={({ item }) => (
            <ArtifactRow artifact={item} theme={theme} styles={styles} onOpen={() => open(item)} />
          )}
          ListEmptyComponent={<Text style={styles.empty}>{empty()}</Text>}
        />
      )}
    </View>
  );
}

function ArtifactRow(props: {
  artifact: Artifact;
  theme: PluginTheme;
  styles: ListStyles;
  onOpen(): void;
}) {
  const { artifact, theme, styles, onOpen } = props;
  const update = useUpdateArtifact();
  const toast = useToast();
  const details = [artifact.typeTitle, age(artifact.updatedAt), artifact.maker?.name];

  function copyLink(): void {
    copyText(artifact.url).then(
      () => toast.show("Link copied"),
      () => toast.error("Could not copy the link"),
    );
  }

  return (
    <View style={styles.row} testID={`artifact-row-${artifact.id}`}>
      <Pressable accessibilityRole="button" onPress={onOpen} style={styles.open}>
        <Icon
          name={TYPE_ICONS[artifact.type] ?? "Shapes"}
          size={16}
          color={theme.colors.foregroundMuted}
        />
        <View style={styles.texts}>
          <Text numberOfLines={1} style={styles.title}>
            {artifact.title}
          </Text>
          <Text numberOfLines={1} style={styles.meta}>
            {details.filter(Boolean).join(" · ")}
          </Text>
        </View>
      </Pressable>
      <IconButton icon="Link" label="Copy link" theme={theme} onPress={copyLink} />
      <IconButton
        icon="Pin"
        label={artifact.pinned ? "Unpin" : "Pin"}
        theme={theme}
        active={artifact.pinned}
        onPress={() => update.mutate({ id: artifact.id, pinned: !artifact.pinned })}
      />
    </View>
  );
}

function age(iso: string): string {
  const minutes = Math.floor((Date.now() - Date.parse(iso)) / 60_000);
  if (minutes < 1) return "now";
  if (minutes < 60) return `${minutes}m`;
  if (minutes < 60 * 24) return `${Math.floor(minutes / 60)}h`;
  return `${Math.floor(minutes / (60 * 24))}d`;
}

interface ListStyles {
  screen: object;
  header: object;
  search: object;
  scope: object;
  row: object;
  open: object;
  texts: object;
  title: object;
  meta: object;
  empty: object;
}

function createStyles(theme: PluginTheme): ListStyles {
  const base = theme.fontSize?.base ?? 14;
  const small = theme.fontSize?.sm ?? 12;
  return {
    screen: { flex: 1, minHeight: 0 },
    header: { flexDirection: "row", alignItems: "center", gap: 8, padding: 8 },
    search: {
      flex: 1,
      minWidth: 0,
      paddingVertical: 6,
      paddingHorizontal: 8,
      borderRadius: 6,
      borderWidth: 1,
      borderColor: theme.colors.border,
      color: theme.colors.foreground,
      fontSize: small,
    },
    scope: { padding: 6 },
    row: { flexDirection: "row", alignItems: "center", paddingRight: 8 },
    open: {
      flex: 1,
      minWidth: 0,
      flexDirection: "row",
      alignItems: "center",
      gap: 10,
      paddingVertical: 8,
      paddingLeft: 12,
    },
    texts: { flex: 1, minWidth: 0 },
    title: { color: theme.colors.foreground, fontSize: base },
    meta: { color: theme.colors.foregroundMuted, fontSize: small },
    empty: { color: theme.colors.foregroundMuted, fontSize: small, padding: 16 },
  };
}
