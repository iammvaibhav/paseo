import { LoadingSpinner } from "@/components/ui/loading-spinner";
import { SegmentedControl } from "@/components/ui/segmented-control";
import { type ReactNode, useMemo } from "react";
import { useTranslation } from "react-i18next";
import { Pressable, Text, View } from "react-native";
import { StyleSheet, useUnistyles } from "react-native-unistyles";
import { Mic, MicOff, Square, Volume2, VolumeX } from "lucide-react-native";
import type { LiveVoiceMode } from "@getpaseo/protocol/messages";
import { FOOTER_HEIGHT, useIsCompactFormFactor } from "@/constants/layout";
import { useVoiceTelemetry } from "@/contexts/voice-context";
import type { VoiceLiveStatus } from "@/voice/voice-runtime";
import { VolumeMeter } from "./volume-meter";

type VoiceSendBehavior = "interrupt" | "queue";

interface RealtimeVoiceOverlayProps {
  /** Set while the session runs on Gemini Live; null for the classic voice pipeline. */
  liveStatus: VoiceLiveStatus | null;
  /** The voice model is audibly talking. */
  isAssistantSpeaking: boolean;
  isMuted: boolean;
  isSpeakerMuted: boolean;
  isSwitching: boolean;
  sendBehavior: VoiceSendBehavior;
  liveMode: LiveVoiceMode;
  onToggleMute: () => void;
  onToggleSpeakerMute: () => void;
  onSendBehaviorChange: (sendBehavior: VoiceSendBehavior) => void | Promise<void>;
  /** Set when the host can switch a live session between relay and assistant. */
  onLiveModeChange?: (mode: LiveVoiceMode) => void;
  onStop: () => void;
}

const OVERLAY_BUTTON_SIZE = 44;
const OVERLAY_VERTICAL_PADDING = (FOOTER_HEIGHT - OVERLAY_BUTTON_SIZE) / 2;

export function RealtimeVoiceOverlay({
  liveStatus,
  isAssistantSpeaking,
  isMuted,
  isSpeakerMuted,
  isSwitching,
  sendBehavior,
  liveMode,
  onToggleMute,
  onToggleSpeakerMute,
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
  const speakerButtonStyle = useMemo(
    () => [
      styles.actionButton,
      isSpeakerMuted ? styles.muteButtonMuted : styles.muteButton,
      isSwitching ? styles.buttonDisabled : undefined,
    ],
    [isSpeakerMuted, isSwitching],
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

  let liveStateLabel: string | null = null;
  if (liveStatus === "asking_agent") liveStateLabel = t("realtimeVoice.live.waitingForAgent");
  else if (liveStatus === "reconnecting") liveStateLabel = t("realtimeVoice.live.reconnecting");
  else if (liveStatus === "ready") {
    liveStateLabel = isAssistantSpeaking
      ? t("realtimeVoice.live.speaking")
      : t("realtimeVoice.live.listening");
  }
  // A phone cannot fit the label, the meter, the mode switch and three buttons on one row,
  // so a live session there stacks the status and switch above the meter and buttons.
  const modeSwitch = liveStatus !== null && onLiveModeChange ? onLiveModeChange : null;
  const isStacked = isCompact && modeSwitch !== null;

  const label = liveStateLabel ? (
    <View
      style={isStacked ? styles.liveLabelStacked : styles.liveLabel}
      testID="realtime-voice-live-label"
    >
      <Text style={styles.liveTitle} numberOfLines={1}>
        {t("realtimeVoice.live.title")}
      </Text>
      <Text style={styles.liveState} numberOfLines={1}>
        {liveStateLabel}
      </Text>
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
      <Pressable
        onPress={onToggleSpeakerMute}
        disabled={isSwitching}
        accessibilityRole="button"
        accessibilityLabel={
          isSpeakerMuted
            ? t("realtimeVoice.actions.unmuteSpeaker")
            : t("realtimeVoice.actions.muteSpeaker")
        }
        style={speakerButtonStyle}
      >
        {isSpeakerMuted ? (
          <VolumeX size={theme.iconSize.lg} color={theme.colors.palette.white} strokeWidth={2.5} />
        ) : (
          <Volume2 size={theme.iconSize.lg} color={theme.colors.foreground} strokeWidth={2.5} />
        )}
      </Pressable>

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
  liveTitle: {
    color: theme.colors.foreground,
    fontSize: theme.fontSize.sm,
    fontWeight: theme.fontWeight.normal,
  },
  liveState: {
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
