import { useEffect, useMemo, useState } from "react";
import ImageOff from "lucide-react-native/icons/image-off";
import { withUnistyles } from "react-native-unistyles";
import type { AgentAttachment } from "@getpaseo/protocol/messages";
import { persistAttachmentFromBytes } from "@/attachments/service";
import type { AttachmentMetadata } from "@/attachments/types";
import { isRasterImageMimeType } from "@/attachments/file-types";
import { createPreviewAttachmentId } from "@/attachments/utils";
import type { AttachmentEntry } from "@/components/compact-attachments";
import { contentEntry } from "@/components/compact-attachments/entries";
import { ICON_SIZE, type Theme } from "@/styles/theme";
import type {
  DaemonUploadedImageAttachment,
  NativeTimelineImage,
  UserMessageImage,
} from "@/types/stream";
import { decodeBase64 } from "@/utils/base64";

export type UploadedFileAttachment = Extract<AgentAttachment, { type: "uploaded_file" }>;

/** An uploaded file the message shows as an image instead of a file chip. */
export function isUploadedImageAttachment(
  attachment: AgentAttachment,
): attachment is UploadedFileAttachment {
  return attachment.type === "uploaded_file" && isRasterImageMimeType(attachment.mimeType);
}

/**
 * An image sent as an uploaded file (fleet tools attach screenshots this way). Its bytes live in
 * the upload store of the agent's host, like a daemon-uploaded image, so it loads the same way.
 */
export function uploadedImageAsDaemonUpload(
  attachment: UploadedFileAttachment,
): DaemonUploadedImageAttachment {
  return {
    id: attachment.id,
    fileName: attachment.fileName,
    mimeType: attachment.mimeType,
    size: attachment.size,
    path: attachment.path,
    storageType: "daemon-upload",
  };
}

export function isNativeTimelineImage(image: UserMessageImage): image is NativeTimelineImage {
  return "data" in image;
}

export type NativeTimelineImageState = AttachmentMetadata | null | "unavailable";

/**
 * Images a daemon timeline row carries inline as base64 (composer paste, ticket dispatch), stored
 * as preview attachments. Each is its metadata once stored and null while storing. Data cut by the
 * daemon's size limit, or a provider reference (`blob:sha256:…`), does not decode; that image is
 * "unavailable" and must not take down the whole timeline.
 */
export function useNativeTimelineImages(
  images: readonly NativeTimelineImage[],
): NativeTimelineImageState[] {
  const decoded = useMemo(
    () =>
      images.map((image) => {
        const bytes = decodeBase64(image.data);
        return bytes
          ? {
              bytes,
              id: createPreviewAttachmentId({
                mimeType: image.mimeType,
                contentKey: image.data,
                contentLength: bytes.byteLength,
              }),
            }
          : null;
      }),
    [images],
  );
  const [persistedById, setPersistedById] = useState<ReadonlyMap<string, AttachmentMetadata>>(
    () => new Map(),
  );
  useEffect(() => {
    let cancelled = false;
    for (const [index, image] of images.entries()) {
      const source = decoded[index];
      if (!source) continue;
      void persistAttachmentFromBytes({
        id: source.id,
        bytes: source.bytes,
        mimeType: image.mimeType,
        fileName: `image.${image.mimeType.split("/")[1] ?? "png"}`,
      }).then((attachment) => {
        if (!cancelled) {
          setPersistedById((previous) => new Map(previous).set(source.id, attachment));
        }
        return attachment;
      });
    }
    return () => {
      cancelled = true;
    };
  }, [decoded, images]);
  return useMemo(
    () =>
      decoded.map((source) => (source ? (persistedById.get(source.id) ?? null) : "unavailable")),
    [decoded, persistedById],
  );
}

const ThemedImageOff = withUnistyles(ImageOff);
const iconForegroundMutedMapping = (theme: Theme) => ({ color: theme.colors.foregroundMuted });
const unavailableImageIcon = (
  <ThemedImageOff size={ICON_SIZE.sm} uniProps={iconForegroundMutedMapping} />
);

/** The chip for an image whose data cannot be decoded: nothing to open, said so by name. */
export function unavailableImageEntry(key: string, title: string): AttachmentEntry {
  return contentEntry({
    key,
    content: { icon: unavailableImageIcon, title, subtitle: "" },
    kind: { type: "image" },
    open: null,
    openLabel: title,
    onRemove: null,
    removeLabel: "",
    testID: "user-message-image-unavailable",
  });
}
