import { randomUUID } from "node:crypto";
import { createReadStream, createWriteStream, type Dirent } from "node:fs";
import {
  appendFile,
  copyFile,
  open,
  readdir,
  readFile,
  rename,
  stat,
  writeFile,
  type FileHandle,
} from "node:fs/promises";
import { pipeline } from "node:stream/promises";
import { setImmediate } from "node:timers/promises";
import { homedir } from "node:os";
import path from "node:path";
import { existsSync } from "node:fs";

import type {
  ImportableProviderSession,
  ListImportableSessionsOptions,
} from "../../agent-sdk-types.js";
import { resolveOmpProfile } from "./provider-config.js";
import { OmpAgentMessageSchema } from "./rpc-types.js";
import type { ProviderRuntimeSettings } from "../../provider-launch-config.js";
import { createRealpathAwarePathMatcher } from "../../../../utils/path.js";

const OMP_CONFIG_DIR_NAME = ".omp";
const OMP_SESSION_DIR_ENV = "PI_CODING_AGENT_SESSION_DIR";
// Import listing intentionally bounds header parsing to this window. Sessions
// with unusually large preambles may omit their first-prompt preview.
const HEAD_BYTES = 64 * 1024;
const TAIL_BYTES = 256 * 1024;
const FULL_SCAN_LINE_LIMIT = 2_000;
// Rank all discovered files cheaply, then parse only a bounded recent window.
// OMP keeps nested completed-subagent transcripts importable, so discovery
// remains recursive rather than applying Pi's historical parent-only depth cap.
const IMPORT_CANDIDATE_OVERSCAN = 40;
const IMPORT_CANDIDATE_MIN = 400;

export interface OmpSessionDescriptorOptions extends ListImportableSessionsOptions {
  sessionDir?: string;
  runtimeSettings?: ProviderRuntimeSettings;
  env?: NodeJS.ProcessEnv;
  homeDir?: string;
  reader?: OmpSessionFileReader;
}

interface OmpSessionHeader {
  sessionId: string;
  cwd: string;
  createdAt: Date | null;
}

interface OmpSessionTail {
  title: string | null;
  lastActivityAt: Date | null;
  lastUserMessage: string | null;
  model: string | null;
  thinkingOptionId: string | null;
}

interface OmpSessionHead {
  title: string | null;
  firstUserMessage: string | null;
  model: string | null;
  thinkingOptionId: string | null;
}

interface OmpSessionDescriptor {
  cwd: string;
  explicitTitle: string | null;
  title: string | null;
  firstUserMessage: string | null;
  lastUserMessage: string | null;
  lastActivityAt: Date;
  model: string | null;
  thinkingOptionId: string | null;
}
interface RankedSessionFile {
  file: string;
  mtime: Date;
}

interface OmpSessionFileReader {
  readHead(filePath: string): Promise<string | null>;
  readTail(filePath: string): Promise<string>;
}

interface OmpSessionDescriptorReadOptions {
  filePath: string;
  reader?: OmpSessionFileReader;
  matchesCwd?: ((cwd: string) => boolean) | null;
}

const sessionFileReader: OmpSessionFileReader = { readHead: readHeadChunk, readTail };

export interface OmpImportSessionConfig {
  title?: string;
  model?: string;
  thinkingOptionId?: string;
}

export async function listOmpImportableSessions(
  options: OmpSessionDescriptorOptions = {},
): Promise<ImportableProviderSession[]> {
  const sessionsDir = await resolveOmpSessionsDir(options);
  const files = await walkJsonlFiles(sessionsDir);
  const matchesCwd = options.cwd ? createRealpathAwarePathMatcher(options.cwd) : null;
  const limit = options.limit ?? 20;
  const ranked = await rankSessionFilesByMtime(files);
  const candidateLimit = Math.min(
    options.scanLimit ?? Math.max(limit * IMPORT_CANDIDATE_OVERSCAN, IMPORT_CANDIDATE_MIN),
    500,
  );
  const candidates =
    options.scanLimit === undefined && matchesCwd ? ranked : ranked.slice(0, candidateLimit);
  const sessions: ImportableProviderSession[] = [];

  for (const entry of candidates) {
    const session = await readOmpImportableSession({
      filePath: entry.file,
      reader: options.reader,
      matchesCwd,
    });
    if (!session) continue;
    sessions.push(session);
    if (sessions.length >= limit) {
      break;
    }
  }

  return sessions.sort(
    (left, right) => right.lastActivityAt.getTime() - left.lastActivityAt.getTime(),
  );
}

/**
 * Reads the model/thinking config of an OMP session for import.
 *
 * `handle` is either an absolute path to the session `.jsonl` (what the
 * importable-sessions list hands back) or a bare OMP session id (what
 * `paseo import <id>` supplies). Ids are resolved against the configured
 * sessions directory; an unresolvable handle yields `{}`.
 */
