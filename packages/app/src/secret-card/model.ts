import {
  SECRET_CARD_TOOL_NAME,
  SecretCardRowSchema,
  type SecretCardRow,
  type SecretCardState,
} from "@getpaseo/protocol/secret-card/rpc-schemas";
import type { ToolCallDetail } from "@getpaseo/protocol/agent-types";
import type { ToolCallItem } from "@/types/stream";

/** The row the daemon adds for a secret card. The agent's own show_secret call stays a tool step. */
export function isSecretCardToolCall(item: ToolCallItem): boolean {
  return item.payload.source === "agent" && item.payload.data.name === SECRET_CARD_TOOL_NAME;
}

export function readSecretCardRow(detail: ToolCallDetail): SecretCardRow | null {
  if (detail.type !== "unknown") return null;
  const parsed = SecretCardRowSchema.safeParse(detail.input);
  return parsed.success ? parsed.data : null;
}

/** "checking": the host has not answered yet. "offline": it cannot be asked. */
export type SecretCardView = SecretCardState | "checking" | "offline";

export function resolveSecretCardView(input: {
  remainingMs: number;
  connected: boolean;
  /** The host runs a version with secret cards. */
  supported: boolean;
  state: SecretCardState | null;
}): SecretCardView {
  if (input.state !== null && input.state !== "live") return input.state;
  if (input.remainingMs <= 0) return "expired";
  if (!input.connected) return "offline";
  // The card was made here, so a host that no longer knows cards has restarted since.
  if (!input.supported) return "gone";
  return input.state ?? "checking";
}

/** "9:41", or "1:05:00" from an hour up. */
export function formatRemaining(remainingMs: number): string {
  const seconds = Math.max(0, Math.ceil(remainingMs / 1000));
  const pad = (value: number) => String(value).padStart(2, "0");
  const hours = Math.floor(seconds / 3600);
  const minutes = Math.floor((seconds % 3600) / 60);
  const rest = pad(seconds % 60);
  return hours > 0 ? `${hours}:${pad(minutes)}:${rest}` : `${minutes}:${rest}`;
}
