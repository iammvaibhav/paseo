import { appendTranscript } from "@/utils/append-transcript";
import type { SendShortcut } from "@/hooks/use-settings";
import type { ActiveTurnBehavior, LiveVoiceMode } from "@getpaseo/protocol/messages";
import type { MessagePayload, TextReplacement } from "@/composer/types";

export type SendBehavior = ActiveTurnBehavior | "queue";

export function resolveActiveSendBehavior(
  sendBehavior: SendBehavior,
  hasPendingPermission: boolean,
  hostHasMessageQueue: boolean,
): SendBehavior {
  if (sendBehavior !== "queue") return sendBehavior;
  if (hasPendingPermission) return "interrupt";
  // COMPAT(agentMessageQueue): added in v0.18.2, remove gate after 2027-06-01.
  // Steering keeps the running turn alive on a host that cannot hold the message.
  return hostHasMessageQueue ? "queue" : "steer";
}

interface ComposerSurfaceState {
  opacity: 0 | 1;
  pointerEvents: "auto" | "none";
}

export interface ComposerSurfacePresentation {
  input: ComposerSurfaceState;
  overlay: ComposerSurfaceState;
}

const INPUT_PRESENTATION: ComposerSurfacePresentation = {
  input: { opacity: 1, pointerEvents: "auto" },
  overlay: { opacity: 0, pointerEvents: "none" },
};

const OVERLAY_PRESENTATION: ComposerSurfacePresentation = {
  input: { opacity: 0, pointerEvents: "none" },
  overlay: { opacity: 1, pointerEvents: "auto" },
};

export function resolveComposerSurfacePresentation(
  showOverlay: boolean,
): ComposerSurfacePresentation {
  return showOverlay ? OVERLAY_PRESENTATION : INPUT_PRESENTATION;
}

interface StopRealtimeVoiceContext {
  voice: { stopVoice: () => Promise<unknown> } | null | undefined;
  isRealtimeVoiceForCurrentAgent: boolean;
  isAgentRunning: boolean;
  /** The session runs on Gemini Live: the agent's turn is its own, not the voice turn. */
  isLiveVoice?: boolean;
  client: { cancelAgent: (agentId: string) => Promise<unknown> } | null;
  voiceAgentId: string | undefined;
}

interface SendActionContext {
  defaultSendBehavior: SendBehavior;
  isAgentRunning: boolean;
  /**
   * The draft invokes a provider command that runs against the live turn
   * instead of starting one (OMP /steer, /compact, …). Queueing one delivers it
   * after the turn it was meant to affect, so it always sends.
   */
  sendsOutOfBand: boolean;
  onQueue: ((payload: MessagePayload) => void) | undefined;
  handleSendMessage: () => void;
  /**
   * Sends the draft with dispatchMode "steer": the daemon delivers it against
   * the live turn (native OMP live-steer) instead of starting a new one.
   */
  handleSteerSendMessage: () => void;
  handleQueueMessage: () => void;
}

interface DictationTranscriptContext {
  isSubmitDisabled: boolean;
  value: string;
  defaultSendBehavior: SendBehavior;
  /**
   * The draft invokes a provider command that runs against the live turn
   * instead of starting one (OMP /steer, /compact, …), so an auto-sent
   * transcript must bypass the queue exactly like a manual send does.
   */
  sendsOutOfBand: boolean;
  isAgentRunning: boolean;
  onQueue: ((payload: MessagePayload) => void) | undefined;
  onSubmit: (payload: MessagePayload) => void;
  replaceText: (text: string) => void;
  attachments: MessagePayload["attachments"];
  cwd: string;
  autoSend: boolean;
}

