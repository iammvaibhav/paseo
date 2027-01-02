import { WebSocket } from "ws";
import { scrubSecrets } from "./gemini-protocol.js";
import { type VoiceCloseInfo, VoiceProviderRefusedError } from "./voice-model.js";

export const SETUP_TIMEOUT_MS = 15_000;
const SOCKET_OPEN = 1;
const REFUSED_RE = /Unexpected server response: (401|403)\b/;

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

export type LiveSocketFactory = (url: string, headers: Record<string, string>) => LiveSocket;

export const defaultLiveSocketFactory: LiveSocketFactory = (url, headers) =>
  new WebSocket(url, { headers });

function frameText(data: unknown): string {
  if (typeof data === "string") return data;
  if (Buffer.isBuffer(data)) return data.toString("utf8");
  if (Array.isArray(data)) return Buffer.concat(data as Buffer[]).toString("utf8");
  if (data instanceof ArrayBuffer) return Buffer.from(data).toString("utf8");
  return "";
}

export interface OpenVoiceSocketOptions {
  /** How errors name the provider. */
  label: string;
  factory: LiveSocketFactory;
  url: string;
  headers: Record<string, string>;
  /** Kept out of every error and close reason. */
  secret: string;
  setupMessage: Record<string, unknown>;
  timeoutMs?: number;
  /** Reads a frame during setup: true once the model is ready, or what went wrong. */
  onSetupMessage: (text: string) => boolean | Error;
  onMessage: (text: string) => void;
  /** The socket closed on its own, after setup. A close this side asked for is not reported. */
  onClose: (info: VoiceCloseInfo) => void;
}

/** One websocket to a voice model, from open through its setup until it closes. */
export class VoiceSocket {
  private closedByUs = false;
  private closed = false;

  private constructor(private readonly socket: LiveSocket) {}

  static open(options: OpenVoiceSocketOptions): Promise<VoiceSocket> {
    const { label } = options;
    const { promise, resolve, reject } = Promise.withResolvers<VoiceSocket>();
    const socket = options.factory(options.url, options.headers);
    const connection = new VoiceSocket(socket);
    let setupDone = false;
    const scrub = (text: string) => scrubSecrets(text, options.secret);

    const failSetup = (error: Error) => {
      if (setupDone) return;
      setupDone = true;
      clearTimeout(timer);
      connection.close();
      reject(error);
    };
    const timer = setTimeout(
      () => failSetup(new Error(`${label} did not answer the session setup in time`)),
      options.timeoutMs ?? SETUP_TIMEOUT_MS,
    );

    socket.on("open", () => {
      try {
        socket.send(JSON.stringify(options.setupMessage));
      } catch (error) {
        failSetup(new Error(scrub(`Could not start ${label}: ${(error as Error).message}`)));
      }
    });
    socket.on("message", (data) => {
      const text = frameText(data);
      if (setupDone) {
        if (!connection.closed && !connection.closedByUs) options.onMessage(text);
        return;
      }
      const ready = options.onSetupMessage(text);
      if (ready instanceof Error) failSetup(new Error(scrub(ready.message)));
      if (ready !== true) return;
      setupDone = true;
      clearTimeout(timer);
      resolve(connection);
    });
    socket.on("error", (error) => {
      const refused = REFUSED_RE.exec(error.message)?.[1];
      failSetup(
        refused
          ? new VoiceProviderRefusedError(
              `${label} refused the login (${refused})`,
              Number(refused),
            )
          : new Error(scrub(`Could not reach ${label}: ${error.message}`)),
      );
    });
    socket.on("close", (code, reason) => {
      connection.closed = true;
      const detail = scrub((typeof reason === "string" ? reason : frameText(reason)).trim());
      if (!setupDone) {
        failSetup(
          new Error(`${label} closed during setup (code ${code}${detail ? `: ${detail}` : ""})`),
        );
        return;
      }
      if (!connection.closedByUs) options.onClose({ code, reason: detail });
    });
    return promise;
  }

  send(message: Record<string, unknown>): boolean {
    if (this.closed || this.socket.readyState !== SOCKET_OPEN) return false;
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
