import { describe, expect, it, vi } from "vitest";
import {
  applyDictationTranscript,
  computeCanStartDictation,
  type MessageInputEnterContext,
  type MessageInputKeyboardActionKind,
  resolveActiveSendBehavior,
  resolveComposerSubmitBehavior,
  resolveComposerSurfacePresentation,
  resolveComposerSurfaceText,
  resolveGlyphRailOffset,
  resolvePromptResetKey,
  shouldResetPromptInput,
  resolveMessageInputEnterAction,
  resolveRetainedSelection,
  resolveShouldSubmitOnEnter,
  resolveAlternateSendAction,
  runAlternateSendAction,
  runDefaultSendAction,
  runMessageInputKeyboardAction,
  resolveMicPressAction,
  resolveVoiceButtonState,
  stopRealtimeVoice,
} from "./state";

const connected = { isConnected: true } as never;
const disconnected = { isConnected: false } as never;

function createDictationKeyboard({
  startsRecording,
  emptyResult = false,
}: {
  startsRecording: boolean;
  emptyResult?: boolean;
}) {
  let isRecording = false;
  const actions: string[] = [];

  return {
    actions,
    press: (action: MessageInputKeyboardActionKind) =>
      runMessageInputKeyboardAction(action, {
        discardEmptyResult: emptyResult
          ? () => {
              actions.push("discard");
            }
          : null,
        focusInput: () => undefined,
        isDictationRecording: () => isRecording,
        markTranscriptForSend: () => actions.push("send transcript"),
        startDictation: () => {
          actions.push("start");
          isRecording = startsRecording;
        },
        confirmDictation: () => {
          actions.push("confirm");
          isRecording = false;
        },
        cancelDictation: () => undefined,
        toggleRealtimeVoice: () => {
          actions.push("voice");
        },
        isRealtimeVoiceActive: false,
        toggleRealtimeVoiceMute: () => undefined,
        holdRelay: () => false,
        isTextFocused: false,
        switchLiveVoiceMode: null,
      }),
  };
}

describe("live voice mode keys", () => {
  const keyboardActions = (
    switchLiveVoiceMode: ((mode: "relay" | "assistant") => void) | null,
    overrides: {
      holdRelay?: () => boolean;
      toggleRealtimeVoiceMute?: () => void;
      isTextFocused?: boolean;
    } = {},
  ) => ({
    focusInput: () => undefined,
    isDictationRecording: () => false,
    markTranscriptForSend: () => undefined,
    discardEmptyResult: null,
    startDictation: () => undefined,
    confirmDictation: () => undefined,
    cancelDictation: () => undefined,
    toggleRealtimeVoice: () => undefined,
    isRealtimeVoiceActive: switchLiveVoiceMode !== null,
    toggleRealtimeVoiceMute: overrides.toggleRealtimeVoiceMute ?? (() => undefined),
    holdRelay: overrides.holdRelay ?? (() => false),
    isTextFocused: overrides.isTextFocused ?? true,
    switchLiveVoiceMode,
  });

  it("switch a live session to Relay and to Assistant", () => {
    const switched: string[] = [];
    const actions = keyboardActions((mode) => switched.push(mode));
    expect(runMessageInputKeyboardAction("voice-relay-mode", actions)).toBe(true);
    expect(runMessageInputKeyboardAction("voice-assistant-mode", actions)).toBe(true);
    expect(switched).toEqual(["relay", "assistant"]);
  });

  it("are left for the text field when no live session can switch", () => {
    const actions = keyboardActions(null);
    expect(runMessageInputKeyboardAction("voice-relay-mode", actions)).toBe(false);
    expect(runMessageInputKeyboardAction("voice-assistant-mode", actions)).toBe(false);
  });

  it("Space types in the composer outside voice mode, and stays claimed outside text fields", () => {
    const pressed: string[] = [];
    const typing = keyboardActions(null, { toggleRealtimeVoiceMute: () => pressed.push("mute") });
    expect(runMessageInputKeyboardAction("voice-mute-toggle", typing)).toBe(false);
    const outside = keyboardActions(null, {
      isTextFocused: false,
      toggleRealtimeVoiceMute: () => pressed.push("mute"),
    });
    expect(runMessageInputKeyboardAction("voice-mute-toggle", outside)).toBe(true);
    expect(pressed).toEqual([]);
  });

  it("Space holds relay sending, and mutes the microphone when relay cannot hold", () => {
    const pressed: string[] = [];
    const relay = keyboardActions(() => undefined, {
      holdRelay: () => pressed.push("hold") > 0,
      toggleRealtimeVoiceMute: () => pressed.push("mute"),
    });
    expect(runMessageInputKeyboardAction("voice-mute-toggle", relay)).toBe(true);
    const assistant = keyboardActions(() => undefined, {
      toggleRealtimeVoiceMute: () => pressed.push("mute"),
    });
    expect(runMessageInputKeyboardAction("voice-mute-toggle", assistant)).toBe(true);
    expect(pressed).toEqual(["hold", "mute"]);
  });
});

