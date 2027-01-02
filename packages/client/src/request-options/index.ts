import type { DaemonRequestOptions } from "../daemon-client.js";

/** Request controls for one call to the host. */
export interface PaseoRequestOptions {
  requestId?: string;
  /** How long to wait for the host to answer. */
  timeoutMs?: number;
}

export function toRequestOptions(options: PaseoRequestOptions | undefined): DaemonRequestOptions {
  return { requestId: options?.requestId, timeout: options?.timeoutMs };
}

/** React Native's AbortSignal has neither throwIfAborted nor, by default, reason. */
export function throwIfAborted(signal: AbortSignal | undefined): void {
  if (signal?.aborted) {
    throw signal.reason === undefined ? toRequestAbortError(signal) : signal.reason;
  }
}

export function toRequestAbortError(signal: AbortSignal): Error {
  if (signal.reason instanceof Error && signal.reason.name === "AbortError") {
    return signal.reason;
  }
  const message =
    typeof signal.reason === "string" && signal.reason.length > 0
      ? signal.reason
      : "The operation was aborted";
  return Object.assign(new Error(message), { name: "AbortError" });
}
