import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import type { AgentProviderDefinition } from "@getpaseo/protocol/provider-manifest";
import type {
  AgentMode,
  AgentModelDefinition,
  AgentProvider,
  ProviderOptions,
  ProviderSnapshotEntry,
} from "@getpaseo/protocol/agent-types";
import { buildProviderDefinitions } from "@/utils/provider-definitions";
import {
  buildSelectableProviderSelectorProviders,
  type ProviderSelectorProvider,
} from "@/provider-selection/provider-selection";
import { filterSelectableModels } from "@/provider-selection/model-catalog";
import { useHostFeature } from "@/runtime/host-features";
import { AI_REVIEW_AGENT_MODE } from "@/composer/agent-controls/mode-control";
import { applyComposerDefaults } from "@/create-agent-preferences/preferences";
import { useDaemonConfig } from "./use-daemon-config";
import { useProvidersSnapshot } from "./use-providers-snapshot";
import {
  useFormPreferences,
  mergeProviderPreferencesWithScope,
  resolveEffectiveFormPreferences,
  type FormPreferenceScope,
} from "./use-form-preferences";
import {
  resolveEffectiveModel,
  buildProviderDefinitionMap,
  buildProviderDefinitionMapForStatuses,
  RESOLVABLE_PROVIDER_STATUSES,
  SELECTABLE_PROVIDER_STATUSES,
  type FormInitialValues,
  type ProviderModelsByProvider,
} from "@/provider-selection/resolve-agent-form";
import { openAgentForm, type AgentFormCatalog } from "@/provider-selection/agent-form-store";
import { useHostRuntimeIsConnected } from "@/runtime/host-runtime";
import type { MaterializedAgentProfile } from "@/agent-profiles";

export type { FormInitialValues } from "@/provider-selection/resolve-agent-form";
export type { FormPreferenceScope } from "./use-form-preferences";

export interface UseAgentFormStateOptions {
  serverId: string | null;
  workingDir: string;
  initialValues?: FormInitialValues;
  isVisible?: boolean;
  isCreateFlow?: boolean;
  /** Workspace/project scope for remembering the last selected model. */
  preferenceScope?: FormPreferenceScope | null;
}

export interface UseAgentFormStateResult {
  selectedServerId: string | null;
  selectedProvider: AgentProvider | null;
  /** The provider as it is now, which a render may not have reached yet. */
  getSelectedProvider: () => AgentProvider | null;
  selectedMode: string;
  setModeFromUser: (modeId: string) => void;
  selectedModel: string;
  setModelFromUser: (modelId: string) => void;
  selectedThinkingOptionId: string;
  setThinkingOptionFromUser: (thinkingOptionId: string, retainedOptions?: ProviderOptions) => void;
  selectedSystemPrompt: string;
  workingDir: string;
  providerDefinitions: AgentProviderDefinition[];
  providerDefinitionMap: Map<AgentProvider, AgentProviderDefinition>;
  agentDefinition?: AgentProviderDefinition;
  allProviderEntries?: ProviderSnapshotEntry[];
  modeOptions: AgentMode[];
  availableModels: AgentModelDefinition[];
  allProviderModels: Map<string, AgentModelDefinition[]>;
  modelSelectorProviders: ProviderSelectorProvider[];
  isAllModelsLoading: boolean;
  isProviderModelsRefreshing: boolean;
  availableThinkingOptions: NonNullable<AgentModelDefinition["thinkingOptions"]>;
  isModelLoading: boolean;
  modelError: string | null;
  refreshProviderModels: (provider?: AgentProvider) => void;
  refetchProviderModelsIfStale: () => void;
  /** `false` when the provider is unknown or not ready. */
  setProviderAndModelFromUser: (provider: AgentProvider, modelId: string) => boolean;
  applyProfileFromUser: (profile: MaterializedAgentProfile) => void;
  clearProviderSelectionFromUser: () => void;
  workingDirIsEmpty: boolean;
}

const EMPTY_CATALOG: AgentFormCatalog = {
  selectableProviders: new Map(),
  models: new Map(),
  providerPreferences: () => undefined,
};

function resolveSelectedProviderModes(input: {
  selectedEntry: ProviderSnapshotEntry | null;
  provider: AgentProvider | null;
  providerDefinitionMap: Map<AgentProvider, AgentProviderDefinition>;
}): AgentMode[] {
  const { selectedEntry, provider, providerDefinitionMap } = input;
  if (selectedEntry?.modes) {
    return selectedEntry.modes;
  }
  if (provider) {
    return providerDefinitionMap.get(provider)?.modes ?? [];
  }
  return [];
}

