import type pino from "pino";
import type { SessionInboundMessage, SessionOutboundMessage } from "../messages.js";
import { SecretCardError, type SecretCardService } from "./secret-card-service.js";

type SecretCardRequest = Extract<SessionInboundMessage, { type: `secret_card.${string}.request` }>;
type RequestOf<T extends SecretCardRequest["type"]> = Extract<SecretCardRequest, { type: T }>;

const UNAVAILABLE = "This host does not show secrets";

export interface SecretCardSessionOptions {
  emit(message: SessionOutboundMessage): void;
  service: SecretCardService | null;
  /** The client is the app with a person in front of it, by its own account. */
  isApp: boolean;
  describeClient(): string;
  logger: pino.Logger;
}

/** Serves secret_card.* requests for one client session. */
export class SecretCardSession {
  public constructor(private readonly options: SecretCardSessionOptions) {}

  public dispatch(message: SessionInboundMessage): Promise<void> | undefined {
    switch (message.type) {
      case "secret_card.show.request":
        return this.handleShow(message);
      case "secret_card.get_status.request":
        return this.handleGetStatus(message);
      case "secret_card.reveal.request":
        return this.handleReveal(message);
      case "secret_card.remove.request":
        return this.handleRemove(message);
      default:
        return undefined;
    }
  }

  private async handleShow(request: RequestOf<"secret_card.show.request">) {
    const respond = (card: Awaited<ReturnType<SecretCardService["show"]>> | null, error?: string) =>
      this.options.emit({
        type: "secret_card.show.response",
        payload: { requestId: request.requestId, card, error: error ?? null },
      });
    const { service } = this.options;
    if (!service) return respond(null, UNAVAILABLE);
    try {
      respond(
        await service.show(request.agentId, {
          title: request.title,
          ...(request.description ? { description: request.description } : {}),
          fields: request.fields,
          ...(request.ttlSeconds === undefined ? {} : { ttlSeconds: request.ttlSeconds }),
        }),
      );
    } catch (error) {
      respond(null, this.describeError(error));
    }
  }

  private async handleGetStatus(request: RequestOf<"secret_card.get_status.request">) {
    const { service } = this.options;
    this.options.emit({
      type: "secret_card.get_status.response",
      payload: {
        requestId: request.requestId,
        status: service?.status(request.ref) ?? {
          ref: request.ref,
          state: "gone",
          access: null,
        },
      },
    });
  }

  private async handleReveal(request: RequestOf<"secret_card.reveal.request">) {
    const respond = (sealed: string | null, error: string | null) =>
      this.options.emit({
        type: "secret_card.reveal.response",
        payload: { requestId: request.requestId, sealed, error },
      });
    const { service, isApp } = this.options;
    if (!isApp) {
      this.options.logger.warn(
        { ref: request.ref, client: this.options.describeClient() },
        "secret_card.reveal_refused",
      );
      return respond(null, "Only the Paseo app can show this secret");
    }
    if (!service) return respond(null, UNAVAILABLE);
    try {
      const client = this.options.describeClient();
      respond(
        service.reveal({
          ref: request.ref,
          fieldIndex: request.fieldIndex,
          publicKey: request.publicKey,
          client,
        }),
        null,
      );
    } catch (error) {
      respond(null, this.describeError(error));
    }
  }

  private async handleRemove(request: RequestOf<"secret_card.remove.request">) {
    const { service, isApp } = this.options;
    this.options.emit({
      type: "secret_card.remove.response",
      payload: {
        requestId: request.requestId,
        removed: service?.remove(request.ref, isApp ? "dismissed" : "revoked") ?? false,
      },
    });
  }

  private describeError(error: unknown): string {
    if (error instanceof SecretCardError) return error.message;
    const message = error instanceof Error ? error.message : String(error);
    this.options.logger.warn({ err: message }, "secret_card.request_failed");
    return message;
  }
}
