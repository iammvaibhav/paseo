import type {
  EditorTarget,
  EditorTargetLaunchInput,
  EditorTargetRemoteLaunchInput,
} from "../target.js";

const COMMANDS = ["zed", "zeditor", "dev.zed.Zed"] as const;

function location(input: EditorTargetLaunchInput): string {
  if (!input.line) return input.filePath!;
  return input.column
    ? `${input.filePath}:${input.line}:${input.column}`
    : `${input.filePath}:${input.line}`;
}

/**
 * Zed opens a remote project from `ssh://<host>/<absolute path>` through the
 * system `ssh`, so `~/.ssh/config` aliases work. Each segment is
 * percent-encoded so `#`, `?` and spaces stay part of the path; Zed decodes it.
 */
function sshUrl(sshHost: string, path: string): string {
  return `ssh://${sshHost}${path.split("/").map(encodeURIComponent).join("/")}`;
}

/** The workspace folder first, so a file opens inside its project's window. */
function remoteUrls(input: EditorTargetRemoteLaunchInput): string[] {
  const paths = input.cwd ? [input.cwd, input.path] : [input.path];
  return paths.map((path) => sshUrl(input.sshHost, path));
}

export const zedTarget: EditorTarget = {
  id: "zed",
  async describe(runtime) {
    return {
      id: this.id,
      label: "Zed",
      kind: "editor",
      icon: await runtime.loadIcon("zed.png"),
      supportsRemote: true,
    };
  },
  async isInstalled(runtime) {
    return runtime.resolveCommand(COMMANDS) !== null || runtime.hasMacApplication("Zed");
  },
  async launch(input, runtime) {
    const command = runtime.resolveCommand(COMMANDS);
    if (command) {
      await runtime.spawnDetached({
        command,
        args: input.filePath ? [input.workspacePath, location(input)] : [input.workspacePath],
      });
      return;
    }
    if (runtime.hasMacApplication("Zed")) {
      await runtime.openMacApplication({
        applicationName: "Zed",
        paths: input.filePath ? [input.workspacePath, input.filePath] : [input.workspacePath],
      });
      return;
    }
    throw new Error("Zed is not installed");
  },
  async launchRemote(input, runtime) {
    const urls = remoteUrls(input);
    const command = runtime.resolveCommand(COMMANDS);
    if (command) {
      await runtime.spawnDetached({ command, args: urls });
      return;
    }
    if (runtime.hasMacApplication("Zed")) {
      // `open -a Zed <url>` hands the URLs to Zed's URL handler, which reads `ssh://` too.
      await runtime.openMacApplication({ applicationName: "Zed", paths: urls });
      return;
    }
    throw new Error("Zed is not installed");
  },
};