describe("composer surface presentation", () => {
  it("shows only the input when no voice overlay is active", () => {
    expect(resolveComposerSurfacePresentation(false)).toEqual({
      input: { opacity: 1, pointerEvents: "auto" },
      overlay: { opacity: 0, pointerEvents: "none" },
    });
  });

  it("shows only the voice overlay while voice UI is active", () => {
    expect(resolveComposerSurfacePresentation(true)).toEqual({
      input: { opacity: 0, pointerEvents: "none" },
      overlay: { opacity: 1, pointerEvents: "auto" },
    });
  });
});

describe("computeCanStartDictation", () => {
  it("returns false when socket is disconnected", () => {
    expect(
      computeCanStartDictation({
        client: disconnected,
        isReadyForDictation: true,
        disabled: false,
        dictationUnavailableMessage: null,
      }),
    ).toBe(false);
  });

  it("returns false when isReadyForDictation is explicitly false", () => {
    expect(
      computeCanStartDictation({
        client: connected,
        isReadyForDictation: false,
        disabled: false,
        dictationUnavailableMessage: null,
      }),
    ).toBe(false);
  });

  it("returns true when connected and ready", () => {
    expect(
      computeCanStartDictation({
        client: connected,
        isReadyForDictation: true,
        disabled: false,
        dictationUnavailableMessage: null,
      }),
    ).toBe(true);
  });

  it("falls back to socket connected state when isReadyForDictation is undefined", () => {
    expect(
      computeCanStartDictation({
        client: connected,
        isReadyForDictation: undefined,
        disabled: false,
        dictationUnavailableMessage: null,
      }),
    ).toBe(true);

    expect(
      computeCanStartDictation({
        client: disconnected,
        isReadyForDictation: undefined,
        disabled: false,
        dictationUnavailableMessage: null,
      }),
    ).toBe(false);
  });

  it("returns false when the input is disabled", () => {
    expect(
      computeCanStartDictation({
        client: connected,
        isReadyForDictation: true,
        disabled: true,
        dictationUnavailableMessage: null,
      }),
    ).toBe(false);
  });

  it("returns false when a dictation unavailable message is present", () => {
    expect(
      computeCanStartDictation({
        client: connected,
        isReadyForDictation: true,
        disabled: false,
        dictationUnavailableMessage: "Microphone unavailable",
      }),
    ).toBe(false);
  });

  it("returns false when client is null", () => {
    expect(
      computeCanStartDictation({
        client: null,
        isReadyForDictation: true,
        disabled: false,
        dictationUnavailableMessage: null,
      }),
    ).toBe(false);
  });
});

describe("dictation keyboard behavior", () => {
  it("keeps voice and recording shortcuts from replacing an empty result", () => {
    const keyboard = createDictationKeyboard({ startsRecording: true, emptyResult: true });
    expect(keyboard.press("voice-toggle")).toBe(true);
    expect(keyboard.press("dictation-toggle")).toBe(true);
    expect(keyboard.press("dictation-confirm")).toBe(false);
    expect(keyboard.actions).toEqual([]);
    expect(keyboard.press("dictation-cancel")).toBe(true);
    expect(keyboard.actions).toEqual(["discard"]);
  });

  it("starts dictation again after the previous dictation finishes", () => {
    const keyboard = createDictationKeyboard({ startsRecording: true });

    keyboard.press("dictation-toggle");
    keyboard.press("dictation-toggle");
    keyboard.press("dictation-toggle");

    expect(keyboard.actions).toEqual(["start", "send transcript", "confirm", "start"]);
  });

  it("can retry when starting dictation does not enter the recording state", () => {
    const keyboard = createDictationKeyboard({ startsRecording: false });

    keyboard.press("dictation-toggle");
    keyboard.press("dictation-toggle");

    expect(keyboard.actions).toEqual(["start", "start"]);
  });
});

