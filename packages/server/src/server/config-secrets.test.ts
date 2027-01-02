import { readFileSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { createTempDirSync, removeTempDirSync } from "../test-utils/temp-dir.js";
import { moveConfigSecrets } from "./config-secrets-move.js";
import { DaemonConfigStore } from "./daemon-config-store.js";
import {
  loadPersistedConfig,
  loadPersistedConfigAsync,
  readPersistedConfig,
  savePersistedConfig,
  savePersistedConfigAsync,
  type PersistedConfig,
} from "./persisted-config.js";

const HASH = `$2b$12$${"a".repeat(53)}`;
const OTHER_HASH = `$2b$12$${"b".repeat(53)}`;

const PLAIN_CONFIG = {
  version: 1,
  daemon: {
    listen: "127.0.0.1:6767",
    auth: { password: HASH },
    mcp: {
      remoteClients: [{ name: "bot", tokenHash: OTHER_HASH }],
      notifyTargets: [
        {
          name: "hook",
          url: "https://hooks.example.com/a",
          headers: { Authorization: "Bearer plain-header", "X-Custom": "plain-custom" },
          signingSecret: "plain-signing",
        },
        { name: "vault", url: "https://hooks.example.com/b", signingSecret: "aside://me/Item1" },
      ],
    },
  },
  providers: { fish: { apiKey: "plain-fish", model: "s1" } },
  agents: {
    providers: { omp: { env: { EXA_API_KEY: "plain-exa", MAX_OUTPUT_TOKENS: "64000" } } },
  },
  peers: [
    { name: "prod", url: "tcp://10.0.0.1:6767", password: "plain-prod" },
    { name: "dell", url: "tcp://10.0.0.2:6767", password: "plain-dell" },
  ],
};
const SECRET_FIELDS = [
  "daemon/auth/password",
  "daemon/mcp/remoteClients/bot/tokenHash",
  "daemon/mcp/notifyTargets/hook/headers/Authorization",
  "daemon/mcp/notifyTargets/hook/headers/X-Custom",
  "daemon/mcp/notifyTargets/hook/signingSecret",
  "providers/fish/apiKey",
  "agents/providers/omp/env/EXA_API_KEY",
  "peers/prod/password",
  "peers/dell/password",
];

let home: string;
const configPath = () => path.join(home, "config.json");
const secretsPath = () => path.join(home, "secrets.json");
const configText = () => readFileSync(configPath(), "utf8");
const secrets = () => JSON.parse(readFileSync(secretsPath(), "utf8")) as Record<string, string>;
const write = (file: string, value: unknown) =>
  writeFileSync(file, typeof value === "string" ? value : JSON.stringify(value, null, 2));

function expectNoSecretIn(text: string): void {
  expect(text).not.toMatch(/plain-|\$2b\$/);
}

beforeEach(() => {
  home = createTempDirSync("paseo-config-secrets-", { cleanup: "manual" });
});
afterEach(() => {
  vi.restoreAllMocks();
  removeTempDirSync(home);
});

describe("move-secrets", () => {
  test("moves every secret, changes no value, and runs again without an effect", async () => {
    write(configPath(), PLAIN_CONFIG);
    const before = loadPersistedConfig(home);
    const text = configText();

    expect(await moveConfigSecrets(home, { dryRun: true })).toEqual(SECRET_FIELDS);
    expect(configText()).toBe(text);

    expect(await moveConfigSecrets(home)).toEqual(SECRET_FIELDS);
    expectNoSecretIn(configText());
    expect(configText()).toContain("aside://me/Item1");
    expect(configText()).toContain('"64000"');
    expect(Object.keys(secrets()).sort()).toEqual([...SECRET_FIELDS].sort());
    expect(loadPersistedConfig(home)).toEqual(before);
    if (process.platform !== "win32") expect(statSync(secretsPath()).mode & 0o777).toBe(0o600);

    const moved = configText();
    expect(await moveConfigSecrets(home)).toEqual([]);
    expect(configText()).toBe(moved);
  });

  test("undo restores the original file", async () => {
    write(configPath(), PLAIN_CONFIG);
    await moveConfigSecrets(home);

    expect(await moveConfigSecrets(home, { undo: true })).toEqual(SECRET_FIELDS);
    expect(JSON.parse(configText())).toEqual(PLAIN_CONFIG);
    expect(secrets()).toEqual({});
  });

  test("undo writes nothing when a value is missing", async () => {
    write(configPath(), { providers: { fish: { apiKey: "secret://gone" } } });
    vi.spyOn(console, "error").mockImplementation(() => {});
    const text = configText();

    await expect(moveConfigSecrets(home, { undo: true })).rejects.toThrow(
      /providers\/fish\/apiKey/,
    );
    expect(configText()).toBe(text);
  });

  test("keeps the secrets of two list items with the same name apart", async () => {
    const peers = [
      { name: "prod", url: "tcp://10.0.0.1:6767", password: "plain-one" },
      { name: "prod", url: "tcp://10.0.0.2:6767", password: "plain-two" },
    ];
    write(configPath(), { peers });
    await moveConfigSecrets(home);
    expectNoSecretIn(configText());
    expect(loadPersistedConfig(home).peers).toEqual(peers);
  });
});

describe.each([
  { name: "startup", load: loadPersistedConfig, save: savePersistedConfig },
  { name: "runtime", load: loadPersistedConfigAsync, save: savePersistedConfigAsync },
])("config.json with references ($name)", ({ load, save }) => {
  test("saving a loaded config writes no resolved value", async () => {
    write(configPath(), PLAIN_CONFIG);
    await moveConfigSecrets(home);
    const loaded = await load(home);
    await save(home, { ...loaded, pluginsEnabled: true });
    expectNoSecretIn(configText());
    expect(await load(home)).toEqual({ ...loaded, pluginsEnabled: true });
  });

  test("new, changed, renamed and removed secrets go to secrets.json only", async () => {
    write(configPath(), PLAIN_CONFIG);
    await moveConfigSecrets(home);
    const loaded = await load(home);
    const next: PersistedConfig = {
      ...loaded,
      automations: { linearApiKey: "plain-linear" },
      peers: [
        { name: "renamed", url: "tcp://10.0.0.2:6767", password: "plain-dell" },
        { name: "prod", url: "tcp://10.0.0.1:6767", password: "plain-prod-2" },
      ],
      providers: {},
    };
    await save(home, next);

    expectNoSecretIn(configText());
    expect(await load(home)).toEqual(next);
    expect(secrets()).toMatchObject({
      "automations/linearApiKey": "plain-linear",
      "peers/renamed/password": "plain-dell",
      "peers/prod/password": "plain-prod-2",
    });
    expect(secrets()).not.toHaveProperty(["peers/dell/password"]);
    expect(secrets()).not.toHaveProperty(["providers/fish/apiKey"]);
  });

  test("a reference with its own name works in any field and survives a save", async () => {
    write(configPath(), {
      agents: { providers: { omp: { command: ["omp", "--key", "secret://shared/omp"] } } },
    });
    write(secretsPath(), { "shared/omp": "plain-command-key" });
    const loaded = await load(home);
    expect(loaded.agents?.providers?.omp?.command).toEqual(["omp", "--key", "plain-command-key"]);

    await save(home, loaded);
    expect(configText()).toContain("secret://shared/omp");
    // Inserting an argument shifts the index that names the field.
    await save(home, {
      agents: { providers: { omp: { command: ["omp", "-v", "--key", "plain-command-key"] } } },
    } as unknown as PersistedConfig);
    expectNoSecretIn(configText());
  });

  test("before the move, old plain values stay and only a new secret is separated", async () => {
    write(configPath(), PLAIN_CONFIG);
    const loaded = await load(home);
    await save(home, { ...loaded, automations: { linearApiKey: "new-linear-key" } });
    expect(JSON.parse(configText())).toEqual({
      ...PLAIN_CONFIG,
      automations: { linearApiKey: "secret://automations/linearApiKey" },
    });
    expect(secrets()).toEqual({ "automations/linearApiKey": "new-linear-key" });
  });

  test("a missing reference names the field, and a save keeps it", async () => {
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    const config = { peers: [{ name: "prod", url: "tcp://a:1", password: "secret://gone" }] };
    write(configPath(), config);

    const loaded = await load(home);
    expect(errors.mock.calls.flat().join("\n")).toMatch(/peers\/prod\/password.*no "gone"/);
    await save(home, { ...loaded, pluginsEnabled: true });
    expect(JSON.parse(configText())).toEqual({ ...config, pluginsEnabled: true });
  });

  test("a damaged secrets.json is reported without its content and never overwritten", async () => {
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    const damaged = '{"daemon/auth/password": "plain-x" oops';
    write(configPath(), { daemon: { auth: { password: "secret://daemon/auth/password" } } });
    write(secretsPath(), damaged);

    const loaded = await load(home);
    expect(loaded.daemon?.auth?.password).toBe("secret://daemon/auth/password");
    expect(errors).toHaveBeenCalled();
    expectNoSecretIn(errors.mock.calls.flat().join("\n"));
    await expect((async () => save(home, loaded))()).rejects.toThrow(/secrets\.json/);
    expect(readFileSync(secretsPath(), "utf8")).toBe(damaged);
  });
});

test("the daemon stores a changed password hash in secrets.json", async () => {
  write(configPath(), PLAIN_CONFIG);
  await moveConfigSecrets(home);
  const store = new DaemonConfigStore(home, {
    mcp: { injectIntoAgents: false },
  } as ConstructorParameters<typeof DaemonConfigStore>[1]);

  await store.persistAuthPasswordHash(OTHER_HASH);
  expectNoSecretIn(configText());
  expect(secrets()["daemon/auth/password"]).toBe(OTHER_HASH);

  await store.persistAuthPasswordHash(null);
  expect(loadPersistedConfig(home).daemon?.auth).toBeUndefined();
  expect(secrets()).not.toHaveProperty(["daemon/auth/password"]);
});

test("references can be read without their values", async () => {
  write(configPath(), PLAIN_CONFIG);
  await moveConfigSecrets(home);
  expectNoSecretIn(JSON.stringify(readPersistedConfig(home, { keepSecretReferences: true })));
});
