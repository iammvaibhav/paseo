import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useSyncExternalStore,
  type ReactNode,
} from "react";
import { AppState, Platform } from "react-native";
import { activateKeepAwakeAsync, deactivateKeepAwake } from "expo-keep-awake";
import { useSessionStore } from "@/stores/session-store";
import { ActionToast } from "@/components/ui/action-toast";
import { useTranslation } from "react-i18next";
import { useToast } from "@/contexts/toast-context";
import { createAudioEngine } from "@/audio";
import { bindAudioLifetime } from "@/audio/session-lifetime";
import { dictationStore } from "@/dictation/app-store";
import { getIsElectron, isWeb } from "@/constants/platform";
import type { AudioEngine } from "@/audio";
import { pluginAudioOutput } from "@/plugins/audio-output";
import { useAppSettings } from "@/hooks/use-settings";
import {
  createVoiceRuntime,
  type VoiceAgentRef,
  type VoiceRuntime,
  type VoiceRuntimeSnapshot,
  type VoiceRuntimeTelemetrySnapshot,
} from "@/voice/voice-runtime";
import { loadThinkingCue } from "@/voice/thinking-cue";
import { readAgent, spokenAgentName } from "@/voice/call-agent";

interface VoiceContextValue extends VoiceRuntimeSnapshot {
  startVoice: VoiceRuntime["startVoice"];
  stopVoice: () => Promise<void>;
  isVoiceModeForAgent: (serverId: string, agentId: string) => boolean;
  toggleMute: () => void;
  setSendBehavior: (sendBehavior: VoiceRuntimeSnapshot["sendBehavior"]) => Promise<void>;
  setLiveMode: VoiceRuntime["setLiveMode"];
  setRecording: VoiceRuntime["setRecording"];
  pressRelayHoldKey: VoiceRuntime["pressRelayHoldKey"];
  releaseRelayHoldKey: VoiceRuntime["releaseRelayHoldKey"];
}

/** How long the offer to start again stays when the host of a call went away. */
const CALL_RESTART_OFFER_MS = 20_000;

const EMPTY_SNAPSHOT: VoiceRuntimeSnapshot = {
  phase: "disabled",
  isVoiceMode: false,
  isVoiceSwitching: false,
  isMuted: false,
  sendBehavior: "interrupt",
  liveMode: "assistant",
  relayHold: "off",
  callServerId: null,
  activeServerId: null,
  activeAgentId: null,
  previousAgent: null,
  liveStatus: null,
  liveProvider: null,
  liveStartedAt: null,
  isRecording: null,
};

const EMPTY_TELEMETRY: VoiceRuntimeTelemetrySnapshot = {
  volume: 0,
  isSpeaking: false,
  segmentDuration: 0,
};

const VoiceRuntimeContext = createContext<VoiceRuntime | null>(null);
const VoiceAudioEngineContext = createContext<AudioEngine | null>(null);

const noopSubscribe = () => () => {};
const getEmptySnapshot = () => EMPTY_SNAPSHOT;
const getEmptyTelemetry = () => EMPTY_TELEMETRY;

export function useVoice() {
  const value = useVoiceOptional();
  if (!value) {
    throw new Error("useVoice must be used within VoiceProvider");
  }
  return value;
}

export function useVoiceOptional(): VoiceContextValue | null {
  const runtime = useContext(VoiceRuntimeContext);
  const snapshot = useSyncExternalStore(
    runtime ? runtime.subscribe : noopSubscribe,
    runtime ? runtime.getSnapshot : getEmptySnapshot,
    runtime ? runtime.getSnapshot : getEmptySnapshot,
  );

  // Methods on the runtime object literal close over factory-local state; they
  // don't use `this`, so no binding is needed. Memoising on [snapshot, runtime]
  // keeps the returned object reference stable across re-renders that don't
  // change either, preventing downstream memo/useMemo misses.
  return useMemo(() => {
    if (!runtime) {
      return null;
    }
    return {
      ...snapshot,
      startVoice: runtime.startVoice,
      stopVoice: runtime.stopVoice,
      isVoiceModeForAgent: runtime.isVoiceModeForAgent,
      toggleMute: runtime.toggleMute,
      setSendBehavior: runtime.setSendBehavior,
      setLiveMode: runtime.setLiveMode,
      setRecording: runtime.setRecording,
      pressRelayHoldKey: runtime.pressRelayHoldKey,
      releaseRelayHoldKey: runtime.releaseRelayHoldKey,
    };
  }, [snapshot, runtime]);
}

export function useVoiceTelemetry() {
  const telemetry = useVoiceTelemetryOptional();
  if (!telemetry) {
    throw new Error("useVoiceTelemetry must be used within VoiceProvider");
  }
  return telemetry;
}

export function useVoiceTelemetryOptional(): VoiceRuntimeTelemetrySnapshot | null {
  const runtime = useContext(VoiceRuntimeContext);
  const snapshot = useSyncExternalStore(
    runtime ? runtime.subscribeTelemetry.bind(runtime) : noopSubscribe,
    runtime ? runtime.getTelemetrySnapshot.bind(runtime) : getEmptyTelemetry,
    runtime ? runtime.getTelemetrySnapshot.bind(runtime) : getEmptyTelemetry,
  );

  return runtime ? snapshot : null;
}

