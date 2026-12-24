import { timingSafeEqual } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { linkToAgent } from "./maker.ts";
import type { Pages, ShownPage } from "./pages.ts";
import type { Paseo } from "./paseo.ts";
import type { Relay } from "./relay.ts";
import type { RpcMessage, Site } from "./site.ts";
import type { BridgeStore } from "./store.ts";

/** An artifact as Paseo's app lists it. */
export interface PaseoArtifact {
  id: string;
  title: string;
  type: string;
  typeTitle: string;
  url: string;
  pinned: boolean;
  updatedAt: string;
  /** The agent that made it; null when no Paseo agent did. */
  maker: {
    agentId: string;
    name: string | null;
    serverId: string;
    workspaceId: string | null;
  } | null;
  /** The agent he picked to answer comments, when it is not the maker. */
  answererId: string | null;
}

export interface BridgeServerOptions {
  site: Site;
  paseo: Paseo;
  store: BridgeStore;
  relay: Relay;
  pages: Pages;
  origin: string;
  /** Agents send it as a Bearer token. */
  token: string;
  /** Origins Paseo's app runs on. */
  allowedOrigins: string[];
}

class HttpError extends Error {
  readonly status: number;

  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

const MAX_BODY_BYTES = 40_000_000;
const HEARTBEAT_MS = 25_000;

export interface BridgeServer {
  http: Server;
  /** Tells every open app that an artifact changed. */
  announce(): void;
}

export function createBridgeServer(options: BridgeServerOptions): BridgeServer {
  const { site, paseo, store, relay, pages } = options;
  const token = Buffer.from(options.token);
  const listeners = new Set<ServerResponse>();

  function announce(): void {
    for (const listener of listeners) listener.write("data: changed\n\n");
  }

  async function list(): Promise<{ artifacts: PaseoArtifact[] }> {
    const links = store.links();
    const artifacts = (await site.listArtifacts()).map((artifact): PaseoArtifact => {
      const link = links.get(artifact.id);
      return {
        id: artifact.id,
        title: artifact.title,
        type: artifact.type,
        typeTitle: artifact.typeTitle,
        url: `${options.origin}/a/${artifact.id}`,
        pinned: artifact.pinned,
        updatedAt: artifact.updatedAt,
        maker: link
          ? {
              agentId: link.agentId,
              name: link.agentName,
              serverId: link.serverId,
              workspaceId: link.workspaceId,
            }
          : null,
        answererId: link?.answererId ?? null,
      };
    });
    artifacts.sort(
      (a, b) => Number(b.pinned) - Number(a.pinned) || b.updatedAt.localeCompare(a.updatedAt),
    );
    return { artifacts };
  }

  async function update(id: string, body: unknown): Promise<{ ok: true }> {
    const { pinned, answererId } = body as { pinned?: unknown; answererId?: unknown };
    if (typeof pinned === "boolean") await site.api("artifacts.update", { id, pinned });
    if (answererId === null) store.setAnswerer(id, null);
    if (typeof answererId === "string") {
      const agent = await paseo.findAgent(answererId);
      if (!agent || agent.archivedAt) throw new HttpError(400, "That agent is archived or gone.");
      // An artifact no agent made belongs to the one he picks.
      if (store.link(id)) store.setAnswerer(id, agent.id);
      else await linkToAgent({ paseo, store }, id, agent.id);
    }
    announce();
    return { ok: true };
  }

  function stream(res: ServerResponse): void {
    res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-store" });
    res.write(": connected\n\n");
    listeners.add(res);
    const heartbeat = setInterval(() => res.write(": ping\n\n"), HEARTBEAT_MS);
    res.on("close", () => {
      clearInterval(heartbeat);
      listeners.delete(res);
    });
  }

  async function mcp(req: IncomingMessage, res: ServerResponse): Promise<void> {
    // Agents send no Origin; a web page always does, and has no business here.
    if (req.headers.origin !== undefined) throw new HttpError(403, "Not for web pages.");
    const given = Buffer.from(req.headers.authorization?.replace(/^Bearer /, "") ?? "");
    if (given.length !== token.length || !timingSafeEqual(given, token)) {
      throw new HttpError(401, "A Bearer token is needed.");
    }
    if (req.method !== "POST") throw new HttpError(405, "POST only.");
    const version = req.headers["mcp-protocol-version"];
    const reply = await relay.handle(
      (await readJson(req)) as RpcMessage,
      typeof version === "string" ? version : undefined,
    );
    if (reply === null) res.writeHead(202).end();
    else sendJson(res, 200, reply);
  }

  async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const url = new URL(req.url ?? "/", options.origin);
    if (url.pathname === "/paseo/health") {
      res.writeHead(200).end("ok");
      return;
    }
    if (url.pathname === "/paseo/mcp") return mcp(req, res);

    const { origin } = req.headers;
    if (origin !== undefined) {
      // Artifact pages run on other origins ("null" or the content domain) and stop here.
      if (!options.allowedOrigins.includes(origin)) throw new HttpError(403, "Not for this page.");
      res.setHeader("access-control-allow-origin", origin);
      res.setHeader("vary", "origin");
    }
    if (req.method === "OPTIONS") {
      res.setHeader("access-control-allow-methods", "GET, PATCH, POST");
      res.setHeader("access-control-allow-headers", "content-type");
      res.writeHead(204).end();
      return;
    }
    const id = /^\/paseo\/artifacts\/(art_[a-z0-9]+)$/.exec(url.pathname)?.[1];
    if (id && req.method === "PATCH") sendJson(res, 200, await update(id, await readJson(req)));
    else if (url.pathname === "/paseo/artifacts" && req.method === "GET") {
      sendJson(res, 200, await list());
    } else if (url.pathname === "/paseo/pages" && req.method === "GET") {
      const agentId = url.searchParams.get("agentId");
      if (!agentId) throw new HttpError(400, "agentId is missing.");
      sendJson(res, 200, { pages: await pages.saved(agentId) });
    } else if (url.pathname === "/paseo/pages" && req.method === "POST") {
      const saved = await pages.save(readShownPage(await readJson(req)));
      announce();
      sendJson(res, 200, saved);
    } else if (url.pathname === "/paseo/events" && req.method === "GET") stream(res);
    else throw new HttpError(404, "Not found.");
  }

  const http = createServer((req, res) => {
    handle(req, res).catch((error: unknown) => {
      const status = error instanceof HttpError ? error.status : 502;
      if (status === 502) console.error(`${req.method} ${req.url}: ${String(error)}`);
      if (res.headersSent) res.destroy();
      else sendJson(res, status, { error: error instanceof Error ? error.message : String(error) });
    });
  });
  return { http, announce };
}

function readShownPage(body: unknown): ShownPage {
  const { agentId, name, version, shownAt, title, html } = body as Record<string, unknown>;
  const page = { agentId, name, version, shownAt, title, html };
  for (const [field, value] of Object.entries(page)) {
    if (typeof value !== "string" || !value) throw new HttpError(400, `${field} is missing.`);
  }
  return page as ShownPage;
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { "content-type": "application/json", "cache-control": "no-store" });
  res.end(JSON.stringify(body));
}

async function readJson(req: IncomingMessage): Promise<unknown> {
  if (!req.headers["content-type"]?.startsWith("application/json")) {
    throw new HttpError(415, "Send JSON.");
  }
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req as AsyncIterable<Buffer>) {
    size += chunk.length;
    if (size > MAX_BODY_BYTES) throw new HttpError(413, "The request is too large.");
    chunks.push(chunk);
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    throw new HttpError(400, "The body is not valid JSON.");
  }
}
