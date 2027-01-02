import { getFileExtension } from "@/attachments/file-types";
import { copyDesktopAttachmentFile } from "@/desktop/attachments/desktop-file-commands";
import { readDesktopFileBase64 } from "@/desktop/attachments/desktop-preview-url";
import { decodeBase64OrThrow } from "@/utils/base64";

export async function readDesktopFileBytes(
  path: string,
  // Electron reads through IPC without sizing the file; the uploader checks the bytes.
  _maxBytes: number | null,
): Promise<Uint8Array> {
  const { path: managedPath } = await copyDesktopAttachmentFile({
    attachmentId: crypto.randomUUID(),
    sourcePath: path,
    extension: getFileExtension(path) || null,
  });
  const base64 = await readDesktopFileBase64(managedPath);
  return decodeBase64OrThrow(base64, `Desktop file ${path}`);
}