export function useVoiceRuntimeOptional(): VoiceRuntime | null {
  return useContext(VoiceRuntimeContext);
}

export function useVoiceAudioEngineOptional(): AudioEngine | null {
  return useContext(VoiceAudioEngineContext);
}

/** The host of the call went away, but not the agent's own: a new call can start there. */
function CallLostToast({
  message,
  agent,
  runtime,
}: {
  message: string;
  agent: VoiceAgentRef;
  /** Toasts are drawn outside the voice provider. */
  runtime: VoiceRuntime;
}) {
  const { t } = useTranslation();
  const toast = useToast();
  const restart = useCallback(() => {
    void runtime.startVoice(agent.serverId, agent.agentId).catch((error: unknown) => {
      toast.error(error instanceof Error ? error.message : String(error));
    });
  }, [agent, runtime, toast]);
  return (
    <ActionToast
      message={message}
      actionLabel={t("realtimeVoice.lost.restart", { name: spokenAgentName(readAgent(agent)) })}
      actionTestID="voice-call-restart"
      onAction={restart}
    />
  );
}

interface VoiceProviderProps {
  children: ReactNode;
}

export function VoiceProvider({ children }: VoiceProviderProps) {
  const engineRef = useRef<AudioEngine | null>(null);
  const runtimeRef = useRef<VoiceRuntime | null>(null);
  const toast = useToast();
  const toastRef = useRef(toast);
  toastRef.current = toast;
  const { t } = useTranslation();
  const tRef = useRef(t);
  tRef.current = t;
  const { settings, isLoading: isSettingsLoading, updateSettings } = useAppSettings();
  const updateSettingsRef = useRef(updateSettings);
  updateSettingsRef.current = updateSettings;

  if (!engineRef.current) {
    let runtime: VoiceRuntime | null = null;
    const engine = createAudioEngine({
      onCaptureData: (pcm) => {
        runtime?.handleCapturePcm(pcm);
      },
      onVolumeLevel: (level) => {
        runtime?.handleCaptureVolume(level);
      },
      onInterruption: () => {
        runtime?.noteForRecording("taken_by_system");
        void runtime?.stopVoice().catch((error) => {
          console.error("[VoiceEngine] Failed to stop after audio interruption:", error);
        });
      },
    });

    runtime = createVoiceRuntime({
      engine,
      getServerInfo: (serverId) =>
        useSessionStore.getState().getSession(serverId)?.serverInfo ?? null,
      activateKeepAwake: async (tag) => {
        await activateKeepAwakeAsync(tag);
      },
      deactivateKeepAwake: async (tag) => {
        await deactivateKeepAwake(tag);
      },
      reportLiveVoiceError: (message) => {
        toastRef.current.error(message);
      },
      onLiveModeSelected: (liveVoiceMode) => {
        void updateSettingsRef.current({ liveVoiceMode }).catch((error: unknown) => {
          console.error("[VoiceProvider] Failed to save the live voice mode", error);
        });
      },
      reportLiveCallLost: (agent) => {
        const message = tRef.current("realtimeVoice.lost.message");
        const { serverInfo } = useSessionStore.getState().getSession(agent.serverId) ?? {};
        if (!runtime?.isHostConnected(agent.serverId) || !serverInfo?.features?.liveVoice) {
          toastRef.current.error(message);
          return;
        }
        toastRef.current.show(<CallLostToast message={message} agent={agent} runtime={runtime} />, {
          layout: "action",
          durationMs: CALL_RESTART_OFFER_MS,
        });
      },
      loadThinkingCue,
      describeDevice: () => ({
        platform: getIsElectron() ? "electron" : Platform.OS,
        system: isWeb ? navigator.userAgent : String(Platform.Version),
      }),
    });

    engineRef.current = engine;
    runtimeRef.current = runtime;
  }

  const engine = engineRef.current;
  const runtime = runtimeRef.current!;

  useEffect(() => pluginAudioOutput.attach(engine), [engine]);
  useEffect(() => bindAudioLifetime(runtime, dictationStore), [runtime]);

  useEffect(() => {
    return () => {
      void runtime.destroy().catch((error) => {
        console.error("[VoiceProvider] Failed to destroy voice runtime", error);
      });
    };
  }, [runtime]);

  useEffect(() => {
    const subscription = AppState.addEventListener("change", (appState) => {
      runtime.noteForRecording("app_state", { state: appState });
      if (appState === "active") runtime.closeIdleMicrophone();
    });
    return () => subscription.remove();
  }, [runtime]);

  // The voice button starts in the mode used last, on this device.
  const storedLiveMode = settings.liveVoiceMode;
  useEffect(() => {
    if (isSettingsLoading) return;
    void runtime.setLiveMode(storedLiveMode).catch((error: unknown) => {
      console.error("[VoiceProvider] Failed to apply the live voice mode", error);
    });
  }, [isSettingsLoading, runtime, storedLiveMode]);

  return (
    <VoiceAudioEngineContext.Provider value={engine}>
      <VoiceRuntimeContext.Provider value={runtime}>{children}</VoiceRuntimeContext.Provider>
    </VoiceAudioEngineContext.Provider>
  );
}
