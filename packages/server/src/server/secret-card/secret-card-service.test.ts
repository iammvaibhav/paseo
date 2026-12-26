import pino from "pino";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { exportPublicKey, generateKeyPair, openSealed } from "@getpaseo/relay/e2ee";
import type { SecretCardStatus } from "@getpaseo/protocol/secret-card/rpc-schemas";
import type { AgentTimelineItem } from "../agent/agent-sdk-types.js";
import type { SessionInboundMessage, SessionOutboundMessage } from "../messages.js";
import { SecretCardService, type SecretCardAsk } from "./secret-card-service.js";
import { SecretCardSession } from "./session.js";

const CANARY = "canary 'quoted' $(not-run) ü";

let rows: AgentTimelineItem[];
let logLines: string[];
let changes: SecretCardStatus[];
let service: SecretCardService;

beforeEach(() => {
  vi.useFakeTimers();
  rows = [];
  logLines = [];
  changes = [];
  service = new SecretCardService({
    timeline: {
      appendTimelineItem: async (_agentId, item) => {
        rows.push(item);
      },
    },
    logger: pino({ level: "trace" }, { write: (line: string) => void logLines.push(line) }),
  });
  service.onChange((status) => changes.push(status));
});

afterEach(() => {
  service.close();
  vi.useRealTimers();
});

function show(overrides: Partial<SecretCardAsk> = {}) {
  return service.show("agent-1", {
    title: "GitHub login",
    fields: [
      { label: "Username", value: "octocat" },
      { label: "Password", value: `${CANARY}\n` },
    ],
    ttlSeconds: 60,
    ...overrides,
  });
}

function reveal(ref: string, fieldIndex: number): string {
  const keys = generateKeyPair();
  const publicKey = exportPublicKey(keys.publicKey);
  return openSealed(keys, service.reveal({ ref, fieldIndex, publicKey, client: "Chrome" }));
}

function sessionOf(isApp: boolean) {
  const sent: SessionOutboundMessage[] = [];
  const session = new SecretCardSession({
    emit: (message) => void sent.push(message),
    service,
    isApp,
    describeClient: () => (isApp ? "Chrome on macOS" : "cli"),
    logger: pino({ level: "silent" }),
  });
  return {
    sent,
    ask: (message: SessionInboundMessage) => session.dispatch(message),
  };
}

function revealRequest(ref: string): SessionInboundMessage {
  return {
    type: "secret_card.reveal.request",
    requestId: "r1",
    ref,
    fieldIndex: 1,
    publicKey: exportPublicKey(generateKeyPair().publicKey),
  };
}

describe("SecretCardService", () => {
  test("the timeline row, the logs and the pushes never hold a value", async () => {
    const card = await show();
    expect(reveal(card.ref, 0)).toBe("octocat");
    expect(reveal(card.ref, 1)).toBe(CANARY);

    expect(rows).toMatchObject([
      { type: "tool_call", name: "secret_card", detail: { input: { ref: card.ref } } },
    ]);
    const outside = JSON.stringify([rows, logLines, changes, card]);
    expect(outside).not.toContain("canary");
    expect(outside).not.toContain("octocat");
  });

  test("each read is counted and names the client", async () => {
    const card = await show();
    reveal(card.ref, 0);
    reveal(card.ref, 1);
    expect(service.status(card.ref)).toMatchObject({
      state: "live",
      access: { count: 2, lastClient: "Chrome" },
    });
    expect(changes).toHaveLength(2);
  });

  test("a value is gone after it expires, is dismissed or revoked, or the daemon restarts", async () => {
    const expiring = await show({ ttlSeconds: 30 });
    vi.advanceTimersByTime(30_000);
    const dismissed = await show();
    expect(service.remove(dismissed.ref, "dismissed")).toBe(true);
    expect(service.remove(dismissed.ref, "revoked")).toBe(false);
    const revoked = await show();
    service.remove(revoked.ref, "revoked");
    const restarted = await show();
    service.close();

    const cards = [expiring, dismissed, revoked, restarted];
    expect(cards.map((card) => service.status(card.ref).state)).toEqual([
      "expired",
      "dismissed",
      "revoked",
      "gone",
    ]);
    for (const card of cards) expect(() => reveal(card.ref, 1)).toThrow("This secret is gone");
  });

  test("the lifetime is short by default and capped", async () => {
    const lifetime = async (ttlSeconds?: number) => {
      const card = await show({ ttlSeconds });
      return (Date.parse(card.expiresAt) - Date.now()) / 1000;
    };
    expect(await lifetime()).toBe(600);
    expect(await lifetime(1e9)).toBe(4 * 3600);
    expect(await lifetime(Number.NaN)).toBe(600);
  });

  test("removes exactly one trailing newline", async () => {
    const card = await show({
      fields: ["a\n", "b\n\n", "c\r\n", " d ", "e\nf"].map((value, index) => ({
        label: `Field ${index}`,
        value,
      })),
    });
    expect([0, 1, 2, 3, 4].map((index) => reveal(card.ref, index))).toEqual([
      "a",
      "b\n",
      "c",
      " d ",
      "e\nf",
    ]);
  });

  test("refuses empty, binary, oversized and echoed values, naming only the field", async () => {
    const attempt = async (value: string, title = "Title") => {
      const error = await show({ title, fields: [{ label: "Password", value }] }).then(
        () => null,
        (reason: Error) => reason,
      );
      expect(error?.message).not.toContain("canary");
      return error?.message;
    };
    expect(await attempt("\n")).toBe("Password is empty");
    expect(await attempt("canary\u0000")).toContain("Password is binary");
    expect(await attempt("canary".repeat(11_000))).toBe("Password is larger than 64 KB");
    expect(await attempt("canary", "The canary password")).toContain("saved in the transcript");
    expect(rows).toEqual([]);
  });

  test("keeps no value when the chat did not take the card", async () => {
    let ref = "";
    const failing = new SecretCardService({
      timeline: {
        appendTimelineItem: async (_agentId, item) => {
          if (item.type === "tool_call") ref = item.callId;
          throw new Error("Unknown agent 'agent-1'");
        },
      },
      logger: pino({ level: "silent" }),
    });
    await expect(
      failing.show("agent-1", { title: "T", fields: [{ label: "P", value: CANARY }] }),
    ).rejects.toThrow("Unknown agent");
    expect(failing.status(ref).state).toBe("gone");
  });
});

describe("SecretCardSession", () => {
  test("only the app may read a value", async () => {
    const card = await show();
    const cli = sessionOf(false);
    await cli.ask(revealRequest(card.ref));
    expect(cli.sent).toMatchObject([
      { payload: { sealed: null, error: "Only the Paseo app can show this secret" } },
    ]);
    expect(service.status(card.ref).access).toBeNull();

    const app = sessionOf(true);
    await app.ask(revealRequest(card.ref));
    expect(app.sent).toMatchObject([{ payload: { sealed: expect.any(String), error: null } }]);
    expect(service.status(card.ref).access?.lastClient).toBe("Chrome on macOS");
  });

  test("the app dismisses, anyone else revokes", async () => {
    const [first, second] = [await show(), await show()];
    await sessionOf(true).ask({
      type: "secret_card.remove.request",
      requestId: "r1",
      ref: first.ref,
    });
    await sessionOf(false).ask({
      type: "secret_card.remove.request",
      requestId: "r2",
      ref: second.ref,
    });
    expect(service.status(first.ref).state).toBe("dismissed");
    expect(service.status(second.ref).state).toBe("revoked");
  });
});
