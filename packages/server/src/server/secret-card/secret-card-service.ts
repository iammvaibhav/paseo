import { randomBytes } from "node:crypto";
import type { Logger } from "pino";
import { importPublicKey, sealToPublicKey } from "@getpaseo/relay/e2ee";
import {
  SECRET_CARD_TOOL_NAME,
  type SecretCardAccess,
  type SecretCardRow,
  type SecretCardState,
  type SecretCardStatus,
} from "@getpaseo/protocol/secret-card/rpc-schemas";
import {
  normalizeSecretValue,
  SECRET_CARD_DEFAULT_TTL_SECONDS,
  SECRET_CARD_MAX_FIELDS,
  SECRET_CARD_MAX_TTL_SECONDS,
  SECRET_CARD_MIN_TTL_SECONDS,
} from "@getpaseo/protocol/secret-card/value";
import type { AgentTimelineItem } from "../agent/agent-sdk-types.js";

const MAX_TITLE_LENGTH = 120;
const MAX_DESCRIPTION_LENGTH = 500;
const MAX_LABEL_LENGTH = 80;
/** Live cards across all agents: enough for real use, and a bound on what a loop can hold. */
const MAX_LIVE_CARDS = 200;
/** Ended cards whose reason is remembered, so the app can say why one is gone. */
const MAX_ENDED_CARDS = 500;
/** Shorter values match ordinary words in a title. */
const MIN_ECHO_LENGTH = 6;

/** A problem the caller can fix. Its message never contains a value. */
export class SecretCardError extends Error {}

export interface SecretCardAsk {
  title: string;
  description?: string;
  fields: { label: string; value: string }[];
  ttlSeconds?: number;
}

/** Puts the card's row in the agent's timeline. */
export interface SecretCardTimeline {
  appendTimelineItem(agentId: string, item: AgentTimelineItem): Promise<unknown>;
}

interface LiveCard {
  values: Buffer[];
  access: SecretCardAccess | null;
  timer: NodeJS.Timeout;
}

interface EndedCard {
  state: Exclude<SecretCardState, "live" | "gone">;
  access: SecretCardAccess | null;
}

/**
 * Holds the values behind secret cards, in memory only. A value leaves through `reveal`
 * alone, sealed to a key the app made for that one request.
 */
export class SecretCardService {
  private readonly live = new Map<string, LiveCard>();
  private readonly ended = new Map<string, EndedCard>();
  private readonly listeners = new Set<(status: SecretCardStatus) => void>();
  private readonly timeline: SecretCardTimeline;
  private readonly logger: Logger;

  constructor(options: { timeline: SecretCardTimeline; logger: Logger }) {
    this.timeline = options.timeline;
    this.logger = options.logger;
  }

  onChange(listener: (status: SecretCardStatus) => void): void {
    this.listeners.add(listener);
  }

  /** Stores the values and puts the card in the agent's chat. */
  async show(agentId: string, ask: SecretCardAsk): Promise<SecretCardRow> {
    const { title, description, labels, values } = checkAsk(ask);
    if (this.live.size >= MAX_LIVE_CARDS) {
      throw new SecretCardError("Too many secret cards are open; revoke one first");
    }
    const ttlMs = clampTtl(ask.ttlSeconds) * 1000;
    const ref = `sc_${randomBytes(16).toString("hex")}`;
    const row: SecretCardRow = {
      ref,
      title,
      ...(description ? { description } : {}),
      fields: labels,
      expiresAt: new Date(Date.now() + ttlMs).toISOString(),
    };
    const timer = setTimeout(() => this.end(ref, "expired"), ttlMs);
    timer.unref?.();
    // Before the row: the app may ask for the card the moment the row reaches it.
    this.live.set(ref, {
      values: values.map((value) => Buffer.from(value, "utf8")),
      access: null,
      timer,
    });
    try {
      await this.timeline.appendTimelineItem(agentId, {
        type: "tool_call",
        callId: ref,
        name: SECRET_CARD_TOOL_NAME,
        status: "completed",
        error: null,
        detail: { type: "unknown", input: row, output: null },
      });
    } catch (error) {
      this.drop(ref);
      throw error;
    }
    this.logger.info({ agentId, ref, fields: labels.length, ttlMs }, "secret_card.shown");
    return row;
  }

