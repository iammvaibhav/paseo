import { randomUUID } from "node:crypto";
import type { VoiceLiveScreenAction, VoiceLiveScreenFailure } from "@getpaseo/protocol/messages";
import type pino from "pino";
import type { SessionOutboundMessage } from "../../../messages.js";

/** The client answers once the call has moved, which on another host opens a new voice line. */
const ANSWER_TIMEOUT_MS = 20_000;

export type ScreenAnswer = { status: string } & Record<string, unknown>;

/** Asks the client a call comes from to do something on its screen, and waits for what came of it. */
export class ScreenRequests {
  private readonly waiting = new Map<
    string,
    (answer: ScreenAnswer, failure?: VoiceLiveScreenFailure) => void
  >();

  constructor(private readonly logger: pino.Logger) {}

  ask(
    agentId: string,
    action: VoiceLiveScreenAction,
    emit: (message: SessionOutboundMessage) => void,
  ): Promise<ScreenAnswer> {
    const requestId = randomUUID();
    const { promise, resolve } = Promise.withResolvers<ScreenAnswer>();
    const timer = setTimeout(
      () => this.answer(requestId, { status: "no_answer" }),
      ANSWER_TIMEOUT_MS,
    );
    this.waiting.set(requestId, (answer, failure) => {
      clearTimeout(timer);
      this.waiting.delete(requestId);
      if (answer.status === "failed" && failure) {
        const { stage, error, reason, method, line, column } = failure;
        this.logger.warn(
          { kind: action.kind, back: action.back, stage, error, reason, method, line, column },
          "live_voice.screen_failed",
        );
      }
      resolve(answer);
    });
    emit({ type: "voice.live.screen.request", payload: { requestId, agentId, action } });
    return promise;
  }

  answer(requestId: string, answer: ScreenAnswer, failure?: VoiceLiveScreenFailure): void {
    this.waiting.get(requestId)?.(answer, failure);
  }
}
