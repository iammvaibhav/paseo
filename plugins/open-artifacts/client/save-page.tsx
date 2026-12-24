import {
  type PluginPage,
  type PluginPageItemProps,
  useAgent,
  useWorkspaceLayout,
} from "@getpaseo/plugin/client";
import { useToast } from "@getpaseo/plugin/client/ui";
import { useSavedPages, useSavePage } from "./artifacts.js";
import { IconButton } from "./icon-button.js";

interface SavedVersion {
  version: string;
  shownAt: string;
}

/** An older version in the chat opens the artifact; only a newer one can replace it. */
export function pageAction(page: PluginPage, saved: SavedVersion | undefined) {
  if (!saved) return "save";
  return saved.version !== page.version && page.shownAt > saved.shownAt ? "update" : "open";
}

const BUTTONS = {
  save: { icon: "BookmarkPlus", label: "Save as artifact" },
  update: { icon: "RefreshCw", label: "Update the saved artifact" },
  open: { icon: "BookmarkCheck", label: "Open the saved artifact" },
};

/** Keeps a `show_page` page as an artifact. Nothing goes to the agent, so it costs no tokens. */
export function SavePageButton({ agentId, page, theme, dismiss }: PluginPageItemProps) {
  const { data, isSuccess } = useSavedPages(agentId);
  const save = useSavePage(agentId);
  const toast = useToast();
  const workspaceId = useAgent(agentId, (agent) => agent.workspaceId);
  const workspace = useWorkspaceLayout(workspaceId ?? "");
  // Until the service answers (no NetBird, prod down) there is nothing to offer.
  if (!isSuccess || workspaceId === null) return null;

  const saved = data.find((candidate) => candidate.name === page.name);
  const action = pageAction(page, saved);
  const { icon, label } = BUTTONS[action];

  function press(): void {
    if (save.isPending) return;
    if (saved && action === "open") {
      dismiss();
      workspace.open({ panelId: "artifact", params: { id: saved.artifactId } });
      return;
    }
    save.mutate(page, {
      onSuccess: () => toast.show(saved ? "Artifact updated" : "Saved as artifact"),
      onError: () => toast.error("Could not save the page"),
    });
  }

  return (
    <IconButton
      icon={save.isPending ? "Loader" : icon}
      label={label}
      theme={theme}
      active={action === "open"}
      onPress={press}
    />
  );
}