  status(ref: string): SecretCardStatus {
    const card = this.live.get(ref);
    if (card) return { ref, state: "live", access: card.access };
    const ended = this.ended.get(ref);
    return { ref, state: ended?.state ?? "gone", access: ended?.access ?? null };
  }

  /**
   * One value, sealed to `publicKey`. The caller has checked that the client is the app;
   * `client` is that client's own name for itself, shown on the card.
   */
  reveal(input: { ref: string; fieldIndex: number; publicKey: string; client: string }): string {
    const card = this.live.get(input.ref);
    const value = card?.values[input.fieldIndex];
    if (!card || !value) throw new SecretCardError("This secret is gone");
    let sealed: string;
    try {
      sealed = sealToPublicKey(importPublicKey(input.publicKey), value.toString("utf8"));
    } catch {
      throw new SecretCardError("The request carries no usable key");
    }
    card.access = {
      count: (card.access?.count ?? 0) + 1,
      lastAt: new Date().toISOString(),
      lastClient: input.client,
    };
    this.logger.info(
      { ref: input.ref, fieldIndex: input.fieldIndex, client: input.client },
      "secret_card.revealed",
    );
    this.emit(input.ref);
    return sealed;
  }

  /** Drops the values now. False when the card is already gone. */
  remove(ref: string, state: "dismissed" | "revoked"): boolean {
    return this.end(ref, state);
  }

  close(): void {
    for (const ref of this.live.keys()) this.drop(ref);
  }

  private end(ref: string, state: EndedCard["state"]): boolean {
    const card = this.drop(ref);
    if (!card) return false;
    this.ended.set(ref, { state, access: card.access });
    if (this.ended.size > MAX_ENDED_CARDS) {
      const oldest = this.ended.keys().next();
      if (!oldest.done) this.ended.delete(oldest.value);
    }
    this.logger.info({ ref, state }, "secret_card.ended");
    this.emit(ref);
    return true;
  }

  private drop(ref: string): LiveCard | null {
    const card = this.live.get(ref);
    if (!card) return null;
    this.live.delete(ref);
    clearTimeout(card.timer);
    for (const value of card.values) value.fill(0);
    return card;
  }

  private emit(ref: string): void {
    const status = this.status(ref);
    for (const listener of this.listeners) listener(status);
  }
}

function clampTtl(seconds: number = SECRET_CARD_DEFAULT_TTL_SECONDS): number {
  if (!Number.isFinite(seconds)) return SECRET_CARD_DEFAULT_TTL_SECONDS;
  return Math.min(SECRET_CARD_MAX_TTL_SECONDS, Math.max(SECRET_CARD_MIN_TTL_SECONDS, seconds));
}

function checkText(name: string, raw: string, maxLength: number): string {
  const text = raw.trim();
  if (!text) throw new SecretCardError(`${name} is missing`);
  if (text.length > maxLength) {
    throw new SecretCardError(`${name} is longer than ${maxLength} characters`);
  }
  return text;
}

function checkAsk(ask: SecretCardAsk) {
  const title = checkText("The title", ask.title, MAX_TITLE_LENGTH);
  const description = ask.description?.trim()
    ? checkText("The description", ask.description, MAX_DESCRIPTION_LENGTH)
    : undefined;
  if (ask.fields.length === 0 || ask.fields.length > SECRET_CARD_MAX_FIELDS) {
    throw new SecretCardError(`A card holds 1 to ${SECRET_CARD_MAX_FIELDS} fields`);
  }
  const labels: string[] = [];
  const values: string[] = [];
  for (const field of ask.fields) {
    const label = checkText("A field label", field.label, MAX_LABEL_LENGTH);
    const result = normalizeSecretValue(label, field.value);
    if (!result.ok) throw new SecretCardError(result.error);
    if (labels.includes(label)) throw new SecretCardError(`Two fields are called ${label}`);
    labels.push(label);
    values.push(result.value);
  }
  // The title, description and labels are saved in the transcript.
  const saved = [title, description ?? "", ...labels].join("\n");
  if (values.some((value) => value.length >= MIN_ECHO_LENGTH && saved.includes(value))) {
    throw new SecretCardError(
      "A value appears in the title, description or a label, which are saved in the transcript",
    );
  }
  return { title, description, labels, values };
}