export async function readOmpImportSessionConfig(
  handle: string,
  options: OmpSessionDescriptorOptions = {},
): Promise<OmpImportSessionConfig> {
  const filePath = await resolveOmpSessionFile(handle, options);
  if (!filePath) return {};
  const descriptor = await readOmpSessionDescriptor({ filePath });
  if (!descriptor) return {};
  return toOmpImportSessionConfig(descriptor);
}

/**
 * Resolves an import handle to a session file path. Returns the handle itself
 * when it already names a readable file; otherwise searches the sessions
 * directory for a file whose header `id` matches.
 */
export async function resolveOmpSessionFile(
  handle: string,
  options: OmpSessionDescriptorOptions = {},
): Promise<string | null> {
  const trimmed = handle.trim();
  if (!trimmed) return null;
  if (await isReadableFile(trimmed)) return trimmed;

  const sessionsDir = await resolveOmpSessionsDir(options);
  const files = await walkJsonlFiles(sessionsDir);
  // OMP names session files `<timestamp>_<id>.jsonl`; try those first so the
  // common case opens a single file instead of scanning the directory.
  const nameSuffix = `_${trimmed}.jsonl`;
  const byName = files.filter((file) => path.basename(file).endsWith(nameSuffix));
  for (const file of byName) {
    if (await headerSessionIdMatches(file, trimmed)) return file;
  }
  const rest = byName.length > 0 ? files.filter((file) => !byName.includes(file)) : files;
  for (const file of rest) {
    if (await headerSessionIdMatches(file, trimmed)) return file;
  }
  return null;
}

async function isReadableFile(filePath: string): Promise<boolean> {
  try {
    return (await stat(filePath)).isFile();
  } catch {
    return false;
  }
}

async function headerSessionIdMatches(filePath: string, sessionId: string): Promise<boolean> {
  const headChunk = await readHeadChunk(filePath);
  if (!headChunk) return false;
  return parseSessionHeaderFromChunk(headChunk)?.sessionId === sessionId;
}

/**
 * Where this host's omp keeps session transcripts. Exported because the
 * cross-host move writes an incoming transcript into the same layout instead
 * of inventing a path the provider would not find again.
 */
export async function resolveOmpSessionsDir(options: OmpSessionDescriptorOptions): Promise<string> {
  const env = { ...(options.env ?? process.env), ...options.runtimeSettings?.env };
  const homeDir = options.homeDir ?? homedir();
  const baseDir = options.cwd ?? process.cwd();

  if (options.sessionDir?.trim()) {
    return resolveConfigPath(options.sessionDir, { baseDir, homeDir });
  }

  const agentDir = resolveOmpAgentDir({ env, homeDir });

  const envSessionDir = env[OMP_SESSION_DIR_ENV];
  if (envSessionDir?.trim()) {
    return resolveConfigPath(envSessionDir, { baseDir, homeDir });
  }

  const settingsSessionDir = await readConfiguredSessionDir({
    agentDir,
    cwd: options.cwd,
  });
  if (settingsSessionDir?.trim()) {
    return resolveConfigPath(settingsSessionDir, { baseDir, homeDir });
  }

  return resolveOmpDefaultSessionsDir(env, agentDir);
}

function resolveOmpDefaultSessionsDir(env: NodeJS.ProcessEnv, agentDir: string): string {
  const profile = resolveOmpProfile(env);
  const xdgDataHome = env.XDG_DATA_HOME;
  if (
    xdgDataHome &&
    (process.platform === "linux" || process.platform === "darwin") &&
    (profile || !env.PI_CODING_AGENT_DIR?.trim())
  ) {
    const xdgRoot = path.join(xdgDataHome, "omp", ...(profile ? ["profiles", profile] : []));
    if (existsSync(xdgRoot)) return path.join(xdgRoot, "sessions");
  }
  return path.join(agentDir, "sessions");
}

function resolveOmpAgentDir(input: { env: NodeJS.ProcessEnv; homeDir: string }): string {
  const env = input.env;
  const profile = resolveOmpProfile(env);
  if (!profile) {
    const configured = env.PI_CODING_AGENT_DIR;
    if (configured?.trim()) {
      return resolveConfigPath(configured, { baseDir: process.cwd(), homeDir: input.homeDir });
    }
  }
  const configRoot = path.join(input.homeDir, env.PI_CONFIG_DIR || OMP_CONFIG_DIR_NAME);
  const profileRoot = profile ? path.join(configRoot, "profiles", profile) : configRoot;
  return path.join(profileRoot, "agent");
}

async function readConfiguredSessionDir(input: {
  agentDir: string;
  cwd: string | undefined;
}): Promise<string | null> {
  const values = await Promise.all([
    readSessionDirFromSettings(path.join(input.agentDir, "settings.json")),
    input.cwd
      ? readSessionDirFromSettings(path.join(input.cwd, OMP_CONFIG_DIR_NAME, "settings.json"))
      : null,
  ]);
  return values[1] ?? values[0] ?? null;
}

