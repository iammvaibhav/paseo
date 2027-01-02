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

test("a topic uses its original side chat, steers questions and decisions without replacing the busy turn", async () => {
  vi.stubEnv("PASEO_TOPICS_HUB", "local");
  const block = Promise.withResolvers<void>();
  const steers: string[] = [];
  const starts: string[] = [];
  const daemon = await createTestPaseoDaemon({
    agentClients: {
      codex: createTestAgentClient("codex", {
        supportsMcpServers: true,
        onStartTurn: (p) => {
          starts.push(JSON.stringify(p));
        },
        beforeTurnComplete: () => block.promise,
        steerActiveTurn: async (p) => {
          steers.push(JSON.stringify(p));
          return { status: "accepted" };
        },
      }),
    },
  }).finally(() => vi.unstubAllEnvs());
  const app = new DaemonClient({
    url: `ws://127.0.0.1:${daemon.port}/ws`,
    clientType: "browser",
    appVersion: "0.23.2",
  });
  try {
    await app.connect();
    const manager = daemon.daemon.agentManager;
    const a = await manager.createAgent({ provider: "codex", cwd: daemon.workDir }, undefined, {
      initialTitle: "Reviewer",
    });
    await manager.appendTimelineItem(a.id, {
      type: "user_message",
      messageId: "task",
      text: "A separate project",
    });
    const catalog = (await manager.createPaseoToolCatalog({ callerAgentId: a.id }))!;
    const task = await catalog.executeTool("topic", {
      op: "create",
      title: "Other topic",
      line: "In progress",
      messageId: "task",
    });
    const other = TopicSchema.parse(JSON.parse(task.content[0]!.text!)[0]);
    await app.sendMessage(a.id, "Keep working");
    await vi.waitFor(() => expect(manager.getAgent(a.id)?.activeTurnId).toBeTruthy(), {
      timeout: 6000,
    });
    const turn = manager.getAgent(a.id)!.activeTurnId;
    const tools = (await manager.createPaseoToolCatalog({ callerAgentId: a.id }))!;
    const thread = (
      await app.docThreadsRequest("doc_threads.create.request", {
        cwd: daemon.workDir,
        agentId: a.id,
        subject: { kind: "message", itemId: "prompt" },
        anchor: { quote: "Keep", startLine: 1, endLine: 1 },
        body: "What is next?",
      })
    ).thread!;
    const unrelated = await tools.executeTool("topic", {
      op: "create",
      title: "Separate work",
      line: "Another question",
    });
    const unrelatedTopic = TopicSchema.parse(JSON.parse(unrelated.content[0]!.text!)[0]);
    expect(unrelatedTopic.sources.some((s) => s.threadId)).toBe(false);
    const created = await tools.executeTool("topic", {
      op: "create",
      threadId: thread.id,
      title: "Release",
      line: "Build ready",
      question: "Proceed?",
      recommendation: "Yes",
      action: { steps: ["Review the diff", "Publish the result"] },
    });
    const topic = TopicSchema.parse(JSON.parse(created.content[0]!.text!)[0]);
    const read = async () =>
      (await app.syncTopics({ kind: "read" })).items!.find((row) => row.id === topic.id)!;
    await app.syncTopics({
      kind: "app",
      command: { op: "message", id: topic.id, revision: topic.revision, text: "Which build?" },
    });
    await vi.waitFor(() => expect(steers).toHaveLength(1), { timeout: 3500 });
    for (const text of [
      thread.id,
      "reply_to_thread",
      topic.id,
      "Release",
      "Build ready",
      "Proceed?",
      "Review the diff",
      "Publish the result",
      "Which build?",
    ])
      expect(steers[0]).toContain(text);
    await tools.executeTool("reply_to_thread", { threadId: thread.id, body: "Build 23." });
    await vi.waitFor(async () => expect((await read()).delivery).toBeNull());
    const changed = await tools.executeTool("topic", {
      op: "update",
      id: other.id,
      line: "New result",
    });
    expect(JSON.parse(changed.content[0]!.text!)[0]).toMatchObject({
      line: "New result",
      sources: other.sources,
    });
    expect(await read()).toMatchObject({
      state: "needs_you",
      proposal: topic.proposal,
      revision: topic.revision,
    });
    const result = await tools.executeTool("topic", {
      op: "list",
      id: `paseo://topics/${topic.id}`,
    });
    expect(JSON.parse(result.content[0]!.text!)[0].discussion).toMatchObject([
      { messages: [{ body: "What is next?" }, { body: "Which build?" }, { body: "Build 23." }] },
    ]);
    expect(
      (await manager.getTimelinePrompts(a.id)).rows.some((r) =>
        r.item.text.includes("Which build?"),
      ),
    ).toBe(false);
    await app.syncTopics({
      kind: "app",
      command: {
        op: "answer",
        choice: "approve",
        id: topic.id,
        revision: topic.revision,
        proposalId: topic.proposal!.id,
      },
    });
    await vi.waitFor(() => expect(steers[1]).toContain("Go ahead"), { timeout: 3500 });
    await vi.waitFor(async () => expect((await read()).delivery).toBeNull(), { timeout: 6500 });
    for (const choice of ["later", "drop", "close"] as const) {
      const entry = await tools.executeTool("topic", {
        op: "create",
        threadId: thread.id,
        title: choice,
        line: "Review",
        question: "Now?",
        recommendation: "Yes",
        action: { steps: ["Review"] },
      });
      const v = TopicSchema.parse(JSON.parse(entry.content[0]!.text!)[0]);
      const count = steers.length;
      const ref = { id: v.id, revision: v.revision };
      await app.syncTopics({
        kind: "app",
        command:
          choice === "close"
            ? { op: "close", ...ref }
            : { op: "answer", ...ref, proposalId: v.proposal!.id, choice },
      });
      await vi.waitFor(
        () => expect(steers[count]).toContain(choice === "later" ? "Not now" : "already closed"),
        { timeout: 3000 },
      );
    }
    expect(steers).toHaveLength(5);
    const ids = new Set([thread.id]);
    for (const title of ["Chat test", "Chat test 2"]) {
      const createdChat = await tools.executeTool("topic", {
        op: "create",
        title,
        line: "Check",
        messageId: "task",
      });
      const item = TopicSchema.parse(JSON.parse(createdChat.content[0]!.text!)[0]);
      await app.syncTopics({
        kind: "app",
        command: { op: "message", id: item.id, revision: item.revision, text: title },
      });
      await vi.waitFor(
        async () => {
          const topics = (await app.syncTopics({ kind: "read" })).items!;
          const chat = topics.find((t) => t.id === item.id)?.sources.find((s) => s.fromTopic);
          expect(chat?.threadId).toBeTruthy();
          expect(ids.has(chat!.threadId!)).toBe(false);
          ids.add(chat!.threadId!);
        },
        { timeout: 6000 },
      );
    }
    expect(starts).toHaveLength(1);
    expect(manager.getAgent(a.id)?.activeTurnId).toBe(turn);
  } finally {
    block.resolve();
    await app.close();
    await daemon.close();
  }
}, 45000);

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
  const received: string[] = [];
  const peer = await createTestPaseoDaemon({
    paseoHomeRoot: root,
    agentClients: {
      codex: createTestAgentClient("codex", {
        supportsMcpServers: true,
        onStartTurn: (prompt) => {
          received.push(JSON.stringify(prompt));
        },
      }),
    },
  }).finally(() => vi.unstubAllEnvs());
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
        expect(received.filter((p) => p.includes("Use the smaller option."))).toHaveLength(1);
        const { rows } = await manager.getTimelinePrompts(agent.id);
        expect(rows.some((r) => r.item.text.includes("Use the smaller option."))).toBe(false);
        expect((await app.syncTopics({ kind: "read" })).items?.[0]?.delivery).toBeNull();
      },
      { timeout: 18000, interval: 300 },
    );
    const full = await tools!.executeTool("topic", { op: "list", id: first.id });
    const places = JSON.parse(full.content[0]!.text!)[0].discussion;
    expect(places).toMatchObject([
      { messages: [{ body: "Review this" }] },
      {
        messages: expect.arrayContaining([
          expect.objectContaining({ body: "Use the smaller option." }),
        ]),
      },
    ]);
    expect(received).toHaveLength(1);
  } finally {
    await app.close();
    await peer.close();
    await hub.close();
  }
}, 65000);
