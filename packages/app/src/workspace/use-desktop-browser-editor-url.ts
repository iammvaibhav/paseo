import { getIsElectron } from "@/constants/platform";
import { useAppSettings } from "@/hooks/use-settings";
import { useHosts } from "@/runtime/host-runtime";

/**
 * The host's VS Code Web URL when file opens on this client go to VS Code:
 * desktop (Electron) only, only for a host with a URL configured, and only while
 * the user's file opener is VS Code Web.
 */
export function useDesktopBrowserEditorUrl(serverId: string | null | undefined): string | null {
  const hosts = useHosts();
  const { settings } = useAppSettings();
  if (!getIsElectron() || !serverId || settings.fileOpener !== "vscode-web") {
    return null;
  }
  return hosts.find((host) => host.serverId === serverId)?.browserEditorUrl ?? null;
}
