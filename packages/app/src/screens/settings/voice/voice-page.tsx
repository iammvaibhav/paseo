import { useCallback, useState } from "react";
import { View } from "react-native";
import { useTranslation } from "react-i18next";
import type { TFunction } from "i18next";
import { StyleSheet } from "react-native-unistyles";
import type { SpeechSettings, SpeechSettingsPatch } from "@getpaseo/protocol/speech/rpc-schemas";
import { outputMute } from "@/audio/output-mute";
import {
  SettingsCard,
  SettingsDetailRow,
  SettingsRow,
  SettingsSection,
  SettingsSelect,
} from "@/components/settings";
import { Alert } from "@/components/ui/alert";
import { LoadingSpinner } from "@/components/ui/loading-spinner";
import { SegmentedControl, type SegmentedControlOption } from "@/components/ui/segmented-control";
import { Switch } from "@/components/ui/switch";
import { useToast } from "@/contexts/toast-api-context";
import { useDaemonConfig } from "@/hooks/use-daemon-config";
import { useAppSettings } from "@/hooks/use-settings";
import { useHostFeature } from "@/runtime/host-features";
import { useHostRuntimeIsConnected } from "@/runtime/host-runtime";
import { HostOfflineConnectionBanner } from "@/screens/settings/host-page";
import { MuteAudioWhileDictatingRow } from "./mute-audio-row";
import { SpeechProviderSheet } from "./speech-provider-sheet";
import { useLocalSpeechModels } from "./use-local-speech-models";
import {
  buildLiveVoiceOptions,
  buildLiveVoicePatch,
  SPEECH_SITE_KIND,
  getSpeechSite,
  type LiveVoiceProvider,
  readLiveVoice,
  summarizeSpeechSite,
  type SpeechSiteId,
  type SpeechSiteSummary,
} from "./voice-settings";

type SavePatch = (patch: SpeechSettingsPatch) => Promise<unknown>;
const LIVE_VOICE_PROVIDERS: SegmentedControlOption<LiveVoiceProvider>[] = [
  { value: "gemini", label: "Gemini" },
  { value: "grok", label: "Grok" },
];
const EMPTY_ENV_OVERRIDES: Record<string, string> = {};