describe("dictation transcript behavior", () => {
  it.each([false, true])(
    "keeps a blocked transcript in the draft (running: %s)",
    (isAgentRunning) => {
      const actions: string[] = [];
      applyDictationTranscript("spoken prompt", {
        value: "typed context",
        defaultSendBehavior: "queue",
        isAgentRunning,
        sendsOutOfBand: false,
        onQueue: () => actions.push("queue"),
        onSubmit: () => actions.push("submit"),
        replaceText: (text) => actions.push(text),
        attachments: [],
        cwd: "/repo",
        autoSend: true,
        isSubmitDisabled: true,
      });
      expect(actions).toEqual(["typed context spoken prompt"]);
    },
  );

  it("publishes an auto-sent transcript to the composer before submitting it", () => {
    const actions: string[] = [];

    applyDictationTranscript("spoken prompt", {
      value: "typed context",
      defaultSendBehavior: "interrupt",
      isAgentRunning: false,
      sendsOutOfBand: false,
      onQueue: undefined,
      replaceText: (text) => actions.push(`replace:${text}`),
      onSubmit: (payload) => actions.push(`submit:${payload.text}`),
      attachments: [],
      cwd: "/repo",
      autoSend: true,
      isSubmitDisabled: false,
    });

    expect(actions).toEqual([
      "replace:typed context spoken prompt",
      "submit:typed context spoken prompt",
    ]);
  });

  it("queues an auto-sent transcript when agent is running and queue is selected", () => {
    const actions: string[] = [];

    applyDictationTranscript("spoken prompt", {
      value: "typed context",
      defaultSendBehavior: "queue",
      isAgentRunning: true,
      sendsOutOfBand: false,
      onQueue: (payload) => actions.push(`queue:${payload.text}`),
      replaceText: (text) => actions.push(`replace:${text}`),
      onSubmit: (payload) => actions.push(`submit:${payload.text}`),
      attachments: [],
      cwd: "/repo",
      autoSend: true,
      isSubmitDisabled: false,
    });

    expect(actions).toEqual([
      "replace:typed context spoken prompt",
      "queue:typed context spoken prompt",
      "replace:",
    ]);
  });

  it("submits an auto-sent transcript when agent is running and interrupt is selected", () => {
    const actions: string[] = [];

    applyDictationTranscript("spoken prompt", {
      value: "typed context",
      defaultSendBehavior: "interrupt",
      isAgentRunning: true,
      sendsOutOfBand: false,
      onQueue: (payload) => actions.push(`queue:${payload.text}`),
      replaceText: (text) => actions.push(`replace:${text}`),
      onSubmit: (payload) => actions.push(`submit:${payload.text}`),
      attachments: [],
      cwd: "/repo",
      autoSend: true,
      isSubmitDisabled: false,
    });

    expect(actions).toEqual([
      "replace:typed context spoken prompt",
      "submit:typed context spoken prompt",
    ]);
  });
});