export function applyDictationTranscript(text: string, ctx: DictationTranscriptContext): void {
  if (!text) return;
  const nextValue = appendTranscript(ctx.value, text);

  ctx.replaceText(nextValue);
  if (!ctx.autoSend || ctx.isSubmitDisabled) return;

  if (
    ctx.defaultSendBehavior === "queue" &&
    !ctx.sendsOutOfBand &&
    ctx.isAgentRunning &&
    ctx.onQueue
  ) {
    ctx.onQueue({ text: nextValue, attachments: ctx.attachments, cwd: ctx.cwd });
    ctx.replaceText("");
    return;
  }

  ctx.onSubmit({
    text: nextValue,
    attachments: ctx.attachments,
    cwd: ctx.cwd,
    forceSend: ctx.isAgentRunning || undefined,
    // Spoken input follows the selected send behavior: with Steer selected and
    // the agent mid-turn, the transcript rides along with the live turn.
    dispatchMode:
      ctx.defaultSendBehavior === "steer" && ctx.isAgentRunning && !ctx.sendsOutOfBand
        ? "steer"
        : undefined,
  });
}

/** What the composer's keyboard actions ask the message input to do. */
export type MessageInputKeyboardActionKind =
  | "focus"
  | "send"
  | "dictation-toggle"
  | "dictation-cancel"
  | "dictation-confirm"
  | "voice-toggle"
  | "voice-mute-toggle"
  | "voice-relay-mode"
  | "voice-assistant-mode"
  | "mode-cycle"
  | "model-toggle"
  | "effort-cycle";

interface MessageInputKeyboardActions {
  /** Active when dictation is in a failed or empty state awaiting Retry or Discard. */
  dictationDecision: {
    retry: () => void | Promise<void>;
    discard: () => void;
  } | null;
  focusInput: () => void;
  isDictationRecording: () => boolean;
  isDictationProcessing?: () => boolean;
  confirmDictationAndSend: () => void | Promise<void>;
  cancelDictation: () => void | Promise<void>;
  startDictation: () => void | Promise<void>;
  toggleRealtimeVoice: () => void;
  isRealtimeVoiceActive: boolean;
  toggleRealtimeVoiceMute: () => void;
  /** Relay mode: Space holds sending instead of muting. False when no relay session can hold. */
  holdRelay: () => boolean;
  /** The composer's text field has focus. */
  isTextFocused: boolean;
  /** Set while this composer's live voice session can switch modes. */
  switchLiveVoiceMode: ((mode: LiveVoiceMode) => void) | null;
}

export function computeCanStartDictation(input: {
  isReadyForDictation: boolean | undefined;
  disabled: boolean;
  dictationUnavailableMessage: string | null | undefined;
}): boolean {
  return (
    input.isReadyForDictation !== false && !input.disabled && !input.dictationUnavailableMessage
  );
}

// Enter (and the send button) follows the selected send behavior while the agent works:
// interrupt replaces the turn, steer rides the live turn, queue waits for the turn to end.
// An idle agent, or an out-of-band command, always just sends.
export function runDefaultSendAction(ctx: SendActionContext): void {
  if (ctx.isAgentRunning && !ctx.sendsOutOfBand) {
    if (ctx.defaultSendBehavior === "steer") {
      ctx.handleSteerSendMessage();
      return;
    }
    if (ctx.defaultSendBehavior === "queue" && ctx.onQueue) {
      ctx.handleQueueMessage();
      return;
    }
  }
  ctx.handleSendMessage();
}

export type AlternateSendAction = "queue" | "steer";

/**
 * What Mod+Enter and a long-press on Send do instead of the default send: the other
 * non-destructive choice. Queue when the default interrupts or steers, steer when the
 * default queues. Null while no turn is running and for an out-of-band command, where
 * both fall back to the default send.
 */
export function resolveAlternateSendAction(
  ctx: Pick<
    SendActionContext,
    "defaultSendBehavior" | "isAgentRunning" | "onQueue" | "sendsOutOfBand"
  >,
): AlternateSendAction | null {
  if (!ctx.isAgentRunning || ctx.sendsOutOfBand) return null;
  return ctx.defaultSendBehavior !== "queue" && ctx.onQueue ? "queue" : "steer";
}

export function runAlternateSendAction(ctx: SendActionContext): void {
  const action = resolveAlternateSendAction(ctx);
  if (action === "queue") {
    ctx.handleQueueMessage();
    return;
  }
  if (action === "steer") {
    ctx.handleSteerSendMessage();
    return;
  }
  runDefaultSendAction(ctx);
}

export type MessageInputEnterAction = "alternate-send" | "default-send";