// The sheet mounts fresh for every open; `openCount` keys each mount.
interface OpenSheet {
  siteId: SpeechSiteId;
  visible: boolean;
  openCount: number;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export function HostVoicePage({ serverId }: { serverId: string }) {
  const { t } = useTranslation();
  const toast = useToast();
  const isConnected = useHostRuntimeIsConnected(serverId);
  const supported = useHostFeature(serverId, "speechSettings");
  const { config, patchConfig } = useDaemonConfig(serverId);
  const { settings: appSettings, updateSettings: updateAppSettings } = useAppSettings();
  const localModels = useLocalSpeechModels(serverId);
  const { refresh: refreshModels } = localModels;
  const [sheet, setSheet] = useState<OpenSheet | null>(null);

  // Selecting a model changes which models are in use, so the catalog is re-read after a save.
  const save = useCallback<SavePatch>(
    async (patch) => {
      const updated = await patchConfig({ features: patch });
      if (!updated) {
        throw new Error(t("workspace.terminal.hostDisconnected"));
      }
      refreshModels();
    },
    [patchConfig, refreshModels, t],
  );
  const saveSwitch = useCallback(
    (patch: SpeechSettingsPatch) => {
      save(patch).catch((error: unknown) => {
        toast.error(`${t("settings.voice.saveError")}: ${errorMessage(error)}`);
      });
    },
    [save, t, toast],
  );
  const setDictationEnabled = useCallback(
    (enabled: boolean) => saveSwitch({ dictation: { enabled } }),
    [saveSwitch],
  );
  const setMuteAudioWhileDictating = useCallback(
    (enabled: boolean) => {
      updateAppSettings({ muteAudioWhileDictating: enabled }).catch((error: unknown) => {
        toast.error(`${t("settings.voice.saveError")}: ${errorMessage(error)}`);
      });
    },
    [t, toast, updateAppSettings],
  );
  const setVoiceModeEnabled = useCallback(
    (enabled: boolean) => saveSwitch({ voiceMode: { enabled } }),
    [saveSwitch],
  );
  const openSheet = useCallback((siteId: SpeechSiteId) => {
    setSheet((current) => ({
      siteId,
      visible: true,
      openCount: (current?.openCount ?? 0) + 1,
    }));
  }, []);
  const closeSheet = useCallback(() => {
    setSheet((current) => (current ? { ...current, visible: false } : null));
  }, []);
  const dismissSheet = useCallback(() => setSheet(null), []);

  const features = config?.features;
  if (!features || (isConnected && !supported)) {
    let unavailableContent: React.ReactNode;
    if (!isConnected) {
      unavailableContent = (
        <HostOfflineConnectionBanner
          serverId={serverId}
          showFallback
          size="md"
          title={t("settings.voice.offline")}
          testID="voice-offline-alert"
        />
      );
    } else if (!supported) {
      unavailableContent = (
        <Alert size="md" variant="warning" title={t("settings.voice.updateHost")} />
      );
    } else {
      unavailableContent = (
        <View style={styles.loading}>
          <LoadingSpinner size="large" color={styles.spinnerColor.color} />
        </View>
      );
    }
    return (
      <HostVoiceUnavailableView
        isSupported={outputMute.isSupported}
        muteAudioWhileDictating={appSettings.muteAudioWhileDictating}
        onChangeMuteAudio={setMuteAudioWhileDictating}
      >
        {unavailableContent}
      </HostVoiceUnavailableView>
    );
  }
  const isOffline = !isConnected;
  const envOverrides = config?.envOverrides ?? EMPTY_ENV_OVERRIDES;
  const siteRow = (siteId: SpeechSiteId, label: string) => (
    <SpeechSiteRow
      siteId={siteId}
      label={label}
      summary={summarizeSpeechSite({
        siteId,
        site: getSpeechSite(features, siteId),
        envOverrides,
        localModels: localModels.models,
      })}
      disabled={isOffline}
      onOpen={openSheet}
    />
  );
  const speakingSummary = summarizeSpeechSite({
    siteId: "voiceMode.tts",
    site: getSpeechSite(features, "voiceMode.tts"),
    envOverrides,
    localModels: localModels.models,
  });
  const isSpeakingDiscontinued =
    speakingSummary.kind === "openai" && speakingSummary.discontinuedTts;
  const sheetSite = sheet ? getSpeechSite(features, sheet.siteId) : null;

  return (
    <View testID="voice-settings">
      <HostOfflineConnectionBanner
        serverId={serverId}
        showFallback={isOffline}
        title={t("settings.voice.offline")}
        testID="voice-offline-alert"
      />
      <SettingsSection title={t("settings.voice.dictation.title")} testID="voice-dictation">
        <VoiceDictationCard
          dictationEnabled={features.dictation.enabled}
          dictationEnvVar={envOverrides["features.dictation.enabled"]}
          onChangeDictation={setDictationEnabled}
          disabled={isOffline}
          isMuteAudioSupported={outputMute.isSupported}
          muteAudioWhileDictating={appSettings.muteAudioWhileDictating}
          onChangeMuteAudio={setMuteAudioWhileDictating}
        >
          {siteRow("dictation.stt", t("settings.voice.sites.dictationStt"))}
        </VoiceDictationCard>
      </SettingsSection>
      <SettingsSection
        title={t("settings.voice.voiceMode.title")}
        info={t("settings.voice.voiceMode.info")}
        testID="voice-voice-mode"
      >
        <SettingsCard>
          <FeatureSwitchRow
            label={t("settings.voice.voiceMode.enabled")}
            hint={t("settings.voice.voiceMode.enabledHint")}
            envVar={envOverrides["features.voiceMode.enabled"]}
            value={features.voiceMode.enabled}
            disabled={isOffline}
            onChange={setVoiceModeEnabled}
          />
          {siteRow("voiceMode.stt", t("settings.voice.sites.voiceModeStt"))}
          {siteRow("voiceMode.tts", t("settings.voice.sites.voiceModeTts"))}
        </SettingsCard>
        {isSpeakingDiscontinued ? (
          <View style={styles.sectionWarning}>
            <Alert
              size="md"
              variant="warning"
              title={t("settings.voice.openai.ttsDiscontinued")}
              testID="voice-tts-discontinued-alert"
            />
          </View>
        ) : null}
      </SettingsSection>
      {features.liveVoice ? (
        <LiveVoiceSection settings={features.liveVoice} onChange={saveSwitch} />
      ) : null}
      {sheet && sheetSite ? (
        <SpeechProviderSheet
          key={sheet.openCount}
          title={siteLabel(t, sheet.siteId)}
          siteId={sheet.siteId}
          site={sheetSite}
          envOverrides={envOverrides}
          localModels={localModels}
          isOffline={isOffline}
          visible={sheet.visible}
          onClose={closeSheet}
          onDismiss={dismissSheet}
          save={save}
        />
      ) : null}
    </View>
  );
}

function LiveVoiceSection({
  settings,
  onChange,
}: {
  settings: NonNullable<SpeechSettings["liveVoice"]>;
  onChange: (patch: SpeechSettingsPatch) => void;
}) {
  const { t } = useTranslation();
  const { provider, voice } = readLiveVoice(settings);
  const setProvider = useCallback(
    (next: LiveVoiceProvider) => onChange({ liveVoice: { provider: next } }),
    [onChange],
  );
  const setVoice = useCallback(
    (next: string) => onChange(buildLiveVoicePatch(provider, next)),
    [onChange, provider],
  );
  const setRecordCalls = useCallback(
    (recordCalls: boolean) => onChange({ liveVoice: { recordCalls } }),
    [onChange],
  );
  return (
    <SettingsSection
      title={t("settings.voice.liveVoice.title")}
      info={t("settings.voice.liveVoice.info")}
      testID="voice-live-voice"
    >
      <SettingsCard>
        <SettingsRow
          label={t("settings.voice.liveVoice.provider")}
          hint={
            provider === "grok"
              ? t("settings.voice.liveVoice.grokHint")
              : t("settings.voice.liveVoice.geminiHint")
          }
        >
          <SegmentedControl
            size="sm"
            value={provider}
            onValueChange={setProvider}
            options={LIVE_VOICE_PROVIDERS}
            testID="voice-live-provider"
          />
        </SettingsRow>
        <SettingsSelect
          label={t("settings.voice.voice")}
          hint={t("settings.voice.liveVoice.voiceHint")}
          value={voice}
          options={buildLiveVoiceOptions(provider, voice)}
          onValueChange={setVoice}
          testID="voice-live-voice-select"
        />
        {settings.recordCalls === undefined ? null : (
          <SettingsRow
            label={t("settings.voice.liveVoice.recordCalls")}
            hint={t("settings.voice.liveVoice.recordCallsHint")}
          >
            <Switch
              value={settings.recordCalls}
              onValueChange={setRecordCalls}
              accessibilityLabel={t("settings.voice.liveVoice.recordCalls")}
              testID="voice-live-record-calls"
            />
          </SettingsRow>
        )}
      </SettingsCard>
    </SettingsSection>
  );
}

export function VoiceDictationCard({
  dictationEnabled,
  dictationEnvVar,
  onChangeDictation,
  disabled = false,
  isMuteAudioSupported,
  muteAudioWhileDictating,
  onChangeMuteAudio,
  children,
}: {
  dictationEnabled: boolean;
  dictationEnvVar: string | undefined;
  onChangeDictation: (value: boolean) => void;
  disabled?: boolean;
  isMuteAudioSupported: boolean;
  muteAudioWhileDictating: boolean;
  onChangeMuteAudio: (value: boolean) => void;
  children: React.ReactNode;
}) {
  const { t } = useTranslation();
  return (
    <SettingsCard testID="voice-dictation-card">
      <FeatureSwitchRow
        label={t("settings.voice.dictation.enabled")}
        hint={t("settings.voice.dictation.enabledHint")}
        envVar={dictationEnvVar}
        value={dictationEnabled}
        disabled={disabled}
        onChange={onChangeDictation}
      />
      {isMuteAudioSupported ? (
        <MuteAudioWhileDictatingRow value={muteAudioWhileDictating} onChange={onChangeMuteAudio} />
      ) : null}
      {children}
    </SettingsCard>
  );
}

export function HostVoiceUnavailableView({
  isSupported,
  muteAudioWhileDictating,
  onChangeMuteAudio,
  children,
}: {
  isSupported: boolean;
  muteAudioWhileDictating: boolean;
  onChangeMuteAudio: (value: boolean) => void;
  children: React.ReactNode;
}) {
  const { t } = useTranslation();
  return (
    <View testID="voice-settings">
      {isSupported ? (
        <SettingsSection title={t("settings.voice.dictation.title")} testID="voice-dictation">
          <SettingsCard>
            <MuteAudioWhileDictatingRow
              value={muteAudioWhileDictating}
              onChange={onChangeMuteAudio}
            />
          </SettingsCard>
        </SettingsSection>
      ) : null}
      {children}
    </View>
  );
}

function siteLabel(t: TFunction, siteId: SpeechSiteId): string {
  switch (siteId) {
    case "dictation.stt":
      return t("settings.voice.sites.dictationStt");
    case "voiceMode.stt":
      return t("settings.voice.sites.voiceModeStt");
    case "voiceMode.tts":
      return t("settings.voice.sites.voiceModeTts");
  }
}

function FeatureSwitchRow({
  label,
  hint,
  envVar,
  value,
  disabled = false,
  onChange,
}: {
  label: string;
  hint: string;
  envVar: string | undefined;
  value: boolean;
  disabled?: boolean;
  onChange: (value: boolean) => void;
}) {
  const { t } = useTranslation();
  return (
    <SettingsRow label={label} hint={envVar ? t("settings.voice.setBy", { name: envVar }) : hint}>
      <Switch
        value={value}
        onValueChange={onChange}
        disabled={disabled || Boolean(envVar)}
        accessibilityLabel={label}
      />
    </SettingsRow>
  );
}

function SpeechSiteRow({
  siteId,
  label,
  summary,
  disabled = false,
  onOpen,
}: {
  siteId: SpeechSiteId;
  label: string;
  summary: SpeechSiteSummary;
  disabled?: boolean;
  onOpen: (siteId: SpeechSiteId) => void;
}) {
  const { t } = useTranslation();
  const open = useCallback(() => onOpen(siteId), [onOpen, siteId]);
  const isDiscontinuedTts = summary.kind === "openai" && summary.discontinuedTts;
  return (
    <SettingsDetailRow
      label={label}
      hint={isDiscontinuedTts ? t("settings.voice.openai.ttsDiscontinuedShort") : undefined}
      hintStatus={isDiscontinuedTts ? "error" : undefined}
      summary={summaryLabel(t, siteId, summary)}
      disabled={disabled}
      onPress={open}
      testID={`voice-site-${siteId}`}
    />
  );
}

function summaryLabel(t: TFunction, siteId: SpeechSiteId, summary: SpeechSiteSummary): string {
  switch (summary.kind) {
    case "local":
      return summary.model
        ? `${t("settings.voice.providers.local")} · ${summary.model}`
        : t("settings.voice.providers.local");
    case "openai":
      if (SPEECH_SITE_KIND[siteId] === "tts") {
        const providerLabel = t("settings.voice.providers.openaiCompatible");
        const detail = summary.discontinuedTts
          ? t("settings.voice.openai.ttsServerUrlRequiredSummary")
          : summary.model;
        return `${providerLabel} · ${detail}`;
      }
      return `${t("settings.voice.providers.openai")} · ${
        summary.missingKey ? t("settings.voice.openai.missingKey") : summary.model
      }`;
    case "unknown":
      return t("settings.voice.unknownProvider", { provider: summary.provider });
  }
}

const styles = StyleSheet.create((theme) => ({
  sectionWarning: {
    marginTop: theme.spacing[3],
  },
  loading: {
    paddingVertical: theme.spacing[8],
    alignItems: "center",
  },
  spinnerColor: {
    color: theme.colors.foregroundMuted,
  },
}));
