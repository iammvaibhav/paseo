import { LoadingSpinner } from "@/components/ui/loading-spinner";
import { SegmentedControl } from "@/components/ui/segmented-control";
import { useMemo } from "react";
import { useTranslation } from "react-i18next";
import { Pressable, Text, View } from "react-native";
import { StyleSheet, useUnistyles } from "react-native-unistyles";
import { Mic, MicOff, Square } from "lucide-react-native";
import { FOOTER_HEIGHT } from "@/constants/layout";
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
  isSwitching: boolean;
  sendBehavior: VoiceSendBehavior;
  onToggleMute: () => void;
  onSendBehaviorChange: (sendBehavior: VoiceSendBehavior) => void | Promise<void>;
  onStop: () => void;
}

const OVERLAY_BUTTON_SIZE = 44;
const OVERLAY_VERTICAL_PADDING = (FOOTER_HEIGHT - OVERLAY_BUTTON_SIZE) / 2;

export function RealtimeVoiceOverlay({
  liveStatus,
  isAssistantSpeaking,
  isMuted,
  isSwitching,
  sendBehavior,
  onToggleMute,
  onSendBehaviorChange,
  onStop,
}: RealtimeVoiceOverlayProps) {
  const { theme } = useUnistyles();
  const { t } = useTranslation();
  const { volume, isSpeaking } = useVoiceTelemetry();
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

  let liveStateLabel: string | null = null;
  if (liveStatus === "asking_agent") liveStateLabel = t("realtimeVoice.live.askingAgent");
  else if (liveStatus === "reconnecting") liveStateLabel = t("realtimeVoice.live.reconnecting");
  else if (liveStatus === "ready") {
    liveStateLabel = isAssistantSpeaking
      ? t("realtimeVoice.live.speaking")
      : t("realtimeVoice.live.listening");
  }

  return (
    <View style={styles.container}>
      {liveStateLabel ? (
        <View style={styles.liveLabel} testID="realtime-voice-live-label">
          <Text style={styles.liveTitle} numberOfLines={1}>
            {t("realtimeVoice.live.title")}
          </Text>
          <Text style={styles.liveState} numberOfLines={1}>
            {liveStateLabel}
          </Text>
        </View>
      ) : null}
      <View style={styles.meterContainer}>
        <VolumeMeter
          volume={volume}
          isMuted={isMuted}
          isSpeaking={isSpeaking}
          orientation="horizontal"
        />
      </View>

      {liveStatus === null ? (
        <View style={styles.modeContainer}>
          <SegmentedControl
            size="sm"
            value={sendBehavior}
            onValueChange={onSendBehaviorChange}
            options={sendBehaviorOptions}
          />
        </View>
      ) : null}

      <View style={styles.actionsContainer}>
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
  liveLabel: {
    flexShrink: 1,
    maxWidth: "40%",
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