async function readSessionDirFromSettings(settingsPath: string): Promise<string | null> {
  try {
    const parsed = JSON.parse(await readFile(settingsPath, "utf8")) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return null;
    }
    const sessionDir = Reflect.get(parsed, "sessionDir");
    return typeof sessionDir === "string" && sessionDir.trim() ? sessionDir : null;
  } catch {
    return null;
  }
}

function resolveConfigPath(value: string, options: { baseDir: string; homeDir: string }): string {
  if (value === "~") {
    return options.homeDir;
  }
  if (value.startsWith("~/")) {
    return path.join(options.homeDir, value.slice(2));
  }
  return path.isAbsolute(value) ? value : path.resolve(options.baseDir, value);
}

async function walkJsonlFiles(root: string): Promise<string[]> {
  let entries: Dirent[];
  try {
    entries = await readdir(root, { withFileTypes: true });
  } catch {
    return [];
  }

  const files = await Promise.all(
    entries.map(async (entry) => {
      const entryPath = path.join(root, entry.name);
      if (entry.isDirectory()) {
        return await walkJsonlFiles(entryPath);
      }
      return entry.isFile() && entry.name.endsWith(".jsonl") ? [entryPath] : [];
    }),
  );
  return files.flat();
}

async function rankSessionFilesByMtime(files: string[]): Promise<RankedSessionFile[]> {
  const ranked = await Promise.all(
    files.map(async (file) => {
      const mtime = await readFileMtime(file);
      return mtime ? { file, mtime } : null;
    }),
  );
  return ranked
    .filter((entry): entry is RankedSessionFile => entry !== null)
    .sort((left, right) => right.mtime.getTime() - left.mtime.getTime());
}

async function readOmpImportableSession(
  options: OmpSessionDescriptorReadOptions,
): Promise<ImportableProviderSession | null> {
  const descriptor = await readOmpSessionDescriptor(options);
  if (!descriptor) return null;

  return {
    providerHandleId: options.filePath,
    cwd: descriptor.cwd,
    title: descriptor.title,
    firstPromptPreview: normalizePromptPreview(descriptor.firstUserMessage),
    lastPromptPreview: normalizePromptPreview(
      descriptor.lastUserMessage ?? descriptor.firstUserMessage,
    ),
    lastActivityAt: descriptor.lastActivityAt,
  };
}

async function readOmpSessionDescriptor({
  filePath,
  reader = sessionFileReader,
  matchesCwd,
}: OmpSessionDescriptorReadOptions): Promise<OmpSessionDescriptor | null> {
  // OMP may emit title/session_info lines before the session header.
  const headChunk = await reader.readHead(filePath);
  if (!headChunk) return null;
  const header = parseSessionHeaderFromChunk(headChunk);
  if (!header) return null;
  // Workspace misses need only the header, even when the match is an older file.
  if (matchesCwd && !matchesCwd(header.cwd)) return null;

  const tail = await reader.readTail(filePath).catch(() => "");
  const tailInfo = parseSessionTail(tail);
  const headInfo = parseSessionHeadFromChunk(headChunk);
  const explicitTitle = tailInfo.title ?? headInfo.title;
  const title =
    explicitTitle ?? readReadableSessionTitleFromPath(filePath) ?? headInfo.firstUserMessage;
  const model = tailInfo.model ?? headInfo.model;
  const thinkingOptionId = tailInfo.thinkingOptionId ?? headInfo.thinkingOptionId;
  const lastActivityAt =
    tailInfo.lastActivityAt ?? (await readFileMtime(filePath)) ?? header.createdAt ?? new Date(0);

  return {
    cwd: header.cwd,
    explicitTitle,
    title,
    firstUserMessage: headInfo.firstUserMessage,
    lastUserMessage: tailInfo.lastUserMessage,
    lastActivityAt,
    model,
    thinkingOptionId,
  };
}

function toOmpImportSessionConfig(descriptor: OmpSessionDescriptor): OmpImportSessionConfig {
  return {
    ...(descriptor.explicitTitle ? { title: descriptor.explicitTitle } : {}),
    ...(descriptor.model ? { model: descriptor.model } : {}),
    ...(descriptor.thinkingOptionId ? { thinkingOptionId: descriptor.thinkingOptionId } : {}),
  };
}

async function readHeadChunk(filePath: string): Promise<string | null> {
  try {
    const handle = await open(filePath, "r");
    try {
      const buffer = Buffer.alloc(HEAD_BYTES);
      const { bytesRead } = await handle.read(buffer, 0, HEAD_BYTES, 0);
      return buffer.toString("utf8", 0, bytesRead);
    } finally {
      await handle.close();
    }
  } catch {
    return null;
  }
}

