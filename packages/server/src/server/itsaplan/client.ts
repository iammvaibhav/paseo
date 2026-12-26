import { z } from "zod";

/**
 * Minimal REST client for a self-hosted itsaplan instance (ADR 0002). Covers
 * exactly the surface the bridge needs — ticket read/move, column discovery
 * and lazy creation, comments, project/webhook provisioning, links, and
 * assignee updates. Auth is `x-api-key` (itsaplan's "AI agent"/personal API
 * key header, see local://itsaplan-core.md §2 "Auth mechanism").
 */

export interface ItsaplanClientConfig {
  baseUrl: string;
  apiKey: string;
  /** Per-request timeout; default 15s. */
  requestTimeoutMs?: number;
}

export type ItsaplanColumnStateType =
  | "backlog"
  | "unstarted"
  | "started"
  | "completed"
  | "canceled";

export type ItsaplanLinkKind = "blocks" | "relates" | "duplicates";

const ItsaplanColumnSchema = z.object({
  id: z.number(),
  projectId: z.number(),
  name: z.string(),
  stateType: z.enum(["backlog", "unstarted", "started", "completed", "canceled"]),
  color: z.string().optional(),
  position: z.number().optional(),
  autoAssignUserId: z.string().nullable().optional(),
});
export type ItsaplanColumn = z.infer<typeof ItsaplanColumnSchema>;

// One relation as GET /issues/:id carries it: the relation reads from the
// queried issue, `direction` says which side of it the issue sits on, and
// `issue` names the other end.
const ItsaplanIssueLinkWireSchema = z.object({
  id: z.number(),
  kind: z.enum(["blocks", "relates", "duplicates"]),
  direction: z.enum(["outward", "inward"]),
  issue: z.object({ id: z.number() }),
});
type ItsaplanIssueLinkWire = z.infer<typeof ItsaplanIssueLinkWireSchema>;

// The relation normalized to its stored row shape: the source of a "blocks"
// row blocks, its target is blocked by. Resolved against the queried issue id,
// because the wire payload only names the other end.
export interface ItsaplanIssueLink {
  id: number;
  kind: "blocks" | "relates" | "duplicates";
  sourceIssueId: number;
  targetIssueId: number;
}

function normalizeIssueLink(issueId: number, wire: ItsaplanIssueLinkWire): ItsaplanIssueLink {
  const otherIssueId = wire.issue.id;
  return wire.direction === "outward"
    ? { id: wire.id, kind: wire.kind, sourceIssueId: issueId, targetIssueId: otherIssueId }
    : { id: wire.id, kind: wire.kind, sourceIssueId: otherIssueId, targetIssueId: issueId };
}

const ItsaplanLabelSchema = z.object({
  id: z.number(),
  projectId: z.number(),
  name: z.string(),
  color: z.string().optional(),
});
export type ItsaplanLabel = z.infer<typeof ItsaplanLabelSchema>;

const ItsaplanAttachmentSchema = z.object({
  id: z.string(),
  filename: z.string(),
  contentType: z.string().optional(),
  sizeBytes: z.number().optional(),
  createdAt: z.string().optional(),
  url: z.string(),
});
export type ItsaplanAttachment = z.infer<typeof ItsaplanAttachmentSchema>;

const ItsaplanInitiativeSchema = z.object({
  id: z.number(),
  projectId: z.number(),
  title: z.string(),
  description: z.string().nullable().optional(),
  status: z.string().optional(),
});
export type ItsaplanInitiative = z.infer<typeof ItsaplanInitiativeSchema>;

const ItsaplanIssueSchema = z.object({
  id: z.number(),
  projectId: z.number(),
  // "<PROJECT KEY>-<sequenceNumber>", e.g. AMBIENTAISTA-9. The only response
  // field carrying the project's KEY rather than its numeric id, which is what
  // lets a host with no local project mapping still resolve the board.
  identifier: z.string().optional(),
  sequenceNumber: z.number(),
  columnId: z.number(),
  title: z.string(),
  description: z.string().nullable().optional(),
  assigneeUserId: z.string().nullable().optional(),
  delegateUserId: z.string().nullable().optional(),
  initiativeId: z.number().nullable().optional(),
  initiative: z
    .object({
      id: z.number(),
      title: z.string(),
      description: z.string().nullable().optional(),
      status: z.string().optional(),
    })
    .nullable()
    .optional(),
  labelIds: z.array(z.number()).optional(),
  links: z.array(ItsaplanIssueLinkWireSchema).optional(),
});
export type ItsaplanIssue = z.infer<typeof ItsaplanIssueSchema>;

const ItsaplanProjectSchema = z.object({
  id: z.number(),
  teamId: z.number().optional(),
  key: z.string(),
  name: z.string(),
  // The Paseo sync stamps the full cross-host paseoProjectKey here so a
  // create-key 409 can tell its own earlier crashed attempt (adopt) from
  // another paseo project whose derived name collides (suffix around it).
  description: z.string().nullable().optional(),
  archivedAt: z.string().nullable().optional(),
  columns: z.array(ItsaplanColumnSchema).optional(),
  labels: z.array(ItsaplanLabelSchema).optional(),
});
export type ItsaplanProject = z.infer<typeof ItsaplanProjectSchema>;