function buildAllProviderModels(
  snapshotEntries: ProviderSnapshotEntry[] | undefined,
): Map<string, AgentModelDefinition[]> {
  const map = new Map<string, AgentModelDefinition[]>();
  for (const entry of snapshotEntries ?? []) {
    map.set(entry.provider, filterSelectableModels(entry.models ?? []) ?? []);
  }
  return map;
}

function buildProviderModelsByProvider(
  snapshotEntries: ProviderSnapshotEntry[] | undefined,
): ProviderModelsByProvider {
  const map: ProviderModelsByProvider = new Map();
  for (const entry of snapshotEntries ?? []) {
    map.set(
      entry.provider,
      entry.status === "ready" ? filterSelectableModels(entry.models ?? []) : null,
    );
  }
  return map;
}

function buildPreferenceScopeKey(scope: FormPreferenceScope | null | undefined): string {
  const workspaceId = scope?.workspaceId?.trim() || "";
  const projectKey = scope?.projectKey?.trim() || "";
  return `${workspaceId}\n${projectKey}`;
}

export function useAgentFormState(options: UseAgentFormStateOptions): UseAgentFormStateResult {
  const {
    serverId,
    initialValues,
    workingDir,
    isVisible = true,
    isCreateFlow = true,
    preferenceScope = null,
  } = options;

  // Every new composer starts from the host's composer defaults (Flotilla); picks are never
  // remembered. The stored blob still holds option values and, on a host without defaults, the
  // starting selection.
  const {
    preferences,
    isLoading: isStoredPreferencesLoading,
    updatePreferences,
  } = useFormPreferences(serverId);
  const { config: daemonConfig, isLoading: isDaemonConfigLoading } = useDaemonConfig(serverId);
  const composerDefaults = daemonConfig?.composerDefaults;
  const isPreferencesLoading = isStoredPreferencesLoading || isDaemonConfigLoading;
  const preferenceScopeKey = useMemo(
    () => buildPreferenceScopeKey(preferenceScope),
    [preferenceScope],
  );
  const preferenceScopeRef = useRef(preferenceScope);
  useEffect(() => {
    preferenceScopeRef.current = preferenceScope;
  }, [preferenceScope]);
  const effectivePreferences = useMemo(
    () =>
      applyComposerDefaults(
        resolveEffectiveFormPreferences(preferences, preferenceScope),
        composerDefaults,
      ),
    [composerDefaults, preferences, preferenceScope],
  );

  // The store reads what the host offers when a command runs; each render publishes the latest.
  const catalogRef = useRef<AgentFormCatalog>(EMPTY_CATALOG);
  const [formStore] = useState(() => openAgentForm(() => catalogRef.current));
  const { form: formState, resolution } = useSyncExternalStore(
    formStore.subscribe,
    formStore.getState,
    formStore.getState,
  );
  const dispatch = formStore.dispatch;

  const {
    entries: snapshotEntries,
    isLoading: snapshotIsLoading,
    isRefreshing: snapshotIsRefreshing,
    error: snapshotError,
    refresh: refreshSnapshot,
    refetchIfStale: refetchSnapshotIfStale,
  } = useProvidersSnapshot(serverId, { cwd: workingDir });

  const isConnected = useHostRuntimeIsConnected(serverId ?? "");

  const allProviderEntries = useMemo(() => snapshotEntries ?? [], [snapshotEntries]);
  const snapshotProviderDefinitions = useMemo(
    () => buildProviderDefinitions(snapshotEntries),
    [snapshotEntries],
  );
  const snapshotProviderDefinitionMap = useMemo(
    () => buildProviderDefinitionMap(snapshotProviderDefinitions),
    [snapshotProviderDefinitions],
  );
  const snapshotResolvableProviderDefinitionMap = useMemo(
    () =>
      buildProviderDefinitionMapForStatuses({
        snapshotEntries,
        providerDefinitions: snapshotProviderDefinitions,
        statuses: RESOLVABLE_PROVIDER_STATUSES,
      }),
    [snapshotEntries, snapshotProviderDefinitions],
  );
  const snapshotSelectableProviderDefinitionMap = useMemo(() => {
    return buildProviderDefinitionMapForStatuses({
      snapshotEntries,
      providerDefinitions: snapshotProviderDefinitions,
      statuses: SELECTABLE_PROVIDER_STATUSES,
    });
  }, [snapshotEntries, snapshotProviderDefinitions]);
  const snapshotAllProviderModels = useMemo(
    () => buildAllProviderModels(snapshotEntries),
    [snapshotEntries],
  );
  const snapshotProviderModelsByProvider = useMemo(
    () => buildProviderModelsByProvider(snapshotEntries),
    [snapshotEntries],
  );
  const snapshotModelSelectorProviders = useMemo(
    () =>
      buildSelectableProviderSelectorProviders(snapshotEntries, {
        isConnected,
        selectedProvider: formState.provider || null,
      }),
    [snapshotEntries, isConnected, formState.provider],
  );
  const snapshotSelectedEntry = useMemo(
    () =>
      formState.provider
        ? ((snapshotEntries ?? []).find((entry) => entry.provider === formState.provider) ?? null)
        : null,
    [formState.provider, snapshotEntries],
  );
  const snapshotSelectedProviderModels = filterSelectableModels(
    snapshotSelectedEntry?.models ?? null,
  );
  const selectedProviderIsLoading = snapshotSelectedEntry?.status === "loading";
  const snapshotSelectedProviderModes = resolveSelectedProviderModes({
    selectedEntry: snapshotSelectedEntry,
    provider: formState.provider,
    providerDefinitionMap: snapshotProviderDefinitionMap,
  });
  const providerDefinitions = snapshotProviderDefinitions;
  const providerDefinitionMap = snapshotProviderDefinitionMap;
  const selectableProviderDefinitionMap = snapshotSelectableProviderDefinitionMap;
  const allProviderModels = snapshotAllProviderModels;
  catalogRef.current = {
    selectableProviders: selectableProviderDefinitionMap,
    models: allProviderModels,
    providerPreferences: (provider) => effectivePreferences.providerPreferences?.[provider],
  };
  const modelSelectorProviders = snapshotModelSelectorProviders;
  const availableModels = snapshotSelectedProviderModels;
  const supportsAiReviewer = useHostFeature(serverId, "aiReviewer");
  const modeOptions = useMemo(() => {
    let modes = snapshotSelectedProviderModes;
    if (supportsAiReviewer) {
      if (modes.length > 0 && !modes.some((m) => m.id === "ai-review")) {
        modes = [...modes, AI_REVIEW_AGENT_MODE];
      }
    } else {
      modes = modes.filter((m) => m.id !== "ai-review");
    }
    return modes;
  }, [snapshotSelectedProviderModes, supportsAiReviewer]);
  const selectedProviderHasError =
    snapshotSelectedEntry?.status === "error" || snapshotSelectedEntry?.status === "unavailable";
  const isModelSelectionLoading =
    isConnected &&
    !selectedProviderHasError &&
    (resolution.status === "pending" || snapshotIsLoading || selectedProviderIsLoading);
  const isAllModelsLoading = isModelSelectionLoading;

  // The reducer re-opens resolution when serverId, visibility or initialValues
  // change. The preference scope is an input it does not track, so re-open it
  // here: switching workspace or project starts again from the host defaults.
  useEffect(() => {
    dispatch({ type: "REQUEST_RESOLUTION" });
  }, [dispatch, preferenceScopeKey]);

  useEffect(() => {
    dispatch({
      type: "INPUTS_CHANGED",
      serverId,
      isVisible,
      isCreateFlow,
      isPreferencesLoading,
      hasSnapshot: snapshotEntries !== undefined,
      initialValues,
      preferences: effectivePreferences,
      providerModelsByProvider: snapshotProviderModelsByProvider,
      allowedProviderMap: snapshotResolvableProviderDefinitionMap,
    });
  }, [
    serverId,
    isVisible,
    isCreateFlow,
    isPreferencesLoading,
    snapshotEntries,
    initialValues,
    effectivePreferences,
    snapshotProviderModelsByProvider,
    snapshotResolvableProviderDefinitionMap,
    dispatch,
  ]);

  const setProviderAndModelFromUser = useCallback(
    (provider: AgentProvider, modelId: string): boolean =>
      formStore.setProviderAndModel(provider, modelId),
    [formStore],
  );

  const clearProviderSelectionFromUser = useCallback(() => {
    dispatch({ type: "CLEAR_PROVIDER_SELECTION_FROM_USER" });
  }, [dispatch]);

  const applyProfileFromUser = useCallback(
    (profile: MaterializedAgentProfile) => {
      const provider = profile.provider as AgentProvider;
      if (!selectableProviderDefinitionMap.has(provider)) {
        return;
      }
      dispatch({
        type: "APPLY_PROFILE_FROM_USER",
        provider,
        modelId: profile.modelId,
        modeId: profile.modeId,
        thinkingOptionId: profile.thinkingOptionId,
        systemPrompt: profile.systemPrompt,
        providerDef: selectableProviderDefinitionMap.get(provider),
        providerModels: allProviderModels.get(provider) ?? null,
        providerPrefs: effectivePreferences.providerPreferences?.[provider],
      });
    },
    [allProviderModels, dispatch, effectivePreferences, selectableProviderDefinitionMap],
  );

  const setModeFromUser = useCallback(
    (modeId: string) => {
      dispatch({ type: "SET_MODE_FROM_USER", modeId });
    },
    [dispatch],
  );

  const setModelFromUser = useCallback(
    (modelId: string) => {
      formStore.setModel(modelId);
    },
    [formStore],
  );

  const setThinkingOptionFromUser = useCallback(
    (thinkingOptionId: string, retainedOptions?: ProviderOptions) => {
      dispatch({ type: "SET_THINKING_OPTION_FROM_USER", thinkingOptionId });
      const { provider } = formStore.getState().form;
      // The thinking level is not remembered; option values the change kept are.
      if (provider && retainedOptions) {
        void updatePreferences((current) =>
          mergeProviderPreferencesWithScope({
            preferences: current,
            provider,
            updates: { options: retainedOptions },
            scope: preferenceScopeRef.current,
          }),
        );
      }
    },
    [dispatch, formStore, updatePreferences],
  );

  const getSelectedProvider = useCallback(() => formStore.getState().form.provider, [formStore]);

  const refreshProviderModels = useCallback(
    (provider?: AgentProvider) => {
      void refreshSnapshot(provider ? [provider] : undefined);
    },
    [refreshSnapshot],
  );

  const refetchProviderModelsIfStale = useCallback(() => {
    refetchSnapshotIfStale(formState.provider);
  }, [formState.provider, refetchSnapshotIfStale]);

  const agentDefinition = formState.provider
    ? providerDefinitionMap.get(formState.provider)
    : undefined;
  const effectiveModel = resolveEffectiveModel(availableModels, formState.model);
  const availableThinkingOptionsRaw = effectiveModel?.thinkingOptions;
  const availableThinkingOptions = useMemo(
    () => availableThinkingOptionsRaw ?? [],
    [availableThinkingOptionsRaw],
  );
  const isModelLoading = isModelSelectionLoading;
  const modelError = snapshotError;

  const workingDirIsEmpty = !workingDir.trim();

  return useMemo(
    () => ({
      selectedServerId: serverId,
      selectedProvider: formState.provider,
      getSelectedProvider,
      selectedMode: formState.modeId,
      setModeFromUser,
      selectedModel: formState.model,
      setModelFromUser,
      selectedThinkingOptionId: formState.thinkingOptionId,
      setThinkingOptionFromUser,
      selectedSystemPrompt: formState.systemPrompt,
      workingDir,
      providerDefinitions,
      providerDefinitionMap,
      agentDefinition,
      allProviderEntries,
      modeOptions,
      availableModels: availableModels ?? [],
      allProviderModels,
      modelSelectorProviders,
      isAllModelsLoading,
      isProviderModelsRefreshing: snapshotIsRefreshing,
      availableThinkingOptions,
      isModelLoading,
      modelError,
      refreshProviderModels,
      refetchProviderModelsIfStale,
      setProviderAndModelFromUser,
      applyProfileFromUser,
      clearProviderSelectionFromUser,
      workingDirIsEmpty,
    }),
    [
      serverId,
      getSelectedProvider,
      formState.provider,
      formState.modeId,
      formState.model,
      formState.thinkingOptionId,
      formState.systemPrompt,
      workingDir,
      setModeFromUser,
      setModelFromUser,
      setThinkingOptionFromUser,
      providerDefinitions,
      providerDefinitionMap,
      agentDefinition,
      allProviderEntries,
      modeOptions,
      availableModels,
      allProviderModels,
      modelSelectorProviders,
      isAllModelsLoading,
      snapshotIsRefreshing,
      availableThinkingOptions,
      isModelLoading,
      modelError,
      refreshProviderModels,
      refetchProviderModelsIfStale,
      setProviderAndModelFromUser,
      applyProfileFromUser,
      clearProviderSelectionFromUser,
      workingDirIsEmpty,
    ],
  );
}

export type CreateAgentInitialValues = FormInitialValues;
