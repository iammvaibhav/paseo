import { Command } from "commander";
import {
  SECRET_CARD_DEFAULT_TTL_SECONDS,
  SECRET_CARD_MAX_TTL_SECONDS,
  SECRET_CARD_MIN_TTL_SECONDS,
} from "@getpaseo/protocol/secret-card/value";
import { withOutput } from "../../output/index.js";
import type {
  CommandError,
  CommandOptions,
  OutputSchema,
  SingleResult,
} from "../../output/index.js";
import { resolveCallerAgentId } from "../../utils/caller-agent.js";
import { connectToDaemon } from "../../utils/client.js";
import { addJsonAndDaemonHostOptions, collectMultiple } from "../../utils/command-options.js";
import { parseDuration } from "../../utils/duration.js";
import { readSecretFields } from "./read-fields.js";

const SHOW_HELP = `
Shows a secret on a card in the agent's chat, where the user can reveal and copy it.
The value stays out of the transcript: this command prints a ref and a status only,
and nothing can read the value back except the Paseo app.

Examples:
  $ my-vault get github | paseo secret show --title "GitHub password" --field Password=-
  $ paseo secret show --title "GitHub login" \\
      --field Username=@<(my-vault get github username) \\
      --field Password=@<(my-vault get github password)
  $ paseo secret revoke sc_…

One trailing newline is removed. Empty, binary and larger than 64 KB values are refused.
`;

interface SecretShowOptions extends CommandOptions {
  title?: string;
  description?: string;
  field?: string[];
  ttl?: string;
  agent?: string;
}

interface SecretShown {
  ref: string;
  status: "shown";
  title: string;
  fields: string[];
  expiresAt: string;
}

const shownSchema: OutputSchema<SecretShown> = {
  idField: "ref",
  columns: [
    { header: "REF", field: "ref", width: 36 },
    { header: "STATUS", field: "status", width: 8 },
    { header: "FIELDS", field: (item) => item.fields.join(", "), width: 24 },
    { header: "EXPIRES", field: "expiresAt", width: 26 },
  ],
};

interface SecretRevoked {
  ref: string;
  status: "revoked" | "already gone";
}

const revokedSchema: OutputSchema<SecretRevoked> = {
  idField: "ref",
  columns: [
    { header: "REF", field: "ref", width: 36 },
    { header: "STATUS", field: "status", width: 14 },
  ],
};

type DaemonClient = Awaited<ReturnType<typeof connectToDaemon>>;

async function withSecretCards<T>(
  options: CommandOptions,
  run: (client: DaemonClient) => Promise<T>,
): Promise<T> {
  const client = await connectToDaemon({ target: options.daemonTarget });
  try {
    if (client.getLastServerInfoMessage()?.features?.secretCards !== true) {
      throw {
        code: "SECRET_CARDS_UNSUPPORTED",
        message: "This host cannot show secrets yet; update Paseo on it",
      } satisfies CommandError;
    }
    return await run(client);
  } finally {
    await client.close().catch(() => {});
  }
}

function parseTtl(ttl: string | undefined): number | undefined {
  if (ttl === undefined) return undefined;
  const seconds = parseDuration(ttl) / 1000;
  if (seconds < SECRET_CARD_MIN_TTL_SECONDS || seconds > SECRET_CARD_MAX_TTL_SECONDS) {
    throw {
      code: "INVALID_TTL",
      message: `--ttl must be between ${SECRET_CARD_MIN_TTL_SECONDS}s and ${SECRET_CARD_MAX_TTL_SECONDS / 3600}h`,
    } satisfies CommandError;
  }
  return seconds;
}

async function runShowCommand(
  options: SecretShowOptions,
  _command: Command,
): Promise<SingleResult<SecretShown>> {
  const ttlSeconds = parseTtl(options.ttl);
  const fields = await readSecretFields(options.field ?? []);
  return withSecretCards(options, async (client) => {
    const agentId = options.agent ?? (await resolveCallerAgentId(client));
    if (!agentId) {
      throw {
        code: "MISSING_AGENT",
        message: "No agent to show the card in",
        details: "Run this inside a Paseo agent, or pass --agent <id>",
      } satisfies CommandError;
    }
    const { card, error } = await client.secretCardRequest("secret_card.show.request", {
      agentId,
      title: options.title ?? "",
      ...(options.description ? { description: options.description } : {}),
      fields,
      ...(ttlSeconds === undefined ? {} : { ttlSeconds }),
    });
    if (!card) {
      throw {
        code: "SECRET_NOT_SHOWN",
        message: error ?? "The host did not show the secret",
      } satisfies CommandError;
    }
    return {
      type: "single",
      data: {
        ref: card.ref,
        status: "shown",
        title: card.title,
        fields: card.fields,
        expiresAt: card.expiresAt,
      },
      schema: shownSchema,
    };
  });
}

async function runRevokeCommand(
  ref: string,
  options: CommandOptions,
  _command: Command,
): Promise<SingleResult<SecretRevoked>> {
  return withSecretCards(options, async (client) => {
    const { removed } = await client.secretCardRequest("secret_card.remove.request", { ref });
    return {
      type: "single",
      data: { ref, status: removed ? "revoked" : "already gone" },
      schema: revokedSchema,
    };
  });
}

export function createSecretCommand(): Command {
  const secret = new Command("secret").description(
    "Show the user a secret without putting it in the transcript",
  );

  addJsonAndDaemonHostOptions(
    secret
      .command("show")
      .description("Show a secret from stdin or files on a card in the agent's chat")
      .requiredOption("--title <title>", "What the secret is (saved in the transcript)")
      .option("--description <text>", "One line of context (saved in the transcript)")
      .option(
        "--field <label=source>",
        "A field: Label=- reads stdin, Label=@path reads a file (repeatable; default Secret=-)",
        collectMultiple,
        [],
      )
      .option(
        "--ttl <duration>",
        `How long the user can view it, at most ${SECRET_CARD_MAX_TTL_SECONDS / 3600}h (default: ${SECRET_CARD_DEFAULT_TTL_SECONDS / 60}m)`,
      )
      .option("--agent <id>", "Agent whose chat shows the card (default: the calling agent)")
      .addHelpText("after", SHOW_HELP),
  ).action(withOutput(runShowCommand));

  addJsonAndDaemonHostOptions(
    secret
      .command("revoke")
      .description("Remove a secret card before it expires")
      .argument("<ref>", "Ref that `secret show` printed"),
  ).action(withOutput(runRevokeCommand));

  return secret;
}
