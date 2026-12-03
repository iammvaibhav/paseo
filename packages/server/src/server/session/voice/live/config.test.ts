import { describe, expect, test } from "vitest";
import { resolveLiveVoiceConfig } from "./config.js";

describe("resolveLiveVoiceConfig", () => {
  test("is disabled without a key and defaults model and voice with one", () => {
    expect(resolveLiveVoiceConfig({ env: {}, persisted: {} })).toEqual({
      enabled: false,
      apiKey: null,
      model: "gemini-4-live",
      voice: "Puck",
    });
    expect(
      resolveLiveVoiceConfig({ env: {}, persisted: {}, centralApiKey: "aside://acct/Item1" }),
    ).toMatchObject({ enabled: true, apiKey: "aside://acct/Item1" });
  });

  test("GEMINI_API_KEY wins over the central key", () => {
    const config = resolveLiveVoiceConfig({
      env: { GEMINI_API_KEY: " env-key " },
      persisted: {},
      centralApiKey: "aside://acct/Item1",
    });
    expect(config.apiKey).toBe("env-key");
  });

  test("the host feature switch, model and voice override; the env switch wins", () => {
    const persisted = { features: { liveVoice: { enabled: false, model: "m", voice: "Kore" } } };
    expect(resolveLiveVoiceConfig({ env: {}, persisted, centralApiKey: "k" })).toEqual({
      enabled: false,
      apiKey: "k",
      model: "m",
      voice: "Kore",
    });
    expect(
      resolveLiveVoiceConfig({
        env: { PASEO_LIVE_VOICE_ENABLED: "1" },
        persisted,
        centralApiKey: "k",
      }).enabled,
    ).toBe(true);
    expect(
      resolveLiveVoiceConfig({
        env: { PASEO_LIVE_VOICE_ENABLED: "0" },
        persisted: {},
        centralApiKey: "k",
      }).enabled,
    ).toBe(false);
  });
});
