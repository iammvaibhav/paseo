const APPROVALS_KEY = "@paseo:plugin-execution-approvals";

/**
 * An app asks once per host before it runs the bundled Artifacts plugin, in a dialog over the whole
 * window, and the plugin then lists the live artifacts site. Checks answer "Don't allow" up front
 * in every browser context they open. A check about the plugin sets `meta.artifactsPlugin`.
 */
export async function declineArtifactsPlugin(context, serverIds) {
  const approvals = Object.fromEntries(
    serverIds.map((serverId) => [serverId, { "open-artifacts": "declined" }]),
  );
  await context.addInitScript(
    ({ key, value }) => {
      localStorage.setItem(key, value);
    },
    { key: APPROVALS_KEY, value: JSON.stringify(approvals) },
  );
}