describe("composer send behavior", () => {
  it("sends immediately when queue mode cannot advance past a permission", () => {
    expect(resolveActiveSendBehavior("queue", true, true)).toBe("interrupt");
    expect(resolveActiveSendBehavior("queue", false, true)).toBe("queue");
    expect(resolveActiveSendBehavior("steer", true, true)).toBe("steer");
  });

  it("steers instead of queueing on a host without a message queue, keeping the turn", () => {
    expect(resolveActiveSendBehavior("queue", false, false)).toBe("steer");
    expect(resolveActiveSendBehavior("queue", true, false)).toBe("interrupt");
    expect(resolveActiveSendBehavior("steer", false, false)).toBe("steer");
    expect(resolveActiveSendBehavior("interrupt", false, false)).toBe("interrupt");
  });

  function actions() {
    const calls: string[] = [];
    return {
      calls,
      handleSendMessage: () => calls.push("send"),
      handleSteerSendMessage: () => calls.push("steer"),
      handleQueueMessage: () => calls.push("queue"),
      onQueue: () => undefined,
    };
  }

  it("uses Enter to interrupt and Mod+Enter to queue when interrupt is selected", () => {
    const defaultAction = actions();
    runDefaultSendAction({
      defaultSendBehavior: "interrupt",
      isAgentRunning: true,
      sendsOutOfBand: false,
      onQueue: defaultAction.onQueue,
      handleSendMessage: defaultAction.handleSendMessage,
      handleSteerSendMessage: defaultAction.handleSteerSendMessage,
      handleQueueMessage: defaultAction.handleQueueMessage,
    });

    const alternateAction = actions();
    runAlternateSendAction({
      defaultSendBehavior: "interrupt",
      isAgentRunning: true,
      sendsOutOfBand: false,
      onQueue: alternateAction.onQueue,
      handleSendMessage: alternateAction.handleSendMessage,
      handleSteerSendMessage: alternateAction.handleSteerSendMessage,
      handleQueueMessage: alternateAction.handleQueueMessage,
    });

    expect(defaultAction.calls).toEqual(["send"]);
    expect(alternateAction.calls).toEqual(["queue"]);
  });

  it("uses Enter to steer and Mod+Enter to queue when steer is selected and agent is running", () => {
    const defaultAction = actions();
    runDefaultSendAction({
      defaultSendBehavior: "steer",
      isAgentRunning: true,
      sendsOutOfBand: false,
      onQueue: defaultAction.onQueue,
      handleSendMessage: defaultAction.handleSendMessage,
      handleSteerSendMessage: defaultAction.handleSteerSendMessage,
      handleQueueMessage: defaultAction.handleQueueMessage,
    });

    const alternateAction = actions();
    runAlternateSendAction({
      defaultSendBehavior: "steer",
      isAgentRunning: true,
      sendsOutOfBand: false,
      onQueue: alternateAction.onQueue,
      handleSendMessage: alternateAction.handleSendMessage,
      handleSteerSendMessage: alternateAction.handleSteerSendMessage,
      handleQueueMessage: alternateAction.handleQueueMessage,
    });

    expect(defaultAction.calls).toEqual(["steer"]);
    expect(alternateAction.calls).toEqual(["queue"]);
  });

  it("uses Enter to queue and Mod+Enter to steer when queue is selected and agent is running", () => {
    const defaultAction = actions();
    runDefaultSendAction({
      defaultSendBehavior: "queue",
      isAgentRunning: true,
      sendsOutOfBand: false,
      onQueue: defaultAction.onQueue,
      handleSendMessage: defaultAction.handleSendMessage,
      handleSteerSendMessage: defaultAction.handleSteerSendMessage,
      handleQueueMessage: defaultAction.handleQueueMessage,
    });

    const alternateAction = actions();
    runAlternateSendAction({
      defaultSendBehavior: "queue",
      isAgentRunning: true,
      sendsOutOfBand: false,
      onQueue: alternateAction.onQueue,
      handleSendMessage: alternateAction.handleSendMessage,
      handleSteerSendMessage: alternateAction.handleSteerSendMessage,
      handleQueueMessage: alternateAction.handleQueueMessage,
    });

    expect(defaultAction.calls).toEqual(["queue"]);
    expect(alternateAction.calls).toEqual(["steer"]);
  });

  it("never queues an out-of-band command, whatever the send behavior", () => {
    const defaultAction = actions();
    runDefaultSendAction({
      defaultSendBehavior: "queue",
      isAgentRunning: true,
      sendsOutOfBand: true,
      onQueue: defaultAction.onQueue,
      handleSendMessage: defaultAction.handleSendMessage,
      handleSteerSendMessage: defaultAction.handleSteerSendMessage,
      handleQueueMessage: defaultAction.handleQueueMessage,
    });

    const alternateAction = actions();
    runAlternateSendAction({
      defaultSendBehavior: "interrupt",
      isAgentRunning: true,
      sendsOutOfBand: true,
      onQueue: alternateAction.onQueue,
      handleSendMessage: alternateAction.handleSendMessage,
      handleSteerSendMessage: alternateAction.handleSteerSendMessage,
      handleQueueMessage: alternateAction.handleQueueMessage,
    });

    expect(defaultAction.calls).toEqual(["send"]);
    expect(alternateAction.calls).toEqual(["send"]);
  });

  it("sends immediately on Enter and Mod+Enter when agent is idle", () => {
    const defaultAction = actions();
    runDefaultSendAction({
      defaultSendBehavior: "steer",
      isAgentRunning: false,
      sendsOutOfBand: false,
      onQueue: defaultAction.onQueue,
      handleSendMessage: defaultAction.handleSendMessage,
      handleSteerSendMessage: defaultAction.handleSteerSendMessage,
      handleQueueMessage: defaultAction.handleQueueMessage,
    });

    const alternateAction = actions();
    runAlternateSendAction({
      defaultSendBehavior: "steer",
      isAgentRunning: false,
      sendsOutOfBand: false,
      onQueue: alternateAction.onQueue,
      handleSendMessage: alternateAction.handleSendMessage,
      handleSteerSendMessage: alternateAction.handleSteerSendMessage,
      handleQueueMessage: alternateAction.handleQueueMessage,
    });

    expect(defaultAction.calls).toEqual(["send"]);
    expect(alternateAction.calls).toEqual(["send"]);
  });

  it("offers the other non-destructive action only while a turn runs in band", () => {
    const running = { isAgentRunning: true, sendsOutOfBand: false, onQueue: () => undefined };
    expect(resolveAlternateSendAction({ ...running, defaultSendBehavior: "steer" })).toBe("queue");
    expect(resolveAlternateSendAction({ ...running, defaultSendBehavior: "interrupt" })).toBe(
      "queue",
    );
    expect(resolveAlternateSendAction({ ...running, defaultSendBehavior: "queue" })).toBe("steer");
    expect(
      resolveAlternateSendAction({
        ...running,
        defaultSendBehavior: "steer",
        isAgentRunning: false,
      }),
    ).toBeNull();
    expect(
      resolveAlternateSendAction({
        ...running,
        defaultSendBehavior: "steer",
        sendsOutOfBand: true,
      }),
    ).toBeNull();
  });
});

