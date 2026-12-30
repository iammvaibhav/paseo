import { useCallback, useMemo, useState } from "react";
import { View } from "react-native";
import { StyleSheet } from "react-native-unistyles";
import { CombinedModelSelector } from "@/components/combined-model-selector";
import { Button } from "@/components/ui/button";
import { Switch } from "@/components/ui/switch";
import { SettingsCard, SettingsRow, SettingsSection } from "@/components/settings";
import { SettingsRowTitle } from "@/components/settings/row-label";
import { FormTextInput } from "@/components/ui/form-field";
import { useDaemonConfig } from "@/hooks/use-daemon-config";
import { useProvidersSnapshot } from "@/hooks/use-providers-snapshot";
import { buildSelectableProviderSelectorProviders } from "@/provider-selection/provider-selection";
import { useHostFeature } from "@/runtime/host-features";
import { useHostRuntimeIsConnected } from "@/runtime/host-runtime";
import type { AgentProvider } from "@getpaseo/protocol/agent-types";

function resolveSelectedModel(
  providerValue?: string,
  modelValue?: string,
): { provider: string; model: string } {
  if (providerValue && modelValue) {
    const rawModel = modelValue.startsWith(`${providerValue}/`)
      ? modelValue.slice(providerValue.length + 1)
      : modelValue;
    return { provider: providerValue, model: rawModel };
  }
  if (!modelValue) return { provider: providerValue ?? "", model: "" };
  const separator = modelValue.indexOf("/");
  return separator > 0
    ? { provider: modelValue.slice(0, separator), model: modelValue.slice(separator + 1) }
    : { provider: providerValue ?? "", model: modelValue };
}

export function AiReviewerSection({ serverId }: { serverId: string }) {
  const isConnected = useHostRuntimeIsConnected(serverId);
  const isSupported = useHostFeature(serverId, "aiReviewer");
  const { config, patchConfig } = useDaemonConfig(serverId);
  const { entries, isLoading } = useProvidersSnapshot(serverId, { enabled: isConnected });
  const [policyDraft, setPolicyDraft] = useState<string | null>(null);

  const enabled = config?.aiReviewer?.enabled === true;
  const selected = resolveSelectedModel(config?.aiReviewer?.provider, config?.aiReviewer?.model);
  const providers = useMemo(
    () =>
      buildSelectableProviderSelectorProviders(entries, {
        selectedProvider: selected.provider || null,
      }),
    [entries, selected.provider],
  );
  const policy = config?.aiReviewer?.policy ?? "";
  const currentPolicyText = policyDraft ?? policy;
  const hasPolicyChanges = policyDraft !== null && policyDraft !== policy;

  const patchReviewer = useCallback(
    (updates: { enabled?: boolean; provider?: string; model?: string; policy?: string }) => {
      if (!isConnected) return;
      void patchConfig({ aiReviewer: { ...config?.aiReviewer, ...updates } });
    },
    [config?.aiReviewer, isConnected, patchConfig],
  );

  const handleEnabledChange = useCallback(
    (next: boolean) => {
      patchReviewer({ enabled: next });
    },
    [patchReviewer],
  );

  const handleModel = useCallback(
    (provider: AgentProvider, model: string) => {
      patchReviewer({ provider, model: `${provider}/${model}` });
    },
    [patchReviewer],
  );

  const handleClearModel = useCallback(() => {
    patchReviewer({ provider: "", model: "" });
  }, [patchReviewer]);

  const handlePolicyBlur = useCallback(() => {
    if (policyDraft !== null && policyDraft !== policy) {
      patchReviewer({ policy: policyDraft });
    }
    setPolicyDraft(null);
  }, [patchReviewer, policy, policyDraft]);

  const handlePolicySave = useCallback(() => {
    if (policyDraft !== null && policyDraft !== policy) {
      patchReviewer({ policy: policyDraft });
    }
    setPolicyDraft(null);
  }, [patchReviewer, policy, policyDraft]);

  const handlePolicyClear = useCallback(() => {
    setPolicyDraft("");
    patchReviewer({ policy: "" });
  }, [patchReviewer]);

  if (!isSupported) return null;

  return (
    <SettingsSection title="AI reviewer">
      <SettingsCard testID="host-page-ai-reviewer-card">
        <SettingsRow
          label="AI reviewer"
          hint="Review permission requests automatically on this host. It is off by default."
        >
          <Switch
            disabled={!isConnected}
            value={enabled}
            onValueChange={handleEnabledChange}
            accessibilityLabel="Enable AI reviewer"
            testID="host-page-ai-reviewer-enabled"
          />
        </SettingsRow>

        <SettingsRow label="Reviewer model" hint="Choose a configured provider and model">
          <View style={styles.modelSelectorSlot}>
            <View style={styles.modelSelectorField}>
              <CombinedModelSelector
                providers={providers}
                selectedProvider={selected.provider}
                selectedModel={selected.model}
                onSelect={handleModel}
                isLoading={isLoading}
                disabled={!isConnected || providers.length === 0}
                serverId={serverId}
                triggerFill
              />
            </View>
            {selected.model ? (
              <Button
                variant="ghost"
                size="sm"
                disabled={!isConnected}
                onPress={handleClearModel}
                accessibilityLabel="Clear reviewer model"
                testID="host-page-ai-reviewer-model-clear"
              >
                Clear
              </Button>
            ) : null}
          </View>
        </SettingsRow>

        <View style={styles.policyRow}>
          <SettingsRowTitle label="Policy" />
          <FormTextInput
            multiline
            numberOfLines={4}
            key={policy}
            accessibilityLabel="AI reviewer policy"
            initialValue={currentPolicyText}
            editable={isConnected}
            onChangeText={setPolicyDraft}
            onBlur={handlePolicyBlur}
            placeholder="Escalate actions that could lose data or expose secrets."
            testID="host-page-ai-reviewer-policy"
          />
          <View style={styles.policyActions}>
            <Button
              variant="ghost"
              size="sm"
              onPress={handlePolicyClear}
              disabled={!isConnected || currentPolicyText.length === 0}
              testID="host-page-ai-reviewer-policy-clear"
            >
              Clear policy
            </Button>
            {hasPolicyChanges ? (
              <Button
                variant="default"
                size="sm"
                disabled={!isConnected}
                onPress={handlePolicySave}
                testID="host-page-ai-reviewer-policy-save"
              >
                Save
              </Button>
            ) : null}
          </View>
        </View>
      </SettingsCard>
    </SettingsSection>
  );
}

const styles = StyleSheet.create((theme) => ({
  modelSelectorSlot: {
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[2],
  },
  modelSelectorField: {
    minWidth: 200,
    maxWidth: 320,
    flexShrink: 1,
  },
  policyRow: {
    paddingVertical: theme.spacing[4],
    paddingHorizontal: theme.spacing[4],
    gap: theme.spacing[2],
  },
  policyActions: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "flex-end",
    gap: theme.spacing[2],
  },
}));
