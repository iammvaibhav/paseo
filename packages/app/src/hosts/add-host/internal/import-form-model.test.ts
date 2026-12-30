import { describe, expect, it } from "vitest";
import type { ListedHost } from "@/hosts/host-list";
import type { PairingOutcome } from "@/runtime/host-runtime";
import { openHostImport } from "./import-form-model";

const LIST = [
  "tcp://good:6767?password=right#Good",
  "tcp://wrong:6767?password=nope#Wrong",
  "tcp://off:6767?password=right#Off",
  "tcp://saved:6767",
].join("\n");
const failed: PairingOutcome = { status: "failed", error: new Error("timed out") };
const connected = { status: "connected" } as PairingOutcome;
const refused = {
  status: "password_required",
  rejection: { reason: "incorrect_password", accepts: ["password"] },
} as PairingOutcome;

function open(
  answer: (address: string, signal: AbortSignal) => PairingOutcome | Promise<PairingOutcome>,
  scannedText?: string,
) {
  const calls: { address: string; scanned: boolean }[] = [];
  const kept = new Set<string>();
  const session = new AbortController();
  const form = openHostImport(
    { scannedText },
    {
      connect: async ({ address }, { scanned, signal }) => {
        calls.push({ address, scanned });
        return answer(address, signal);
      },
      attempt: (run) => run(session.signal),
      isSaved: ({ address }: ListedHost) => address === "saved:6767",
      waiting: {
        add: async ({ address }) => void kept.add(address),
        remove: async (address) => void kept.delete(address),
      },
    },
  );
  const results = () => {
    const state = form.state.getState();
    if (state.step === "edit") throw new Error("The form is on its text");
    return state.rows.map(({ host, result }) => [host.address, result?.status ?? null]);
  };
  return { form, calls, kept, session, results };
}

const answers: Record<string, PairingOutcome> = { "good:6767": connected, "wrong:6767": refused };

describe("importing hosts", () => {
  it("adds every host whatever the ones before it did, and keeps the unreachable ones", async () => {
    const { form, kept, results } = open((address) => answers[address] ?? failed);
    form.setText(LIST);
    form.review();
    expect(results().map(([, result]) => result)).toEqual([null, null, null, null]);

    await form.add();

    expect(form.state.getState().step).toBe("done");
    expect(results()).toEqual([
      ["good:6767", "connected"],
      ["wrong:6767", "rejected"],
      ["off:6767", "unreachable"],
      ["saved:6767", "unreachable"],
    ]);
    // The saved host reconnects by itself, so it does not wait a second time.
    expect([...kept]).toEqual(["off:6767"]);
  });

  it("leaves only what needs a correction in the text", async () => {
    const { form } = open((address) => answers[address] ?? failed);
    form.review(LIST);
    await form.add();
    form.edit();
    expect(form.state.getState()).toEqual({
      step: "edit",
      text: "tcp://wrong:6767?password=nope#Wrong",
      problem: null,
    });
  });

  it("stays on the text when a line cannot be read or none names a host", () => {
    const { form } = open(() => failed);
    form.review("tcp://h:6767\nnonsense");
    expect(form.state.getState()).toMatchObject({ problem: { kind: "unreadable", lines: [2] } });
    form.review("  \n");
    expect(form.state.getState()).toMatchObject({ problem: { kind: "noHosts" } });
  });

  it.each(["stop", "close"] as const)("adds nothing more after %s", async (how) => {
    const { form, calls, session, results } = open((_, signal) => {
      if (how === "stop") form.stop();
      else session.abort();
      return signal.aborted ? { status: "cancelled" } : connected;
    });
    form.review(LIST);
    await form.add();
    expect(calls).toHaveLength(1);
    expect(new Set(results().map(([, result]) => result))).toEqual(new Set(["notAdded"]));
  });

  it("opens a scanned list for review and marks its logins as scanned", async () => {
    const { form, calls } = open(() => connected, "tcp://good:6767?invite=tok#Good");
    expect(form.state.getState().step).toBe("review");
    await form.add();
    expect(calls).toEqual([{ address: "good:6767", scanned: true }]);
  });
});
