import { isWeb } from "@/constants/platform";
import { getDesktopHost } from "@/desktop/host";
import type { DictationStore } from "@/dictation/store";
import { buildDraftStoreKey } from "@/stores/draft-keys";
import type { VoiceRuntime } from "@/voice/voice-runtime";

type Chat = { kind: "agent"; agentId: string } | { kind: "draft"; draftId: string };
type ChatClosed = (serverId: string, chat: Chat) => void;
const listeners = new Set<ChatClosed>();

/** Closing a chat is explicit. Navigation, switching agents and hiding a pane are not closes. */
export function releaseChatAudio(serverId: string, chat: Chat): void {
  for (const listener of listeners) listener(serverId, chat);
}

export function bindAudioLifetime(runtime: VoiceRuntime, dictation: DictationStore): () => void {
  function stopVoice(): void {
    void runtime
      .stopVoice()
      .catch((error) => console.warn("[VoiceRuntime] Host hangup failed", error));
  }

  function finishDictation(key: string, discard: boolean): void {
    const { activeCaptureTargetKey, sessionsByTargetKey } = dictation.getState();
    if (key !== activeCaptureTargetKey) return;
    const status = sessionsByTargetKey[key]?.status.kind;
    // Keep spoken words in the draft without sending them. An opening mic has no words yet.
    if (status === "uploading") return;
    if (!discard && (status === "recording" || status === "paused")) {
      void dictation.confirm(key, { autoSend: false });
    } else {
      void dictation.cancel(key);
    }
  }

  const closed: ChatClosed = (serverId, chat) => {
    const { activeServerId, activeAgentId } = runtime.getSnapshot();
    if (chat.kind === "agent" && serverId === activeServerId && chat.agentId === activeAgentId) {
      stopVoice();
    }
    const key = buildDraftStoreKey({
      serverId,
      agentId: chat.kind === "agent" ? chat.agentId : "",
      draftId: chat.kind === "draft" ? chat.draftId : null,
    });
    finishDictation(key, chat.kind === "draft");
  };
  listeners.add(closed);

  function suspend(): void {
    stopVoice();
    const key = dictation.getState().activeCaptureTargetKey;
    if (key !== null) finishDictation(key, false);
  }

  // The OS can silence a track without ending it. Don't depend on receiving PCM to spot it.
  const guard = setInterval(runtime.closeIdleMicrophone, 1000);
  if (isWeb) {
    window.addEventListener("pagehide", suspend);
    document.addEventListener("freeze", suspend);
    document.addEventListener("resume", runtime.closeIdleMicrophone);
  }
  const power = getDesktopHost()?.events?.on?.("system-power", (state) => {
    if (state === "suspend") suspend();
    else if (state === "resume") runtime.closeIdleMicrophone();
  });
  return () => {
    listeners.delete(closed);
    clearInterval(guard);
    if (isWeb) {
      window.removeEventListener("pagehide", suspend);
      document.removeEventListener("freeze", suspend);
      document.removeEventListener("resume", runtime.closeIdleMicrophone);
    }
    if (power) void Promise.resolve(power).then((unsubscribe) => unsubscribe());
  };
}