async function readTail(filePath: string): Promise<string> {
  const handle = await open(filePath, "r");
  try {
    const fileStat = await handle.stat();
    const size = fileStat.size;
    const start = Math.max(0, size - TAIL_BYTES);
    const length = size - start;
    const buffer = Buffer.alloc(length);
    const { bytesRead } = await handle.read(buffer, 0, length, start);
    return buffer.toString("utf8", 0, bytesRead);
  } finally {
    await handle.close();
  }
}

function parseSessionHeaderFromChunk(headChunk: string): OmpSessionHeader | null {
  for (const line of headChunk.split("\n")) {
    if (!line.trim()) continue;
    const record = parseJsonRecord(line);
    if (!record || record.type !== "session") continue;
    const sessionId = typeof record.id === "string" ? record.id : null;
    const cwd = typeof record.cwd === "string" ? record.cwd : null;
    if (!sessionId || !cwd) continue;
    return {
      sessionId,
      cwd,
      createdAt: parseDate(record.timestamp),
    };
  }
  return null;
}

function parseSessionHeadFromChunk(headChunk: string): OmpSessionHead {
  let title: string | null = null;
  let firstUserMessage: string | null = null;
  let model: string | null = null;
  let thinkingOptionId: string | null = null;

  for (const line of headChunk.split("\n")) {
    if (!line.trim()) continue;
    const record = parseJsonRecord(line);
    if (!record) continue;

    if (record.type === "session_info") {
      title = readNonEmptyString(record.name) ?? title;
    }
    if (record.type === "title") {
      title = readNonEmptyString(record.title) ?? title;
    }

    model = extractModel(record) ?? model;
    if (record.type === "thinking_level_change") {
      thinkingOptionId = readNonEmptyString(record.thinkingLevel) ?? thinkingOptionId;
    }

    if (record.type === "message" && isRecord(record.message)) {
      const role = record.message.role;
      if (role === "user" && !firstUserMessage) {
        firstUserMessage = extractMessageText(record.message.content);
      }
    }
  }

  return { title, firstUserMessage, model, thinkingOptionId };
}

function parseSessionTail(tailContent: string): OmpSessionTail {
  let title: string | null = null;
  let lastActivityAt: Date | null = null;
  let lastUserMessage: string | null = null;
  let model: string | null = null;
  let thinkingOptionId: string | null = null;

  const lines = tailContent
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean);
  const scanned = lines.slice(-FULL_SCAN_LINE_LIMIT);

  for (const line of scanned) {
    const record = parseJsonRecord(line);
    if (!record) continue;

    const timestamp = parseDate(record.timestamp);
    if (timestamp && (!lastActivityAt || timestamp > lastActivityAt)) {
      lastActivityAt = timestamp;
    }

    if (record.type === "session_info") {
      title = readNonEmptyString(record.name) ?? title;
    }
    if (record.type === "title" || record.type === "title_change") {
      title = readNonEmptyString(record.title) ?? title;
    }

    model = extractModel(record) ?? model;
    if (record.type === "thinking_level_change") {
      thinkingOptionId = readNonEmptyString(record.thinkingLevel) ?? thinkingOptionId;
    }

    if (record.type === "message" && isRecord(record.message)) {
      const role = record.message.role;
      if (role === "user") {
        const text = extractMessageText(record.message.content);
        if (text) {
          lastUserMessage = text;
        }
      }
    }
  }

  return { title, lastActivityAt, lastUserMessage, model, thinkingOptionId };
}

function extractModel(entry: Record<string, unknown>): string | null {
  if (entry.type === "model_change") {
    // Pi records provider + modelId; OMP records a combined model string.
    return buildModelId(entry.provider, entry.modelId) ?? readNonEmptyString(entry.model);
  }
  if (entry.type === "message" && isRecord(entry.message)) {
    return buildModelId(entry.message.provider, entry.message.model);
  }
  return null;
}

function buildModelId(provider: unknown, modelId: unknown): string | null {
  const providerName = readNonEmptyString(provider);
  const modelName = readNonEmptyString(modelId);
  return providerName && modelName ? `${providerName}/${modelName}` : null;
}

