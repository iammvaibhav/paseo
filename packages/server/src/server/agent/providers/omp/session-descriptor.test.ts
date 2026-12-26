import {
  appendFile,
  mkdtemp,
  mkdir,
  readFile,
  rm,
  symlink,
  utimes,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, test } from "vitest";

import {
  cloneOmpSessionFile,
  readActiveOmpEntryChain,
  hasOmpSessionHeader,
  listOmpImportableSessions,
  locateOmpSessionFile,
  readOmpImportSessionConfig,
  resolveOmpSessionFile,
  restoreOmpSessionHeader,
} from "./session-descriptor.js";

async function writeSession(root: string, relativePath: string, lines: unknown[]): Promise<string> {
  const filePath = path.join(root, "sessions", relativePath);
  await mkdir(path.dirname(filePath), { recursive: true });
  await writeFile(filePath, `${lines.map((line) => JSON.stringify(line)).join("\n")}\n`, "utf8");
  return filePath;
}

describe("OMP session descriptor", () => {
  test("cwd filtering continues past the global candidate overscan", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "paseo-omp-session-cwd-limit-"));
    const sessionsDir = path.join(root, "sessions");
    const requestedCwd = path.join(root, "requested");
    const otherCwd = path.join(root, "other");
    const requestedFile = await writeSession(root, "requested/requested.jsonl", [
      {
        type: "session",
        id: "requested-session",
        timestamp: "2026-06-01T00:00:00.000Z",
        cwd: requestedCwd,
      },
    ]);
    await utimes(requestedFile, new Date("2026-06-01"), new Date("2026-06-01"));

    await Promise.all(
      Array.from({ length: 400 }, async (_, index) => {
        const file = await writeSession(root, `other/${index}.jsonl`, [
          {
            type: "session",
            id: `other-${index}`,
            timestamp: "2026-06-02T00:00:00.000Z",
            cwd: otherCwd,
          },
        ]);
        await utimes(file, new Date("2026-06-02"), new Date("2026-06-02"));
      }),
    );

    await expect(
      listOmpImportableSessions({ sessionDir: sessionsDir, cwd: requestedCwd, limit: 1 }),
    ).resolves.toEqual([
      expect.objectContaining({ providerHandleId: requestedFile, cwd: requestedCwd }),
    ]);
  });

  test("reads title-first sessions and OMP combined model identifiers", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "paseo-omp-session-title-first-"));
    const cwd = path.join(root, "repo");
    const sessionFile = await writeSession(root, "project/session.jsonl", [
      {
        type: "title",
        id: "title-1",
        timestamp: "2026-06-09T00:00:00.000Z",
        title: "Deploy Paseo and verify",
      },
      {
        type: "session",
        version: 3,
        id: "session-title-first",
        timestamp: "2026-06-09T00:00:00.100Z",
        cwd,
      },
      {
        type: "model_change",
        id: "model-1",
        timestamp: "2026-06-09T00:00:00.200Z",
        model: "openai-codex/gpt-5.1",
      },
      {
        type: "message",
        id: "user-1",
        timestamp: "2026-06-09T00:00:01.000Z",
        message: { role: "user", content: [{ type: "text", text: "import me" }] },
      },
    ]);

    await expect(
      listOmpImportableSessions({ sessionDir: path.join(root, "sessions") }),
    ).resolves.toEqual([
      expect.objectContaining({
        providerHandleId: sessionFile,
        cwd,
        title: "Deploy Paseo and verify",
        firstPromptPreview: "import me",
      }),
    ]);
    await expect(readOmpImportSessionConfig(sessionFile)).resolves.toEqual({
      title: "Deploy Paseo and verify",
      model: "openai-codex/gpt-5.1",
    });
  });

  test("resolves a bare session id to its file and reads the same import config", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "paseo-omp-session-by-id-"));
    const sessionDir = path.join(root, "sessions");
    const cwd = path.join(root, "repo");
    const sessionId = "01a03dc8-77bb-7000-b0a3-bb7d25477e81";
    const sessionFile = await writeSession(
      root,
      `project/2026-08-26T11-15-43-163Z_${sessionId}.jsonl`,
      [
        { type: "title", v: 1, title: "", updatedAt: "2026-08-26T11:15:43.163Z" },
        { type: "session", version: 3, id: sessionId, timestamp: "2026-08-26T11:15:43.163Z", cwd },
        {
          type: "model_change",
          id: "model-1",
          timestamp: "2026-08-26T11:15:43.200Z",
          model: "anthropic/claude-opus-5",
        },
      ],
    );
    // A decoy whose filename does not follow the `<timestamp>_<id>` convention
    // but whose header carries the id must still be found.
    const oddlyNamedId = "renamed-session";
    const oddlyNamed = await writeSession(root, "project/notes.jsonl", [
      { type: "session", id: oddlyNamedId, timestamp: "2026-08-27T00:00:00.000Z", cwd },
      {
        type: "model_change",
        id: "model-2",
        timestamp: "2026-08-27T00:00:00.100Z",
        model: "mimorouter/claude-fable-5-1",
      },
    ]);

    await expect(resolveOmpSessionFile(sessionId, { sessionDir })).resolves.toBe(sessionFile);
    await expect(resolveOmpSessionFile(sessionFile, { sessionDir })).resolves.toBe(sessionFile);
    await expect(resolveOmpSessionFile(oddlyNamedId, { sessionDir })).resolves.toBe(oddlyNamed);
    await expect(resolveOmpSessionFile("does-not-exist", { sessionDir })).resolves.toBeNull();

    const byId = await readOmpImportSessionConfig(sessionId, { sessionDir });
    const byPath = await readOmpImportSessionConfig(sessionFile, { sessionDir });
    expect(byId).toEqual({ model: "anthropic/claude-opus-5" });
    expect(byId).toEqual(byPath);
    await expect(readOmpImportSessionConfig("does-not-exist", { sessionDir })).resolves.toEqual({});
  });

  test("keeps recent nested OMP subagent sessions importable", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "paseo-omp-session-nested-"));
    const cwd = path.join(root, "repo");
    const parent = await writeSession(root, "project/parent.jsonl", [
      { type: "session", id: "parent", timestamp: "2026-06-10T00:00:00.000Z", cwd },
      {
        type: "message",
        id: "parent-user",
        timestamp: "2026-06-10T00:00:01.000Z",
        message: { role: "user", content: "parent prompt" },
      },
    ]);
    const child = await writeSession(root, "project/parent/Explore.jsonl", [
      { type: "session", id: "child", timestamp: "2026-06-09T00:00:00.000Z", cwd },
      {
        type: "message",
        id: "child-user",
        timestamp: "2026-06-09T00:00:01.000Z",
        message: { role: "user", content: "child prompt" },
      },
    ]);
    await utimes(parent, new Date("2026-06-08"), new Date("2026-06-08"));
    await utimes(child, new Date("2026-06-09"), new Date("2026-06-09"));

    await expect(
      listOmpImportableSessions({ sessionDir: path.join(root, "sessions"), limit: 1 }),
    ).resolves.toEqual([
      expect.objectContaining({
        providerHandleId: child,
        title: "Explore",
        firstPromptPreview: "child prompt",
      }),
    ]);
  });

  test("uses OMP's own default session directory", async () => {
    const home = await mkdtemp(path.join(tmpdir(), "paseo-omp-session-home-"));
    const cwd = path.join(home, "repo");
    const sessionFile = path.join(home, ".omp", "agent", "sessions", "project", "session.jsonl");
    await mkdir(path.dirname(sessionFile), { recursive: true });
    await writeFile(
      sessionFile,
      `${JSON.stringify({ type: "session", id: "default-dir", timestamp: "2026-06-09", cwd })}\n`,
      "utf8",
    );

    await expect(listOmpImportableSessions({ homeDir: home, env: {} })).resolves.toEqual([
      expect.objectContaining({ providerHandleId: sessionFile, cwd }),
    ]);
  });
  test("locateOmpSessionFile locates actual session file when given a stub or missing path", async () => {
    const home = await mkdtemp(path.join(tmpdir(), "paseo-omp-session-resolve-"));
    const fileName = "2026-08-04T00-00-00-000Z_019f0000-0000-7000-8000-000000000000.jsonl";
    const invalidPath = path.join(home, ".omp", "agent", "sessions", "invalid-dir", fileName);
    const realPath = path.join(home, ".omp", "agent", "sessions", "home-real-dir", fileName);

    await mkdir(path.dirname(realPath), { recursive: true });
    const line = JSON.stringify({ type: "session", id: "s1", timestamp: "2026-08-04" }) + "\n";
    await writeFile(realPath, line.repeat(50), "utf8");

    const resolved = await locateOmpSessionFile(invalidPath, { homeDir: home });
    expect(resolved).toBe(realPath);
  });

  test("locateOmpSessionFile resolves a bare session id to its transcript", async () => {
    // `paseo import` persists the provider handle the user typed, which for omp
    // is a session id. Handed to omp unresolved it is a *relative path*: omp
    // mints an empty session next to the cwd and the agent opens blank.
    const home = await mkdtemp(path.join(tmpdir(), "paseo-omp-session-id-"));
    const sessionId = "019f0000-0000-7000-8000-00000000abcd";
    const realPath = path.join(
      home,
      ".omp",
      "agent",
      "sessions",
      "home-real-dir",
      `2026-08-04T00-00-00-000Z_${sessionId}.jsonl`,
    );

    await mkdir(path.dirname(realPath), { recursive: true });
    const line = JSON.stringify({ type: "session", id: sessionId, timestamp: "2026-08-04" }) + "\n";
    await writeFile(realPath, line.repeat(50), "utf8");

    await expect(locateOmpSessionFile(sessionId, { homeDir: home })).resolves.toBe(realPath);
  });

  test("cloneOmpSessionFile copies the transcript under a session id of its own", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "paseo-omp-session-clone-"));
    const source = path.join(root, "2026-08-04T00-00-00-000Z_source-id.jsonl");
    const title = JSON.stringify({ type: "title", v: 1, title: "Façade", pad: "   " });
    const header = {
      type: "session",
      version: 3,
      id: "source-id",
      timestamp: "2026-08-04T00:00:00.000Z",
      cwd: root,
      parentSession: "older-id",
      continuationOf: "older-id",
      providerPromptCacheKey: "cache-key",
    };
    // The source is still being written: its last record is cut off.
    const transcript = `${JSON.stringify({ type: "message", id: "m1", message: { role: "user", content: "naïve" } })}\n{"type":"mess`;
    await writeFile(source, `${title}\n${JSON.stringify(header)}\n${transcript}`, "utf8");

    const first = await cloneOmpSessionFile(source);
    const second = await cloneOmpSessionFile(source);

    expect(new Set([first.sessionId, second.sessionId, "source-id"]).size).toBe(3);
    expect(path.dirname(first.sessionFile)).toBe(root);
    // omp reads the id back out of the name as well.
    expect(path.basename(first.sessionFile, ".jsonl").endsWith(`_${first.sessionId}`)).toBe(true);
    const [titleLine, headerLine, ...rest] = (await readFile(first.sessionFile, "utf8")).split(
      "\n",
    );
    expect(titleLine).toBe(title);
    expect(JSON.parse(headerLine!)).toEqual({
      type: "session",
      version: 3,
      id: first.sessionId,
      timestamp: expect.any(String),
      cwd: root,
      parentSession: "source-id",
      forkTrigger: "fork",
      providerPromptCacheKey: "cache-key",
    });
    expect(rest.join("\n")).toBe(transcript);
    // The clone owns its history: appending to it must not touch the source.
    await appendFile(first.sessionFile, '{"type":"session_info","name":"fork"}\n', "utf8");
    expect(await readFile(source, "utf8")).not.toContain("fork");
  });

  test("a clone of a session that lost its header gets its own id back on resume", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "paseo-omp-session-clone-damaged-"));
    const source = path.join(root, "2026-08-04T00-00-00-000Z_source-id.jsonl");
    const transcript = `${JSON.stringify({ type: "message", id: "m1", parentId: "gone" })}\n`;
    await writeFile(source, transcript, "utf8");

    const clone = await cloneOmpSessionFile(source, { targetUserTurnCount: 1 });
    expect(await readFile(clone.sessionFile, "utf8")).toBe(transcript);
    await expect(restoreOmpSessionHeader(clone.sessionFile)).resolves.toBe(true);
    const [headerLine] = (await readFile(clone.sessionFile, "utf8")).split("\n");
    expect(JSON.parse(headerLine!)).toMatchObject({ type: "session", id: clone.sessionId });
  });

  test("cloneOmpSessionFile with targetUserTurnCount slices session entries to the requested turn", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "paseo-omp-session-clone-bounded-"));
    const source = path.join(
      root,
      "2026-08-04T00-00-00-000Z_019f0000-0000-7000-8000-000000000002.jsonl",
    );
    const lines = [
      JSON.stringify({ type: "title", v: 1, title: "Initial title" }),
      JSON.stringify({ type: "session", id: "root-1", parentId: null, cwd: root }),
      JSON.stringify({
        type: "message",
        id: "user-1",
        parentId: "root-1",
        message: { role: "user", content: "first prompt" },
      }),
      JSON.stringify({
        type: "message",
        id: "assistant-1",
        parentId: "user-1",
        message: { role: "assistant", content: [{ type: "text", text: "first response" }] },
      }),
      JSON.stringify({
        type: "message",
        id: "user-2",
        parentId: "assistant-1",
        message: { role: "user", content: "second prompt" },
      }),
      JSON.stringify({
        type: "message",
        id: "assistant-2",
        parentId: "user-2",
        message: { role: "assistant", content: [{ type: "text", text: "second response" }] },
      }),
    ];
    await writeFile(source, lines.join("\n") + "\n", "utf8");

    const clone = await cloneOmpSessionFile(source, { targetUserTurnCount: 1 });
    const cloneContent = await readFile(clone.sessionFile, "utf8");
    const cloneLines = cloneContent.trim().split("\n");

    // Contains title, session, user-1, assistant-1; omits user-2 and assistant-2
    expect(cloneLines).toHaveLength(4);
    expect(JSON.parse(cloneLines[1]!)).toMatchObject({
      id: clone.sessionId,
      parentSession: "root-1",
    });
    expect(cloneContent).toContain("first prompt");
    expect(cloneContent).toContain("first response");
    expect(cloneContent).not.toContain("second prompt");
    expect(cloneContent).not.toContain("second response");
  });
  test("cloneOmpSessionFile preserves session header when root events have null parentId", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "paseo-omp-session-clone-null-parent-"));
    const source = path.join(
      root,
      "2026-08-04T00-00-00-000Z_019f0000-0000-7000-8000-000000000004.jsonl",
    );
    const lines = [
      JSON.stringify({ type: "title", v: 1, title: "Initial title" }),
      JSON.stringify({ type: "session", id: "019f0000-0000-7000-8000-000000000004", cwd: root }),
      JSON.stringify({
        type: "thinking_level_change",
        id: "think-1",
        parentId: null,
        thinkingLevel: "high",
      }),
      JSON.stringify({
        type: "service_tier_change",
        id: "tier-1",
        parentId: "think-1",
        serviceTier: null,
      }),
      JSON.stringify({
        type: "message",
        id: "user-1",
        parentId: "tier-1",
        message: { role: "user", content: "first prompt" },
      }),
      JSON.stringify({
        type: "message",
        id: "assistant-1",
        parentId: "user-1",
        message: { role: "assistant", content: [{ type: "text", text: "first response" }] },
      }),
      JSON.stringify({
        type: "message",
        id: "user-2",
        parentId: "assistant-1",
        message: { role: "user", content: "second prompt" },
      }),
      JSON.stringify({
        type: "message",
        id: "assistant-2",
        parentId: "user-2",
        message: { role: "assistant", content: [{ type: "text", text: "second response" }] },
      }),
    ];
    await writeFile(source, lines.join("\n") + "\n", "utf8");

    const clone = await cloneOmpSessionFile(source, { targetUserTurnCount: 1 });
    const cloneContent = await readFile(clone.sessionFile, "utf8");
    const cloneLines = cloneContent.trim().split("\n");

    expect(cloneLines).toHaveLength(6);
    expect(JSON.parse(cloneLines[0]!).type).toBe("title");
    expect(JSON.parse(cloneLines[1]!).type).toBe("session");
    expect(JSON.parse(cloneLines[2]!).type).toBe("thinking_level_change");
    expect(JSON.parse(cloneLines[3]!).type).toBe("service_tier_change");
    expect(JSON.parse(cloneLines[4]!).id).toBe("user-1");
    expect(JSON.parse(cloneLines[5]!).id).toBe("assistant-1");
  });

  test("cloneOmpSessionFile with targetUserTurnCount >= session turns copies every entry", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "paseo-omp-session-clone-bounded-full-"));
    const source = path.join(
      root,
      "2026-08-04T00-00-00-000Z_019f0000-0000-7000-8000-000000000003.jsonl",
    );
    const lines = [
      JSON.stringify({ type: "session", id: "root-1", parentId: null, cwd: root }),
      JSON.stringify({
        type: "message",
        id: "user-1",
        parentId: "root-1",
        message: { role: "user", content: "first prompt" },
      }),
      JSON.stringify({
        type: "message",
        id: "assistant-1",
        parentId: "user-1",
        message: { role: "assistant", content: [{ type: "text", text: "first response" }] },
      }),
    ];
    await writeFile(source, lines.join("\n") + "\n", "utf8");

    const clone = await cloneOmpSessionFile(source, { targetUserTurnCount: 5 });
    const [, ...entryLines] = (await readFile(clone.sessionFile, "utf8")).split("\n");
    expect(entryLines).toEqual([...lines.slice(1), ""]);
  });

  test("cloneOmpSessionFile gives calls that are still running a result", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "paseo-omp-session-clone-open-calls-"));
    const source = path.join(root, "2026-08-04T00-00-00-000Z_source.jsonl");
    const call = (id: string) => ({ type: "toolCall", id, name: "bash", arguments: {} });
    const entries = [
      { type: "session", version: 3, id: "source", cwd: root },
      {
        type: "message",
        id: "a1",
        parentId: null,
        message: { role: "assistant", content: [call("done"), call("running")] },
      },
      {
        type: "message",
        id: "r1",
        parentId: "a1",
        message: { role: "toolResult", toolCallId: "done", toolName: "bash", content: [] },
      },
    ];
    // The copy can end in the middle of the record omp is writing.
    await writeFile(source, `${entries.map((e) => JSON.stringify(e)).join("\n")}\n{"type":"mes`);

    const clone = await cloneOmpSessionFile(source, { openCallResult: "still running" });
    const chain = await readActiveOmpEntryChain(clone.sessionFile);
    expect(chain.map((entry) => entry.parentId)).toEqual([null, "a1", "r1"]);
    expect(chain.at(-1)?.message).toMatchObject({
      role: "toolResult",
      toolCallId: "running",
      toolName: "bash",
      content: [{ type: "text", text: "still running" }],
    });
  });

  test("hasOmpSessionHeader rejects a transcript whose session record is gone", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "paseo-omp-session-header-"));
    const intact = path.join(root, "2026-08-31T02-54-51-722Z_intact.jsonl");
    const damaged = path.join(root, "2026-08-31T02-54-51-722Z_damaged.jsonl");
    const event = JSON.stringify({
      type: "model_change",
      id: "40fd32e4",
      parentId: "1c11ecc2",
      model: "grok-build/grok-4.6",
    });
    await writeFile(
      intact,
      `${JSON.stringify({ type: "title", v: 1, title: "" })}\n${JSON.stringify({
        type: "session",
        version: 3,
        id: "intact",
      })}\n${event}\n`,
      "utf8",
    );
    // What omp leaves behind after relocating a session: the preamble is gone
    // and the first surviving record names a parent the file no longer holds.
    await writeFile(damaged, `${event}\n`, "utf8");

    await expect(hasOmpSessionHeader(intact)).resolves.toBe(true);
    await expect(hasOmpSessionHeader(damaged)).resolves.toBe(false);
    // A file omp has not written yet is its own problem to mint, not damage.
    await expect(hasOmpSessionHeader(path.join(root, "missing.jsonl"))).resolves.toBe(true);
  });

  test("restoreOmpSessionHeader prepends a header and keeps every entry", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "paseo-omp-session-restore-"));
    const damaged = path.join(
      root,
      "2026-08-31T02-54-51-722Z_511fc990-9989-4cfe-84f8-4ca1d0940c5a.jsonl",
    );
    const body = [
      JSON.stringify({ type: "model_change", id: "40fd32e4", parentId: "1c11ecc2" }),
      JSON.stringify({
        type: "message",
        id: "d63b3ef3",
        parentId: "40fd32e4",
        message: { role: "user", content: [{ type: "text", text: "start a deployment" }] },
      }),
    ];
    await writeFile(damaged, `${body.join("\n")}\n`, "utf8");

    await expect(restoreOmpSessionHeader(damaged, { cwd: "/data/paseo" })).resolves.toBe(true);

    const repaired = (await readFile(damaged, "utf8")).trim().split("\n");
    // The session id and creation time come from omp's own file naming, so the
    // restored header agrees with the file that holds it.
    expect(JSON.parse(repaired[0] ?? "")).toEqual({
      type: "session",
      version: 3,
      id: "511fc990-9989-4cfe-84f8-4ca1d0940c5a",
      timestamp: "2026-08-31T02:54:51.722Z",
      cwd: "/data/paseo",
    });
    expect(repaired.slice(1)).toEqual(body);
    await expect(hasOmpSessionHeader(damaged)).resolves.toBe(true);
  });

  test("restoreOmpSessionHeader leaves an intact or empty session untouched", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "paseo-omp-session-restore-noop-"));
    const intact = path.join(root, "2026-08-31T02-54-51-722Z_intact.jsonl");
    const empty = path.join(root, "2026-08-31T02-54-51-722Z_empty.jsonl");
    const intactContent = `${JSON.stringify({ type: "session", version: 3, id: "intact" })}\n`;
    await writeFile(intact, intactContent, "utf8");
    await writeFile(empty, "", "utf8");

    await expect(restoreOmpSessionHeader(intact)).resolves.toBe(false);
    await expect(restoreOmpSessionHeader(empty)).resolves.toBe(false);
    await expect(readFile(intact, "utf8")).resolves.toBe(intactContent);
    await expect(readFile(empty, "utf8")).resolves.toBe("");
  });

  test("uses a named OMP profile's session directory", async () => {
    const home = await mkdtemp(path.join(tmpdir(), "paseo-omp-profile-home-"));
    const cwd = path.join(home, "repo");
    const sessionFile = path.join(
      home,
      ".omp",
      "profiles",
      "qa",
      "agent",
      "sessions",
      "project",
      "profile.jsonl",
    );
    await mkdir(path.dirname(sessionFile), { recursive: true });
    await writeFile(sessionFile, JSON.stringify({ type: "session", id: "qa-profile", cwd }));

    await expect(
      listOmpImportableSessions({
        homeDir: home,
        env: {},
        runtimeSettings: { env: { OMP_PROFILE: "qa" } },
      }),
    ).resolves.toEqual([expect.objectContaining({ providerHandleId: sessionFile })]);
  });

  test.skipIf(process.platform === "win32")(
    "uses a profile's XDG data directory after OMP has created it",
    async () => {
      const home = await mkdtemp(path.join(tmpdir(), "paseo-omp-xdg-home-"));
      const cwd = path.join(home, "repo");
      const xdgDataHome = path.join(home, "xdg-data");
      const sessionFile = path.join(
        xdgDataHome,
        "omp",
        "profiles",
        "qa",
        "sessions",
        "project",
        "session.jsonl",
      );
      await mkdir(path.dirname(sessionFile), { recursive: true });
      await writeFile(sessionFile, JSON.stringify({ type: "session", id: "xdg-profile", cwd }));

      await expect(
        listOmpImportableSessions({
          homeDir: home,
          env: { OMP_PROFILE: "qa", XDG_DATA_HOME: xdgDataHome },
        }),
      ).resolves.toEqual([expect.objectContaining({ providerHandleId: sessionFile })]);
    },
  );

  test.runIf(process.platform === "win32")(
    "ignores a profile's XDG data directory on Windows",
    async () => {
      const home = await mkdtemp(path.join(tmpdir(), "paseo-omp-windows-xdg-home-"));
      const cwd = path.join(home, "repo");
      const xdgDataHome = path.join(home, "xdg-data");
      const xdgSessionFile = path.join(
        xdgDataHome,
        "omp",
        "profiles",
        "qa",
        "sessions",
        "project",
        "xdg.jsonl",
      );
      const profileSessionFile = path.join(
        home,
        ".omp",
        "profiles",
        "qa",
        "agent",
        "sessions",
        "project",
        "profile.jsonl",
      );
      await Promise.all([
        mkdir(path.dirname(xdgSessionFile), { recursive: true }),
        mkdir(path.dirname(profileSessionFile), { recursive: true }),
      ]);
      await Promise.all([
        writeFile(xdgSessionFile, JSON.stringify({ type: "session", id: "xdg-profile", cwd })),
        writeFile(profileSessionFile, JSON.stringify({ type: "session", id: "qa-profile", cwd })),
      ]);

      await expect(
        listOmpImportableSessions({
          homeDir: home,
          env: { OMP_PROFILE: "qa", XDG_DATA_HOME: xdgDataHome },
        }),
      ).resolves.toEqual([expect.objectContaining({ providerHandleId: profileSessionFile })]);
    },
  );
});

