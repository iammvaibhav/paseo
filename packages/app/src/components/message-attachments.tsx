import { useMemo } from "react";
import { useTranslation } from "react-i18next";
import type { TFunction } from "i18next";
import type { DaemonClient } from "@getpaseo/client/internal/daemon-client";
import type { AgentAttachment } from "@getpaseo/protocol/messages";
import type { MeasuredWidthReader } from "@/hooks/use-measured-width";
import { getAgentAttachmentPillContent } from "@/attachments/attachment-pill-content";
import { getSentWorkspaceFileSubtitle } from "@/attachments/workspace-file";
import { useDaemonUploadedImages } from "@/attachments/use-daemon-uploaded-image";
import { CompactAttachments, type AttachmentEntry } from "@/components/compact-attachments";
import { contentEntry, fileKind, imageEntry } from "@/components/compact-attachments/entries";
import {
  isNativeTimelineImage,
  isUploadedImageAttachment,
  unavailableImageEntry,
  uploadedImageAsDaemonUpload,
  useNativeTimelineImages,
  type NativeTimelineImageState,
} from "@/components/user-message/uploaded-image";
import type {
  DaemonUploadedImageAttachment,
  NativeTimelineImage,
  UserMessageImage,
  UserMessageImageAttachment,
} from "@/types/stream";

function isDaemonUpload(image: UserMessageImageAttachment): image is DaemonUploadedImageAttachment {
  return image.storageType === "daemon-upload";
}

/** A sent message's images and attachments: see `CompactAttachments`. */
export function CompactMessageAttachments({
  images,
  attachments,
  client,
  serverId,
  room,
}: {
  images: readonly UserMessageImage[];
  attachments: readonly AgentAttachment[];
  client?: DaemonClient | null;
  serverId?: string;
  /** The room the line has inside the message's bubble. */
  room: MeasuredWidthReader;
}) {
  const { t } = useTranslation();
  const nativeImages = useMemo(() => images.filter(isNativeTimelineImage), [images]);
  // Fleet tools attach screenshots as uploaded files; the message shows them as images.
  const uploadedImages = useMemo(
    () => attachments.filter(isUploadedImageAttachment),
    [attachments],
  );
  const uploads = useMemo(
    () => [
      ...images.filter(
        (image): image is DaemonUploadedImageAttachment =>
          !isNativeTimelineImage(image) && isDaemonUpload(image),
      ),
      ...uploadedImages.map(uploadedImageAsDaemonUpload),
    ],
    [images, uploadedImages],
  );
  const downloaded = useDaemonUploadedImages({ images: uploads, client, serverId });
  const nativeStates = useNativeTimelineImages(nativeImages);
  const entries = useMemo(() => {
    const downloadedById = new Map(uploads.map((upload, i) => [upload.id, downloaded[i]]));
    const nativeStateByImage = new Map<NativeTimelineImage, NativeTimelineImageState>(
      nativeImages.map((image, i) => [image, nativeStates[i] ?? null]),
    );
    const openLabel = t("composer.attachments.openImage");
    const untitled = t("composer.attachments.untitledImage");
    const unavailable = t("composer.attachments.imageUnavailable");
    const imageEntries = images.map((image, index): AttachmentEntry => {
      if (isNativeTimelineImage(image)) {
        const key = `native:${index}`;
        const state = nativeStateByImage.get(image) ?? null;
        if (state === "unavailable") return unavailableImageEntry(key, unavailable);
        return imageEntry({
          key,
          metadata: state,
          fileName: null,
          mimeType: image.mimeType,
          untitled,
          open: state ? { type: "image", metadata: state } : null,
          openLabel,
          onRemove: null,
          removeLabel: "",
        });
      }
      const metadata = isDaemonUpload(image) ? (downloadedById.get(image.id) ?? null) : image;
      return imageEntry({
        key: `image:${image.id}`,
        metadata,
        fileName: image.fileName,
        mimeType: image.mimeType,
        untitled,
        open: metadata ? { type: "image", metadata } : null,
        openLabel,
        onRemove: null,
        removeLabel: "",
      });
    });
    const uploadedImageEntries = uploadedImages.map((attachment): AttachmentEntry => {
      const metadata = downloadedById.get(attachment.id) ?? null;
      return imageEntry({
        key: `uploaded:${attachment.id}`,
        metadata,
        fileName: attachment.fileName,
        mimeType: attachment.mimeType,
        untitled,
        open: metadata ? { type: "image", metadata } : null,
        openLabel,
        onRemove: null,
        removeLabel: "",
      });
    });
    const attachmentEntries = attachments
      .filter((attachment) => !isUploadedImageAttachment(attachment))
      .map((attachment, index) => sentAttachmentEntry(attachment, index, t));
    return [...imageEntries, ...uploadedImageEntries, ...attachmentEntries];
  }, [attachments, downloaded, images, nativeImages, nativeStates, t, uploadedImages, uploads]);
  return <CompactAttachments entries={entries} room={room} />;
}

function sentAttachmentEntry(
  attachment: AgentAttachment,
  index: number,
  t: TFunction,
): AttachmentEntry {
  const pill = getAgentAttachmentPillContent(attachment, t);
  const key = `${attachment.type}:${"number" in attachment ? attachment.number : index}`;
  const closed = { open: null, openLabel: pill.title, onRemove: null, removeLabel: "" };
  // A workspace file reads as it did in the draft: its type, with its path for the list.
  const path = attachment.type === "text" ? getSentWorkspaceFileSubtitle(attachment) : null;
  if (path) {
    const kind = fileKind(pill.title);
    const type = kind.type === "file" ? kind.fileType : "";
    return contentEntry({ key, content: { ...pill, subtitle: path }, type, kind, ...closed });
  }
  if (attachment.type === "text") {
    const type = attachment.externalResource?.identifier.trim();
    return contentEntry({ key, content: pill, type, ...closed });
  }
  const kind =
    attachment.type === "uploaded_file"
      ? fileKind(pill.title, pill.subtitle)
      : { type: "other" as const, name: pill.title };
  return contentEntry({ key, content: pill, kind, ...closed });
}
