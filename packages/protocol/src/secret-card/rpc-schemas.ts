import { z } from "zod";

/**
 * A secret card shows the user a value an agent has, without the value entering the
 * transcript. The daemon keeps the values in memory and puts a `tool_call` row named
 * SECRET_CARD_TOOL_NAME in the agent's timeline that carries only SecretCardRow. The app
 * fetches one field at a time, when the user presses Reveal or Copy, sealed to a key it made
 * for that request. See docs/secret-card.md.
 */
export const SECRET_CARD_TOOL_NAME = "secret_card";

/** What the timeline row holds as its tool input. Never a value. */
export const SecretCardRowSchema = z.object({
  ref: z.string(),
  title: z.string(),
  description: z.string().optional(),
  /** Field labels in order; a field is addressed by its index. */
  fields: z.array(z.string()),
  /** ISO time after which the daemon has dropped the values. */
  expiresAt: z.string(),
});
export type SecretCardRow = z.infer<typeof SecretCardRowSchema>;

/**
 * "live": the daemon holds the values. "gone": it does not know the card, which is what every
 * card becomes when the daemon restarts.
 */
export const SECRET_CARD_STATES = ["live", "expired", "dismissed", "revoked", "gone"] as const;
export const SecretCardStateSchema = z.enum(SECRET_CARD_STATES);
export type SecretCardState = z.infer<typeof SecretCardStateSchema>;

/** Who fetched a value last, so a read the user did not make shows on the card. */
export const SecretCardAccessSchema = z.object({
  count: z.number().int().nonnegative(),
  lastAt: z.string(),
  /** The client's own name for itself, e.g. "Chrome on macOS". */
  lastClient: z.string(),
});
export type SecretCardAccess = z.infer<typeof SecretCardAccessSchema>;

export const SecretCardStatusSchema = z.object({
  ref: z.string(),
  state: SecretCardStateSchema,
  access: SecretCardAccessSchema.nullable(),
});
export type SecretCardStatus = z.infer<typeof SecretCardStatusSchema>;

/** `paseo secret show`. The response never echoes the values. */
export const SecretCardShowRequestSchema = z.object({
  type: z.literal("secret_card.show.request"),
  requestId: z.string(),
  agentId: z.string(),
  title: z.string(),
  description: z.string().optional(),
  fields: z.array(z.object({ label: z.string(), value: z.string() })),
  ttlSeconds: z.number().optional(),
});
export const SecretCardShowResponseSchema = z.object({
  type: z.literal("secret_card.show.response"),
  payload: z.object({
    requestId: z.string(),
    card: SecretCardRowSchema.nullable(),
    error: z.string().nullable(),
  }),
});

export const SecretCardGetStatusRequestSchema = z.object({
  type: z.literal("secret_card.get_status.request"),
  requestId: z.string(),
  ref: z.string(),
});
export const SecretCardGetStatusResponseSchema = z.object({
  type: z.literal("secret_card.get_status.response"),
  payload: z.object({
    requestId: z.string(),
    status: SecretCardStatusSchema,
  }),
});

/** Refused for every client that is not the app. */
export const SecretCardRevealRequestSchema = z.object({
  type: z.literal("secret_card.reveal.request"),
  requestId: z.string(),
  ref: z.string(),
  fieldIndex: z.number().int().nonnegative(),
  /** Base64 X25519 key made for this request; the daemon seals the value to it. */
  publicKey: z.string(),
});
export const SecretCardRevealResponseSchema = z.object({
  type: z.literal("secret_card.reveal.response"),
  payload: z.object({
    requestId: z.string(),
    /** The value sealed to `publicKey` (sealToPublicKey in @getpaseo/relay). */
    sealed: z.string().nullable(),
    error: z.string().nullable(),
  }),
});

/** Drops the values now: "dismissed" when the app asks, "revoked" for an agent or the CLI. */
export const SecretCardRemoveRequestSchema = z.object({
  type: z.literal("secret_card.remove.request"),
  requestId: z.string(),
  ref: z.string(),
});
export const SecretCardRemoveResponseSchema = z.object({
  type: z.literal("secret_card.remove.response"),
  payload: z.object({
    requestId: z.string(),
    /** False when the card was already gone. */
    removed: z.boolean(),
  }),
});

/** Push: a card was read, dismissed, revoked or expired. */
export const SecretCardChangedMessageSchema = z.object({
  type: z.literal("secret_card.changed"),
  // Event-push delivery stamps the owning subscription; absent on broadcast delivery.
  subscriptionId: z.string().optional(),
  status: SecretCardStatusSchema,
});
export type SecretCardChangedMessage = z.infer<typeof SecretCardChangedMessageSchema>;

export const SECRET_CARD_INBOUND_SCHEMAS = [
  SecretCardShowRequestSchema,
  SecretCardGetStatusRequestSchema,
  SecretCardRevealRequestSchema,
  SecretCardRemoveRequestSchema,
] as const;

export const SECRET_CARD_OUTBOUND_SCHEMAS = [
  SecretCardShowResponseSchema,
  SecretCardGetStatusResponseSchema,
  SecretCardRevealResponseSchema,
  SecretCardRemoveResponseSchema,
  SecretCardChangedMessageSchema,
] as const;