test("cwd filtering does not read unrelated session tails", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "paseo-omp-cwd-reads-"));
  try {
    const sessionsDir = path.join(root, "sessions");
    const cwd = path.join(root, "requested");
    await mkdir(sessionsDir);
    const requested = path.join(sessionsDir, "requested.jsonl");
    const unrelated = path.join(sessionsDir, "unrelated.jsonl");
    for (const [file, sessionCwd] of [
      [requested, cwd],
      [unrelated, path.join(root, "other")],
    ]) {
      await writeFile(
        file,
        [
          JSON.stringify({ type: "session", id: path.basename(file), cwd: sessionCwd }),
          JSON.stringify({
            type: "message",
            timestamp: "2026-06-09T00:00:01Z",
            message: { role: "user", content: "hello" },
          }),
        ].join("\n"),
      );
    }
    await utimes(unrelated, new Date("2026-06-10"), new Date("2026-06-10"));
    await utimes(requested, new Date("2026-06-09"), new Date("2026-06-09"));
    const tailReads: string[] = [];
    const reader = {
      readHead: async (file: string) =>
        (await readFile(file)).subarray(0, 64 * 1024).toString("utf8"),
      readTail: async (file: string) => {
        tailReads.push(file);
        return (await readFile(file)).subarray(-256 * 1024).toString("utf8");
      },
    };
    const sessions = await listOmpImportableSessions({
      sessionDir: sessionsDir,
      cwd,
      limit: 1,
      reader,
    });
    expect(sessions).toEqual([
      expect.objectContaining({
        providerHandleId: requested,
        cwd,
        firstPromptPreview: "hello",
        lastPromptPreview: "hello",
      }),
    ]);
    expect(tailReads).toEqual([requested]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("workspace filtering preserves large-session metadata and malformed-file handling", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "paseo-omp-filter-metadata-"));
  try {
    const sessionsDir = path.join(root, "custom-sessions");
    const cwd = path.join(root, "workspace");
    await mkdir(sessionsDir);
    const olderActivity = path.join(sessionsDir, "older.jsonl");
    const latestActivity = path.join(sessionsDir, "latest.jsonl");
    const rows = [
      { type: "title", title: "initial title" },
      { type: "session", id: "large", cwd, timestamp: "2026-06-01T00:00:00Z" },
      {
        type: "message",
        timestamp: "2026-06-01T00:00:01Z",
        message: { role: "user", content: "first prompt" },
      },
      { type: "message", message: { role: "assistant", content: "x".repeat(512 * 1024) } },
      { type: "session_info", name: "latest title" },
      { type: "model_change", provider: "test", modelId: "latest" },
      { type: "thinking_level_change", thinkingLevel: "high" },
      {
        type: "message",
        timestamp: "2026-06-09T00:00:00Z",
        message: { role: "user", content: "last prompt" },
      },
    ];
    await writeFile(olderActivity, rows.map((row) => JSON.stringify(row)).join("\n"));
    await writeFile(
      latestActivity,
      [
        { type: "session", id: "latest", cwd },
        {
          type: "message",
          timestamp: "2026-06-10T00:00:00Z",
          message: { role: "user", content: "newer activity" },
        },
      ]
        .map((row) => JSON.stringify(row))
        .join("\n"),
    );
    await writeFile(path.join(sessionsDir, "malformed.jsonl"), "not json\n{}");
    await writeFile(
      path.join(sessionsDir, "missing-header.jsonl"),
      JSON.stringify({ type: "message", message: { role: "user", content: "ignore" } }),
    );
    await utimes(olderActivity, new Date("2026-06-12"), new Date("2026-06-12"));
    await utimes(latestActivity, new Date("2026-06-11"), new Date("2026-06-11"));
    const sessions = await listOmpImportableSessions({ sessionDir: sessionsDir, cwd, limit: 2 });
    expect(sessions.map((session) => session.providerHandleId)).toEqual([
      latestActivity,
      olderActivity,
    ]);
    expect(sessions[1]).toEqual({
      providerHandleId: olderActivity,
      cwd,
      title: "latest title",
      firstPromptPreview: "first prompt",
      lastPromptPreview: "last prompt",
      lastActivityAt: new Date("2026-06-09T00:00:00Z"),
    });
    expect(await readOmpImportSessionConfig(olderActivity)).toEqual({
      title: "latest title",
      model: "test/latest",
      thinkingOptionId: "high",
    });
    expect(await readOmpImportSessionConfig(latestActivity)).toEqual({});
    expect(await readOmpImportSessionConfig(path.join(root, "missing.jsonl"))).toEqual({});
    expect(
      await listOmpImportableSessions({ sessionDir: path.join(root, "missing"), cwd }),
    ).toEqual([]);
    expect(
      (await listOmpImportableSessions({ sessionDir: sessionsDir, cwd, limit: 1 })).map(
        (session) => session.providerHandleId,
      ),
    ).toEqual([olderActivity]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test.skipIf(process.platform === "win32")("workspace filtering accepts a symlink cwd", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "paseo-omp-filter-symlink-"));
  try {
    const sessionsDir = path.join(root, "sessions");
    const cwd = path.join(root, "workspace");
    const alias = path.join(root, "workspace-alias");
    await mkdir(cwd);
    await mkdir(sessionsDir);
    await symlink(cwd, alias);
    const file = path.join(sessionsDir, "session.jsonl");
    await writeFile(file, JSON.stringify({ type: "session", id: "symlink", cwd }));
    const sessions = await listOmpImportableSessions({ sessionDir: sessionsDir, cwd: alias });
    expect(sessions).toEqual([expect.objectContaining({ providerHandleId: file, cwd })]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
