import { describe, expect, it } from "vitest";
import type { MessageInputKeyboardActionKind } from "@/keyboard/actions";
import { dispatchComposerKeyboardAction } from "./keyboard-dispatch";

function pressSpace(runKeyboardAction: (action: MessageInputKeyboardActionKind) => boolean) {
  return dispatchComposerKeyboardAction({
    action: { id: "message-input.voice-mute-toggle", scope: "message-input" },
    isPaneFocused: true,
    messageInputRef: { current: { runKeyboardAction } },
    isAgentRunning: false,
    isCancellingAgent: false,
    isConnected: true,
    handleCancelAgent: () => undefined,
    focusMessageInputForKeyboardAction: () => undefined,
  });
}

describe("composer keyboard dispatch", () => {
  it("leaves Space to the browser when the message input declines it, so it types", () => {
    expect(pressSpace(() => false)).toBe(false);
  });

  it("keeps Space when voice mode takes it", () => {
    expect(pressSpace(() => true)).toBe(true);
  });
});
