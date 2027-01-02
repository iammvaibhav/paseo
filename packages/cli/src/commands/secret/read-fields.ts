import { createReadStream } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import {
  decodeSecretBytes,
  SECRET_CARD_MAX_VALUE_BYTES,
} from "@getpaseo/protocol/secret-card/value";
import type { CommandError } from "../../output/index.js";

export interface SecretField {
  label: string;
  value: string;
}

type SecretInput = NodeJS.ReadableStream & { isTTY?: boolean };

const FIELD_USAGE =
  'Use "Label=-" for stdin or "Label=@path" for a file, for example --field Password=-';

function fail(code: string, message: string, details?: string): never {
  throw { code, message, ...(details ? { details } : {}) } satisfies CommandError;
}

/**
 * Reads the fields named by `--field`. A value never comes from an argument: arguments show in
 * `ps` and in the transcript, so an inline value is refused without repeating it.
 */
export async function readSecretFields(
  specs: readonly string[],
  stdin: SecretInput = process.stdin,
): Promise<SecretField[]> {
  const sources = (specs.length > 0 ? specs : ["Secret=-"]).map(parseSpec);
  if (sources.filter((source) => source.from === "-").length > 1) {
    fail("INVALID_FIELD", "Only one field can read stdin", FIELD_USAGE);
  }
  const fields: SecretField[] = [];
  for (const { label, from } of sources) {
    if (from === "-" && stdin.isTTY) {
      fail(
        "NO_INPUT",
        `Pipe the value of ${label} to this command`,
        'the-command | paseo secret show --title "GitHub password"',
      );
    }
    const input = from === "-" ? stdin : createReadStream(resolveFile(from));
    const decoded = decodeSecretBytes(label, await readLimited(label, input));
    if (!decoded.ok) fail("INVALID_VALUE", decoded.error);
    fields.push({ label, value: decoded.value });
  }
  return fields;
}

function parseSpec(spec: string): { label: string; from: string } {
  const split = spec.indexOf("=");
  const label = spec.slice(0, Math.max(split, 0)).trim();
  const source = spec.slice(split + 1);
  if (!label) fail("INVALID_FIELD", "A --field has no label", FIELD_USAGE);
  if (source === "-") return { label, from: "-" };
  if (source.startsWith("@") && source.length > 1) return { label, from: source.slice(1) };
  return fail("INVALID_FIELD", `${label} must come from stdin or a file`, FIELD_USAGE);
}

function resolveFile(file: string): string {
  return file.startsWith("~/") ? path.join(homedir(), file.slice(2)) : file;
}

async function readLimited(label: string, input: NodeJS.ReadableStream): Promise<Uint8Array> {
  const chunks: Buffer[] = [];
  let length = 0;
  try {
    for await (const chunk of input) {
      const bytes = typeof chunk === "string" ? Buffer.from(chunk) : (chunk as Buffer);
      chunks.push(bytes);
      length += bytes.byteLength;
      // Past the limit decodeSecretBytes refuses it; stop reading.
      if (length > SECRET_CARD_MAX_VALUE_BYTES + 2) break;
    }
  } catch (error) {
    fail("READ_FAILED", `Could not read ${label}: ${(error as Error).message}`);
  }
  return Buffer.concat(chunks);
}