function readNonEmptyString(value: unknown): string | null {
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

function normalizePromptPreview(text: string | null): string | null {
  if (!text) return null;
  const singleLine = text.replace(/\s+/g, " ").trim();
  if (!singleLine) return null;
  return singleLine.length > 120 ? `${singleLine.slice(0, 117)}...` : singleLine;
}

async function readFileMtime(filePath: string): Promise<Date | null> {
  try {
    const stats = await stat(filePath);
    return stats.mtime;
  } catch {
    return null;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parseJsonRecord(line: string): Record<string, unknown> | null {
  try {
    const parsed = JSON.parse(line) as unknown;
    return isRecord(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function readReadableSessionTitleFromPath(filePath: string): string | null {
  const stem = path.basename(filePath, ".jsonl").trim();
  if (!stem) {
    return null;
  }
  if (/^\d{4}-\d{2}-\d{2}T\d{2}[-:]\d{2}[-:]\d{2}/u.test(stem)) {
    return null;
  }
  if (/^[0-9a-f]{8,}$/iu.test(stem)) {
    return null;
  }
  return stem;
}

function parseDate(value: unknown): Date | null {
  if (typeof value !== "string" && typeof value !== "number") {
    return null;
  }
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? null : date;
}

function extractMessageText(content: unknown): string | null {
  if (typeof content === "string") {
    return content.trim() || null;
  }
  if (!Array.isArray(content)) {
    return null;
  }
  const text = content
    .flatMap((part) =>
      isRecord(part) && part.type === "text" && typeof part.text === "string" ? [part.text] : [],
    )
    .join("\n\n")
    .trim();
  return text || null;
}

export interface OmpSessionEntry {
  type?: string;
  id?: string;
  parentId?: string | null;
  timestamp?: string | number;
  message?: Record<string, unknown>;
  [key: string]: unknown;
}

interface OmpEntryLocation {
  id: string;
  parentId?: string | null;
  offset: number;
}

// Yield after each bounded IO chunk, including chunks containing only tiny or invalid records.
// Keep bytes until a complete line so multi-byte UTF-8 characters survive chunk boundaries.
async function* readOmpLines(
  file: FileHandle,
  size: number,
): AsyncGenerator<{
  line: Buffer;
  offset: number;
}> {
  const chunkSize = 64 * 1024;
  let fragments: Buffer[] = [];
  let lineOffset = 0;
  for (let position = 0; position < size; ) {
    const chunk = Buffer.allocUnsafe(Math.min(chunkSize, size - position));
    const { bytesRead } = await file.read(chunk, 0, chunk.length, position);
    if (!bytesRead) break;
    let start = 0;
    for (let index = 0; index < bytesRead; index++) {
      if (chunk[index] !== 10) continue;
      const tail = chunk.subarray(start, index);
      const line = fragments.length ? Buffer.concat([...fragments, tail]) : tail;
      yield { line, offset: lineOffset };
      fragments = [];
      start = index + 1;
      lineOffset = position + start;
    }
    if (start < bytesRead) fragments.push(chunk.subarray(start, bytesRead));
    position += bytesRead;
    await setImmediate();
  }
  if (fragments.length) yield { line: Buffer.concat(fragments), offset: lineOffset };
}

function parseOmpEntry(line: Buffer): OmpSessionEntry | null {
  try {
    const value: unknown = JSON.parse(line.toString("utf8"));
    return value && typeof value === "object" && typeof Reflect.get(value, "id") === "string"
      ? (value as OmpSessionEntry)
      : null;
  } catch {
    // OMP can leave a partial last record; malformed records have always been ignored.
    return null;
  }
}

async function selectOmpChain(
  locations: readonly OmpEntryLocation[],
  byId: ReadonlyMap<string, OmpEntryLocation>,
  parentIds: ReadonlySet<string>,
  activeEntryId?: string,
): Promise<OmpEntryLocation[]> {
  let current = activeEntryId ? byId.get(activeEntryId) : undefined;
  if (!current) {
    for (let index = locations.length - 1; index >= 0; index--) {
      const location = locations[index]!;
      if (!parentIds.has(location.id)) {
        current = location;
        break;
      }
      if (index % 256 === 0) await setImmediate();
    }
    current ??= locations.at(-1);
  }
  const chain: OmpEntryLocation[] = [];
  const seen = new Set<string>();
  while (current?.id && !seen.has(current.id)) {
    chain.push(current);
    seen.add(current.id);
    current = current.parentId ? byId.get(current.parentId) : undefined;
    if (chain.length % 256 === 0) await setImmediate();
  }
  return chain;
}

export async function readActiveOmpEntryChain(
  sessionFile: string,
  activeEntryId?: string,
): Promise<OmpSessionEntry[]> {
  const file = await open(sessionFile, "r");
  try {
    const fileStat = await file.stat();
    if (fileStat.isDirectory()) {
      throw Object.assign(
        new Error(`EISDIR: illegal operation on a directory, read '${sessionFile}'`),
        {
          code: "EISDIR",
        },
      );
    }
    // One descriptor and a fixed byte boundary exclude appends made while replay is yielding.
    // Retain graph metadata only: abandoned branches must not retain their message payloads.
    const locations: OmpEntryLocation[] = [];
    const byId = new Map<string, OmpEntryLocation>();
    const parentIds = new Set<string>();
    for await (const { line, offset } of readOmpLines(file, fileStat.size)) {
      const entry = parseOmpEntry(line);
      if (!entry) continue;
      const location = { id: entry.id!, parentId: entry.parentId, offset };
      locations.push(location);
      byId.set(location.id, location);
      if (location.parentId) parentIds.add(location.parentId);
    }
    const chain = await selectOmpChain(locations, byId, parentIds, activeEntryId);
    if (chain.length === 0) return [];
    const selected = new Map<number, number>();
    for (let index = 0; index < chain.length; index++) {
      selected.set(chain[index]!.offset, chain.length - index - 1);
      if (index % 256 === 0) await setImmediate();
    }
    const entries: OmpSessionEntry[] = [];
    for await (const { line, offset } of readOmpLines(file, fileStat.size)) {
      const index = selected.get(offset);
      if (index === undefined) continue;
      const entry = parseOmpEntry(line);
      // Truncation in place invalidates the indexed snapshot; never publish a partial chain.
      if (!entry || entry.id !== chain[chain.length - index - 1]!.id) {
        throw new Error(`OMP transcript changed during replay: ${sessionFile}`);
      }
      entries[index] = entry;
      selected.delete(offset);
      if (selected.size === 0) break;
    }
    if (selected.size) throw new Error(`OMP transcript changed during replay: ${sessionFile}`);
    return entries;
  } finally {
    await file.close();
  }
}

export interface CloneOmpSessionFileOptions {
  /**
   * Number of user turns to include in the clone.
   * When omitted or when the session has fewer user turns, the full session is cloned.
   */
  targetUserTurnCount?: number;
  /**
   * For a source in the middle of a turn: gives every call that has no result yet this one in
   * the clone. omp drops calls without a result on resume, so the clone would not know that the
   * work it is asked about is under way.
   */
  openCallResult?: string;
}

export interface ClonedOmpSession {
  sessionFile: string;
  sessionId: string;
}

/**
 * Fork an OMP session on disk: copy its transcript to a new file in the same directory, under
 * omp's own naming (`<stamp>_<id>.jsonl`), so the fork owns its history and the source is never
 * touched. The source file must already exist; callers resolve it first (see
 * {@link locateOmpSessionFile}).
 *
 * The copy gets a session id of its own. omp knows a conversation by the id in the file's header,
 * not by the file: given a second file with the same id, it resumes that id's most recent
 * continuation, so the second fork of an agent opened the first fork's conversation.
 *
 * When `targetUserTurnCount` is specified and the session has more turns, the active entry chain
 * is sliced to that turn count.
 */
export async function cloneOmpSessionFile(
  sessionFile: string,
  options?: CloneOmpSessionFileOptions,
): Promise<ClonedOmpSession> {
  const clone = await copyOmpSession(sessionFile, options?.targetUserTurnCount);
  if (options?.openCallResult !== undefined) {
    await settleOpenOmpCalls(clone.sessionFile, options.openCallResult);
  }
  return clone;
}

async function copyOmpSession(
  sessionFile: string,
  targetUserTurnCount: number | undefined,
): Promise<ClonedOmpSession> {
  const timestamp = new Date().toISOString();
  const sessionId = randomUUID();
  const fileName = `${timestamp.replace(/[:.]/g, "-")}_${sessionId}.jsonl`;
  const clone = { sessionFile: path.join(path.dirname(sessionFile), fileName), sessionId };

  const { titleLine, header } = await readLeadingHeaders(sessionFile);
  if (!header) {
    // The source lost its header. Resuming the copy restores one, with the id in the copy's name.
    await copyFile(sessionFile, clone.sessionFile);
    return clone;
  }

  const forkHeader = JSON.stringify(createForkHeader(header.record, { sessionId, timestamp }));
  const slice =
    targetUserTurnCount === undefined
      ? null
      : await readChainThroughUserTurn(sessionFile, targetUserTurnCount);
  if (slice) {
    const entryLines = slice
      .filter((entry) => entry.type !== "session")
      .map((entry) => JSON.stringify(entry));
    const lines = [...(titleLine ? [titleLine] : []), forkHeader, ...entryLines, ""];
    await writeFile(clone.sessionFile, lines.join("\n"), "utf8");
    return clone;
  }

  await writeFile(clone.sessionFile, `${header.preceding}${forkHeader}\n`, "utf8");
  await pipeline(
    createReadStream(sessionFile, { start: header.end }),
    createWriteStream(clone.sessionFile, { flags: "a" }),
  );
  return clone;
}

async function settleOpenOmpCalls(sessionFile: string, resultText: string): Promise<void> {
  const chain = await readActiveOmpEntryChain(sessionFile);
  const openCalls = new Map<string, string>();
  for (const entry of chain) {
    const message = OmpAgentMessageSchema.safeParse(entry.message).data;
    if (message?.role === "assistant" && Array.isArray(message.content)) {
      for (const block of message.content) {
        if (block.type === "toolCall") openCalls.set(block.id, block.name);
      }
    } else if (message?.role === "toolResult") {
      openCalls.delete(message.toolCallId);
    }
  }
  let parentId = chain.at(-1)?.id;
  if (!parentId || openCalls.size === 0) return;
  const now = new Date();
  const lines: string[] = [];
  for (const [toolCallId, toolName] of openCalls) {
    const id = randomUUID().slice(0, 8);
    lines.push(
      JSON.stringify({
        type: "message",
        id,
        parentId,
        timestamp: now.toISOString(),
        message: {
          role: "toolResult",
          toolCallId,
          toolName,
          content: [{ type: "text", text: resultText }],
          isError: false,
          timestamp: now.getTime(),
        },
      }),
    );
    parentId = id;
  }
  // The source may have been copied in the middle of a write; a new line ends that record.
  await appendFile(sessionFile, `\n${lines.join("\n")}\n`, "utf8");
}

/**
 * The header omp writes for its own `/fork`: a new id that names its parent, and the parent's
 * prompt-cache key so the provider still finds the history cached. The other fields that say where
 * the source came from, such as `continuationOf`, describe the source and are left out.
 */
function createForkHeader(
  source: Record<string, unknown>,
  fork: { sessionId: string; timestamp: string },
): Record<string, unknown> {
  const { version, cwd, title, titleSource, additionalDirectories, taskPromptCacheKey } = source;
  return {
    type: "session",
    version,
    id: fork.sessionId,
    timestamp: fork.timestamp,
    cwd,
    parentSession: source.id,
    forkTrigger: "fork",
    providerPromptCacheKey:
      taskPromptCacheKey === undefined ? (source.providerPromptCacheKey ?? source.id) : undefined,
    taskPromptCacheKey,
    title,
    titleSource,
    additionalDirectories,
  };
}

/** The active chain up to the end of a user turn, or null when the session ends before it. */
async function readChainThroughUserTurn(
  sessionFile: string,
  targetUserTurnCount: number,
): Promise<OmpSessionEntry[] | null> {
  const orderedChain = await readActiveOmpEntryChain(sessionFile).catch(() => []);

  const userEntries = orderedChain
    .map((entry, index) => ({ index, entry }))
    .filter((item) => item.entry.type === "message" && item.entry.message?.role === "user");

  const cutIndex = userEntries[targetUserTurnCount]?.index ?? -1;
  return cutIndex > 0 ? orderedChain.slice(0, cutIndex) : null;
}

interface LeadingSessionHeaders {
  titleLine: string | null;
  header: {
    record: Record<string, unknown>;
    /** Everything in the file before the header's line. */
    preceding: string;
    /** Byte offset of the line after it. */
    end: number;
  } | null;
}

async function readLeadingHeaders(sessionFile: string): Promise<LeadingSessionHeaders> {
  const headChunk = (await readHeadChunk(sessionFile)) ?? "";
  let titleLine: string | null = null;
  for (let start = 0; start < headChunk.length; ) {
    const newline = headChunk.indexOf("\n", start);
    const end = newline < 0 ? headChunk.length : newline + 1;
    const line = headChunk.slice(start, end).trim();
    const record = parseJsonRecord(line);
    if (start === 0 && record?.type === "title") {
      titleLine = line;
    }
    if (record?.type === "session" && typeof record.id === "string") {
      const preceding = headChunk.slice(0, start);
      const byteEnd = Buffer.byteLength(headChunk.slice(0, end));
      return { titleLine, header: { record, preceding, end: byteEnd } };
    }
    start = end;
  }
  return { titleLine, header: null };
}

/**
 * True when the file carries the `{"type":"session"}` record omp needs to open
 * it. omp refuses a session JSONL without one ("the session header is missing
 * or malformed") and exits non-zero, so this is the precondition for passing a
 * file to `--session` or `switch_session`.
 */
export async function hasOmpSessionHeader(sessionFile: string): Promise<boolean> {
  const headChunk = await readHeadChunk(sessionFile);
  if (!headChunk) {
    // Missing or empty: omp mints the preamble itself on first write.
    return true;
  }
  return findSessionRecordLine(headChunk) !== null;
}

/** The cwd a session's header records — the directory omp runs it in. */
export async function readOmpSessionHeaderCwd(sessionFile: string): Promise<string | null> {
  const headChunk = await readHeadChunk(sessionFile);
  const line = headChunk ? findSessionRecordLine(headChunk) : null;
  const cwd = line ? parseJsonRecord(line)?.cwd : null;
  return typeof cwd === "string" && cwd ? cwd : null;
}

function findSessionRecordLine(headChunk: string): string | null {
  for (const line of headChunk.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const record = parseJsonRecord(trimmed);
    if (record?.type === "session" && typeof record.id === "string") {
      return trimmed;
    }
  }
  return null;
}

/**
 * Put a session header back on a transcript that lost it.
 *
 * omp rewrites a live session file when it relocates one (`/move`, which the
 * warm pool sends to retarget a pooled process), and the rewritten file can
 * arrive without its `title`/`session` preamble — the first surviving record
 * then names a parent that no longer exists in the file. omp cannot open such
 * a file at all, so an agent whose persisted handle points at one is stuck
 * forever: `switch_session` throws and the cold `--session` launch exits 1.
 *
 * Only the preamble is lost; every message, tool call and turn is still on
 * disk. Prepending a header therefore recovers the whole transcript. The
 * session id comes from omp's own file naming (`<stamp>_<id>.jsonl`) so the
 * restored header agrees with the file that holds it.
 *
 * Returns true when a header was written.
 */
export async function restoreOmpSessionHeader(
  sessionFile: string,
  options?: { cwd?: string },
): Promise<boolean> {
  const body = await readFile(sessionFile, "utf8").catch(() => null);
  if (body === null || !body.trim()) {
    return false;
  }
  if (findSessionRecordLine(body.slice(0, HEAD_BYTES))) {
    return false;
  }

  const { sessionId, createdAt } = parseSessionFileName(sessionFile);
  const header = `${JSON.stringify({
    type: "session",
    version: 3,
    id: sessionId,
    timestamp: createdAt,
    // Only recorded when the caller knows it. A wrong cwd would be worse than
    // none: omp resumes either way, and import listing skips a cwd-less
    // session rather than filing it under the wrong workspace.
    ...(options?.cwd ? { cwd: options.cwd } : {}),
  })}\n`;

  // Same directory so the rename is atomic on one filesystem: omp must never
  // observe a half-written transcript.
  const staging = path.join(path.dirname(sessionFile), `.paseo-header-${randomUUID()}.jsonl`);
  await writeFile(staging, header + body, "utf8");
  await rename(staging, sessionFile);
  return true;
}

/**
 * omp names session files `<ISO stamp with : and . as ->_<session id>.jsonl`.
 * Falls back to a fresh id and the file's own mtime-free "now" when the name
 * does not follow the convention.
 */
function parseSessionFileName(sessionFile: string): { sessionId: string; createdAt: string } {
  const stem = path.basename(sessionFile, ".jsonl");
  const match = /^(\d{4}-\d{2}-\d{2})T(\d{2})-(\d{2})-(\d{2})-(\d{3})Z_(.+)$/u.exec(stem);
  if (!match) {
    return { sessionId: randomUUID(), createdAt: new Date().toISOString() };
  }
  const [, date, hour, minute, second, millis, sessionId] = match;
  return {
    sessionId,
    createdAt: `${date}T${hour}:${minute}:${second}.${millis}Z`,
  };
}

/**
 * Resolves an OMP session file path. If the given file is missing or has a stub/empty
 * session (< 2000 bytes), searches `~/.omp/agent/sessions/` recursively for a matching
 * session filename (`<timestamp>_<sessionId>.jsonl`) that contains full session history.
 *
 * A bare session id is resolved the same way. Session import persists the provider
 * handle the caller supplied, and for omp that is an id, not a path. Handed to omp
 * unresolved it is a *relative path*: omp mints an empty session beside the cwd and
 * the agent opens blank while its real transcript sits untouched on disk.
 */
export async function locateOmpSessionFile(
  sessionFile: string,
  options?: { homeDir?: string },
): Promise<string> {
  const trimmed = sessionFile.trim();
  if (!trimmed) {
    return trimmed;
  }

  try {
    const fileStat = await stat(trimmed);
    if (fileStat.size > 2000) {
      return trimmed;
    }
  } catch {
    // File does not exist on disk
  }

  const homeDir = options?.homeDir ?? homedir();
  const sessionsRoot = path.join(homeDir, ".omp", "agent", "sessions");
  // omp names transcripts `<timestamp>_<sessionId>.jsonl`, so a stale path matches on
  // basename and a bare session id matches on suffix.
  const fileName = path.basename(trimmed);
  const isSessionPath = fileName.endsWith(".jsonl");
  if (!isSessionPath && trimmed.includes(path.sep)) {
    return trimmed;
  }

  const sessionIdSuffix = `_${trimmed}.jsonl`;
  const match = await findSessionFile(sessionsRoot, (name) =>
    isSessionPath ? name === fileName : name.endsWith(sessionIdSuffix),
  );
  return match ?? trimmed;
}

async function findSessionFile(
  dir: string,
  matchesName: (name: string) => boolean,
): Promise<string | null> {
  let entries: Dirent[];
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch {
    return null;
  }

  for (const entry of entries) {
    const fullPath = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      const match = await findSessionFile(fullPath, matchesName);
      if (match) {
        return match;
      }
    } else if (entry.isFile() && matchesName(entry.name)) {
      try {
        const fileStat = await stat(fullPath);
        if (fileStat.size > 2000) {
          return fullPath;
        }
      } catch {
        // ignore
      }
    }
  }

  return null;
}
