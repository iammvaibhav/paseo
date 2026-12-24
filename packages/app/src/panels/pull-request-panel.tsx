import { useRetainedPullRequestData } from "./pull-request/data";
import {
  pullRequestPanelPresentation,
  usePullRequestPanelDescriptor,
} from "./pull-request/descriptor";
import { Text, View } from "react-native";
import { useTranslation } from "react-i18next";
import invariant from "tiny-invariant";
import { createLazyPanel } from "@/panels/lazy-panel";
import { PanelLoading } from "@/panels/panel-loading";
import { usePaneContext, usePaneTarget } from "@/panels/pane-context";
import { definePanel } from "@/panels/panel-registry";
import { RepositoryPullRequestList } from "@/panels/pull-request/repository-list";
import { useWorkspaceDirectory } from "@/stores/session-store-hooks";

// PullRequestContent pulls in the PR pane UI, so load it on first render rather than
// shipping it in the entry bundle.
const PullRequestContent = createLazyPanel(
  async () => (await import("@/panels/pull-request/content")).PullRequestContent,
  <PanelLoading testID="pull-request-panel-loading" />,
);

const CENTERED_PADDED_STYLE = {
  flex: 1,
  alignItems: "center",
  justifyContent: "center",
  padding: 16,
} as const;

const FILL_STYLE = { flex: 1, minHeight: 0 } as const;

function PullRequestPanel() {
  const { t } = useTranslation();
  const { workspace } = usePaneContext();
  const target = usePaneTarget();
  const { serverId, workspaceId } = workspace;
  const workspaceRoot = useWorkspaceDirectory(serverId, workspaceId) ?? "";
  invariant(target.kind === "pull_request", "PullRequestPanel requires pull_request target");
  const { cwd, prPane, pullRequests, shown, selectRepository } = useRetainedPullRequestData(
    { serverId, workspaceRoot },
    "content",
  );
  if (!workspaceRoot) {
    return (
      <View style={CENTERED_PADDED_STYLE}>
        <Text>{t("panels.file.directoryMissing")}</Text>
      </View>
    );
  }
  // The workspace's own pull request alone needs no label; a nested one always names its repository.
  const showsList = shown !== null && (pullRequests.length > 1 || shown.repositoryPath !== null);
  return (
    <View style={FILL_STYLE}>
      {showsList ? (
        <RepositoryPullRequestList
          pullRequests={pullRequests}
          active={shown}
          onSelect={selectRepository}
        />
      ) : null}
      <PullRequestContent
        key={cwd}
        serverId={serverId}
        workspaceId={workspaceId}
        cwd={cwd}
        prPane={prPane}
      />
    </View>
  );
}

export const pullRequestPanelRegistration = definePanel("pull_request", {
  component: PullRequestPanel,
  presentation: pullRequestPanelPresentation,
  useDescriptor: usePullRequestPanelDescriptor,
});
