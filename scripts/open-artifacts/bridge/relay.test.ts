import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, test } from "vitest";
import { linkWaiting } from "./maker.ts";
import type { Paseo } from "./paseo.ts";
import { Relay } from "./relay.ts";
import type { RpcMessage, Site } from "./site.ts";
import type { SiteLink } from "./site-link.ts";
import { BridgeStore } from "./store.ts";

let dir: string;
let store: BridgeStore;
let sent: Record<string, unknown>[];
let relay: Relay;
let paseo: Paseo;
const asleep = new Set<string>();
const answered: string[] = [];

beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), "relay-"));
  store = new BridgeStore(dir);
  sent = [];
  answered.length = 0;
  const site = {
    mcp: async (message: RpcMessage) => {
      const args = (message.params as { arguments: Record<string, unknown> }).arguments;
      sent.push(args);
      const result =
        args.action === "reply"
          ? { replied: true, thread: { id: "c_1" } }
          : {
              url: `open-artifacts://artifact/art_${sent.length}`,
              type_url: args.type_url,
              instructions: "Long guide.",
            };
      return {
        id: message.id,
        result: { content: [{ type: "text", text: JSON.stringify(result) }] },
      };
    },
  } as unknown as Site;
  asleep.clear();
  paseo = {
    findAgent: async (id: string) =>
      asleep.has(id)
        ? null
        : { id, title: "Planner", name: null, host: "dev", serverId: "srv", workspaceId: "wks_1" },
  } as unknown as Paseo;
  const link = {
    answer: async (_artifactId: string, id: string) => id.startsWith("ask_"),
  } as unknown as SiteLink;
  relay = new Relay({ site, link, paseo, store, onReply: (id) => answered.push(id) });
});

afterEach(() => {
  store.close();
  rmSync(dir, { recursive: true });
});

async function call(name: string, args: Record<string, unknown>): Promise<string[]> {
  const message = {
    jsonrpc: "2.0",
    id: 1,
    method: "tools/call",
    params: { name, arguments: args },
  };
  const reply = (await relay.handle(message as RpcMessage)) as RpcMessage;
  const { content } = reply.result as { content: { text: string }[] };
  return content.map((part) => part.text);
}

const page = { action: "publish", title: "Plan", type_url: "open-artifacts://type/page" };

test("a new page belongs to its agent and takes comments, and the site never sees the agent id", async () => {
  await call("Artifact", { ...page, paseo_agent_id: "a1" });
  expect(store.link("art_1")).toMatchObject({ agentId: "a1", workspaceId: "wks_1" });
  expect(sent[0]).toEqual({ ...page, capabilities: { comments: true } });
});

test("an agent gets a type's instructions in full once", async () => {
  const [first] = await call("Artifact", { ...page, paseo_agent_id: "a1" });
  const [second] = await call("Artifact", { ...page, paseo_agent_id: "a1" });
  const [other] = await call("Artifact", { ...page, paseo_agent_id: "a2" });
  expect(first).toContain("Long guide.");
  expect(second).not.toContain("Long guide.");
  expect(second).toContain("open-artifacts://artifact/art_2");
  expect(other).toContain("Long guide.");
});

test("an agent that passes no id is told that comments will not reach it", async () => {
  expect((await call("Artifact", page)).at(-1)).toMatch(/comments on it reach nobody/);
  expect(store.links().size).toBe(0);
});

test("an agent that is not found gets its artifact once it is", async () => {
  asleep.add("a1");
  const note = (await call("Artifact", { ...page, paseo_agent_id: "a1" })).at(-1);
  expect(note).toMatch(/looking up your agent a1 in Paseo failed/);
  expect(note).not.toContain("Pass paseo_agent_id");
  expect(await linkWaiting({ paseo, store })).toBe(false);
  asleep.clear();
  expect(await linkWaiting({ paseo, store })).toBe(true);
  expect(store.link("art_1")).toMatchObject({ agentId: "a1", workspaceId: "wks_1" });
  expect(store.waitingMakers().size).toBe(0);
});

test("a reply in a thread marks its question as answered", async () => {
  await call("ArtifactComments", { action: "reply", thread_id: "#1", text: "Yes." });
  expect(answered).toEqual(["c_1"]);
});

test("a reply to the Ask panel goes there, and one to a comment goes to its thread", async () => {
  const reply = { action: "reply", url: "open-artifacts://artifact/art_1", text: "Yes." };
  await call("ArtifactComments", { ...reply, thread_id: "ask_1" });
  expect(sent).toEqual([]);
  await call("ArtifactComments", { ...reply, thread_id: "c_1" });
  expect(sent).toHaveLength(1);
  expect(answered).toEqual(["ask_1", "c_1"]);
});
