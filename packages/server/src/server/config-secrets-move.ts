import { readFile } from "node:fs/promises";
import {
  inlineConfigSecrets,
  readConfigSecretsAsync,
  resolveConfigSecrets,
  separateConfigSecrets,
  type ConfigSecrets,
  type ConfigWrites,
} from "./config-secrets.js";
import { getDaemonConfigPath, parseConfigText } from "./daemon-config-layout.js";
import { parsePersistedConfigFile } from "./persisted-config.js";
import { writePrivateFileAtomic } from "./private-files.js";

/**
 * Moves the plain secrets of config.json to secrets.json, or back with `undo`. Returns the field
 * names it moved (or would move, with `dryRun`). The effective configuration is the same before
 * and after; otherwise nothing is written.
 */
export async function moveConfigSecrets(
  paseoHome: string,
  options: { dryRun?: boolean; undo?: boolean } = {},
): Promise<string[]> {
  const configPath = getDaemonConfigPath(paseoHome);
  const diskText = await readFile(configPath, "utf8");
  const secrets = await readConfigSecretsAsync(paseoHome);
  parsePersistedConfigFile(configPath, diskText, undefined, secrets);

  const { writes, moved } = options.undo
    ? inlineConfigSecrets({ paseoHome, diskText, secrets })
    : separateConfigSecrets({
        paseoHome,
        next: parseConfigText(diskText),
        diskText,
        secrets,
        moveExisting: true,
      });
  if (moved.length === 0 || options.dryRun) return moved;

  assertSameConfig(configPath, { diskText, secrets }, writes);
  for (const [filePath, data] of writes) await writePrivateFileAtomic(filePath, data);
  return moved;
}

function assertSameConfig(
  configPath: string,
  before: { diskText: string; secrets: ConfigSecrets },
  writes: ConfigWrites,
): void {
  const resolve = (text: string, secrets: ConfigSecrets) =>
    JSON.stringify(resolveConfigSecrets(parseConfigText(text), secrets, () => {}));
  const expected = resolve(before.diskText, before.secrets);
  let text = before.diskText;
  let secrets = before.secrets;
  for (const [filePath, data] of writes) {
    if (filePath === configPath) text = data;
    else secrets = { values: parseConfigText(data) as Record<string, string> };
    if (resolve(text, secrets) !== expected) {
      throw new Error("[Config] Not changed: the move would change the configuration");
    }
  }
}
