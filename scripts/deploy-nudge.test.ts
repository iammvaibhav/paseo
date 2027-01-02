import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, expect, test } from "vitest";

import { runNudge, runSnapshot } from "./deploy-nudge.mjs";

const createdDirs: string[] = [];

afterEach(async () => {
  await Promise.all(createdDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

test("snapshot records running provider subagents for later nudge", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "deploy-nudge-snapshot-"));
  createdDirs.push(dir);
  const snapshotFile = path.join(dir, "running.json");
  const listed: string[] = [];
  const client = {
    fetchAgents: async () => ({
      entries: [
        { agent: { id: "parent-1", title: "Orchestrator", status: "running" } },
        { agent: { id: "idle-1", title: "Idle", status: "idle" } },
      ],
    }),
    listProviderSubagents: async (parentAgentId: string) => {
      listed.push(parentAgentId);
      return {
        subagents: [
          { id: "child-a", title: "InvestigateGhostAgent", status: "running" },
          { id: "child-b", title: "Done", status: "completed" },
        ],
      };
    },
    close: async () => undefined,
  };

  await runSnapshot(client, snapshotFile, "snapshot");

  expect(listed).toEqual(["parent-1"]);
  expect(JSON.parse(await readFile(snapshotFile, "utf8"))).toEqual([
    {
      id: "parent-1",
      title: "Orchestrator",
      runningSubagents: [{ id: "child-a", title: "InvestigateGhostAgent" }],
    },
  ]);
});

test("nudge names interrupted subagents by id and tells the parent to revive them", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "deploy-nudge-nudge-"));
  createdDirs.push(dir);
  const snapshotFile = path.join(dir, "running.json");
  await writeFile(
    snapshotFile,
    `${JSON.stringify(
      [
        {
          id: "parent-1",
          title: "Orchestrator",
          runningSubagents: [{ id: "child-a", title: "InvestigateGhostAgent" }],
        },
      ],
      null,
      2,
    )}\n`,
    "utf8",
  );
  const sent: Array<{ id: string; message: string }> = [];
  const client = {
    sendAgentMessage: async (id: string, message: string) => {
      sent.push({ id, message });
      return { disposition: "turn_started" };
    },
    close: async () => undefined,
  };

  await runNudge(client, snapshotFile, undefined, "nudge");

  expect(sent).toHaveLength(1);
  expect(sent[0]?.id).toBe("parent-1");
  expect(sent[0]?.message).toContain("[child-a]");
  expect(sent[0]?.message).not.toContain("InvestigateGhostAgent");
  expect(sent[0]?.message).toContain("parked");
  expect(sent[0]?.message).toContain("Do not re-launch them");
  expect(sent[0]?.message).toContain("check what it already changed before you repeat it");
});

/** A daemon whose agent fails its first `failedStarts` slow starts and then holds the message. */
function slowDaemon(status: string, failedStarts: number) {
  const sent: Array<{ messageId: string; activeTurnBehavior?: string }> = [];
  let queue: Array<{ id: string; state: string }> = [];
  const delivered: string[] = [];
  return {
    sent,
    delivered,
    queued: () => queue.map((item) => item.id),
    client: {
      fetchAgent: async () => ({ agent: { status } }),
      sendAgentMessage: async (
        _id: string,
        _text: string,
        options: { messageId: string; activeTurnBehavior?: string },
      ) => {
        sent.push(options);
        if (sent.length <= failedStarts) queue.push({ id: options.messageId, state: "queued" });
        else delivered.push(options.messageId);
        return { deliveryStatus: "queued" };
      },
      listAgentQueue: async () => ({ held: queue.length > 0, items: queue }),
      withdrawAgentQueueItem: async (_id: string, messageId: string) => {
        const before = queue.length;
        queue = queue.filter((item) => item.id !== messageId);
        return queue.length < before
          ? { withdrawn: true }
          : { withdrawn: false, reason: "not_found" };
      },
    },
  };
}

async function snapshotOf(id: string): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), "deploy-nudge-queue-"));
  createdDirs.push(dir);
  const file = path.join(dir, "running.json");
  await writeFile(file, JSON.stringify([{ id, title: null, runningSubagents: [] }]), "utf8");
  return file;
}

test("a message whose agent did not start is taken back and sent again", async () => {
  const daemon = slowDaemon("closed", 1);

  await runNudge(daemon.client, await snapshotOf("agent-1"), undefined, "nudge");

  expect(daemon.sent.map((options) => options.activeTurnBehavior)).toEqual(["steer", "steer"]);
  expect(daemon.delivered).toEqual([daemon.sent[1]?.messageId]);
  expect(daemon.queued()).toEqual([]);
});

test("an agent that never starts is left with an empty queue", async () => {
  const daemon = slowDaemon("closed", Number.POSITIVE_INFINITY);

  await runNudge(daemon.client, await snapshotOf("agent-1"), undefined, "nudge");

  expect(daemon.sent).toHaveLength(3);
  expect(daemon.queued()).toEqual([]);
});

test("an agent that is already working again gets no message", async () => {
  const daemon = slowDaemon("running", 0);

  await runNudge(daemon.client, await snapshotOf("agent-1"), undefined, "nudge");

  expect(daemon.sent).toEqual([]);
});
