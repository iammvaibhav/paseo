import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { PairingOutcome } from "@/runtime/host-runtime";
import { listedDirectHost } from "./format";
import { createWaitingHosts, type WaitingHosts } from "./waiting-hosts";

const laptop = listedDirectHost("Laptop", {
  endpoint: "10.0.0.1:6767",
  useTls: false,
  password: "a#b",
});
const desktop = listedDirectHost("Desktop", { endpoint: "10.0.0.2:6767", useTls: false });
const failed: PairingOutcome = { status: "failed", error: new Error("timed out") };
const connected = { status: "connected" } as PairingOutcome;
const refused: PairingOutcome = {
  status: "password_required",
  rejection: { reason: "incorrect_password", accepts: ["password"] },
} as PairingOutcome;

/** A device whose storage outlives the app, and hosts that answer as the test says. */
function createDevice() {
  const stored = new Map<string, string>();
  const answers = new Map<string, PairingOutcome>();
  const attempts: string[] = [];
  const launch = () =>
    createWaitingHosts({
      storage: {
        getItem: async (key) => stored.get(key) ?? null,
        setItem: async (key, value) => void stored.set(key, value),
      },
      connect: async ({ address }) => {
        attempts.push(address);
        return answers.get(address) ?? failed;
      },
    });
  return { answers, attempts, launch };
}

const addresses = (waiting: WaitingHosts) =>
  waiting.store.getState().hosts.map(({ host }) => host.address);

describe("waiting hosts", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("keeps a host and its login over a relaunch and drops it once it connects", async () => {
    const device = createDevice();
    await device.launch().add(laptop);

    const relaunched = device.launch();
    const stop = relaunched.start();
    await vi.advanceTimersByTimeAsync(0);
    expect(relaunched.store.getState().hosts).toEqual([{ host: laptop, rejection: null }]);

    device.answers.set(laptop.address, connected);
    await vi.advanceTimersByTimeAsync(15_000);
    stop();
    expect(addresses(relaunched)).toEqual([]);

    const again = device.launch();
    again.start()();
    await vi.advanceTimersByTimeAsync(0);
    expect(addresses(again)).toEqual([]);
  });

  it("stops asking a host that refuses the login, and goes on with the others", async () => {
    const device = createDevice();
    device.answers.set(laptop.address, refused);
    const waiting = device.launch();
    await waiting.add(laptop);
    await waiting.add(desktop);

    const stop = waiting.start();
    await vi.advanceTimersByTimeAsync(30_000);
    stop();

    expect(device.attempts).toEqual([
      laptop.address,
      desktop.address,
      desktop.address,
      desktop.address,
    ]);
    expect(waiting.store.getState().hosts[0]?.rejection?.reason).toBe("incorrect_password");
  });

  it("forgets a removed host", async () => {
    const device = createDevice();
    const waiting = device.launch();
    await waiting.add(laptop);
    await waiting.remove(laptop.address);
    const stop = waiting.start();
    await vi.advanceTimersByTimeAsync(15_000);
    stop();
    expect(device.attempts).toEqual([]);
  });
});