// --- Read-only import surface (tickets/import-itsaplan.ts) ---

// One row of GET /projects: the projects the API key's user is a member of.
const ItsaplanProjectListItemSchema = z.object({
  id: z.number(),
  key: z.string(),
  name: z.string(),
  description: z.string().nullable().optional(),
  createdAt: z.string().optional(),
  archivedAt: z.string().nullable().optional(),
});
export type ItsaplanProjectListItem = z.infer<typeof ItsaplanProjectListItemSchema>;

const ItsaplanIssueTypeSchema = z.object({ id: z.number(), name: z.string() });
export type ItsaplanIssueType = z.infer<typeof ItsaplanIssueTypeSchema>;

// A project member or an AI agent's bot user (`kind: "agent"`).
const ItsaplanAssigneeCandidateSchema = z.object({
  userId: z.string(),
  name: z.string().optional(),
  username: z.string().nullable().optional(),
  kind: z.string().optional(),
});
export type ItsaplanAssigneeCandidate = z.infer<typeof ItsaplanAssigneeCandidateSchema>;

// The parts of the GET /projects/:key scaffold the import reads.
const ItsaplanProjectSetupSchema = z.object({
  columns: z.array(ItsaplanColumnSchema).default([]),
  issueTypes: z.array(ItsaplanIssueTypeSchema).default([]),
  assignees: z.array(ItsaplanAssigneeCandidateSchema).default([]),
});
export type ItsaplanProjectSetup = z.infer<typeof ItsaplanProjectSetupSchema>;

// The full issue row (IssueResponse). GET /issues/:id carries the same fields;
// ItsaplanIssueSchema above keeps only what the bridge reads.
const ItsaplanIssueRecordSchema = ItsaplanIssueSchema.omit({ links: true }).extend({
  parentId: z.number().nullable().optional(),
  typeId: z.number().nullable().optional(),
  priority: z.string().nullable().optional(),
  startDate: z.string().nullable().optional(),
  dueDate: z.string().nullable().optional(),
  position: z.number().optional(),
  createdAt: z.string(),
  updatedAt: z.string(),
  archivedAt: z.string().nullable().optional(),
});
export type ItsaplanIssueRecord = z.infer<typeof ItsaplanIssueRecordSchema>;

// A relation as a board issue carries it: how it reads from that issue
// (`blocked_by` = this issue is blocked by `issueId`) and the other end.
const ItsaplanBoardIssueLinkSchema = z.object({
  id: z.number(),
  relation: z.enum(["blocks", "blocked_by", "relates", "duplicates", "duplicated_by"]),
  issueId: z.number(),
});
type ItsaplanBoardIssueLink = z.infer<typeof ItsaplanBoardIssueLinkSchema>;

const ItsaplanBoardResponseSchema = z.object({
  issues: z.array(
    ItsaplanIssueRecordSchema.extend({ links: z.array(ItsaplanBoardIssueLinkSchema).default([]) }),
  ),
});

function normalizeBoardIssueLink(issueId: number, link: ItsaplanBoardIssueLink): ItsaplanIssueLink {
  switch (link.relation) {
    case "blocked_by":
      return { id: link.id, kind: "blocks", sourceIssueId: link.issueId, targetIssueId: issueId };
    case "duplicated_by":
      return {
        id: link.id,
        kind: "duplicates",
        sourceIssueId: link.issueId,
        targetIssueId: issueId,
      };
    default:
      return {
        id: link.id,
        kind: link.relation,
        sourceIssueId: issueId,
        targetIssueId: link.issueId,
      };
  }
}

// One entry of an issue feed: a comment or a change-log row (`kind`).
const ItsaplanFeedItemSchema = z.object({
  id: z.number(),
  kind: z.string(),
  replyToId: z.number().nullable().optional(),
  actorUserId: z.string().nullable().optional(),
  actorName: z.string().nullable().optional(),
  body: z.string().nullable().optional(),
  createdAt: z.string(),
});
export type ItsaplanFeedItem = z.infer<typeof ItsaplanFeedItemSchema>;

const ItsaplanFeedPageSchema = z.object({
  items: z.array(ItsaplanFeedItemSchema),
  nextCursor: z.object({ ts: z.string(), id: z.number() }).nullable(),
});

const ItsaplanInitiativeRecordSchema = ItsaplanInitiativeSchema.extend({
  status: z.string(),
  priority: z.string().nullable().optional(),
  startDate: z.string().nullable().optional(),
  targetDate: z.string().nullable().optional(),
  position: z.number().optional(),
  createdAt: z.string(),
  updatedAt: z.string(),
});
export type ItsaplanInitiativeRecord = z.infer<typeof ItsaplanInitiativeRecordSchema>;

