import type { MessageInputKeyboardActionKind } from "@/keyboard/actions";
import type { KeyboardActionDefinition } from "@/keyboard/keyboard-action-dispatcher";
import type { MessageInputRef } from "./input/input";

export interface DispatchComposerKeyboardActionArgs {
  action: KeyboardActionDefinition;
  isPaneFocused: boolean;
  messageInputRef: { current: Pick<MessageInputRef, "runKeyboardAction"> | null };
  isAgentRunning: boolean;
  isCancellingAgent: boolean;
  isConnected: boolean;
  handleCancelAgent: () => void;
  focusMessageInputForKeyboardAction: () => void;
}

/**
 * Message input actions that may decline their key, which then does its usual job: Enter sends
 * as usual, Space types in the composer outside voice mode, and R and A type outside a live
 * voice session. Every other action keeps its key even when it does nothing.
 */
const DECLINABLE_ACTIONS: Partial<Record<MessageInputKeyboardActionKind, true>> = {
  send: true,
  "dictation-confirm": true,
  "voice-mute-toggle": true,
  "voice-relay-mode": true,
  "voice-assistant-mode": true,
};

/** Runs a keyboard action on the composer; false leaves the key to the browser. */
export function dispatchComposerKeyboardAction(args: DispatchComposerKeyboardActionArgs): boolean {
  const {
    action,
    isPaneFocused,
    messageInputRef,
    isAgentRunning,
    isCancellingAgent,
    isConnected,
    handleCancelAgent,
    focusMessageInputForKeyboardAction,
  } = args;
  if (!isPaneFocused) return false;

  if (action.id === "agent.interrupt") {
    if (messageInputRef.current?.runKeyboardAction("dictation-cancel")) return true;
    if (!isAgentRunning || isCancellingAgent || !isConnected) return false;
    handleCancelAgent();
    return true;
  }

  if (action.id === "message-input.focus") {
    focusMessageInputForKeyboardAction();
    return true;
  }

  const passthroughAction = resolveMessageInputPassthroughAction(action.id);
  if (!passthroughAction) return false;
  const result = messageInputRef.current?.runKeyboardAction(passthroughAction);
  if (DECLINABLE_ACTIONS[passthroughAction]) return result ?? false;
  return true;
}

function resolveMessageInputPassthroughAction(
  actionId: string,
): MessageInputKeyboardActionKind | null {
  switch (actionId) {
    case "message-input.send":
      return "send";
    case "message-input.dictation-confirm":
      return "dictation-confirm";
    case "message-input.dictation-toggle":
      return "dictation-toggle";
    case "message-input.dictation-cancel":
      return "dictation-cancel";
    case "message-input.voice-toggle":
      return "voice-toggle";
    case "message-input.voice-mute-toggle":
      return "voice-mute-toggle";
    case "message-input.voice-relay-mode":
      return "voice-relay-mode";
    case "message-input.voice-assistant-mode":
      return "voice-assistant-mode";
    default:
      return null;
  }
}
