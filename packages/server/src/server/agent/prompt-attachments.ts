import type {
  AgentAttachment,
  FirstAgentContext,
  UploadedFileAttachment,
  UploadedImage,
} from "@getpaseo/protocol/messages";
import { renderPromptAttachmentAsText } from "@getpaseo/protocol/prompt-attachment-text";
import type { Logger } from "pino";
import {
  readUploadedImageFile,
  writeStoredUpload,
  writeUploadedImage,
} from "../file-upload/index.js";
import type { AgentPromptContentBlock, AgentPromptInput } from "./agent-sdk-types.js";
import { sniffRasterMimeType } from "./image-dimensions.js";
import { preprocessImages } from "./preprocess-image.js";

export { renderPromptAttachmentAsText };

export interface ResolvedAgentPrompt {
  prompt: AgentPromptInput;
  /**
   * The prompt without the files just saved from inline images. Their ids are random, so only this
   * one stays the same when a client repeats a request.
   */
  requestPrompt: AgentPromptInput;
  uploadedImages: UploadedImage[];
  /** The uploaded images the client sent, without the files just saved from inline images. */
  clientUploadedImages: UploadedImage[];
  /** What a queued message saves: inline images as uploaded files, then the sent attachments. */
  attachments: AgentAttachment[];
}

export function buildAgentPrompt(
  text: string,
  images?: Array<{ data: string; mimeType: string }>,
  attachments?: AgentAttachment[],
): AgentPromptInput {
  const normalized = text.trim();
  const hasImages = (images?.length ?? 0) > 0;
  const hasAttachments = (attachments?.length ?? 0) > 0;
  if (!hasImages && !hasAttachments) {
    return normalized;
  }

  const chatHistoryAttachments: AgentAttachment[] = [];
  const otherAttachments: AgentAttachment[] = [];
  for (const attachment of attachments ?? []) {
    if (attachment.type === "text" && attachment.contextKind === "chat_history") {
      chatHistoryAttachments.push(attachment);
    } else {
      otherAttachments.push(attachment);
    }
  }

  const blocks: AgentPromptContentBlock[] = [...chatHistoryAttachments];
  if (normalized.length > 0) {
    blocks.push({ type: "text", text: normalized });
  }
  for (const image of images ?? []) {
    blocks.push({
      type: "image",
      data: image.data,
      mimeType: image.mimeType,
    });
  }
  blocks.push(...otherAttachments);
  return blocks;
}

/**
 * Whether a native image is the inline copy of an uploaded_file attachment in
 * the same prompt. Fleet tools and storePromptImages send an image both ways:
 * the native block for the model, the attachment for its path.
 */
export function isUploadedFileCopy(
  image: { data: string; mimeType: string },
  uploads: readonly UploadedFileAttachment[],
): boolean {
  return uploads.some(
    (upload) =>
      upload.mimeType === image.mimeType && Buffer.byteLength(image.data, "base64") === upload.size,
  );
}

function imageFileExtension(mimeType: string): string {
  const subtype = mimeType.split("/")[1]?.split(/[+;]/)[0]?.trim().toLowerCase() ?? "";
  if (subtype === "jpeg") return "jpg";
  return /^[a-z0-9.-]+$/.test(subtype) ? subtype : "bin";
}

/**
 * Saves each inline prompt image that has no uploaded_file copy yet into the
 * upload store and returns the attachments with those copies appended. The
 * model still gets the native image; the attachment tells the agent the
 * file's path so it can hand the image on (fleet_send_prompt attachments,
 * WhatsApp media). Without a paseoHome the attachments pass through.
 */
export async function storePromptImages(
  paseoHome: string | undefined,
  images: ReadonlyArray<{ data: string; mimeType: string }> | undefined,
  attachments: AgentAttachment[] | undefined,
): Promise<AgentAttachment[] | undefined> {
  if (!paseoHome || !images || images.length === 0) return attachments;
  const uploads = (attachments ?? []).filter(
    (attachment): attachment is UploadedFileAttachment => attachment.type === "uploaded_file",
  );
  const stored: AgentAttachment[] = [];
  // Sequential: each image is written to disk in turn.
  for (const [index, image] of images.entries()) {
    if (isUploadedFileCopy(image, uploads)) continue;
    stored.push(
      await writeStoredUpload(paseoHome, {
        fileName: `image-${index + 1}.${imageFileExtension(image.mimeType)}`,
        mimeType: image.mimeType,
        bytes: Buffer.from(image.data, "base64"),
      }),
    );
  }
  return stored.length > 0 ? [...(attachments ?? []), ...stored] : attachments;
}

function isUploadedImageAttachment(
  attachment: AgentAttachment,
): attachment is UploadedFileAttachment & { role: "image" } {
  return attachment.type === "uploaded_file" && attachment.role === "image";
}

/**
 * Fleet tools send an image both ways: inline for the model, and as a stored file for its path.
 * That file already is the image's upload, so it takes the image's place and nothing is saved twice.
 */