const ItsaplanInitiativePageSchema = z.object({
  items: z.array(ItsaplanInitiativeRecordSchema),
  total: z.number(),
});

/**
 * Live GET /projects/:key returns a nested scaffold (`{ project, columns, labels }`),
 * not a flat project. POST /projects still returns the flat row. Both shapes
 * carry columns/labels at the top level of whichever object we parse here.
 */
const ItsaplanProjectScaffoldSchema = z
  .object({
    project: ItsaplanProjectSchema,
    columns: z.array(ItsaplanColumnSchema).optional(),
    labels: z.array(ItsaplanLabelSchema).optional(),
  })
  .transform((value) => ({
    id: value.project.id,
    teamId: value.project.teamId,
    key: value.project.key,
    name: value.project.name,
    description: value.project.description,
    archivedAt: value.project.archivedAt,
    columns: value.columns ?? value.project.columns ?? [],
    labels: value.labels ?? value.project.labels ?? [],
  }))
  .or(
    ItsaplanProjectSchema.transform((value) => ({
      id: value.id,
      teamId: value.teamId,
      key: value.key,
      name: value.name,
      description: value.description,
      archivedAt: value.archivedAt,
      columns: value.columns ?? [],
      labels: value.labels ?? [],
    })),
  );

const ItsaplanWebhookSchema = z.object({
  id: z.number(),
  projectId: z.number(),
  url: z.string(),
  events: z.array(z.string()),
  isActive: z.boolean().optional(),
  // itsaplan generates the secret server-side (whsec_<hex>) and returns it
  // here; the bridge stores it per project and verifies deliveries with it.
  secret: z.string().optional(),
});
export type ItsaplanWebhook = z.infer<typeof ItsaplanWebhookSchema>;

const ItsaplanAiAgentSchema = z.object({
  id: z.number(),
  teamId: z.number().optional(),
  userId: z.string(),
  username: z.string(),
  name: z.string().optional(),
  kind: z.enum(["external", "internal"]),
  triggerOnMention: z.boolean().optional(),
  projects: z
    .array(
      z.object({
        id: z.number(),
        key: z.string(),
        name: z.string().optional(),
      }),
    )
    .optional(),
});
export type ItsaplanAiAgent = z.infer<typeof ItsaplanAiAgentSchema>;

const ItsaplanCreateAiAgentResponseSchema = z.object({
  agent: ItsaplanAiAgentSchema,
  apiKey: z.string().nullable(),
});

const ItsaplanRegenerateKeyResponseSchema = z.object({ apiKey: z.string() });

const ItsaplanClaimedAgentRunSchema = z.object({
  id: z.number(),
  trigger: z.string(),
  prompt: z.string(),
  systemPrompt: z.string(),
  attempts: z.number(),
  issueId: z.number().nullable().optional(),
  issueIdentifier: z.string().nullable().optional(),
});
export type ItsaplanClaimedAgentRun = z.infer<typeof ItsaplanClaimedAgentRunSchema>;

const ItsaplanClaimAgentRunResponseSchema = z.object({
  run: ItsaplanClaimedAgentRunSchema.nullable(),
});

// --- Chat-runner wire shapes (local://itsaplan-features.md §1) ---

const ItsaplanClaimedChatMessageSchema = z.object({
  id: z.number(),
  threadId: z.string(),
  prompt: z.string(),
  systemPrompt: z.string(),
  attempts: z.number(),
  sessionId: z.string().nullable(),
});
export type ItsaplanClaimedChatMessage = z.infer<typeof ItsaplanClaimedChatMessageSchema>;

const ItsaplanClaimChatResponseSchema = z.object({
  message: ItsaplanClaimedChatMessageSchema.nullable(),
});

const ItsaplanChatAckSchema = z.object({ canceled: z.boolean() });
export type ItsaplanChatAck = z.infer<typeof ItsaplanChatAckSchema>;

/**
 * AG-UI event subset the chat-runner speaks (itsaplan's chat wire protocol —
 * apps/api/src/modules/agents/chat/model.ts `AgUiEvent`): only the run
 * lifecycle and plain-text shapes. Tool-call events exist in the same union
 * for a coding-CLI runner; the chat-runner delivers to the Commander's own
 * mailbox instead of running tools locally, so it never emits them.
 */
export type ItsaplanAgUiEvent =
  | { type: "RUN_STARTED" }
  | { type: "RUN_FINISHED" }
  | { type: "RUN_ERROR"; message: string }
  | { type: "TEXT_MESSAGE_START"; messageId: string; role: "assistant" }
  | { type: "TEXT_MESSAGE_CONTENT"; messageId: string; delta: string }
  | { type: "TEXT_MESSAGE_END"; messageId: string };

