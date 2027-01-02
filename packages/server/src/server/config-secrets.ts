import { readFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { getDaemonConfigPath, parseConfigText } from "./daemon-config-layout.js";
import { ensurePrivateFile, ensurePrivateFileAsync } from "./private-files.js";

/**
 * Secrets of config.json live in `$PASEO_HOME/secrets.json` (mode 0600), a flat
 * `{ "<name>": "<value>" }` object. config.json holds `secret://<name>` instead, so printing it
 * shows no secret. Any string field can hold a reference. Paseo names a secret after its field:
 * `peers/prod/password`, `agents/providers/omp/env/EXA_API_KEY`.
 */
const REFERENCE = /^secret:\/\/(\S+)$/;

/** Fields whose plain value Paseo keeps out of config.json. A field matched by mistake still works. */
const SECRET_KEY =
  /passw(?:or)?d|passphrase|secret|token(?!s|iz)|authorization|credential|cookie|(?:api|private|access|auth)[_-]?key|_(?:key|pat|auth)$/i;

/** A shorter value may be an ordinary word that other fields hold too. */
const MIN_RECOGNIZABLE_LENGTH = 8;

export interface ConfigSecrets {
  values: Record<string, string>;
  /** Why the file could not be used. Never quotes its content. */
  error?: string;
}

/** Files to write, in order. Every prefix of the list leaves a configuration that resolves. */
export type ConfigWrites = Array<readonly [filePath: string, data: string]>;

type StringVisitor = (value: string, field: string, isSecret: boolean) => string;

export function getConfigSecretsPath(paseoHome: string): string {
  return path.join(paseoHome, "secrets.json");
}

function parseSecrets(filePath: string, raw: string): ConfigSecrets {
  try {
    const parsed = parseConfigText(raw);
    if (
      parsed !== null &&
      typeof parsed === "object" &&
      !Array.isArray(parsed) &&
      Object.values(parsed).every((value) => typeof value === "string")
    ) {
      return { values: parsed as Record<string, string> };
    }
  } catch {
    // JSON.parse errors quote the text they fail on, so the cause is dropped.
  }
  return { values: {}, error: `${filePath} is not a JSON object of strings` };
}

function unreadableSecrets(filePath: string, error: unknown): ConfigSecrets {
  const code = (error as NodeJS.ErrnoException).code;
  if (code === "ENOENT") return { values: {} };
  return { values: {}, error: `${filePath} cannot be read (${code ?? "unknown error"})` };
}

export function readConfigSecrets(paseoHome: string): ConfigSecrets {
  const filePath = getConfigSecretsPath(paseoHome);
  try {
    ensurePrivateFile(filePath);
    return parseSecrets(filePath, readFileSync(filePath, "utf8"));
  } catch (error) {
    return unreadableSecrets(filePath, error);
  }
}

export async function readConfigSecretsAsync(paseoHome: string): Promise<ConfigSecrets> {
  const filePath = getConfigSecretsPath(paseoHome);
  try {
    await ensurePrivateFileAsync(filePath);
    return parseSecrets(filePath, await readFile(filePath, "utf8"));
  } catch (error) {
    return unreadableSecrets(filePath, error);
  }
}

function itemName(item: unknown, index: number): string {
  if (item !== null && typeof item === "object") {
    const { name, id } = item as Record<string, unknown>;
    if (typeof name === "string" && name) return name;
    if (typeof id === "string" && id) return id;
  }
  return String(index);
}

/**
 * Copies `value` with every string replaced by what `visit` returns. `field` is the string's path;
 * a list item is named by its `name` or `id`, so a field keeps its path when the list is reordered.
 */
function mapStrings(
  value: unknown,
  visit: StringVisitor,
  parents: readonly string[] = [],
): unknown {
  if (typeof value === "string") {
    const isSecret = SECRET_KEY.test(parents.at(-1) ?? "") || parents.at(-2) === "headers";
    return visit(value, parents.map(encodeURIComponent).join("/"), isSecret);
  }
  if (Array.isArray(value)) {
    const seen = new Set<string>();
    return value.map((item, index) => {
      const name = itemName(item, index);
      const key = seen.has(name) ? `${name}~${index}` : name;
      seen.add(key);
      return mapStrings(item, visit, [...parents, key]);
    });
  }
  if (value !== null && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value).map(([key, item]) => [key, mapStrings(item, visit, [...parents, key])]),
    );
  }
  return value;
}

function secretValue(secrets: ConfigSecrets, name: string): string | undefined {
  return Object.hasOwn(secrets.values, name) ? secrets.values[name] : undefined;
}

