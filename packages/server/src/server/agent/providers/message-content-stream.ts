export interface AssistantMessageContentEvent {
  type: string;
  contentIndex?: number;
  delta?: string;
  /** The final text of a block, on its end event. */
  content?: string;
  /** On `thinking_end`: `narration` marks prose for the user that arrived as thinking. */
  block?: { narration?: boolean };
}

export interface AssistantMessageContentChunk {
  type: "text" | "thinking";
  text: string;
}

interface PendingContentBlock {
  chunks: AssistantMessageContentChunk[];
  complete: boolean;
  /** When the first thinking chunk came; the block's chunks are held until it is known what they are. */
  heldSince: number | null;
}

/**
 * Anthropic returns longer prose written before a tool call as a thinking block, and only the end
 * of the block says so. Such a block arrives in one burst (50 ms or less in nearly all of 1,420
 * seen), while reasoning streams for longer, so thinking is held this long before it shows live.
 */
const NARRATION_BURST_MS = 150;

// Pi and OMP identify every streamed content block with `contentIndex` and may emit deltas for
// an earlier index after a later block has already started. Paseo's timeline is append-only, so
// later blocks wait behind active earlier text/thinking blocks until those earlier blocks end
// (or the message/turn finishes). Non-streamed entries and tool-call blocks are not tracked as
// blockers so they never stall later text.
export class MessageContentStream {
  private readonly blocks = new Map<number, PendingContentBlock>();
  private readonly completedIndexes = new Set<number>();

  /** `marksNarration`: the runtime flags narration on `thinking_end`, so thinking is held first. */
  constructor(private readonly options: { marksNarration?: boolean } = {}) {}

  update(event: AssistantMessageContentEvent): AssistantMessageContentChunk[] {
    const contentIndex = readContentIndex(event);

    if (event.type === "text_delta" || event.type === "thinking_delta") {
      const chunk: AssistantMessageContentChunk = {
        type: event.type === "text_delta" ? "text" : "thinking",
        text: event.delta ?? "",
      };
      if (contentIndex === null || this.completedIndexes.has(contentIndex)) {
        return [chunk];
      }
      const block = this.ensureBlock(contentIndex);
      block.chunks.push(chunk);
      if (chunk.type === "thinking" && this.options.marksNarration) block.heldSince ??= Date.now();
      return this.flushReadyBlocks();
    }

    if (contentIndex === null) {
      return [];
    }
    if (event.type === "text_start" || event.type === "thinking_start") {
      if (!this.completedIndexes.has(contentIndex)) {
        this.ensureBlock(contentIndex);
      }
      return this.flushReadyBlocks();
    }
    if (event.type === "text_end" || event.type === "thinking_end") {
      this.completeBlock(contentIndex, event);
      return this.flushReadyBlocks();
    }
    return [];
  }

  finish(): AssistantMessageContentChunk[] {
    for (const block of this.blocks.values()) {
      block.complete = true;
    }
    const chunks = this.flushReadyBlocks();
    this.reset();
    return chunks;
  }

  reset(): void {
    this.blocks.clear();
    this.completedIndexes.clear();
  }

  private completeBlock(contentIndex: number, event: AssistantMessageContentEvent): void {
    const block = this.blocks.get(contentIndex);
    if (!block) {
      this.completedIndexes.add(contentIndex);
      return;
    }
    const narration = event.block?.narration ? event.content?.trim() : undefined;
    if (narration) block.chunks = [{ type: "text", text: narration }];
    block.complete = true;
  }

  private ensureBlock(contentIndex: number): PendingContentBlock {
    const existing = this.blocks.get(contentIndex);
    if (existing) {
      return existing;
    }
    const block: PendingContentBlock = { chunks: [], complete: false, heldSince: null };
    this.blocks.set(contentIndex, block);
    return block;
  }

  private flushReadyBlocks(): AssistantMessageContentChunk[] {
    const chunks: AssistantMessageContentChunk[] = [];
    while (this.blocks.size > 0) {
      const contentIndex = Math.min(...this.blocks.keys());
      const block = this.blocks.get(contentIndex);
      if (!block) break;
      const held = block.heldSince !== null && Date.now() - block.heldSince < NARRATION_BURST_MS;
      if (held && !block.complete) break;
      chunks.push(...block.chunks.splice(0));
      if (!block.complete) break;
      this.blocks.delete(contentIndex);
      this.completedIndexes.add(contentIndex);
    }
    return chunks;
  }
}

function readContentIndex(event: AssistantMessageContentEvent): number | null {
  return typeof event.contentIndex === "number" &&
    Number.isInteger(event.contentIndex) &&
    event.contentIndex >= 0
    ? event.contentIndex
    : null;
}