/**
 * itsaplan's own claim wait window defaults to 25s (`AGENT_CHAT_CLAIM_WAIT_MS`,
 * apps/api/src/modules/agents/chat/service.ts `agentChatConfig`) — the request
 * timeout for a claim call must outlast it with margin, well past the
 * ItsaplanClient default (15s) used for every other call.
 */
export const ITSAPLAN_CHAT_CLAIM_TIMEOUT_MS = 60_000;

export class ItsaplanApiError extends Error {
  constructor(
    readonly status: number,
    readonly method: string,
    readonly path: string,
    message: string,
  ) {
    super(message);
    this.name = "ItsaplanApiError";
  }
}

/** itsaplan did not answer: the request timed out or never connected (offline, asleep, down). */
export class ItsaplanUnreachableError extends Error {
  constructor(message: string, options: { cause: unknown }) {
    super(message, options);
    this.name = "ItsaplanUnreachableError";
  }
}

function toUnreachableError(
  error: unknown,
  aborted: boolean,
  request: string,
): ItsaplanUnreachableError | null {
  if (aborted) {
    return new ItsaplanUnreachableError(`${request} timed out`, { cause: error });
  }
  // undici reports DNS, connect and TLS failures as `TypeError: fetch failed`.
  if (error instanceof TypeError && error.message === "fetch failed") {
    return new ItsaplanUnreachableError(`${request} failed: fetch failed`, { cause: error });
  }
  return null;
}

/** The default In Progress-equivalent target: the first `started` column that
 * isn't the bridge's own lazily-created Ready-to-review column. Exported so
 * bridge.ts and reconcile.ts share one definition of "the review column
 * name" and one rule for finding its default sibling. */
export const ITSAPLAN_READY_FOR_REVIEW_COLUMN_NAME = "Ready to review";

export function findInProgressColumn(
  columns: readonly ItsaplanColumn[],
): ItsaplanColumn | undefined {
  return columns.find(
    (column) =>
      column.stateType === "started" && column.name !== ITSAPLAN_READY_FOR_REVIEW_COLUMN_NAME,
  );
}

/**
 * Human-facing URL of one issue in the itsaplan web app.
 *
 * Two traps this exists to close. The route is `/project/<KEY>/issue/<n>` —
 * singular `issue`, keyed by `sequenceNumber`, not the numeric issue id; and
 * `baseUrl` names the REST API, which in a split deployment is a different
 * origin from the web app, so `webBaseUrl` overrides it. Falling back to
 * `baseUrl` is right only where one origin serves both.
 */
export function buildItsaplanIssueUrl(
  config: { baseUrl: string; webBaseUrl?: string },
  projectKey: string,
  sequenceNumber: number | string,
): string {
  const origin = (config.webBaseUrl?.trim() || config.baseUrl).replace(/\/+$/, "");
  const sequence = encodeURIComponent(String(sequenceNumber));
  return `${origin}/project/${encodeURIComponent(projectKey)}/issue/${sequence}`;
}

export class ItsaplanClient {
  private readonly baseUrl: string;
  private readonly apiKey: string;
  private readonly requestTimeoutMs: number;

  constructor(config: ItsaplanClientConfig) {
    this.baseUrl = config.baseUrl.replace(/\/+$/, "");
    this.apiKey = config.apiKey;
    this.requestTimeoutMs = config.requestTimeoutMs ?? 15_000;
  }

  async getIssue(issueId: number): Promise<ItsaplanIssue> {
    return this.request("GET", `/issues/${issueId}`, undefined, ItsaplanIssueSchema);
  }

  /** An issue by its key, e.g. PASEO-71 (project key + per-project sequence number). */
  async getIssueByKey(projectKey: string, sequenceNumber: number): Promise<ItsaplanIssue> {
    return this.request(
      "GET",
      `/projects/${encodeURIComponent(projectKey)}/issues/${sequenceNumber}`,
      undefined,
      ItsaplanIssueSchema,
    );
  }

  /** Links are not a separate route in itsaplan — they ride `GET /issues/:id`.
   * The wire shape reads each relation from the queried issue (`direction` plus
   * the other end in `issue`); normalize it back to the stored row so callers
   * can reason about sources and targets. */
  async listIssueLinks(issueId: number): Promise<ItsaplanIssueLink[]> {
    const issue = await this.getIssue(issueId);
    return (issue.links ?? []).map((wire) => normalizeIssueLink(issueId, wire));
  }

  async moveIssueColumn(issueId: number, columnId: number): Promise<ItsaplanIssue> {
    return this.request("PATCH", `/issues/${issueId}`, { columnId }, ItsaplanIssueSchema);
  }

  async updateAssignee(issueId: number, assigneeUserId: string | null): Promise<ItsaplanIssue> {
    return this.request("PATCH", `/issues/${issueId}`, { assigneeUserId }, ItsaplanIssueSchema);
  }
  async updateColumn(
    projectKey: string,
    columnId: number,
    patch: {
      autoAssignUserId?: string | null;
      name?: string;
      wipMode?: string;
      wipLimit?: number | null;
    },
  ): Promise<ItsaplanColumn> {
    return this.request(
      "PATCH",
      `/projects/${encodeURIComponent(projectKey)}/columns/${columnId}`,
      patch,
      ItsaplanColumnSchema,
    );
  }

