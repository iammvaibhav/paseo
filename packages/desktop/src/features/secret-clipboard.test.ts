import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CONCEALED_TYPE, createSecretClipboard } from "./secret-clipboard";

class FakeClipboard {
  items: Record<string, string> = {};
  async write(items: Record<string, string>) {
    this.items = items;
  }
  async has(type: string) {
    return type in this.items;
  }
  clear() {
    this.items = {};
  }
}

let clipboard: FakeClipboard;

function create() {
  return createSecretClipboard({ clipboard, warn: () => {} });
}

beforeEach(() => {
  vi.useFakeTimers();
  clipboard = new FakeClipboard();
});
afterEach(() => vi.useRealTimers());

describe("secret clipboard", () => {
  it("conceals the copy and clears it after the time it reports", async () => {
    const { clearsAfterMs } = await create().copy("made-up");
    expect(clipboard.items["text/plain"]).toBe("made-up");
    expect(clipboard.items).toHaveProperty([CONCEALED_TYPE]);

    await vi.advanceTimersByTimeAsync(clearsAfterMs - 1);
    expect(clipboard.items["text/plain"]).toBe("made-up");
    await vi.advanceTimersByTimeAsync(1);
    expect(clipboard.items).toEqual({});
  });

  it("leaves what the user copied afterwards", async () => {
    const { clearsAfterMs } = await create().copy("made-up");
    await clipboard.write({ "text/plain": "shopping list" });
    await vi.advanceTimersByTimeAsync(clearsAfterMs);
    expect(clipboard.items["text/plain"]).toBe("shopping list");
  });

  it("gives a second copy its full time", async () => {
    const secrets = create();
    const { clearsAfterMs } = await secrets.copy("first");
    await vi.advanceTimersByTimeAsync(clearsAfterMs / 2);
    await secrets.copy("second");
    await vi.advanceTimersByTimeAsync(clearsAfterMs / 2);
    expect(clipboard.items["text/plain"]).toBe("second");
  });
});
