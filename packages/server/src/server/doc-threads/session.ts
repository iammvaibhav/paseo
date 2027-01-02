import type pino from "pino";
import { DocThreadsError, type DocThreadsService } from "./service.js";
import type { SessionInboundMessage, SessionOutboundMessage } from "../messages.js";

export type DocThreadsRequest = Extract<
  SessionInboundMessage,
  { type: `doc_threads.${string}.request` }
>;
interface Attempt<T> {
  value: T;
  error: string | null;
}

function isRequest(message: SessionInboundMessage): message is DocThreadsRequest {
  return message.type.startsWith("doc_threads.") && message.type.endsWith(".request");
}

export interface DocThreadsSessionOptions {
  emit(message: SessionOutboundMessage): void;
  /** Null when this host has no thread store. */
  service: DocThreadsService | null;
  logger: pino.Logger;
}

export class DocThreadsSession {
  private readonly emit: (message: SessionOutboundMessage) => void;
  private readonly service: DocThreadsService | null;
  private readonly logger: pino.Logger;

  constructor(options: DocThreadsSessionOptions) {
    this.emit = options.emit;
    this.service = options.service;
    this.logger = options.logger;
  }

  searchChat(agentId: string, query: string, epoch: string) {
    return this.service?.searchChat(agentId, query, epoch);
  }

  dispatch(message: SessionInboundMessage): Promise<void> | undefined {
    return isRequest(message) ? this.handle(message) : undefined;
  }

  async handle(message: DocThreadsRequest): Promise<void> {
    const { requestId } = message;
    switch (message.type) {
      case "doc_threads.list.request": {
        const { value, error } = await this.attempt((service) => service.listThreads(message));
        this.emit({
          type: "doc_threads.list.response",
          payload: { requestId, error, threads: value ?? [] },
        });
        return;
      }
      case "doc_threads.create.request": {
        const { value, error } = await this.attempt((service) => service.createThread(message));
        this.emit({
          type: "doc_threads.create.response",
          payload: { requestId, error, thread: value },
        });
        return;
      }
      case "doc_threads.reply.request": {
        const { value, error } = await this.attempt((service) =>
          service.replyToThread(message, "user"),
        );
        this.emit({
          type: "doc_threads.reply.response",
          payload: { requestId, error, thread: value },
        });
        return;
      }
      case "doc_threads.resolve.request": {
        const { value, error } = await this.attempt((service) => service.resolveThread(message));
        this.emit({
          type: "doc_threads.resolve.response",
          payload: { requestId, error, thread: value },
        });
        return;
      }
      case "doc_threads.send_all.request": {
        const { value, error } = await this.attempt((service) => service.sendThreads(message));
        this.emit({
          type: "doc_threads.send_all.response",
          payload: { requestId, error, sent: value === true },
        });
        return;
      }
      case "doc_threads.mark_read.request": {
        const { error } = await this.attempt(async (service) => service.markRead(message.threadId));
        this.emit({ type: "doc_threads.mark_read.response", payload: { requestId, error } });
        return;
      }
      case "doc_threads.summarize.request": {
        const { value, error } = await this.attempt((service) =>
          service.summarize(message.threadId),
        );
        this.emit({
          type: "doc_threads.summarize.response",
          payload: { requestId, error, summary: value ?? "" },
        });
        return;
      }
      case "doc_threads.send_summary.request": {
        const { value, error } = await this.attempt((service) => service.sendSummary(message));
        this.emit({
          type: "doc_threads.send_summary.response",
          payload: { requestId, error, thread: value },
        });
        return;
      }
      case "doc_threads.recipients.request": {
        const { value, error } = await this.attempt((service) =>
          service.listRecipients(message.cwd),
        );
        this.emit({
          type: "doc_threads.recipients.response",
          payload: { requestId, error, recipients: value ?? [] },
        });
      }
    }
  }

  private async attempt<T>(
    work: (service: DocThreadsService) => Promise<T>,
  ): Promise<Attempt<T | null>> {
    try {
      if (!this.service) {
        throw new DocThreadsError("invalid", "Doc threads are unavailable on this host");
      }
      return { value: await work(this.service), error: null };
    } catch (error) {
      if (!(error instanceof DocThreadsError))
        this.logger.error({ err: error }, "Doc threads request failed");
      return { value: null, error: error instanceof Error ? error.message : String(error) };
    }
  }
}
