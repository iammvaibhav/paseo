import { expect, test } from "vitest";
import { createTempDir } from "../../../../test-utils/temp-dir.js";
import { formatCallLength, recordGrokVoiceCall } from "./voice-usage.js";

test("adds up the calls of the last seven days, two at once included", async () => {
  const home = await createTempDir("voice-usage-");
  const day = 24 * 60 * 60_000;
  const now = 1_800_000_000_000;
  await recordGrokVoiceCall(home, 1_000, now - 8 * day);
  await Promise.all([
    recordGrokVoiceCall(home, 60, now - day),
    recordGrokVoiceCall(home, 30, now - day),
  ]);
  await expect(recordGrokVoiceCall(home, 10, now)).resolves.toBe(100);
});

test("writes a call's length in minutes and seconds", () => {
  expect(formatCallLength(44.6)).toBe("45 s");
  expect(formatCallLength(192)).toBe("3 min 12 s");
});
