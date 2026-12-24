import { getDesktopHost } from "@/desktop/host";
import { copyText } from "@/plugins/react-native/clipboard";

/**
 * Copies a secret and says when it leaves the clipboard. The desktop app marks the copy as
 * concealed, so clipboard managers skip it, and clears it. A browser and a phone can do
 * neither: clearing later would need a clipboard read, which prompts the user.
 */
export async function copySecret(value: string): Promise<{ clearsAfterMs: number | null }> {
  const copyConcealed = getDesktopHost()?.clipboard?.copySecret;
  if (copyConcealed) return copyConcealed(value);
  await copyText(value);
  return { clearsAfterMs: null };
}