export interface MessageInputEnterContext {
  submitOnEnter: boolean;
  sendShortcut: SendShortcut;
  shiftKey: boolean;
  metaKey: boolean;
  ctrlKey: boolean;
  isAgentRunning: boolean;
}

export function resolveMessageInputEnterAction(
  ctx: MessageInputEnterContext,
): MessageInputEnterAction | null {
  if (!ctx.submitOnEnter) return null;
  if (ctx.shiftKey) return null;
  const hasModifier = ctx.metaKey || ctx.ctrlKey;
  if (ctx.sendShortcut === "mod-enter") return hasModifier ? "default-send" : null;
  // The alternate is queue or steer, so a running turn always has one.
  if (hasModifier && ctx.isAgentRunning) return "alternate-send";
  return "default-send";
}

function runProcessingDictationKeyboardAction(
  action: MessageInputKeyboardActionKind,
  cancelDictation: () => void | Promise<void>,
): boolean | null {
  if (action === "dictation-cancel") {
    void cancelDictation();
    return true;
  }
  if (action === "dictation-toggle" || action === "dictation-confirm" || action === "send") {
    return true;
  }
  return null;
}

function runVoiceKeyboardAction(
  action: MessageInputKeyboardActionKind,
  actions: MessageInputKeyboardActions,
): boolean | null {
  if (action === "voice-toggle") {
    actions.toggleRealtimeVoice();
    return true;
  }
  if (action === "voice-mute-toggle") {
    if (actions.isRealtimeVoiceActive) {
      if (!actions.holdRelay()) actions.toggleRealtimeVoiceMute();
      return true;
    }
    // Outside voice mode, Space types in the composer; elsewhere it stays claimed.
    return !actions.isTextFocused;
  }
  if (action === "voice-relay-mode" || action === "voice-assistant-mode") {
    // Unhandled outside a live session, so the key reaches the text field.
    if (!actions.switchLiveVoiceMode) return false;
    actions.switchLiveVoiceMode(action === "voice-relay-mode" ? "relay" : "assistant");
    return true;
  }
  return null;
}

export function runMessageInputKeyboardAction(
  action: MessageInputKeyboardActionKind,
  actions: MessageInputKeyboardActions,
): boolean {
  if (actions.dictationDecision) {
    if (action === "dictation-confirm") return false;
    if (action === "dictation-cancel") actions.dictationDecision.discard();
    if (action === "dictation-toggle") void actions.dictationDecision.retry();
    return true;
  }
  if (actions.isDictationProcessing?.()) {
    const handled = runProcessingDictationKeyboardAction(action, actions.cancelDictation);
    if (handled !== null) return handled;
  }
  if (action === "focus") {
    actions.focusInput();
    return true;
  }
  if (action === "send" || action === "dictation-confirm") {
    if (actions.isDictationRecording()) {
      void actions.confirmDictationAndSend();
      return true;
    }
    return false;
  }
  const voiceResult = runVoiceKeyboardAction(action, actions);
  if (voiceResult !== null) return voiceResult;
  if (action === "dictation-cancel") {
    if (actions.isDictationRecording()) {
      void actions.cancelDictation();
      return true;
    }
    return false;
  }
  if (action === "dictation-toggle") {
    if (actions.isDictationRecording()) {
      void actions.confirmDictationAndSend();
    } else {
      void actions.startDictation();
    }
    return true;
  }
  return false;
}

export type MicPressAction =
  | "toggleMute"
  | "stopLiveVoice"
  | "startLiveVoice"
  | "cancelDictation"
  | "startDictation";

/**
 * What the toolbar mic button does. On a Gemini Live host it is the live voice toggle;
 * otherwise it dictates, and mutes the classic voice mode while that runs.
 */
export function resolveMicPressAction(input: {
  isLiveVoice: boolean;
  isRealtimeVoiceForCurrentAgent: boolean;
  isDictating: boolean;
}): MicPressAction {
  if (input.isRealtimeVoiceForCurrentAgent) {
    return input.isLiveVoice ? "stopLiveVoice" : "toggleMute";
  }
  if (input.isDictating) return "cancelDictation";
  return input.isLiveVoice ? "startLiveVoice" : "startDictation";
}