/**
 * Replaces references by their values. A reference without a value stays as it is: the field then
 * holds no valid secret (so a missing password locks the host instead of opening it), and a later
 * save keeps the reference.
 */
export function resolveConfigSecrets(
  config: unknown,
  secrets: ConfigSecrets,
  onMissing: (field: string, name: string) => void,
): unknown {
  return mapStrings(config, (value, field) => {
    const name = REFERENCE.exec(value)?.[1];
    if (name === undefined) return value;
    const secret = secretValue(secrets, name);
    if (secret === undefined) onMissing(decodeURIComponent(field), name);
    return secret ?? value;
  });
}

function toJson(value: unknown): string {
  return `${JSON.stringify(value, null, 2)}\n`;
}

/**
 * Splits `next` (resolved values) into what config.json and secrets.json get. `diskText` is the
 * config.json being replaced. A secret it already holds in plain text stays there until
 * `moveExisting` asks for the move; every other secret goes to secrets.json.
 */
export function separateConfigSecrets(input: {
  paseoHome: string;
  next: unknown;
  diskText: string;
  secrets: ConfigSecrets;
  moveExisting?: boolean;
}): { writes: ConfigWrites; moved: string[] } {
  const { paseoHome, next, secrets, moveExisting = false } = input;
  if (secrets.error) throw new Error(`[Config] Not saved: ${secrets.error}`);

  const references = new Map<string, string>();
  const unmoved = new Set<string>();
  const knownValues = new Set<string>();
  mapStrings(parseOrEmpty(input.diskText), (value, field, isSecret) => {
    const name = REFERENCE.exec(value)?.[1];
    if (name !== undefined) {
      references.set(field, name);
      const secret = secretValue(secrets, name);
      if (secret && secret.length >= MIN_RECOGNIZABLE_LENGTH) knownValues.add(secret);
    } else if (isSecret && !moveExisting) {
      unmoved.add(value);
    }
    return value;
  });

  const values = { ...secrets.values };
  const used = new Set<string>();
  const moved: string[] = [];
  const config = mapStrings(next, (value, field, isSecret) => {
    const literal = REFERENCE.exec(value)?.[1];
    if (literal !== undefined) {
      used.add(literal);
      return value;
    }
    const name = references.get(field);
    if (name !== undefined && secretValue(secrets, name) === value) {
      used.add(name);
      return `secret://${name}`;
    }
    // An aside:// vault reference is not a secret itself.
    if (value === "" || value.includes("aside://")) return value;
    if (name === undefined) {
      if (unmoved.has(value)) return value;
      if (!isSecret && !knownValues.has(value)) return value;
    }
    values[field] = value;
    used.add(field);
    moved.push(decodeURIComponent(field));
    return `secret://${field}`;
  });

  const writes: ConfigWrites = [];
  const secretsPath = getConfigSecretsPath(paseoHome);
  if (moved.length > 0) writes.push([secretsPath, toJson(values)]);
  writes.push([getDaemonConfigPath(paseoHome), toJson(config)]);
  const stale = [...new Set(references.values())].filter(
    (name) => !used.has(name) && Object.hasOwn(values, name),
  );
  if (stale.length > 0) {
    for (const name of stale) delete values[name];
    writes.push([secretsPath, toJson(values)]);
  }
  return { writes, moved };
}

/** Puts every referenced value back into config.json, for a Paseo version without references. */
export function inlineConfigSecrets(input: {
  paseoHome: string;
  diskText: string;
  secrets: ConfigSecrets;
}): { writes: ConfigWrites; moved: string[] } {
  const { paseoHome, secrets } = input;
  if (secrets.error) throw new Error(`[Config] Not changed: ${secrets.error}`);
  const values = { ...secrets.values };
  const moved: string[] = [];
  const config = mapStrings(parseConfigText(input.diskText), (value, field) => {
    const name = REFERENCE.exec(value)?.[1];
    if (name === undefined) return value;
    const secret = secretValue(secrets, name);
    if (secret === undefined) {
      throw new Error(
        `[Config] Not changed: ${decodeURIComponent(field)} has no value for ${value}`,
      );
    }
    delete values[name];
    moved.push(decodeURIComponent(field));
    return secret;
  });
  return {
    writes: [
      [getDaemonConfigPath(paseoHome), toJson(config)],
      [getConfigSecretsPath(paseoHome), toJson(values)],
    ],
    moved,
  };
}

function parseOrEmpty(text: string): unknown {
  try {
    return parseConfigText(text);
  } catch {
    return {};
  }
}
