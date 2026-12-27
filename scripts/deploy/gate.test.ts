import { setImmediate as settle } from "node:timers/promises";
import { expect, test } from "vitest";
import { SwitchGate } from "./gate.ts";

test("no host switches before the last one is ready and the notice is over", async () => {
  const events: string[] = [];
  const notice = Promise.withResolvers<void>();
  const gate = new SwitchGate(["dev", "prod", "mac"], (ready) => {
    events.push(`notice for ${ready.join(", ")}`);
    return notice.promise;
  });
  void gate.pass("dev").then(() => events.push("dev switches"));
  void gate.pass("mac").then(() => events.push("mac switches"));
  await settle();
  expect(events).toEqual([]);

  void gate.pass("prod").then(() => events.push("prod switches"));
  await settle();
  expect(events).toEqual(["notice for dev, mac, prod"]);

  notice.resolve();
  await settle();
  expect(events.slice(1).toSorted()).toEqual(["dev switches", "mac switches", "prod switches"]);
});

test("a host that drops out holds nobody up, and one that switched cannot drop out", async () => {
  const notices: string[][] = [];
  const gate = new SwitchGate(["dev", "prod", "mac"], async (ready) => {
    notices.push([...ready]);
  });
  const dev = gate.pass("dev");
  gate.leave("dev");
  gate.leave("mac");
  await settle();
  expect(notices).toEqual([]);

  await Promise.all([dev, gate.pass("prod")]);
  expect(notices).toEqual([["dev", "prod"]]);
});

test("nothing is announced when no host is left to switch", async () => {
  const notices: string[][] = [];
  const gate = new SwitchGate(["dev"], async (ready) => {
    notices.push([...ready]);
  });
  gate.leave("dev");
  await settle();
  expect(notices).toEqual([]);
});
