import { WebSocket } from "ws";
import {
  GEMINI_LIVE_URL,
  parseServerMessage,
  scrubSecrets,
  type GeminiServerEvent,
} from "./gemini-protocol.js";

export const SETUP_TIMEOUT_MS = 15_000;
const SOCKET_OPEN = 1;

/** The slice of a `ws` WebSocket the engine uses; tests substitute an EventEmitter. */
export interface LiveSocket {
  readyState: number;
  send(data: string): void;
  close(code?: number, reason?: string): void;
  on(event: "open", listener: () => void): unknown;
  on(event: "message", listener: (data: unknown) => void): unknown;
  on(event: "close", listener: (code: number, reason: unknown) => void): unknown;
  on(event: "error", listener: (error: Error) => void): unknown;
}

export type LiveSocketFactory = (url: string, apiKey: string) => LiveSocket;

export const defaultLiveSocketFactory: LiveSocketFactory = (url, apiKey) =>
  new WebSocket(url, { headers: { "x-goog-api-key": apiKey } });

export interface LiveCloseInfo {
  code: number;
  reason: string;
}

function frameText(data: unknown): string {
  if (typeof data === "string") return data;
  if (Buffer.isBuffer(data)) return data.toString("utf8");
  if (Array.isArray(data)) return Buffer.concat(data as Buffer[]).toString("utf8");
  if (data instanceof ArrayBuffer) return Buffer.from(data).toString("utf8");
  return "";
}

function closeReasonText(reason: unknown): string {
  return typeof reason === "string" ? reason : frameText(reason);
}

export interface OpenLiveConnectionOptions {
  factory: LiveSocketFactory;
  apiKey: string;
  setupMessage: Record<string, unknown>;
  timeoutMs?: number;
  url?: string;
  onEvent: (event: GeminiServerEvent) => void;
  /** The socket closed on its own, after setup. A close this side asked for is not reported. */
  onClose: (info: LiveCloseInfo) => void;
}

/** One Gemini Live websocket, from open through `setupComplete` until it closes. */
export class GeminiLiveConnection {
  private closedByUs = false;
  private closed = false;

  private constructor(private readonly socket: LiveSocket) {}

  static open(options: OpenLiveConnectionOptions): Promise<GeminiLiveConnection> {
    const { promise, resolve, reject } = Promise.withResolvers<GeminiLiveConnection>();
    const socket = options.factory(options.url ?? GEMINI_LIVE_URL, options.apiKey);
    const connection = new GeminiLiveConnection(socket);
    let setupDone = false;
    const scrub = (text: string) => scrubSecrets(text, options.apiKey);

    const failSetup = (message: string) => {
      if (setupDone) return;
      setupDone = true;
      clearTimeout(timer);
      connection.close();
      reject(new Error(message));
    };
    const timer = setTimeout(
      () => failSetup("Gemini Live did not answer the session setup in time"),
      options.timeoutMs ?? SETUP_TIMEOUT_MS,
    );

    socket.on("open", () => {
      try {
        socket.send(JSON.stringify(options.setupMessage));
      } catch (error) {
        failSetup(scrub(`Could not start Gemini Live: ${(error as Error).message}`));
      }
    });
    socket.on("message", (data) => {
      const event = parseServerMessage(frameText(data));
      if (!event) return;
      if (!setupDone) {
        if (!event.setupComplete) return;
        setupDone = true;
        clearTimeout(timer);
        resolve(connection);
        return;
      }
      if (!connection.closed && !connection.closedByUs) options.onEvent(event);
    });
    socket.on("error", (error) => {
      failSetup(scrub(`Could not reach Gemini Live: ${error.message}`));
    });
    socket.on("close", (code, reason) => {
      connection.closed = true;
      const detail = scrub(closeReasonText(reason).trim());
      if (!setupDone) {
        failSetup(`Gemini Live closed during setup (code ${code}${detail ? `: ${detail}` : ""})`);
        return;
      }
      if (!connection.closedByUs) options.onClose({ code, reason: detail });
    });
    return promise;
  }

  get isOpen(): boolean {
    return !this.closed && this.socket.readyState === SOCKET_OPEN;
  }

  send(message: Record<string, unknown>): boolean {
    if (!this.isOpen) return false;
    try {
      this.socket.send(JSON.stringify(message));
      return true;
    } catch {
      return false;
    }
  }

  close(): void {
    if (this.closed && this.closedByUs) return;
    this.closedByUs = true;
    try {
      this.socket.close(1000);
    } catch {
      // Already closing.
    }
  }
}