/** How the toolbar mic button looks and whether it can be pressed. */
export function resolveVoiceButtonState(input: {
  isLiveVoice: boolean;
  isConnected: boolean;
  disabled: boolean;
  isDictationStartEnabled: boolean;
  isDictating: boolean;
  isRealtimeVoiceForCurrentAgent: boolean;
  isMuted: boolean;
}): { isEnabled: boolean; isActive: boolean; showsMuted: boolean } {
  const liveOn = input.isLiveVoice && input.isRealtimeVoiceForCurrentAgent;
  return {
    // Live voice needs only a connected host, not dictation readiness.
    isEnabled: input.isLiveVoice
      ? input.isConnected && !input.disabled
      : input.isDictationStartEnabled,
    // Dictating, or talking live: the mic button is a stop disc.
    isActive: input.isDictating || liveOn,
    showsMuted: !input.isLiveVoice && input.isRealtimeVoiceForCurrentAgent && input.isMuted,
  };
}

export async function stopRealtimeVoice(ctx: StopRealtimeVoiceContext): Promise<void> {
  if (!ctx.voice || !ctx.isRealtimeVoiceForCurrentAgent) return;

  // Stopping a live conversation never cancels the agent: its running turn may be the
  // question the voice model escalated to it.
  if (ctx.isAgentRunning && !ctx.isLiveVoice) {
    if (!ctx.client || !ctx.voiceAgentId) {
      throw new Error("Cannot stop the running voice agent while the host is unavailable");
    }
    await ctx.client.cancelAgent(ctx.voiceAgentId);
  }

  await ctx.voice.stopVoice();
}

/**
 * Put the fullscreen glyph's visible right edge on the text rail, letting its
 * hit area extend into the padding. Both Lucide glyphs reach x21 of 24 and use
 * the default 2-unit stroke (one viewBox unit beyond the path).
 */
export function resolveGlyphRailOffset(input: {
  controlSize: number;
  glyphIconSize: number;
}): number {
  const inkInset = (input.controlSize - input.glyphIconSize) / 2 + (2 * input.glyphIconSize) / 24;
  return -inkInset;
}

export function resolveComposerSurfaceText(
  liveText: string,
  replacement: TextReplacement,
  appliedReplacementKey: string,
): string {
  return replacement.key === appliedReplacementKey ? liveText : replacement.text;
}

/**
 * The prompt editor's reset key. A loaded draft starts a fresh undo history; a rewrite of the text
 * the user is editing stays one undo step in it.
 */
export function resolvePromptResetKey(currentKey: string, replacement: TextReplacement): string {
  return replacement.kind === "replace" ? currentKey : replacement.key;
}

/** A retained caret must fit the text the remounted editor shows. */
export function resolveRetainedSelection(
  retained: { start: number; end: number },
  textLength: number,
): { start: number; end: number } {
  const end = Math.min(Math.max(retained.end, 0), textLength);
  const start = Math.min(Math.max(retained.start, 0), end);
  return { start, end };
}

/**
 * Whether plain Enter (or Mod+Enter) submits from the composer. Requires a runtime
 * with configurable desktop send keys plus a hardware keyboard or Electron host,
 * regardless of window width.
 */
export function resolveShouldSubmitOnEnter(input: {
  supportsConfigurableComposerSendKeys: boolean;
  hasHardwareKeyboard: boolean;
  isElectron: boolean;
}): boolean {
  return (
    input.supportsConfigurableComposerSendKeys && (input.hasHardwareKeyboard || input.isElectron)
  );
}

/**
 * On non-web desktop runtimes (GPUI), setting `submitBehavior="submit"` sends on plain Return
 * while Shift+Return inserts a newline. Web handles Return in `onKeyPress` instead.
 */
export function resolveComposerSubmitBehavior(
  shouldSubmitOnEnter: boolean,
  sendShortcut: SendShortcut,
  isWebRuntime: boolean,
): "submit" | undefined {
  if (!shouldSubmitOnEnter || sendShortcut !== "enter" || isWebRuntime) return undefined;
  return "submit";
}
