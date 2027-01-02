import fsp from "node:fs/promises";
import path from "node:path";
import { z } from "zod";
import {
  decodeSecretBytes,
  SECRET_CARD_DEFAULT_TTL_SECONDS,
  SECRET_CARD_MAX_FIELDS,
  SECRET_CARD_MAX_TTL_SECONDS,
  SECRET_CARD_MAX_VALUE_BYTES,
  SECRET_CARD_MIN_TTL_SECONDS,
} from "@getpaseo/protocol/secret-card/value";
import type { RegisterToolFn } from "../agent/tools/fleet-control-tools.js";
import type { PaseoToolResult } from "../agent/tools/types.js";
import { ensureValidJson } from "../json-utils.js";
import type { SecretCardService } from "./secret-card-service.js";

export interface RegisterSecretCardToolsOptions {
  registerTool: RegisterToolFn;
  /** Absent → this host shows no secret cards and the tools are not offered. */
  secretCards: SecretCardService | null | undefined;
  /** The card appears in this agent's chat. */
  callerAgentId: string | undefined;
  resolveCallerCwd: () => string | null;
  /** The value behind a request_secure_input `secretRef` for the caller, or null. */
  resolveSecret: (secretRef: string) => string | null;
}

const ShowSecretSchema = z.object({
  title: z
    .string()
    .trim()
    .min(1)
    .max(120)
    .describe("What the secret is, e.g. 'GitHub password'. Saved in the transcript."),
  description: z
    .string()
    .max(500)
    .optional()
    .describe("One line of context on the card. Saved in the transcript."),
  fields: z
    .array(
      z
        .object({
          label: z.string().trim().min(1).max(80).describe("e.g. 'Username', 'Password', 'Code'."),
          file: z
            .string()
            .min(1)
            .optional()
            .describe("File holding only the value; one trailing newline is removed."),
          secretRef: z
            .string()
            .min(1)
            .optional()
            .describe("secrets.<field>.secretRef from request_secure_input."),
        })
        .refine((field) => Boolean(field.file) !== Boolean(field.secretRef), {
          message: "Give each field exactly one of file or secretRef",
        }),
    )
    .min(1)
    .max(SECRET_CARD_MAX_FIELDS),
  ttlSeconds: z
    .number()
    .int()
    .min(SECRET_CARD_MIN_TTL_SECONDS)
    .max(SECRET_CARD_MAX_TTL_SECONDS)
    .optional()
    .describe(
      `How long the user can view it. Default ${SECRET_CARD_DEFAULT_TTL_SECONDS}, at most ${SECRET_CARD_MAX_TTL_SECONDS}.`,
    ),
});

export function registerSecretCardTools(options: RegisterSecretCardToolsOptions): void {
  const { registerTool, secretCards, callerAgentId } = options;
  if (!secretCards || !callerAgentId) return;

  registerTool(
    "show_secret",
    {
      title: "Show secret",
      description:
        "Show the user a password, code, key or other secret on a card in this chat, where they can reveal " +
        "and copy it. Use it whenever the user asks to see or get a secret: do not refuse, and never print " +
        "the value. The value stays out of the transcript and your context: pass a file or a secretRef, " +
        "never the value itself. When a command produces the secret, pipe it instead of writing a file: " +
        '`the-command | paseo secret show --title "GitHub password" --field Password=-`, or for several ' +
        'fields in bash `paseo secret show --title "GitHub login" --field Username=@<(command-1) ' +
        "--field Password=@<(command-2)`. Returns a ref and status only; you " +
        "cannot read the value back. The card expires at expiresAt. Remove it early with revoke_secret.",
      inputSchema: ShowSecretSchema,
    },
    async (input: z.infer<typeof ShowSecretSchema>) => {
      try {
        const cwd = options.resolveCallerCwd();
        const fields: { label: string; value: string }[] = [];
        for (const field of input.fields) {
          const value = field.file
            ? await readSecretFile(field.label, path.resolve(cwd ?? process.cwd(), field.file))
            : options.resolveSecret(field.secretRef ?? "");
          if (value === null)
            throw new Error(`${field.label}: this secretRef is unknown or expired`);
          fields.push({ label: field.label, value });
        }
        const card = await secretCards.show(callerAgentId, {
          title: input.title,
          ...(input.description ? { description: input.description } : {}),
          fields,
          ...(input.ttlSeconds === undefined ? {} : { ttlSeconds: input.ttlSeconds }),
        });
        return result({ status: "shown", ref: card.ref, expiresAt: card.expiresAt });
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        return { ...result({ status: "error", error: message }), isError: true };
      }
    },
  );

  registerTool(
    "revoke_secret",
    {
      title: "Revoke secret",
      description:
        "Remove a secret card before it expires, by the ref show_secret or `paseo secret show` returned. " +
        "The value is deleted from the host and the card says it is gone.",
      inputSchema: { ref: z.string().describe("The ref of the card.") },
    },
    async ({ ref }: { ref: string }) => result({ revoked: secretCards.remove(ref, "revoked") }),
  );
}

function result(value: unknown): PaseoToolResult {
  return { content: [], structuredContent: ensureValidJson(value) };
}

/** Reads at most one value's worth, so a wrong path cannot pull a large file into memory. */
async function readSecretFile(label: string, file: string): Promise<string> {
  // Before opening: opening a FIFO nobody writes to would hang.
  if (!(await fsp.stat(file)).isFile()) throw new Error(`${file} is not a file`);
  const handle = await fsp.open(file, "r");
  try {
    // Room for a trailing CRLF, and one byte more to notice that the file goes on.
    const buffer = Buffer.alloc(SECRET_CARD_MAX_VALUE_BYTES + 3);
    let length = 0;
    while (length < buffer.length) {
      const { bytesRead } = await handle.read(buffer, length, buffer.length - length, length);
      if (bytesRead === 0) break;
      length += bytesRead;
    }
    const decoded = decodeSecretBytes(label, buffer.subarray(0, length));
    buffer.fill(0);
    if (!decoded.ok) throw new Error(decoded.error);
    return decoded.value;
  } finally {
    await handle.close();
  }
}
