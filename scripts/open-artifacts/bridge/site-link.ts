import type { Site } from "./site.ts";
import { sseData } from "./sse.ts";

// The site's Link API: what a computer with Open Artifacts uses to act as its owner's agent.
// It gives the bridge a durable queue of what the owner wrote, shows the agent as online, and
// shows on the page where each question stands.

export interface LinkMessage {
  from: "user" | "agent";
  text: string;
  at?: string;
}

/** Who sent something, as the site worked it out from the sign-in. Nobody can type a role. */
export interface LinkSender {
  name?: string;
  role?: string;
}

export interface LinkThread {
  id: string;
  where?: string;
  anchor?: string;
  messages?: LinkMessage[];
  /** Set when somebody other than the owner sent it. */
  from?: LinkSender;
}

export interface LinkRequest {
  id?: string;
  text: string;
  /** What the person typed, without what the page adds. */
  userText?: string;
  comment?: LinkThread;
  from?: LinkSender;
}

export type LinkEvent =
  | {
      id: string;
      type: "wake";
      artifact: string;
      threads?: LinkThread[];
      requests?: LinkRequest[];
      /** The Ask panel always sets it, for the owner too; a comment only for somebody else. */
      from?: LinkSender;
      /** Prepared for later: wakes nobody. */
      stage?: true;
    }
  | { id: string; type: "files"; artifact: string; author: string; paths: string[] }
  | { id: string; type: "artifact" | "data-refresh"; artifact: string };

export type QuestionState = "taken" | "done" | "stopped" | "failed";

interface LinkGrant {
  accessToken: string;
  refreshToken: string;
  expiresAt: number;
}

const GRANT_KEY = "link-grant";
const RECONNECT_MS = 3_000;

export class SiteLink {
  private readonly site: Site;
  private grant: LinkGrant | null;
  private renewing: Promise<LinkGrant> | null = null;

  constructor(site: Site) {
    this.site = site;
    const saved = site.tokens.get(GRANT_KEY);
    this.grant = saved ? (JSON.parse(saved) as LinkGrant) : null;
  }

  /** Follows the owner's queue until aborted; unacknowledged events come again on reconnect. */
  async follow(onEvent: (event: LinkEvent) => void, signal: AbortSignal): Promise<void> {
    while (!signal.aborted) {
      try {
        const response = await this.request("events", { signal });
        if (!response.ok || !response.body) throw new Error(`events answered ${response.status}`);
        for await (const data of sseData(response.body)) onEvent(JSON.parse(data) as LinkEvent);
      } catch (error) {
        if (signal.aborted) return;
        console.error(`site link: ${String(error)}`);
      }
      await new Promise((resolve) => setTimeout(resolve, RECONNECT_MS));
    }
  }

  async acknowledge(eventId: string): Promise<void> {
    await this.post("ack", { ids: [eventId] });
  }

  async report(
    question: { artifactId: string; kind: "thread" | "request"; id: string },
    state: QuestionState,
  ): Promise<void> {
    const { artifactId: artifact, kind, id } = question;
    await this.post("requests", { states: [{ artifact, kind, id, state }] });
  }

  /**
   * Puts an answer under a message from the Ask panel. The site's tools reply to comment threads
   * only; this takes `patches/3-answers-in-the-ask-panel`. False when it is no such message.
   */
  async answer(
    artifactId: string,
    requestId: string,
    reply: string,
    state: QuestionState,
  ): Promise<boolean> {
    const states = [{ artifact: artifactId, kind: "request", id: requestId, state, reply }];
    const response = await this.send("requests", { states });
    if (response.status === 404) return false;
    if (!response.ok) throw new Error(`link.requests answered ${response.status}`);
    return ((await response.json()) as { answered?: number }).answered === 1;
  }

  private send(route: string, body: unknown): Promise<Response> {
    return this.request(route, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });
  }

  private async post(route: string, body: unknown): Promise<void> {
    const response = await this.send(route, body);
    if (!response.ok) throw new Error(`link.${route} answered ${response.status}`);
  }

  private async request(route: string, init: RequestInit): Promise<Response> {
    const send = async (grant: LinkGrant) =>
      this.site.request(`/api/open-artifacts.link.${route}`, {
        ...init,
        headers: {
          ...(init.headers as Record<string, string>),
          authorization: `Bearer ${grant.accessToken}`,
        },
      });
    const response = await send(await this.validGrant());
    if (response.status !== 401) return response;
    this.grant = null;
    return send(await this.validGrant());
  }

  private async validGrant(): Promise<LinkGrant> {
    if (this.grant && this.grant.expiresAt - Date.now() > 60_000) return this.grant;
    this.renewing ??= this.renew().finally(() => {
      this.renewing = null;
    });
    return this.renewing;
  }

  private async renew(): Promise<LinkGrant> {
    const refreshToken = this.grant?.refreshToken;
    const refreshed = refreshToken
      ? await this.token({ grant_type: "refresh_token", refresh_token: refreshToken }).catch(
          () => null,
        )
      : null;
    this.grant = refreshed ?? (await this.connect());
    this.site.tokens.set(GRANT_KEY, JSON.stringify(this.grant));
    return this.grant;
  }

  /** The device sign-in, approved as the owner would on the site's page. */
  private async connect(): Promise<LinkGrant> {
    const started = await this.site.request("/api/open-artifacts.link.device", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ client: { name: "Paseo", harness: "paseo" } }),
    });
    if (!started.ok) throw new Error(`link.device answered ${started.status}`);
    const codes = (await started.json()) as { device_code: string; user_code: string };
    const approved = await this.site.requestAsOwner("/link/device", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ user_code: codes.user_code, decision: "approve" }).toString(),
    });
    if (!approved.ok) throw new Error(`The site did not approve the link: ${approved.status}`);
    return this.token({ grant_type: "device_code", device_code: codes.device_code });
  }

  private async token(body: Record<string, string>): Promise<LinkGrant> {
    const response = await this.site.request("/api/open-artifacts.link.token", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });
    if (!response.ok) throw new Error(`link.token answered ${response.status}`);
    const issued = (await response.json()) as {
      access_token: string;
      refresh_token: string;
      expires_in: number;
    };
    return {
      accessToken: issued.access_token,
      refreshToken: issued.refresh_token,
      expiresAt: Date.now() + issued.expires_in * 1000,
    };
  }
}
