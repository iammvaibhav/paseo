import type { PluginClientContext } from "@getpaseo/plugin/client";
import { ArtifactPanel, artifactParams } from "./client/artifact-panel.js";
import { ArtifactTimelineCard } from "./client/card.js";
import { ArtifactListPanel } from "./client/list-panel.js";
import { ArtifactsPill } from "./client/pill.js";
import { SavePageButton } from "./client/save-page.js";
import { cardSchema, readArtifactCall } from "./client/tool-call.js";

export default function contribute(client: PluginClientContext) {
  client.addWorkspacePanel({
    id: "artifacts",
    title: "Artifacts",
    icon: "Shapes",
    locations: ["explorer", "workspace"],
    Component: ArtifactListPanel,
  });
  client.addWorkspacePanel({
    id: "artifact",
    title: "Artifact",
    icon: "Shapes",
    params: artifactParams,
    identity: ({ id }) => id,
    Component: ArtifactPanel,
  });

  client.addComposerPillItem({ id: "artifacts", title: "Artifacts", Component: ArtifactsPill });

  client.addPageItem({ id: "save", Component: SavePageButton });

  client.addTimelineTransformer({
    id: "artifact",
    query: { itemType: "tool_call" },
    transform({ item }) {
      const data = readArtifactCall(item);
      if (!data) return undefined;
      const { created } = data;
      return {
        items: [{ type: "plugin", kind: "artifact", version: 1, data, partOfReply: created }],
      };
    },
  });
  client.addTimelineRenderer({
    kind: "artifact",
    version: 1,
    schema: cardSchema,
    Component: ArtifactTimelineCard,
  });

  client.addAction({
    id: "open",
    title: "Show artifacts",
    icon: "Shapes",
    context: "workspace",
    run({ workspaceLayout }) {
      workspaceLayout.explorer.show();
      workspaceLayout.open({ panelId: "artifacts" }, { placement: { type: "explorer" } });
    },
  });
  client.addKeybinding({ action: "open", combo: "Mod+Shift+A" });
  client.addCommandCenterItem({
    id: "open-artifacts",
    action: "open",
    keywords: ["documents", "pages", "boards", "slides", "sheets"],
  });
  return () => {};
}
