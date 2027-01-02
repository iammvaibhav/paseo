import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { createTempDir } from "../../test-utils/temp-dir.js";
import { test, expect, vi } from "vitest";
import { createTestPaseoDaemon } from "../test-utils/paseo-daemon.js";
import { DaemonClient } from "../test-utils/daemon-client.js";
import { createTestAgentClient } from "../test-utils/fake-agent-client.js";
import { TopicSchema } from "@getpaseo/protocol/topics";

test("an app answer reaches the original agent once, not the tool caller or an MCP client", async () => {
  vi.stubEnv("PASEO_TOPICS_HUB", "local");
  const prompts: string[] = [];
  const daemon = await createTestPaseoDaemon({
    agentClients: {
      codex: createTestAgentClient("codex", {
        supportsMcpServers: true,
        onStartTurn: (prompt) => {
          prompts.push(JSON.stringify(prompt));
        },
      }),
    },
  }).finally(() => vi.unstubAllEnvs());
  const url = `ws://127.0.0.1:${daemon.port}/ws`;
  const app = new DaemonClient({ url, clientType: "browser", appVersion: "0.23.2" });
  const cli = new DaemonClient({ url, clientType: "cli", appVersion: "0.23.2" });
  try {
    await Promise.all([app.connect(), cli.connect()]);
    expect(app.hostFeatures()?.topics).toBe(true);
    const manager = daemon.daemon.agentManager;
    const a = await manager.createAgent({ provider: "codex", cwd: daemon.workDir }, undefined, {
      initialTitle: "Reviewer",
    });
    await manager.appendTimelineItem(a.id, {
      type: "user_message",
      messageId: "m-one",
      text: "Please review.",
    });
    const tools = await manager.createPaseoToolCatalog({ callerAgentId: a.id });
    const created = await tools!.executeTool("topic", {
      op: "create",
      title: "Review",
      line: "Please check the draft",
      question: "Send?",
      recommendation: "Looks ready",
      action: { text: "An exact reply", recipient: "Test PR" },
    });
    const t = TopicSchema.array().parse(JSON.parse(created.content[0]!.text!))[0]!;
    expect(t.sources[0]).toMatchObject({ agentId: a.id, itemId: "m-one" });
    const read = await app.syncTopics({ kind: "read" });
    expect(read.items).toEqual([t]);
    const next = app.syncTopics({ kind: "read", since: read.cursor });
    const command = {
      op: "answer",
      id: t.id,
      revision: t.revision,
      proposalId: t.proposal!.id,
      choice: "approve",
    } as const;
    await expect(cli.syncTopics({ kind: "app", command })).rejects.toThrow(/caller/);
    await expect(tools!.executeTool("topic", command)).rejects.toThrow();
    const answers = await Promise.allSettled([
      app.syncTopics({ kind: "app", command }),
      app.syncTopics({ kind: "app", command }),
    ]);
    expect(answers.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    expect((await next).items?.[0]?.state).toBe("working");
    await vi.waitFor(
      () =>
        expect(
          prompts.filter((p) => p.includes("An exact reply") && p.includes(t.id)),
        ).toHaveLength(1),
      { timeout: 6000 },
    );
    const complete = await tools!.executeTool("topic", {
      op: "close",
      id: t.id,
      outcome: "done",
      line: "Posted",
    });
    const settled = TopicSchema.array().parse(JSON.parse(complete.content[0]!.text!))[0]!;
    expect(settled.state).toBe("settled");
    const thread = await app.docThreadsRequest("doc_threads.create.request", {
      cwd: daemon.workDir,
      agentId: a.id,
      subject: { kind: "message", itemId: "m-one" },
      anchor: { quote: "review", startLine: 1, endLine: 1 },
      body: "One more question",
    });
    expect(thread.thread?.messages[0]?.id).toBeTruthy();
    const side = await tools!.executeTool("topic", {
      op: "create",
      title: "Side",
      line: "A discussion",
      threadId: thread.thread!.id,
    });
    expect(JSON.parse(side.content[0]!.text!)[0].sources[0]).toMatchObject({
      threadId: thread.thread!.id,
      commentId: thread.thread!.messages[0]!.id,
    });
  } finally {
    await Promise.all([app.close(), cli.close()]);
    await daemon.close();
  }
}, 65000);

test("the hub keeps an answer while a peer is unreachable, then delivers it to the asking agent", async () => {
  vi.stubEnv("PASEO_TOPICS_HUB", "local");
  const hub = await createTestPaseoDaemon().finally(() => vi.unstubAllEnvs());
  const app = new DaemonClient({
    url: `ws://127.0.0.1:${hub.port}/ws`,
    clientType: "mobile",
    appVersion: "0.23.2",
  });
  const root = await createTempDir("topic-peer-");
  const configure = async (home: string, name: string, port: number) => {
    await mkdir(home, { recursive: true });
    await writeFile(
      join(home, "config.json"),
      JSON.stringify({ peers: [{ name, url: `tcp://127.0.0.1:${port}` }] }),
    );
  };
  await configure(join(root, ".paseo"), "topics-hub", hub.port);
  vi.stubEnv("PASEO_TOPICS_HUB", "topics-hub");
  const peer = await createTestPaseoDaemon({ paseoHomeRoot: root }).finally(() =>
    vi.unstubAllEnvs(),
  );
  try {
    await app.connect();
    const manager = peer.daemon.agentManager;
    const agent = await manager.createAgent({ provider: "codex", cwd: peer.workDir }, undefined, {
      initialTitle: "Peer",
    });
    await manager.appendTimelineItem(agent.id, {
      type: "user_message",
      messageId: "m2",
      text: "Review this",
    });
    const tools = await manager.createPaseoToolCatalog({ callerAgentId: agent.id });
    await vi.waitFor(
      async () =>
        expect((await tools!.executeTool("topic", { op: "list" })).isError).not.toBe(true),
      { timeout: 8000 },
    );
    await tools!.executeTool("topic", { op: "create", title: "Peer review", line: "Still open" });
    const first = (await app.syncTopics({ kind: "read" })).items![0]!;
    expect(first.owner.serverId).toBe(peer.daemon.getServerId());
    const waiting = await app.syncTopics({
      kind: "app",
      command: {
        op: "message",
        id: first.id,
        revision: first.revision,
        text: "Use the smaller option.",
      },
    });
    expect(waiting.items?.[0]?.delivery).toContain("Peer");
    await configure(hub.paseoHome, "peer-topic-host", peer.port);
    await app.reloadDaemonConfig();
    await vi.waitFor(
      async () => {
        const { rows } = await manager.getTimelinePrompts(agent.id);
        const replies = rows.filter((row) => row.item.text.includes("Use the smaller option."));
        expect(replies).toHaveLength(1);
        expect(replies[0]?.item.author?.accountId).toBe("owner");
        expect((await app.syncTopics({ kind: "read" })).items?.[0]?.delivery).toBeNull();
      },
      { timeout: 18000, interval: 300 },
    );
  } finally {
    await app.close();
    await peer.close();
    await hub.close();
  }
}, 65000);
