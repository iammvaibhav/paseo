// No zod here: the CLI loads this file on its own.

export const SECRET_CARD_MAX_FIELDS = 10;
/** Longest value a field accepts; anything larger is a file, not a secret to copy. */
export const SECRET_CARD_MAX_VALUE_BYTES = 64 * 1024;
export const SECRET_CARD_DEFAULT_TTL_SECONDS = 10 * 60;
export const SECRET_CARD_MIN_TTL_SECONDS = 30;
export const SECRET_CARD_MAX_TTL_SECONDS = 4 * 3600;

export type SecretValueResult = { ok: true; value: string } | { ok: false; error: string };

// C0 controls other than tab, line feed and carriage return, plus DEL: never typed, so binary.
// oxlint-disable-next-line no-control-regex
const BINARY_CONTROLS = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/;

/** Bytes from a pipe or a file as text. Errors name the field, never the content. */
export function decodeSecretBytes(label: string, bytes: Uint8Array): SecretValueResult {
  if (bytes.byteLength > SECRET_CARD_MAX_VALUE_BYTES + 2) return tooLong(label);
  try {
    return {
      ok: true,
      value: new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes),
    };
  } catch {
    return binary(label);
  }
}

/** The value the card shows: exactly one trailing newline removed, or why it is refused. */
export function normalizeSecretValue(label: string, raw: string): SecretValueResult {
  const value = raw.replace(/\r?\n$/, "");
  if (value === "") return { ok: false, error: `${label} is empty` };
  if (new TextEncoder().encode(value).byteLength > SECRET_CARD_MAX_VALUE_BYTES) {
    return tooLong(label);
  }
  if (BINARY_CONTROLS.test(value)) return binary(label);
  return { ok: true, value };
}

function tooLong(label: string): SecretValueResult {
  return {
    ok: false,
    error: `${label} is larger than ${SECRET_CARD_MAX_VALUE_BYTES / 1024} KB`,
  };
}

function binary(label: string): SecretValueResult {
  return { ok: false, error: `${label} is binary; encode it first, for example with base64` };
}