describe("resolveMessageInputEnterAction", () => {
  function enterContext(
    overrides: Partial<MessageInputEnterContext> = {},
  ): MessageInputEnterContext {
    return {
      submitOnEnter: true,
      sendShortcut: "enter",
      shiftKey: false,
      metaKey: false,
      ctrlKey: false,
      isAgentRunning: false,
      ...overrides,
    };
  }

  it("returns null for plain, Shift, and modifier Enter when submit on enter is disabled", () => {
    expect(resolveMessageInputEnterAction(enterContext({ submitOnEnter: false }))).toBeNull();
    expect(
      resolveMessageInputEnterAction(enterContext({ submitOnEnter: false, shiftKey: true })),
    ).toBeNull();
    expect(
      resolveMessageInputEnterAction(enterContext({ submitOnEnter: false, metaKey: true })),
    ).toBeNull();
    expect(
      resolveMessageInputEnterAction(enterContext({ submitOnEnter: false, ctrlKey: true })),
    ).toBeNull();
  });

  it("still returns null when modifier Enter sends and submit on enter is disabled", () => {
    expect(
      resolveMessageInputEnterAction(
        enterContext({ sendShortcut: "mod-enter", submitOnEnter: false, metaKey: true }),
      ),
    ).toBeNull();
    expect(
      resolveMessageInputEnterAction(
        enterContext({ sendShortcut: "mod-enter", submitOnEnter: false }),
      ),
    ).toBeNull();
  });

  it("sends on plain Enter when Enter sends", () => {
    expect(resolveMessageInputEnterAction(enterContext())).toBe("default-send");
  });

  it("returns null for Shift+Enter when Enter sends", () => {
    expect(resolveMessageInputEnterAction(enterContext({ shiftKey: true }))).toBeNull();
  });

  it("returns null for Shift+Cmd+Enter and Shift+Ctrl+Enter so Shift keeps its newline", () => {
    expect(
      resolveMessageInputEnterAction(
        enterContext({ shiftKey: true, metaKey: true, isAgentRunning: true }),
      ),
    ).toBeNull();
    expect(
      resolveMessageInputEnterAction(
        enterContext({ shiftKey: true, ctrlKey: true, isAgentRunning: true }),
      ),
    ).toBeNull();
  });

  it("sends on Cmd+Enter and Ctrl+Enter while idle", () => {
    expect(resolveMessageInputEnterAction(enterContext({ metaKey: true }))).toBe("default-send");
    expect(resolveMessageInputEnterAction(enterContext({ ctrlKey: true }))).toBe("default-send");
  });

  it("takes the alternate send on Cmd+Enter and Ctrl+Enter while the agent is running", () => {
    expect(
      resolveMessageInputEnterAction(enterContext({ metaKey: true, isAgentRunning: true })),
    ).toBe("alternate-send");
    expect(
      resolveMessageInputEnterAction(enterContext({ ctrlKey: true, isAgentRunning: true })),
    ).toBe("alternate-send");
  });

  it("returns null for plain and Shift+Enter when modifier Enter sends", () => {
    expect(resolveMessageInputEnterAction(enterContext({ sendShortcut: "mod-enter" }))).toBeNull();
    expect(
      resolveMessageInputEnterAction(enterContext({ sendShortcut: "mod-enter", shiftKey: true })),
    ).toBeNull();
  });

  it("returns null for Shift+Cmd+Enter and Shift+Ctrl+Enter when modifier Enter sends", () => {
    expect(
      resolveMessageInputEnterAction(
        enterContext({ sendShortcut: "mod-enter", shiftKey: true, metaKey: true }),
      ),
    ).toBeNull();
    expect(
      resolveMessageInputEnterAction(
        enterContext({ sendShortcut: "mod-enter", shiftKey: true, ctrlKey: true }),
      ),
    ).toBeNull();
  });

  it("sends on Cmd+Enter and Ctrl+Enter while idle when modifier Enter sends", () => {
    expect(
      resolveMessageInputEnterAction(enterContext({ sendShortcut: "mod-enter", metaKey: true })),
    ).toBe("default-send");
    expect(
      resolveMessageInputEnterAction(enterContext({ sendShortcut: "mod-enter", ctrlKey: true })),
    ).toBe("default-send");
  });

  it("uses the default action on modifier Enter while running when modifier Enter sends", () => {
    expect(
      resolveMessageInputEnterAction(
        enterContext({ sendShortcut: "mod-enter", metaKey: true, isAgentRunning: true }),
      ),
    ).toBe("default-send");
    expect(
      resolveMessageInputEnterAction(
        enterContext({ sendShortcut: "mod-enter", ctrlKey: true, isAgentRunning: true }),
      ),
    ).toBe("default-send");
  });

  describe("composed with the send actions", () => {
    function actions() {
      const calls: string[] = [];
      return {
        calls,
        sendsOutOfBand: false,
        handleSendMessage: () => calls.push("send"),
        handleSteerSendMessage: () => calls.push("steer"),
        handleQueueMessage: () => calls.push("queue"),
        onQueue: () => undefined,
      };
    }

    function resolveCommandEnterToSendModifierEnter() {
      return resolveMessageInputEnterAction(
        enterContext({ sendShortcut: "mod-enter", metaKey: true, isAgentRunning: true }),
      );
    }

    it("queues through the default send action when queue behavior is selected and the agent is running", () => {
      const sendAction = actions();

      expect(resolveCommandEnterToSendModifierEnter()).toBe("default-send");

      runDefaultSendAction({ ...sendAction, defaultSendBehavior: "queue", isAgentRunning: true });

      expect(sendAction.calls).toEqual(["queue"]);
    });

    it("sends through the default send action when queue behavior is selected and the agent is idle", () => {
      const sendAction = actions();

      expect(
        resolveMessageInputEnterAction(
          enterContext({ sendShortcut: "mod-enter", metaKey: true, isAgentRunning: false }),
        ),
      ).toBe("default-send");

      runDefaultSendAction({ ...sendAction, defaultSendBehavior: "queue", isAgentRunning: false });

      expect(sendAction.calls).toEqual(["send"]);
    });

    it.each([
      { defaultSendBehavior: "steer", expected: "steer" },
      { defaultSendBehavior: "interrupt", expected: "send" },
    ] as const)(
      "follows the $defaultSendBehavior behavior through the default send action while the agent is running",
      ({ defaultSendBehavior, expected }) => {
        const sendAction = actions();

        expect(resolveCommandEnterToSendModifierEnter()).toBe("default-send");

        runDefaultSendAction({ ...sendAction, defaultSendBehavior, isAgentRunning: true });

        expect(sendAction.calls).toEqual([expected]);
      },
    );
  });
});

