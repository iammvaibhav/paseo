import { createHash, randomBytes } from "node:crypto";

/** One JSON-RPC message of the site's `/mcp` (stateless, one JSON answer per POST). */
export interface RpcMessage {
  jsonrpc: "2.0";
  id?: string | number | null;
  method?: string;
  params?: Record<string, unknown>;
  result?: Record<string, unknown>;
  error?: { code: number; message: string };
}

export interface TokenStore {
  get(key: string): string | null;
  set(key: string, value: string): void;
}

interface Grant {
  clientId: string;
  accessToken: string;
  refreshToken: string;
  expiresAt: number;
}

export interface SiteOptions {
  /** Where the site listens, e.g. http://site:4900. */
  url: string;
  /** The address people open; the site answers to no other host name. */
  origin: string;
  signInHeaders: Record<string, string>;
  tokens: TokenStore;
}

export interface SiteArtifact {
  id: string;
  title: string;
  type: string;
  typeTitle: string;
  pinned: boolean;
  createdAt: string;
  updatedAt: string;
}

const REDIRECT_URI = "http://127.0.0.1/open-artifacts-bridge";
const SCOPE = "artifacts.read artifacts.write comments share.read";
const GRANT_KEY = "site-grant";

/**
 * The open-artifacts site as its owner. The bridge runs beside the site and holds the secret
 * headers that sign the owner in, so it uses the same two doors a person's browser and an MCP
 * client use: the app API with those headers, and `/mcp` with a token from the site's OAuth.
 */
export class Site {
  readonly tokens: TokenStore;
  private readonly options: SiteOptions;
  private grant: Grant | null;
  private refreshing: Promise<Grant> | null = null;

  constructor(options: SiteOptions) {
    this.options = options;
    this.tokens = options.tokens;
    const saved = options.tokens.get(GRANT_KEY);
    this.grant = saved ? (JSON.parse(saved) as Grant) : null;
  }