  async postComment(issueId: number, body: string): Promise<void> {
    await this.request("POST", `/issues/${issueId}/comments`, { body }, z.unknown());
  }

  async listIssueAttachments(issueId: number): Promise<ItsaplanAttachment[]> {
    return this.request(
      "GET",
      `/issues/${issueId}/attachments`,
      undefined,
      z.array(ItsaplanAttachmentSchema),
    );
  }

  async getInitiative(initiativeId: number): Promise<ItsaplanInitiative> {
    return this.request("GET", `/initiatives/${initiativeId}`, undefined, ItsaplanInitiativeSchema);
  }

  /**
   * Downloads attachment bytes. The public raw route is unauthenticated;
   * the API key is still sent so a future auth-gated route keeps working.
   * `url` may be absolute or a path on this client's baseUrl.
   */
  async downloadAttachment(url: string): Promise<{ bytes: Buffer; contentType?: string }> {
    const target =
      url.startsWith("http://") || url.startsWith("https://")
        ? url
        : `${this.baseUrl}${url.startsWith("/") ? "" : "/"}${url}`;
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), this.requestTimeoutMs);
    timeout.unref?.();
    try {
      const response = await fetch(target, {
        method: "GET",
        headers: { "x-api-key": this.apiKey },
        signal: controller.signal,
      });
      if (!response.ok) {
        const text = await response.text().catch(() => "");
        throw new ItsaplanApiError(
          response.status,
          "GET",
          target,
          `itsaplan GET ${target} failed: ${response.status} ${text}`.trim(),
        );
      }
      const bytes = Buffer.from(await response.arrayBuffer());
      const contentType = response.headers.get("content-type") ?? undefined;
      return contentType ? { bytes, contentType } : { bytes };
    } catch (error) {
      throw toUnreachableError(error, controller.signal.aborted, `itsaplan GET ${target}`) ?? error;
    } finally {
      clearTimeout(timeout);
    }
  }

  /** Columns ride GET /projects/:key (nested `{ project, columns }` or a flat project). */
  async listProjectColumns(projectKey: string): Promise<ItsaplanColumn[]> {
    const scaffold = await this.request(
      "GET",
      `/projects/${encodeURIComponent(projectKey)}`,
      undefined,
      ItsaplanProjectScaffoldSchema,
    );
    return scaffold.columns;
  }

  /** Labels ride the same GET /projects/:key scaffold as columns. */
  async listProjectLabels(projectKey: string): Promise<ItsaplanLabel[]> {
    const scaffold = await this.request(
      "GET",
      `/projects/${encodeURIComponent(projectKey)}`,
      undefined,
      ItsaplanProjectScaffoldSchema,
    );
    return scaffold.labels;
  }

  // --- Read-only import surface (tickets/import-itsaplan.ts) ---

  async listProjects(): Promise<ItsaplanProjectListItem[]> {
    return this.request("GET", "/projects", undefined, z.array(ItsaplanProjectListItemSchema));
  }

  /** Columns, issue types and assignable users of one project (GET /projects/:key). */
  async getProjectSetup(projectKey: string): Promise<ItsaplanProjectSetup> {
    return this.request(
      "GET",
      `/projects/${encodeURIComponent(projectKey)}`,
      undefined,
      ItsaplanProjectSetupSchema,
    );
  }

  /**
   * Every active issue of a project, with the relations between them in the
   * stored row shape. The board payload puts a relation on both of its
   * issues; it is returned once. Relations to archived issues are not in
   * this payload: read them with `listIssueLinks` on the archived issue.
   */
  async listBoardIssues(
    projectKey: string,
  ): Promise<{ issues: ItsaplanIssueRecord[]; links: ItsaplanIssueLink[] }> {
    const board = await this.request(
      "GET",
      `/projects/${encodeURIComponent(projectKey)}/issues/board`,
      undefined,
      ItsaplanBoardResponseSchema,
    );
    const links = new Map<number, ItsaplanIssueLink>();
    const issues = board.issues.map(({ links: issueLinks, ...issue }) => {
      for (const link of issueLinks) {
        if (!links.has(link.id)) {
          links.set(link.id, normalizeBoardIssueLink(issue.id, link));
        }
      }
      return issue;
    });
    return { issues, links: Array.from(links.values()) };
  }

  async listArchivedIssues(projectKey: string): Promise<ItsaplanIssueRecord[]> {
    return this.request(
      "GET",
      `/projects/${encodeURIComponent(projectKey)}/issues/archived`,
      undefined,
      z.array(ItsaplanIssueRecordSchema),
    );
  }

  /**
   * One page of an issue feed, newest first; the replies of a comment come on
   * the page of their thread. `cursor` is the `nextCursor` of the previous
   * page (opaque), null for the first page; `nextCursor` is null on the last.
   */
  async listIssueFeedPage(
    issueId: number,
    cursor: string | null,
  ): Promise<{ items: ItsaplanFeedItem[]; nextCursor: string | null }> {
    const query = new URLSearchParams({ limit: "100" });
    if (cursor) {
      query.set("cursor", cursor);
    }
    const page = await this.request(
      "GET",
      `/issues/${issueId}/feed?${query.toString()}`,
      undefined,
      ItsaplanFeedPageSchema,
    );
    return {
      items: page.items,
      nextCursor: page.nextCursor ? JSON.stringify(page.nextCursor) : null,
    };
  }

  /** One 1-based page of at most 100 initiatives, in manual position order. */
  async listInitiativesPage(
    projectKey: string,
    page: number,
  ): Promise<{ items: ItsaplanInitiativeRecord[]; total: number }> {
    return this.request(
      "GET",
      `/projects/${encodeURIComponent(projectKey)}/initiatives?page=${page}&pageSize=100`,
      undefined,
      ItsaplanInitiativePageSchema,
    );
  }

  async createLabel(
    projectKey: string,
    input: { name: string; color?: string },
  ): Promise<ItsaplanLabel> {
    return this.request(
      "POST",
      `/projects/${encodeURIComponent(projectKey)}/labels`,
      input,
      ItsaplanLabelSchema,
    );
  }

  async ensureLabel(projectKey: string, name: string): Promise<ItsaplanLabel> {
    const labels = await this.listProjectLabels(projectKey);
    const existing = labels.find((l) => l.name === name);
    if (existing) {
      return existing;
    }
    return this.createLabel(projectKey, { name });
  }

  async createIssue(
    projectKey: string,
    input: {
      columnId: number;
      title: string;
      description?: string;
      labelIds?: number[];
    },
  ): Promise<ItsaplanIssue> {
    return this.request(
      "POST",
      `/projects/${encodeURIComponent(projectKey)}/issues`,
      input,
      ItsaplanIssueSchema,
    );
  }

  /**
   * Finds an existing column by exact name (columns are per-project, free-
   * named — see local://itsaplan-core.md §1); creates one with the given
   * `stateType` when absent. Matching by name (not stateType alone) because
   * more than one column can legally share a `stateType` — e.g. the
   * bridge-owned "Ready to review" column also uses `started`, alongside the
   * default "In Progress" column.
   */
  async ensureColumn(
    projectKey: string,
    name: string,
    stateType: ItsaplanColumnStateType,
  ): Promise<ItsaplanColumn> {
    const columns = await this.listProjectColumns(projectKey);
    const existing = columns.find((column) => column.name === name);
    if (existing) {
      return existing;
    }
    return this.request(
      "POST",
      `/projects/${encodeURIComponent(projectKey)}/columns`,
      { name, stateType },
      ItsaplanColumnSchema,
    );
  }

  async createProject(input: {
    key: string;
    name: string;
    description?: string;
  }): Promise<ItsaplanProject> {
    const project = await this.request("POST", "/projects", input, ItsaplanProjectSchema);
    if (project.teamId !== undefined) {
      this.projectMetaCache.set(project.key, { projectId: project.id, teamId: project.teamId });
    }
    return project;
  }

  /**
   * Fetches a project by key (GET /projects/:key — nested scaffold on the
   * wire, flattened here). Null when itsaplan has no such project; used to
   * adopt a pre-existing project after a create-key 409 (created manually,
   * or by an interrupted earlier sync) instead of failing the mapping.
   */
  async getProject(
    projectKey: string,
  ): Promise<Pick<
    ItsaplanProject,
    "id" | "teamId" | "key" | "name" | "description" | "archivedAt"
  > | null> {
    try {
      const scaffold = await this.request(
        "GET",
        `/projects/${encodeURIComponent(projectKey)}`,
        undefined,
        ItsaplanProjectScaffoldSchema,
      );
      if (scaffold.id === undefined || scaffold.key === undefined) {
        return null;
      }
      if (scaffold.teamId !== undefined) {
        this.projectMetaCache.set(scaffold.key, {
          projectId: scaffold.id,
          teamId: scaffold.teamId,
        });
        this.projectMetaCache.set(projectKey, { projectId: scaffold.id, teamId: scaffold.teamId });
      }
      return {
        id: scaffold.id,
        teamId: scaffold.teamId,
        key: scaffold.key,
        name: scaffold.name ?? "",
        description: scaffold.description,
        archivedAt: scaffold.archivedAt,
      };
    } catch (error) {
      if (error instanceof ItsaplanApiError && error.status === 404) {
        return null;
      }
      throw error;
    }
  }

  private readonly projectMetaCache = new Map<string, { projectId: number; teamId: number }>();

  async resolveProjectMeta(projectKey: string): Promise<{ projectId: number; teamId: number }> {
    const cached = this.projectMetaCache.get(projectKey);
    if (cached) {
      return cached;
    }
    const scaffold = await this.request(
      "GET",
      `/projects/${encodeURIComponent(projectKey)}`,
      undefined,
      ItsaplanProjectScaffoldSchema,
    );
    if (scaffold.id === undefined) {
      throw new ItsaplanApiError(
        404,
        "GET",
        `/projects/${encodeURIComponent(projectKey)}`,
        `Project not found: ${projectKey}`,
      );
    }
    if (scaffold.teamId === undefined) {
      throw new Error(`Project ${projectKey} does not have a teamId`);
    }
    const meta = { projectId: scaffold.id, teamId: scaffold.teamId };
    this.projectMetaCache.set(projectKey, meta);
    return meta;
  }

  /**
   * Registers a project-scoped outgoing webhook. itsaplan IGNORES any
   * client-supplied secret and always generates its own (`whsec_<hex>`,
   * apps/api/src/modules/webhooks/service.ts generateSecret) — the caller
   * MUST persist the returned `secret` and verify deliveries against it.
   */
  async registerWebhook(
    projectKey: string,
    input: { url: string; events: string[] },
  ): Promise<ItsaplanWebhook> {
    return this.request(
      "POST",
      `/projects/${encodeURIComponent(projectKey)}/webhooks`,
      input,
      ItsaplanWebhookSchema,
    );
  }

  /** Lists a project's registered webhooks (used to repair event-set drift). */
  async listWebhooks(projectKey: string): Promise<ItsaplanWebhook[]> {
    return this.request(
      "GET",
      `/projects/${encodeURIComponent(projectKey)}/webhooks`,
      undefined,
      z.array(ItsaplanWebhookSchema),
    );
  }

  /**
   * Patches a webhook (itsaplan PATCH /webhooks/:id): the project sync brings
   * its event set up to date and re-points a webhook registered at an address
   * itsaplan cannot reach this daemon on. The generated secret survives.
   */
  async updateWebhook(
    webhookId: number,
    input: { events: string[]; url?: string; isActive?: boolean },
  ): Promise<ItsaplanWebhook> {
    return this.request("PATCH", `/webhooks/${webhookId}`, input, ItsaplanWebhookSchema);
  }

  async deleteWebhook(webhookId: number): Promise<void> {
    await this.request("DELETE", `/webhooks/${webhookId}`, undefined, z.unknown());
  }

  /** Archives or restores a board. Archived boards leave the project list and are read-only. */
  async setProjectArchived(projectKey: string, archived: boolean): Promise<void> {
    const { projectId, teamId } = await this.resolveProjectMeta(projectKey);
    await this.request(
      "POST",
      `/teams/${teamId}/projects/${projectId}/${archived ? "archive" : "restore"}`,
      undefined,
      z.unknown(),
    );
  }

  /**
   * Creates an `ai_agent` row of kind "external" under the project's team
   * (an itsaplan team-owner/manager call, authenticated with the project admin
   * key this ItsaplanClient was constructed with). itsaplan returns the
   * plaintext API key exactly once, here — never again, not even via GET —
   * so the caller MUST persist it immediately; `regenerateAiAgentApiKey` is the
   * only way back if it is lost. Throws `ItsaplanApiError` with status 409 when
   * the username is already taken in this team (itsaplan `assertUsernameFree`).
   */
  async createAiAgent(
    projectKey: string,
    input: { name: string; username: string; kind: "external"; triggerOnMention?: boolean },
  ): Promise<{ agent: ItsaplanAiAgent; apiKey: string | null }> {
    const { projectId, teamId } = await this.resolveProjectMeta(projectKey);
    return this.request(
      "POST",
      `/teams/${teamId}/ai-agents`,
      {
        ...input,
        projectIds: [projectId],
      },
      ItsaplanCreateAiAgentResponseSchema,
    );
  }

  async listAiAgents(projectKey: string): Promise<ItsaplanAiAgent[]> {
    const { projectId, teamId } = await this.resolveProjectMeta(projectKey);
    return this.request(
      "GET",
      `/teams/${teamId}/ai-agents?projectId=${encodeURIComponent(projectId)}`,
      undefined,
      z.array(ItsaplanAiAgentSchema),
    );
  }

  async updateAiAgent(
    projectKey: string,
    agentId: number,
    patch: { triggerOnMention?: boolean; name?: string; username?: string },
  ): Promise<ItsaplanAiAgent> {
    const { teamId } = await this.resolveProjectMeta(projectKey);
    return this.request(
      "PATCH",
      `/teams/${teamId}/ai-agents/${agentId}`,
      patch,
      ItsaplanAiAgentSchema,
    );
  }

  /**
   * Rotates an agent's key (itsaplan: delete + create, same identity) and
   * returns the new plaintext secret once. Used to recover a usable
   * credential when a Commander agent already exists on itsaplan but this
   * daemon's own mapping store lost the original one-time key.
   */
  async regenerateAiAgentApiKey(projectKey: string, agentId: number): Promise<string> {
    const { teamId } = await this.resolveProjectMeta(projectKey);
    const result = await this.request(
      "POST",
      `/teams/${teamId}/ai-agents/${agentId}/regenerate-key`,
      undefined,
      ItsaplanRegenerateKeyResponseSchema,
    );
    return result.apiKey;
  }

  /** Deletes an AI agent together with its bot user. */
  async deleteAiAgent(projectKey: string, agentId: number): Promise<void> {
    const { teamId } = await this.resolveProjectMeta(projectKey);
    await this.request("DELETE", `/teams/${teamId}/ai-agents/${agentId}`, undefined, z.unknown());
  }

  // --- Chat-runner surface: call these on a client constructed with the
  // AGENT's own api key (see chat-runner.ts), never the project admin key
  // used above. ---

  /**
   * Long-polls itsaplan's chat queue for this agent's next message to answer
   * (`POST /agent-chats/claim`) and returns null when none arrived within
   * itsaplan's own wait window (`AGENT_CHAT_CLAIM_WAIT_MS`, default 25s —
   * apps/api/src/modules/agents/chat/service.ts `agentChatConfig`). The
   * request timeout must outlast that server-side wait: chat-runner.ts
   * constructs the claim client with `ITSAPLAN_CHAT_CLAIM_TIMEOUT_MS`.
   */
  async claimChatMessage(): Promise<ItsaplanClaimedChatMessage | null> {
    const result = await this.request(
      "POST",
      "/agent-chats/claim",
      undefined,
      ItsaplanClaimChatResponseSchema,
      ITSAPLAN_CHAT_CLAIM_TIMEOUT_MS,
    );
    return result.message;
  }

  /**
   * Reports AG-UI events for a claimed answer; also extends its lease. The
   * response's `canceled` is how a chat-side stop reaches the runner —
   * itsaplan keeps no connection to the operator's machine otherwise.
   */
  async postChatEvents(messageId: number, events: ItsaplanAgUiEvent[]): Promise<ItsaplanChatAck> {
    return this.request(
      "POST",
      `/agent-chats/${messageId}/events`,
      { events },
      ItsaplanChatAckSchema,
    );
  }

  /** Keeps a claimed answer's lease alive without reporting new content. */
  async heartbeatChatMessage(messageId: number): Promise<ItsaplanChatAck> {
    return this.request(
      "POST",
      `/agent-chats/${messageId}/heartbeat`,
      undefined,
      ItsaplanChatAckSchema,
    );
  }

  /**
   * Closes a claimed answer. A "failed" result is terminal — itsaplan never
   * retries a chat answer — so this is also how chat-runner reports an
   * unreachable Commander without leaving the claim hanging past its lease.
   */
  async postChatResult(
    messageId: number,
    result: { status: "success" | "failed"; error?: string | null },
  ): Promise<void> {
    await this.request("POST", `/agent-chats/${messageId}/result`, result, z.unknown());
  }

  // --- Agent-run runner surface (mention drains) ---

  async claimAgentRun(): Promise<ItsaplanClaimedAgentRun | null> {
    const result = await this.request(
      "POST",
      "/agent-runs/claim",
      undefined,
      ItsaplanClaimAgentRunResponseSchema,
      ITSAPLAN_CHAT_CLAIM_TIMEOUT_MS,
    );
    return result.run;
  }

  async heartbeatAgentRun(runId: number): Promise<void> {
    await this.request("POST", `/agent-runs/${runId}/heartbeat`, undefined, z.unknown());
  }

  async postAgentRunResult(
    runId: number,
    result: { status: "success" | "failed"; output?: string | null; error?: string | null },
  ): Promise<void> {
    await this.request("POST", `/agent-runs/${runId}/result`, result, z.unknown());
  }

  private async request<T>(
    method: string,
    path: string,
    body: unknown,
    schema: z.ZodType<T>,
    timeoutMs?: number,
  ): Promise<T> {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), timeoutMs ?? this.requestTimeoutMs);
    timeout.unref?.();
    try {
      const response = await fetch(`${this.baseUrl}${path}`, {
        method,
        headers: {
          "content-type": "application/json",
          "x-api-key": this.apiKey,
        },
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: controller.signal,
      });
      if (!response.ok) {
        const text = await response.text().catch(() => "");
        throw new ItsaplanApiError(
          response.status,
          method,
          path,
          `itsaplan ${method} ${path} failed: ${response.status} ${text}`.trim(),
        );
      }
      if (response.status === 204) {
        return schema.parse(undefined);
      }
      const json: unknown = await response.json();
      return schema.parse(json);
    } catch (error) {
      throw (
        toUnreachableError(error, controller.signal.aborted, `itsaplan ${method} ${path}`) ?? error
      );
    } finally {
      clearTimeout(timeout);
    }
  }
}