describe("stopRealtimeVoice", () => {
  it("keeps voice mode active when the running agent refuses cancellation", async () => {
    const cancellationError = new Error("active run cancellation was not acknowledged");
    const cancelAgent = vi.fn().mockRejectedValue(cancellationError);
    const stopVoice = vi.fn().mockResolvedValue(undefined);

    await expect(
      stopRealtimeVoice({
        voice: { stopVoice },
        isRealtimeVoiceForCurrentAgent: true,
        isAgentRunning: true,
        client: { cancelAgent },
        voiceAgentId: "agent-1",
      }),
    ).rejects.toBe(cancellationError);

    expect(stopVoice).not.toHaveBeenCalled();
  });

  it("stops voice mode after the running agent acknowledges cancellation", async () => {
    const calls: string[] = [];

    await stopRealtimeVoice({
      voice: {
        stopVoice: async () => {
          calls.push("stop voice");
        },
      },
      isRealtimeVoiceForCurrentAgent: true,
      isAgentRunning: true,
      client: {
        cancelAgent: async () => {
          calls.push("cancel agent");
        },
      },
      voiceAgentId: "agent-1",
    });

    expect(calls).toEqual(["cancel agent", "stop voice"]);
  });
});

describe("live voice stop", () => {
  it("stops a live conversation without cancelling the agent's running turn", async () => {
    const cancelAgent = vi.fn().mockResolvedValue(undefined);
    const stopVoice = vi.fn().mockResolvedValue(undefined);

    await stopRealtimeVoice({
      voice: { stopVoice },
      isRealtimeVoiceForCurrentAgent: true,
      isAgentRunning: true,
      isLiveVoice: true,
      client: { cancelAgent },
      voiceAgentId: "agent-1",
    });

    expect(cancelAgent).not.toHaveBeenCalled();
    expect(stopVoice).toHaveBeenCalledOnce();
  });
});