  /** A call to the app API, signed in as the owner. */
  async api<T>(path: string, body?: unknown): Promise<T> {
    const response = await this.requestAsOwner(`/api/open-artifacts.${path}`, {
      method: body === undefined ? "GET" : "POST",
      headers: { "content-type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const json = (await response.json()) as T & { message?: string };
    if (!response.ok) throw new Error(json.message ?? `The site answered ${response.status}.`);
    return json;
  }

  async listArtifacts(): Promise<SiteArtifact[]> {
    return (await this.api<{ artifacts: SiteArtifact[] }>("artifacts")).artifacts;
  }

  /** The site's event stream for its owner: who changed what, for live lists. */
  async events(signal: AbortSignal): Promise<Response> {
    return this.requestAsOwner("/api/open-artifacts.events", {
      headers: { accept: "text/event-stream" },
      signal,
    });
  }

  /** Relays one MCP request (or batch) and returns the site's answer. */
  async mcp(message: RpcMessage | RpcMessage[], protocolVersion?: string): Promise<unknown> {
    const send = async (grant: Grant) =>
      this.request("/mcp", {
        method: "POST",
        headers: {
          authorization: `Bearer ${grant.accessToken}`,
          "content-type": "application/json",
          accept: "application/json",
          ...(protocolVersion ? { "mcp-protocol-version": protocolVersion } : {}),
        },
        body: JSON.stringify(message),
      });
    let response = await send(await this.validGrant());
    if (response.status === 401) {
      this.grant = null;
      response = await send(await this.validGrant());
    }
    if (response.status === 202) return null;
    return response.json();
  }

  /** Runs one agent tool and returns its result object. */
  async callTool(
    name: string,
    args: Record<string, unknown>,
  ): Promise<Record<string, unknown> & { messages?: string[] }> {
    const reply = (await this.mcp({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name, arguments: args },
    })) as RpcMessage;
    if (reply.error) throw new Error(reply.error.message);
    return parseToolResult(reply.result);
  }

  /** A request signed in as the owner, as from a page of the site. */
  requestAsOwner(path: string, init: RequestInit): Promise<Response> {
    return this.request(path, {
      ...init,
      headers: {
        ...(init.headers as Record<string, string>),
        ...this.options.signInHeaders,
        origin: this.options.origin,
      },
    });
  }

  request(path: string, init: RequestInit): Promise<Response> {
    const { host, protocol } = new URL(this.options.origin);
    return fetch(`${this.options.url}${path}`, {
      redirect: "manual",
      ...init,
      headers: {
        ...(init.headers as Record<string, string>),
        // The site judges the name a request was sent to, and it is behind a proxy it trusts.
        "x-forwarded-host": host,
        "x-forwarded-proto": protocol.slice(0, -1),
      },
    });
  }

  private async validGrant(): Promise<Grant> {
    if (this.grant && this.grant.expiresAt - Date.now() > 60_000) return this.grant;
    this.refreshing ??= this.renew().finally(() => {
      this.refreshing = null;
    });
    return this.refreshing;
  }

  private async renew(): Promise<Grant> {
    const saved = this.grant;
    const refreshed = saved
      ? await this.token(saved.clientId, {
          grant_type: "refresh_token",
          refresh_token: saved.refreshToken,
        }).catch(() => null)
      : null;
    const grant = refreshed ?? (await this.authorize());
    this.grant = grant;
    this.tokens.set(GRANT_KEY, JSON.stringify(grant));
    return grant;
  }

  /** Registers the bridge as an MCP client and approves it, as the owner would in a browser. */
  private async authorize(): Promise<Grant> {
    const registered = await this.request("/oauth/register", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        client_name: "Paseo",
        redirect_uris: [REDIRECT_URI],
        grant_types: ["authorization_code", "refresh_token"],
        token_endpoint_auth_method: "none",
      }),
    });
    if (!registered.ok) throw new Error(`Registering with the site failed: ${registered.status}`);
    const { client_id: clientId } = (await registered.json()) as { client_id: string };
    const verifier = randomBytes(32).toString("base64url");
    const approved = await this.requestAsOwner("/oauth/authorize", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        response_type: "code",
        client_id: clientId,
        redirect_uri: REDIRECT_URI,
        code_challenge: createHash("sha256").update(verifier).digest("base64url"),
        code_challenge_method: "S256",
        scope: SCOPE,
        resource: `${this.options.origin}/mcp`,
        decision: "approve",
      }).toString(),
    });
    const location = approved.headers.get("location");
    const code = location ? new URL(location).searchParams.get("code") : null;
    if (!code) throw new Error(`The site did not approve the bridge: ${approved.status}`);
    return this.token(clientId, {
      grant_type: "authorization_code",
      code,
      redirect_uri: REDIRECT_URI,
      code_verifier: verifier,
    });
  }

  private async token(clientId: string, params: Record<string, string>): Promise<Grant> {
    const response = await this.request("/oauth/token", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        client_id: clientId,
        resource: `${this.options.origin}/mcp`,
        ...params,
      }).toString(),
    });
    if (!response.ok) throw new Error(`The site gave no token: ${response.status}`);
    const issued = (await response.json()) as {
      access_token: string;
      refresh_token: string;
      expires_in: number;
    };
    return {
      clientId,
      accessToken: issued.access_token,
      refreshToken: issued.refresh_token,
      expiresAt: Date.now() + issued.expires_in * 1000,
    };
  }
}

/** The object a tool answered with: structured content, or the JSON in its text. */
export function parseToolResult(result: unknown): Record<string, unknown> {
  const { structuredContent, content } = (result ?? {}) as {
    structuredContent?: Record<string, unknown>;
    content?: { type: string; text?: string }[];
  };
  if (structuredContent) return structuredContent;
  const text = content?.find((part) => part.type === "text")?.text;
  if (!text) return {};
  try {
    return JSON.parse(text) as Record<string, unknown>;
  } catch {
    return { text };
  }
}
