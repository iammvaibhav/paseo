import { useCallback } from "react";
import { useTranslation } from "react-i18next";
import { Text, View } from "react-native";
import { StyleSheet, withUnistyles } from "react-native-unistyles";
import AudioLines from "lucide-react-native/icons/audio-lines";
import Mic from "lucide-react-native/icons/mic";
import MicOff from "lucide-react-native/icons/mic-off";
import Square from "lucide-react-native/icons/square";
import {
  liveStateKey,
  RecordingSign,
  SwitchBackButton,
  useAgentName,
} from "@/components/realtime-voice-overlay";
import { ToolbarButton } from "@/components/ui/pane-content-toolbar";
import { PressHighlight } from "@/components/ui/press-highlight";
import { useVoiceOptional } from "@/contexts/voice-context";
import { showCallAgent } from "@/voice/screen";

/**
 * In the chat of any agent but the one on the voice call: whom the user is talking to. Looking at
 * another chat does not move the call; a tap on the name goes to the one it is with.
 */
export function VoiceCallStrip({ serverId, agentId }: { serverId: string; agentId: string }) {
  const { t } = useTranslation();
  const voice = useVoiceOptional();
  const callServerId = voice?.activeServerId ?? null;
  const callAgentId = voice?.activeAgentId ?? null;
  const name = useAgentName(callServerId, callAgentId);
  const showAgent = useCallback(() => {
    if (callServerId && callAgentId) {
      showCallAgent({ serverId: callServerId, agentId: callAgentId });
    }
  }, [callAgentId, callServerId]);
  const stopVoice = voice?.stopVoice;
  const endCall = useCallback(() => {
    void stopVoice?.().catch((error: unknown) => {
      console.error("[VoiceCallStrip] Failed to end the call:", error);
    });
  }, [stopVoice]);
  const isSwitching = voice?.isVoiceSwitching === true;
  if (!voice?.isVoiceMode || voice.liveStatus === null) return null;
  if (voice.isVoiceModeForAgent(serverId, agentId)) return null;
  const stateKey = liveStateKey(voice.liveStatus, voice.relayHold, voice.phase === "playing");
  const label = name ?? t("realtimeVoice.live.title");
  return (
    <View style={styles.strip} testID="voice-call-strip">
      <PressHighlight
        onPress={showAgent}
        accessibilityRole="button"
        accessibilityLabel={t("realtimeVoice.switchBack.show", { name: label })}
        style={styles.agent}
        testID="voice-call-strip-agent"
      >
        <CallIcon />
        <Text style={styles.name} numberOfLines={1}>
          {label}
        </Text>
        <Text style={styles.state} numberOfLines={1}>
          {stateKey ? t(stateKey) : ""}
        </Text>
      </PressHighlight>
      <RecordingSign />
      <SwitchBackButton isDisabled={isSwitching} />
      <ToolbarButton
        size="large"
        onPress={voice.toggleMute}
        disabled={isSwitching}
        label={voice.isMuted ? t("realtimeVoice.actions.unmute") : t("realtimeVoice.actions.mute")}
      >
        {voice.isMuted ? <MutedIcon /> : <MicIcon />}
      </ToolbarButton>
      <ToolbarButton
        size="large"
        onPress={endCall}
        disabled={isSwitching}
        label={t("realtimeVoice.actions.stopLive")}
      >
        <EndIcon />
      </ToolbarButton>
    </View>
  );
}

const CallIcon = withUnistyles(AudioLines, (theme) => ({
  size: theme.iconSize.sm,
  color: theme.colors.foreground,
}));
const MicIcon = withUnistyles(Mic, (theme) => ({
  size: theme.iconSize.sm,
  color: theme.colors.foreground,
}));
const MutedIcon = withUnistyles(MicOff, (theme) => ({
  size: theme.iconSize.sm,
  color: theme.colors.destructive,
}));
const EndIcon = withUnistyles(Square, (theme) => ({
  size: theme.iconSize.sm,
  color: theme.colors.destructive,
  fill: theme.colors.destructive,
}));

const styles = StyleSheet.create((theme) => ({
  strip: {
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[1],
    minHeight: 44,
    paddingLeft: theme.spacing[3],
    paddingRight: theme.spacing[1],
    borderRadius: theme.borderRadius.lg,
    borderWidth: theme.borderWidth[1],
    borderColor: theme.colors.border,
    backgroundColor: theme.colors.surface1,
  },
  agent: {
    flex: 1,
    minWidth: 0,
    alignSelf: "stretch",
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[2],
  },
  name: {
    flexShrink: 1,
    color: theme.colors.foreground,
    fontSize: theme.fontSize.sm,
  },
  state: {
    flexShrink: 2,
    color: theme.colors.foregroundMuted,
    fontSize: theme.fontSize.sm,
  },
}));