describe("resolveVoiceButtonState", () => {
  const base = {
    isLiveVoice: false,
    isConnected: true,
    disabled: false,
    isDictationStartEnabled: false,
    isDictating: false,
    isRealtimeVoiceForCurrentAgent: false,
    isMuted: false,
  };

  it("enables the live mic whenever the host is connected, even when dictation is not ready", () => {
    expect(resolveVoiceButtonState({ ...base, isLiveVoice: true }).isEnabled).toBe(true);
    expect(
      resolveVoiceButtonState({ ...base, isLiveVoice: true, isConnected: false }).isEnabled,
    ).toBe(false);
    expect(resolveVoiceButtonState({ ...base, isLiveVoice: true, disabled: true }).isEnabled).toBe(
      false,
    );
  });

  it("gates the mic on dictation readiness without live voice", () => {
    expect(resolveVoiceButtonState(base).isEnabled).toBe(false);
    expect(resolveVoiceButtonState({ ...base, isDictationStartEnabled: true }).isEnabled).toBe(
      true,
    );
  });

  it("shows a stop disc while dictating or talking live, and a muted mic only for classic voice", () => {
    expect(resolveVoiceButtonState({ ...base, isDictating: true }).isActive).toBe(true);
    expect(
      resolveVoiceButtonState({ ...base, isLiveVoice: true, isRealtimeVoiceForCurrentAgent: true })
        .isActive,
    ).toBe(true);
    const classic = { ...base, isRealtimeVoiceForCurrentAgent: true, isMuted: true };
    expect(resolveVoiceButtonState(classic)).toMatchObject({ isActive: false, showsMuted: true });
    expect(resolveVoiceButtonState({ ...classic, isLiveVoice: true }).showsMuted).toBe(false);
  });
});

describe("resolveMicPressAction", () => {
  it("dictates and mutes the classic voice mode exactly as before without live voice", () => {
    const base = { isLiveVoice: false };
    expect(
      resolveMicPressAction({ ...base, isRealtimeVoiceForCurrentAgent: false, isDictating: false }),
    ).toBe("startDictation");
    expect(
      resolveMicPressAction({ ...base, isRealtimeVoiceForCurrentAgent: false, isDictating: true }),
    ).toBe("cancelDictation");
    expect(
      resolveMicPressAction({ ...base, isRealtimeVoiceForCurrentAgent: true, isDictating: false }),
    ).toBe("toggleMute");
  });

  it("starts and stops live voice on a live host", () => {
    const base = { isLiveVoice: true };
    expect(
      resolveMicPressAction({ ...base, isRealtimeVoiceForCurrentAgent: false, isDictating: false }),
    ).toBe("startLiveVoice");
    expect(
      resolveMicPressAction({ ...base, isRealtimeVoiceForCurrentAgent: true, isDictating: false }),
    ).toBe("stopLiveVoice");
    expect(
      resolveMicPressAction({ ...base, isRealtimeVoiceForCurrentAgent: false, isDictating: true }),
    ).toBe("cancelDictation");
  });
});

describe("composer surface text", () => {
  it("measures a new nonempty replacement before it reaches the editing handle", () => {
    const replacement = {
      kind: "replace" as const,
      key: "draft:2",
      documentKey: "draft",
      text: "First\nSecond\nThird",
    };
    expect(resolveComposerSurfaceText("Short draft", replacement, "draft:1")).toBe(
      replacement.text,
    );
  });

  it("keeps live typing once the replacement is applied", () => {
    const replacement = {
      kind: "replace" as const,
      key: "draft:2",
      documentKey: "draft",
      text: "First\nSecond\nThird",
    };
    expect(resolveComposerSurfaceText("Edited live draft", replacement, "draft:2")).toBe(
      "Edited live draft",
    );
  });

  it("keeps the live buffer when the initial publication is already applied", () => {
    const replacement = {
      kind: "initial" as const,
      key: "draft:0",
      documentKey: "draft",
      text: "Stale publication",
    };
    expect(resolveComposerSurfaceText("Live edited draft", replacement, "draft:0")).toBe(
      "Live edited draft",
    );
  });
});