function adoptStoredCopies(
  images: ReadonlyArray<{ data: string; mimeType: string }>,
  attachments: readonly AgentAttachment[],
): { images: Array<{ data: string; mimeType: string }>; attachments: AgentAttachment[] } {
  const adopted = new Set<AgentAttachment>();
  const unsaved = images.filter((image) => {
    const copy = attachments.find(
      (attachment) =>
        attachment.type === "uploaded_file" &&
        !attachment.role &&
        !adopted.has(attachment) &&
        isUploadedFileCopy(image, [attachment]),
    );
    if (copy) adopted.add(copy);
    return !copy;
  });
  return {
    images: unsaved,
    attachments: attachments.map((attachment) =>
      attachment.type === "uploaded_file" && adopted.has(attachment)
        ? { ...attachment, role: "image" as const }
        : attachment,
    ),
  };
}

/**
 * Inline images are saved as uploaded files, so history records name a file instead of its bytes.
 */
export async function resolveAgentPrompt(input: {
  paseoHome?: string;
  text: string;
  images?: Array<{ data: string; mimeType: string }>;
  attachments?: AgentAttachment[];
  logger?: Logger;
}): Promise<ResolvedAgentPrompt> {
  const { images: inlineImages, attachments: sentAttachments } = adoptStoredCopies(
    input.images ?? [],
    input.attachments ?? [],
  );
  if (inlineImages.length > 0 && !input.paseoHome) {
    throw new Error("paseoHome is required to save inline images.");
  }
  const savedInlineImages = await Promise.all(
    inlineImages.map((image) =>
      writeUploadedImage({ paseoHome: input.paseoHome as string, ...image }),
    ),
  );
  const attachments = [...savedInlineImages, ...sentAttachments];
  const uploadedImages: UploadedImage[] = [];
  const uploadedImageAttachments: Array<UploadedFileAttachment & { role: "image" }> = [];
  const remainingAttachments: AgentAttachment[] = [];
  for (const attachment of attachments) {
    if (isUploadedImageAttachment(attachment)) {
      uploadedImageAttachments.push(attachment);
    } else {
      remainingAttachments.push(attachment);
    }
  }

  const uploadedPayloads: Array<{ data: string; mimeType: string }> = [];
  if (uploadedImageAttachments.length > 0) {
    if (!input.paseoHome) {
      throw new Error("paseoHome is required to resolve uploaded image attachments.");
    }
    for (const attachment of uploadedImageAttachments) {
      const uploadedImage: UploadedImage = {
        id: attachment.id,
        fileName: attachment.fileName,
        mimeType: attachment.mimeType,
        size: attachment.size,
        path: attachment.path,
      };
      const file = await readUploadedImageFile({
        paseoHome: input.paseoHome,
        uploadedImage,
      });
      const storedMimeType = sniffRasterMimeType(file.bytes) ?? attachment.mimeType;
      uploadedPayloads.push({
        data: file.bytes.toString("base64"),
        mimeType: storedMimeType,
      });
      uploadedImages.push({
        ...uploadedImage,
        mimeType: storedMimeType,
        size: file.size,
        path: file.resolvedPath,
      });
    }
  }

  const processedImages =
    uploadedPayloads.length > 0
      ? ((await preprocessImages({ images: uploadedPayloads, logger: input.logger })) ?? [])
      : [];

  const savedInlineImageIds = new Set(savedInlineImages.map((image) => image.id));
  const clientUploadedImages = uploadedImages.filter((image) => !savedInlineImageIds.has(image.id));
  // Beside each native image the agent gets a role-less uploaded_file copy: the fileId and path
  // text it hands the image on with. Inline images were saved as uploads above, so they get the
  // same pair.
  const promptNamingFiles = (images: readonly UploadedImage[]): AgentPromptInput =>
    buildAgentPrompt(input.text, processedImages, [
      ...remainingAttachments,
      ...images.map((image): UploadedFileAttachment => ({ type: "uploaded_file", ...image })),
    ]);
  const prompt = promptNamingFiles(uploadedImages);
  return {
    prompt,
    requestPrompt: savedInlineImages.length > 0 ? promptNamingFiles(clientUploadedImages) : prompt,
    uploadedImages,
    clientUploadedImages,
    attachments,
  };
}

export type WorkspaceNamingContext = FirstAgentContext & { imageCount?: number };

export function buildAgentBranchNameSeed(
  firstAgentContext:
    | { prompt?: string; imageCount?: number; attachments?: readonly AgentAttachment[] }
    | undefined,
): string | undefined {
  if (!firstAgentContext) {
    return undefined;
  }
  const parts: string[] = [];
  const prompt = firstAgentContext.prompt?.trim();
  if (prompt) {
    parts.push(["<user-prompt>", prompt, "</user-prompt>"].join("\n"));
  }
  const renderedAttachments: string[] = [];
  const { imageCount } = firstAgentContext;
  if (imageCount) {
    renderedAttachments.push(
      imageCount === 1 ? "1 image attachment" : String(imageCount) + " image attachments",
    );
  }
  for (const attachment of firstAgentContext.attachments ?? []) {
    const rendered = renderPromptAttachmentAsText(attachment).trim();
    if (rendered) {
      renderedAttachments.push(rendered);
    }
  }
  if (renderedAttachments.length > 0) {
    parts.push(["<attachments>", renderedAttachments.join("\n\n"), "</attachments>"].join("\n"));
  }
  return parts.length > 0 ? parts.join("\n\n") : undefined;
}
