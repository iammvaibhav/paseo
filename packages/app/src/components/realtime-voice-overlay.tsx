import { LoadingSpinner } from "@/components/ui/loading-spinner";
import { SegmentedControl } from "@/components/ui/segmented-control";
import { type ReactNode, useCallback, useEffect, useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import { Pressable, Text, View } from "react-native";
import { StyleSheet, useUnistyles } from "react-native-unistyles";
import Mic from "lucide-react-native/icons/mic";
import MicOff from "lucide-react-native/icons/mic-off";
import Square from "lucide-react-native/icons/square";
import Undo2 from "lucide-react-native/icons/undo-2";
import { FOOTER_HEIGHT, useIsCompactFormFactor } from "@/constants/layout";
import type { LiveVoiceMode } from "@getpaseo/protocol/messages";
import { useToast } from "@/contexts/toast-context";
import {
  useVoiceOptional,
  useVoiceRuntimeOptional,
  useVoiceTelemetry,
} from "@/contexts/voice-context";
import { useSessionStore } from "@/stores/session-store";
import { switchCallBack } from "@/voice/screen";
import type { VoiceLiveStatus, VoiceRelayHold } from "@/voice/voice-runtime";
import { spokenAgentName } from "@/voice/call-agent";
import { VolumeMeter } from "./volume-meter";

type VoiceSendBehavior = "interrupt" | "queue";

interface RealtimeVoiceOverlayProps {
  /** Set while the session runs on a live voice model; null for the classic voice pipeline. */
  liveStatus: VoiceLiveStatus | null;
  /** The voice model on the line, "gemini" or "grok"; null while the host has not said. */
  liveProvider: string | null;
  /** When the live call started; null outside one. */
  liveStartedAt: number | null;
  /** The agent the user is talking to. */
  agentServerId: string | null;
  agentId: string | null;
  /** The voice model is audibly talking. */
  isAssistantSpeaking: boolean;
  isMuted: boolean;
  isSwitching: boolean;
  sendBehavior: VoiceSendBehavior;
  liveMode: LiveVoiceMode;
  /** Relay mode's Space hold on sending. */
  relayHold: VoiceRelayHold;
  onToggleMute: () => void;
  onSendBehaviorChange: (sendBehavior: VoiceSendBehavior) => void | Promise<void>;
  /** Set when the host can switch a live session between relay and assistant. */
  onLiveModeChange?: (mode: LiveVoiceMode) => void;
  onStop: () => void;
}

export type LiveStateKey =
  | "realtimeVoice.live.waitingForAgent"
  | "realtimeVoice.live.reconnecting"
  | "realtimeVoice.live.relayHolding"
  | "realtimeVoice.live.relaySticky"
  | "realtimeVoice.live.speaking"
  | "realtimeVoice.live.listening";

export function liveStateKey(
  liveStatus: VoiceLiveStatus | null,
  relayHold: VoiceRelayHold,
  isAssistantSpeaking: boolean,
): LiveStateKey | null {
  if (liveStatus === "asking_agent") return "realtimeVoice.live.waitingForAgent";
  if (liveStatus === "reconnecting") return "realtimeVoice.live.reconnecting";
  if (liveStatus !== "ready") return null;
  if (relayHold === "holding") return "realtimeVoice.live.relayHolding";
  if (relayHold === "sticky") return "realtimeVoice.live.relaySticky";
  return isAssistantSpeaking ? "realtimeVoice.live.speaking" : "realtimeVoice.live.listening";
}

function callLength(startedAt: number): string {
  const seconds = Math.max(0, Math.floor((Date.now() - startedAt) / 1000));
  return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}`;
}

/** How long the call lasts so far. Its own component, so a tick redraws nothing else. */
function CallTimer({ startedAt }: { startedAt: number }) {
  const [length, setLength] = useState(() => callLength(startedAt));
  useEffect(() => {
    setLength(callLength(startedAt));
    const timer = setInterval(() => setLength(callLength(startedAt)), 1000);
    return () => clearInterval(timer);
  }, [startedAt]);
  return (
    <Text style={styles.callTimer} testID="realtime-voice-call-timer">
      {length}
    </Text>
  );
}

/**
 * A quiet dot while the call is recorded on its host. A tap stops the recording of this call, or
 * starts it again: other people may be near.
 */
export function RecordingSign() {
  const { t } = useTranslation();
  const toast = useToast();
  const voice = useVoiceOptional();
  const isRecording = voice?.isRecording ?? null;
  const setRecording = voice?.setRecording;
  const toggle = useCallback(() => {
    setRecording?.(!isRecording);
    toast.show(
      t(isRecording ? "realtimeVoice.recording.stopped" : "realtimeVoice.recording.started"),
    );
  }, [isRecording, setRecording, t, toast]);
  if (isRecording === null) return null;
  return (
    <Pressable
      onPress={toggle}
      hitSlop={RECORDING_HIT_SLOP}
      accessibilityRole="switch"
      aria-checked={isRecording}
      accessibilityLabel={t("realtimeVoice.recording.label")}
      style={styles.recordingSign}
      testID="realtime-voice-recording"
    >
      <View style={isRecording ? styles.recordingDot : styles.recordingDotOff} />
    </Pressable>
  );
}

const RECORDING_HIT_SLOP = 12;

/** The agent's name; null while the app does not know it. */
export function useAgentName(serverId: string | null, agentId: string | null): string | null {
  return useSessionStore((state) => {
    if (!serverId || !agentId) return null;
    const session = state.sessions[serverId];
    const agent = session?.agents.get(agentId) ?? session?.agentDetails.get(agentId);
    return agent ? spokenAgentName(agent) : null;
  });
}

/** Moves the call back to the agent the user talked to before this one, like "switch me back". */
export function SwitchBackButton({ isDisabled }: { isDisabled: boolean }) {
  const { theme } = useUnistyles();
  const { t } = useTranslation();
  const toast = useToast();
  const runtime = useVoiceRuntimeOptional();
  const previous = useVoiceOptional()?.previousAgent ?? null;
  const name = useAgentName(previous?.serverId ?? null, previous?.agentId ?? null);
  const handlePress = useCallback(() => {
    if (!runtime) return;
    void switchCallBack(runtime).then(({ status }) => {
      if (status === "opened" || status === "already_open") return undefined;
      const reason = status === "archived" || status === "host_offline" ? status : "failed";
      toast.error(t(`realtimeVoice.switchBack.${reason}`, { name }));
      return undefined;
    });
  }, [name, runtime, t, toast]);
  const style = useMemo(
    () => [styles.switchBackButton, isDisabled ? styles.buttonDisabled : undefined],
    [isDisabled],
  );
  if (!runtime || !name) return null;
  return (
    <Pressable
      onPress={handlePress}
      disabled={isDisabled}
      accessibilityRole="button"
      accessibilityLabel={t("realtimeVoice.switchBack.action", { name })}
      style={style}
      testID="realtime-voice-switch-back"
    >
      <Undo2 size={theme.iconSize.sm} color={theme.colors.foregroundMuted} />
      <Text style={styles.switchBackName} numberOfLines={1}>
        {name}
      </Text>
    </Pressable>
  );
}

const OVERLAY_BUTTON_SIZE = 44;
const OVERLAY_VERTICAL_PADDING = (FOOTER_HEIGHT - OVERLAY_BUTTON_SIZE) / 2;

export function RealtimeVoiceOverlay({
  liveStatus,
  liveProvider,
  liveStartedAt,
  agentServerId,
  agentId,
  isAssistantSpeaking,
  isMuted,
  isSwitching,
  sendBehavior,
  liveMode,
  relayHold,
  onToggleMute,
  onSendBehaviorChange,
  onLiveModeChange,
  onStop,
}: RealtimeVoiceOverlayProps) {
  const { theme } = useUnistyles();
  const { t } = useTranslation();
  const { volume, isSpeaking } = useVoiceTelemetry();
  const isCompact = useIsCompactFormFactor();
  const muteButtonStyle = useMemo(
    () => [
      styles.actionButton,
      isMuted ? styles.muteButtonMuted : styles.muteButton,
      isSwitching ? styles.buttonDisabled : undefined,
    ],
    [isMuted, isSwitching],
  );
  const stopButtonStyle = useMemo(
    () => [styles.actionButton, styles.stopButton, isSwitching ? styles.buttonDisabled : undefined],
    [isSwitching],
  );
  const sendBehaviorOptions = useMemo(
    () => [
      {
        value: "interrupt" as const,
        label: t("settings.general.defaultSend.options.interrupt"),
      },
      {
        value: "queue" as const,
        label: t("settings.general.defaultSend.options.queue"),
      },
    ],
    [t],
  );
  const liveModeOptions = useMemo(
    () => [
      { value: "relay" as const, label: t("realtimeVoice.live.modes.relay") },
      { value: "assistant" as const, label: t("realtimeVoice.live.modes.assistant") },
    ],
    [t],
  );

  const agentName = useAgentName(agentServerId, agentId);
  const providerName =
    liveProvider === "grok" ? t("realtimeVoice.live.titleGrok") : t("realtimeVoice.live.title");
  const stateKey = liveStateKey(liveStatus, relayHold, isAssistantSpeaking);
  const liveStateLabel = stateKey ? t(stateKey) : null;
  // A phone cannot fit the label, the meter, the mode switch and the buttons on one row, so a
  // live session there stacks the status and switch above the meter and buttons.
  const modeSwitch = liveStatus !== null && onLiveModeChange ? onLiveModeChange : null;
  const isStacked = isCompact && modeSwitch !== null;

  const label = liveStateLabel ? (
    <View
      style={isStacked ? styles.liveLabelStacked : styles.liveLabel}
      testID="realtime-voice-live-label"
    >
      <View style={styles.liveTitleRow}>
        <Text style={styles.liveTitle} numberOfLines={1}>
          {agentName ?? providerName}
        </Text>
        {liveStartedAt === null ? null : <CallTimer startedAt={liveStartedAt} />}
        <RecordingSign />
      </View>
      <View style={styles.liveStateRow}>
        {liveStatus === "asking_agent" ? (
          <LoadingSpinner size={12} color={theme.colors.foregroundMuted} />
        ) : null}
        <Text style={styles.liveState} numberOfLines={1}>
          {agentName ? `${providerName} · ${liveStateLabel}` : liveStateLabel}
        </Text>
      </View>
    </View>
  ) : null;

  const meter = (
    <View style={styles.meterContainer}>
      <VolumeMeter
        volume={volume}
        isMuted={isMuted}
        isSpeaking={isSpeaking}
        orientation="horizontal"
      />
    </View>
  );

  let modeControl: ReactNode = null;
  if (liveStatus === null) {
    modeControl = (
      <View style={styles.modeContainer}>
        <SegmentedControl
          size="sm"
          value={sendBehavior}
          onValueChange={onSendBehaviorChange}
          options={sendBehaviorOptions}
        />
      </View>
    );
  } else if (modeSwitch) {
    modeControl = (
      <View style={styles.modeContainer} testID="realtime-voice-live-mode">
        <SegmentedControl
          size="sm"
          value={liveMode}
          onValueChange={modeSwitch}
          options={liveModeOptions}
        />
      </View>
    );
  }

  const actions = (
    <View style={styles.actionsContainer}>
      {liveStatus === null ? null : <SwitchBackButton isDisabled={isSwitching} />}
      <Pressable
        onPress={onToggleMute}
        disabled={isSwitching}
        accessibilityRole="button"
        accessibilityLabel={
          isMuted ? t("realtimeVoice.actions.unmute") : t("realtimeVoice.actions.mute")
        }
        style={muteButtonStyle}
      >
        {isMuted ? (
          <MicOff size={theme.iconSize.lg} color={theme.colors.palette.white} strokeWidth={2.5} />
        ) : (
          <Mic size={theme.iconSize.lg} color={theme.colors.foreground} strokeWidth={2.5} />
        )}
      </Pressable>

      <Pressable
        onPress={onStop}
        disabled={isSwitching}
        accessibilityRole="button"
        accessibilityLabel={
          liveStatus === null
            ? t("realtimeVoice.actions.stop")
            : t("realtimeVoice.actions.stopLive")
        }
        style={stopButtonStyle}
      >
        {isSwitching ? (
          <LoadingSpinner size="small" color={theme.colors.palette.white} />
        ) : (
          <Square
            size={theme.iconSize.lg}
            color={theme.colors.palette.white}
            fill={theme.colors.palette.white}
            strokeWidth={2.5}
          />
        )}
      </Pressable>
    </View>
  );

  if (isStacked) {
    return (
      <View style={styles.stackedContainer}>
        <View style={styles.stackedRow}>
          {label}
          {modeControl}
        </View>
        <View style={styles.stackedRow}>
          {meter}
          {actions}
        </View>
      </View>
    );
  }

  return (
    <View style={styles.container}>
      {label}
      {meter}
      {modeControl}
      {actions}
    </View>
  );
}

const styles = StyleSheet.create((theme) => ({
  container: {
    flexDirection: "row",
    alignItems: "center",
    width: "100%",
    minHeight: FOOTER_HEIGHT,
    paddingVertical: OVERLAY_VERTICAL_PADDING,
    gap: theme.spacing[2],
  },
  stackedContainer: {
    width: "100%",
    gap: theme.spacing[2],
    paddingVertical: theme.spacing[2],
  },
  stackedRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[2],
  },
  liveLabel: {
    flexShrink: 1,
    maxWidth: "40%",
    justifyContent: "center",
  },
  liveLabelStacked: {
    flex: 1,
    minWidth: 0,
    justifyContent: "center",
  },
  liveTitleRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[2],
  },
  recordingSign: {
    justifyContent: "center",
    paddingHorizontal: theme.spacing[1],
  },
  recordingDot: {
    width: 7,
    height: 7,
    borderRadius: theme.borderRadius.full,
    backgroundColor: theme.colors.destructive,
    opacity: 0.8,
  },
  recordingDotOff: {
    width: 7,
    height: 7,
    borderRadius: theme.borderRadius.full,
    borderWidth: theme.borderWidth[1],
    borderColor: theme.colors.foregroundMuted,
  },
  callTimer: {
    color: theme.colors.foregroundMuted,
    fontSize: theme.fontSize.sm,
    fontVariant: ["tabular-nums"],
  },
  liveTitle: {
    color: theme.colors.foreground,
    fontSize: theme.fontSize.sm,
    fontWeight: theme.fontWeight.normal,
  },
  liveStateRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[1],
  },
  liveState: {
    flexShrink: 1,
    color: theme.colors.foregroundMuted,
    fontSize: theme.fontSize.sm,
  },
  meterContainer: {
    flex: 1,
    minWidth: 0,
    justifyContent: "center",
  },
  modeContainer: {
    flexShrink: 0,
  },
  actionsContainer: {
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[1],
    flexShrink: 0,
  },
  actionButton: {
    width: OVERLAY_BUTTON_SIZE,
    height: OVERLAY_BUTTON_SIZE,
    borderRadius: OVERLAY_BUTTON_SIZE / 2,
    alignItems: "center",
    justifyContent: "center",
  },
  switchBackButton: {
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[1],
    maxWidth: 132,
    height: OVERLAY_BUTTON_SIZE,
    paddingHorizontal: theme.spacing[2],
    borderRadius: OVERLAY_BUTTON_SIZE / 2,
    backgroundColor: theme.colors.surface2,
  },
  switchBackName: {
    flexShrink: 1,
    color: theme.colors.foregroundMuted,
    fontSize: theme.fontSize.sm,
  },
  muteButton: {
    backgroundColor: theme.colors.surface2,
  },
  muteButtonMuted: {
    backgroundColor: theme.colors.destructive,
  },
  stopButton: {
    backgroundColor: theme.colors.destructive,
  },
  buttonDisabled: {
    opacity: 0.5,
  },
}));