describe("prompt reset key", () => {
  it("reloads the editor, dropping its undo history, when a draft loads", () => {
    const hydrated = {
      kind: "hydrated" as const,
      key: "agent:1",
      documentKey: "agent",
      text: "Saved draft",
    };
    expect(resolvePromptResetKey("agent:0", hydrated)).toBe("agent:1");
  });

  it("keeps undo history when the composer rewrites the text being edited", () => {
    const replaced = {
      kind: "replace" as const,
      key: "agent:2",
      documentKey: "agent",
      text: "Rewritten",
    };
    expect(resolvePromptResetKey("agent:1", replaced)).toBe("agent:1");
  });
});

describe("retained selection", () => {
  it("keeps a caret that fits and clamps one that no longer does", () => {
    expect(resolveRetainedSelection({ start: 4, end: 17 }, 40)).toEqual({ start: 4, end: 17 });
    expect(resolveRetainedSelection({ start: 4, end: 17 }, 10)).toEqual({ start: 4, end: 10 });
    expect(resolveRetainedSelection({ start: 12, end: 17 }, 10)).toEqual({ start: 10, end: 10 });
    expect(resolveRetainedSelection({ start: -1, end: 3 }, 10)).toEqual({ start: 0, end: 3 });
  });
});

describe("fullscreen glyph rail", () => {
  it.each([
    { controlSize: 28, glyphIconSize: 16 },
    { controlSize: 44, glyphIconSize: 20 },
  ])("puts the visible fullscreen edge on the text rail ($controlSize)", (geometry) => {
    const offset = resolveGlyphRailOffset(geometry);
    // Maximize2 and Minimize2 reach x21 in a 24-unit viewBox, with a 2-unit stroke.
    const inkInset =
      (geometry.controlSize - geometry.glyphIconSize) / 2 + (geometry.glyphIconSize * 2) / 24;
    expect(offset + inkInset).toBeCloseTo(0);
  });
});

describe("resolveComposerSubmitBehavior", () => {
  it("sets submitBehavior to submit only on non-web desktop when Enter sends", () => {
    expect(resolveComposerSubmitBehavior(true, "enter", false)).toBe("submit");
    expect(resolveComposerSubmitBehavior(true, "enter", true)).toBeUndefined();
    expect(resolveComposerSubmitBehavior(true, "mod-enter", false)).toBeUndefined();
    expect(resolveComposerSubmitBehavior(false, "enter", false)).toBeUndefined();
  });
});

describe("resolveShouldSubmitOnEnter", () => {
  it("enables Enter-to-send for desktop web and GPUI when a hardware keyboard is present", () => {
    expect(
      resolveShouldSubmitOnEnter({
        supportsConfigurableComposerSendKeys: true,
        hasHardwareKeyboard: true,
        isElectron: false,
      }),
    ).toBe(true);
  });

  it("enables Enter-to-send for Electron even when pointer/hardware presence reports false", () => {
    expect(
      resolveShouldSubmitOnEnter({
        supportsConfigurableComposerSendKeys: true,
        hasHardwareKeyboard: false,
        isElectron: true,
      }),
    ).toBe(true);
  });

  it("keeps Enter as newline on touch-only web without a hardware keyboard", () => {
    expect(
      resolveShouldSubmitOnEnter({
        supportsConfigurableComposerSendKeys: true,
        hasHardwareKeyboard: false,
        isElectron: false,
      }),
    ).toBe(false);
  });

  it("disables configurable Enter-to-send on native iOS/Android regardless of width or keyboard", () => {
    expect(
      resolveShouldSubmitOnEnter({
        supportsConfigurableComposerSendKeys: false,
        hasHardwareKeyboard: true,
        isElectron: false,
      }),
    ).toBe(false);
    expect(
      resolveShouldSubmitOnEnter({
        supportsConfigurableComposerSendKeys: false,
        hasHardwareKeyboard: false,
        isElectron: false,
      }),
    ).toBe(false);
  });
});

describe("resetting the prompt input", () => {
  const empty = { kind: "hydrated", text: "", key: "a:1", documentKey: "a" } as const;

  it("keeps the freshly mounted empty native input when hydration confirms it", () => {
    expect(shouldResetPromptInput("", empty, true)).toBe(false);
    expect(shouldResetPromptInput("", empty, false)).toBe(true);
  });

  it("resets prior sizing when hydration clears text or the user explicitly clears", () => {
    expect(shouldResetPromptInput("two\nlines", empty, true)).toBe(true);
    expect(shouldResetPromptInput("", { ...empty, kind: "replace" }, true)).toBe(true);
    expect(shouldResetPromptInput("old", { ...empty, kind: "initial" }, true)).toBe(false);
    expect(shouldResetPromptInput("old", { ...empty, text: "loaded" }, true)).toBe(false);
  });
});
