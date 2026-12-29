import { randomUUID } from "node:crypto";
import type { VoiceLiveScreenAction } from "@getpaseo/protocol/messages";
import type { SessionOutboundMessage } from "../../../messages.js";

/** The client answers once the call has moved, which on another host opens a new voice line. */
const ANSWER_TIMEOUT_MS = 20_000;

export type ScreenAnswer = { status: string } & Record<string, unknown>;

/** Asks the client a call comes from to do something on its screen, and waits for what came of it. */
export class ScreenRequests {
  private readonly waiting = new Map<string, (answer: ScreenAnswer) => void>();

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
    this.waiting.set(requestId, (answer) => {
      clearTimeout(timer);
      this.waiting.delete(requestId);
      resolve(answer);
    });
    emit({ type: "voice.live.screen.request", payload: { requestId, agentId, action } });
    return promise;
  }

  answer(requestId: string, answer: ScreenAnswer): void {
    this.waiting.get(requestId)?.(answer);
  }
}
