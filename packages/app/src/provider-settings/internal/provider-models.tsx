import { Plus, Star, Trash2 } from "lucide-react-native";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { ScrollView, Text, View } from "react-native";
import { StyleSheet, withUnistyles } from "react-native-unistyles";
import type { AgentModelDefinition } from "@getpaseo/protocol/agent-types";
import type { ProviderProfileModel } from "@getpaseo/protocol/provider-config";
import { compareMatchScores, scoreTextFields } from "@getpaseo/protocol/search/text-match";
import {
  AdaptiveModalSheet,
  AdaptiveTextInput,
  type SheetHeader,
} from "@/components/adaptive-modal-sheet";
import { SettingsRow, SettingsSection } from "@/components/settings";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { IndependentScrollBoundary } from "@/components/ui/independent-scroll-boundary";
import { PressHighlight } from "@/components/ui/press-highlight";
import { ToolbarButton, paneContentToolbarIconSize } from "@/components/ui/pane-content-toolbar";
import { SearchField } from "@/components/ui/search-field";
import { useIsCompactFormFactor } from "@/constants/layout";
import { isWeb } from "@/constants/platform";
import { useDaemonConfig } from "@/hooks/use-daemon-config";
import { buildHiddenModelKey } from "@/provider-selection/hidden-models";
import { useDaemonVisibleModels } from "@/provider-selection/use-daemon-visible-models";
import { useHostFeature } from "@/runtime/host-features";
import { CODE_SURFACE_DATASET } from "@/styles/code-surface";
import { settingsStyles } from "@/styles/settings";
import type { Theme } from "@/styles/theme";
import {
  resolveProviderDiscoveredModels,
  type ProviderDiscoveredModelsCache,
} from "./discovered-models";
import type { ProviderEntry } from "./provider-config";
import { ProviderRefreshButton, useCheckedLabel, type ProviderRefresh } from "./provider-refresh";
import { arrangeShownFirst, countShownModels } from "./shown-models";
import { useShownModelsEditor, type ShownModelsEditor } from "./use-shown-models";

const ThemedTrash = withUnistyles(Trash2);
const destructiveColorMapping = (theme: Theme) => ({ color: theme.colors.destructive });
const ThemedTextInput = withUnistyles(AdaptiveTextInput, (theme: Theme) => ({
  placeholderTextColor: theme.colors.foregroundMuted,
}));
const ThemedStar = withUnistyles(Star);
const shownStarMapping = (theme: Theme) => ({
  color: theme.colors.accent,
  fill: theme.colors.accent,
});
const unshownStarMapping = (theme: Theme) => ({ color: theme.colors.foregroundMuted });

function rankModels<T>(items: T[], query: string, fields: (item: T) => string[]): T[] {
  if (!query) return items;
  const scored = items
    .map((item) => ({ item, score: scoreTextFields(query, fields(item)) }))
    .filter(
      (entry): entry is { item: T; score: NonNullable<typeof entry.score> } => entry.score !== null,
    );
  scored.sort((a, b) => compareMatchScores(a.score, b.score));
  return scored.map((entry) => entry.item);
}

/**
 * A provider's models: search, the ones it reports, and the ones added by hand. The caller decides
 * whether it appears and whether the provider's own models are listed.
 */
export function ProviderModels({
  serverId,
  entry,
  refresh,
}: {
  serverId: string;
  entry: ProviderEntry;
  /**
   * Lists the models the provider reports, with search and the way to ask for them again. Null for
   * a provider that is not running, which reports none.
   */
  refresh: ProviderRefresh | null;
}) {
  const { t } = useTranslation();
  const provider = entry.provider;
  const discovered = refresh !== null;
  const { config, patchConfig } = useDaemonConfig(serverId);
  const [query, setQuery] = useState("");
  const [addSheetOpen, setAddSheetOpen] = useState(false);
  const [deletingModelId, setDeletingModelId] = useState<string | null>(null);

  const additionalModels = useMemo(
    () => config?.providers?.[provider]?.additionalModels ?? [],
    [config?.providers, provider],
  );
  const loading = entry.status === "loading";
  // A refresh briefly empties the snapshot's models; keep the last list on screen meanwhile.
  const discoveredCacheRef = useRef<ProviderDiscoveredModelsCache | null>(null);
  const { models: discoveredModels, cache } = resolveProviderDiscoveredModels({
    serverId,
    provider,
    currentModels: entry.models,
    providerSnapshotRefreshing: loading,
    previousCache: discoveredCacheRef.current,
  });
  discoveredCacheRef.current = cache;

  // Unchecked models stay out of the model pickers. The host stores the checked ones as an
  // allow-list, and a change is mirrored onto every connected host that offers the same model.
  const allModelKeys = useMemo(
    () =>
      [...discoveredModels, ...additionalModels].map((model) =>
        buildHiddenModelKey(provider, model.id),
      ),
    [discoveredModels, additionalModels, provider],
  );
  const { hiddenKeys, setModelHidden, setModelsHidden } = useDaemonVisibleModels(
    serverId,
    allModelKeys,
  );
  const hiddenModelIds = useMemo(() => {
    const prefix = `${provider}:`;
    const ids = new Set<string>();
    for (const key of hiddenKeys) {
      if (key.startsWith(prefix)) ids.add(key.slice(prefix.length));
    }
    return ids;
  }, [hiddenKeys, provider]);
  const handleToggleModelHidden = useCallback(
    (modelId: string, nextHidden: boolean) => setModelHidden(provider, modelId, nextHidden),
    [provider, setModelHidden],
  );
  const handleSetModelsHidden = useCallback(
    (models: readonly { id: string }[], hidden: boolean) =>
      setModelsHidden(
        models.map((model) => ({ provider, modelId: model.id })),
        hidden,
      ),
    [provider, setModelsHidden],
  );

  // Search shows only beside the provider's own models; a query typed then must not hide custom ones.
  const q = discovered ? query.trim() : "";

  // COMPAT(providerShownModels): added in v0.18.1, remove gate after 2027-05-28.
  const curationSupported = useHostFeature(serverId, "providerShownModels");
  const curating = discovered && curationSupported && config !== null;
  const shownEditor = useShownModelsEditor({ provider, config, patchConfig });
  // Shown models list first, but a check never moves a row under the pointer: the order is taken
  // when the page opens, a search ends, or the list is reset, and holds while the user checks.
  const arrangementKey = `${q === "" ? "browse" : "search"}:${curating}:${shownEditor.revision}`;
  const [arrangement, setArrangement] = useState({
    key: arrangementKey,
    shownModels: shownEditor.shownModels,
  });
  if (arrangement.key !== arrangementKey) {
    setArrangement({ key: arrangementKey, shownModels: shownEditor.shownModels });
  }
  const filteredDiscovered = useMemo(
    () =>
      q === "" && curating
        ? arrangeShownFirst(discoveredModels, arrangement.shownModels)
        : rankModels(discoveredModels, q, (m) => [m.label, m.id, m.description ?? ""]),
    [arrangement.shownModels, curating, discoveredModels, q],
  );
  const filteredCustom = useMemo(
    () => rankModels(additionalModels, q, (m) => [m.label, m.id]),
    [additionalModels, q],
  );

  const handleOpenAddSheet = useCallback(() => setAddSheetOpen(true), []);
  const handleCloseAddSheet = useCallback(() => setAddSheetOpen(false), []);
  const handleDeleteCustom = useCallback(
    (modelId: string) => {
      setDeletingModelId(modelId);
      void patchConfig({
        providers: {
          [provider]: {
            additionalModels: additionalModels.filter((model) => model.id !== modelId),
          },
        },
      }).finally(() => {
        setDeletingModelId((current) => (current === modelId ? null : current));
      });
    },
    [additionalModels, patchConfig, provider],
  );

  const customTrailing = useMemo(
    () => (
      <View style={styles.headerTrailing}>
        <ModelBulkActions
          models={additionalModels}
          hiddenModelIds={hiddenModelIds}
          onSetHidden={handleSetModelsHidden}
          list="custom"
        />
        {additionalModels.length > 0 ? (
          <Text style={settingsStyles.sectionHeaderTitle}>{additionalModels.length}</Text>
        ) : null}
        <Button
          variant="ghost"
          leftIcon={Plus}
          onPress={handleOpenAddSheet}
          accessibilityLabel={t("settings.providers.models.addModel")}
          testID="provider-add-model"
        />
      </View>
    ),
    [additionalModels, handleOpenAddSheet, handleSetModelsHidden, hiddenModelIds, t],
  );

  const discoveredTrailing = useMemo(
    () =>
      refresh ? (
        <DiscoveredTrailing count={discoveredModels.length} refresh={refresh}>
          <ModelBulkActions
            models={discoveredModels}
            hiddenModelIds={hiddenModelIds}
            onSetHidden={handleSetModelsHidden}
            list="discovered"
          />
        </DiscoveredTrailing>
      ) : null,
    [discoveredModels, handleSetModelsHidden, hiddenModelIds, refresh],
  );

  let discoveredBody: React.ReactNode;
  if (discoveredModels.length === 0) {
    discoveredBody = (
      <MutedRow>
        {loading
          ? t("settings.providers.models.loading")
          : t("settings.providers.models.noneDetected")}
      </MutedRow>
    );
  } else if (filteredDiscovered.length === 0) {
    discoveredBody = <MutedRow>{t("settings.providers.models.noSearchMatches")}</MutedRow>;
  } else {
    discoveredBody = filteredDiscovered.map((model, index) => (
      <DiscoveredModelRow
        key={model.id}
        model={model}
        first={index === 0}
        hidden={hiddenModelIds.has(model.id)}
        onToggleHidden={handleToggleModelHidden}
        shown={shownEditor.shownModels.includes(model.id)}
        onToggleShown={curating ? shownEditor.toggle : undefined}
      />
    ));
  }

  let customBody: React.ReactNode;
  if (additionalModels.length === 0) {
    customBody = <MutedRow>{t("settings.providers.models.noCustom")}</MutedRow>;
  } else if (filteredCustom.length === 0) {
    customBody = <MutedRow>{t("settings.providers.models.noSearchMatches")}</MutedRow>;
  } else {
    customBody = filteredCustom.map((model, index) => (
      <CustomModelRow
        key={model.id}
        model={model}
        first={index === 0}
        hidden={hiddenModelIds.has(model.id)}
        deleting={deletingModelId === model.id}
        onToggleHidden={handleToggleModelHidden}
        onDelete={handleDeleteCustom}
      />
    ));
  }

  return (
    <View testID="provider-models">
      {discovered ? (
        <SettingsSection
          title={t("settings.providers.models.title")}
          trailing={discoveredTrailing}
          info={curating ? t("settings.providers.models.shownInfo") : undefined}
        >
          <View style={styles.searchRow}>
            <SearchField
              value={query}
              onChangeText={setQuery}
              placeholder={t("settings.providers.models.searchPlaceholder")}
              clearAccessibilityLabel={t("sessions.actions.clearSearch")}
              fullWidth
              testID="provider-settings-search"
            />
          </View>
          <View style={settingsStyles.card}>
            {curating && discoveredModels.length > 0 ? (
              <ShownModelsBar
                count={countShownModels(discoveredModels, shownEditor.shownModels)}
                onReset={shownEditor.reset}
              />
            ) : null}
            {/* A provider can report hundreds of models; the rest of the page stays in reach. */}
            <IndependentScrollBoundary activateOnStart={false}>
              <ScrollView
                // Android scrolls a ScrollView nested in the page or the sheet only with this flag.
                nestedScrollEnabled
                style={[styles.discoveredList, curating && settingsStyles.rowBorder]}
                testID="provider-discovered-models"
              >
                {discoveredBody}
              </ScrollView>
            </IndependentScrollBoundary>
          </View>
        </SettingsSection>
      ) : null}
      <SettingsSection title={t("settings.providers.models.custom")} trailing={customTrailing}>
        <View style={settingsStyles.card}>{customBody}</View>
      </SettingsSection>
      <AddCustomModelSheet
        serverId={serverId}
        provider={provider}
        additionalModels={additionalModels}
        visible={addSheetOpen}
        onClose={handleCloseAddSheet}
      />
    </View>
  );
}

/** How many models the provider reports, when it last reported them, and the way to ask again. */
function DiscoveredTrailing({
  count,
  refresh,
  children,
}: {
  count: number;
  refresh: ProviderRefresh;
  children?: React.ReactNode;
}) {
  const checked = useCheckedLabel(refresh);
  const facts = [count > 0 ? String(count) : null, checked].filter(Boolean).join(" · ");
  return (
    <View style={styles.headerTrailing}>
      {children}
      {facts ? (
        <Text style={[settingsStyles.sectionHeaderTitle, styles.headerFacts]} numberOfLines={1}>
          {facts}
        </Text>
      ) : null}
      <ProviderRefreshButton refresh={refresh} form="icon" />
    </View>
  );
}

/** Check all / Uncheck all for one list. Each is off when it would change nothing. */
function ModelBulkActions({
  models,
  hiddenModelIds,
  onSetHidden,
  list,
}: {
  models: readonly { id: string }[];
  hiddenModelIds: ReadonlySet<string>;
  onSetHidden: (models: readonly { id: string }[], hidden: boolean) => void;
  list: "discovered" | "custom";
}) {
  const { t } = useTranslation();
  const handleCheckAll = useCallback(() => onSetHidden(models, false), [models, onSetHidden]);
  const handleUncheckAll = useCallback(() => onSetHidden(models, true), [models, onSetHidden]);
  if (models.length === 0) return null;
  return (
    <>
      <Button
        variant="ghost"
        size="sm"
        onPress={handleCheckAll}
        disabled={models.every((model) => !hiddenModelIds.has(model.id))}
        testID={`models-check-all-${list}`}
      >
        {t("settings.providers.models.checkAll")}
      </Button>
      <Button
        variant="ghost"
        size="sm"
        onPress={handleUncheckAll}
        disabled={models.every((model) => hiddenModelIds.has(model.id))}
        testID={`models-uncheck-all-${list}`}
      >
        {t("settings.providers.models.uncheckAll")}
      </Button>
    </>
  );
}

function ModelCheckbox({
  model,
  hidden,
  disabled,
  onToggleHidden,
  testID,
}: {
  model: { id: string; label: string };
  hidden: boolean;
  disabled?: boolean;
  onToggleHidden: (modelId: string, nextHidden: boolean) => void;
  testID: string;
}) {
  const { t } = useTranslation();
  const handleToggle = useCallback(
    () => onToggleHidden(model.id, !hidden),
    [hidden, model.id, onToggleHidden],
  );
  const accessibilityState = useMemo(
    () => ({ checked: !hidden, disabled: Boolean(disabled) }),
    [disabled, hidden],
  );
  return (
    <PressHighlight
      onPress={handleToggle}
      disabled={disabled}
      hitSlop={8}
      accessibilityRole="checkbox"
      accessibilityLabel={t(
        hidden ? "settings.providers.models.showModel" : "settings.providers.models.hideModel",
        { name: model.label },
      )}
      accessibilityState={accessibilityState}
      aria-checked={!hidden}
      testID={testID}
    >
      <Checkbox checked={!hidden} />
    </PressHighlight>
  );
}

function MutedRow({ children }: { children: string }) {
  return (
    <View style={styles.modelRow}>
      <Text style={settingsStyles.sectionHeaderTitle}>{children}</Text>
    </View>
  );
}

function DiscoveredModelRow({
  model,
  first,
  hidden,
  onToggleHidden,
  shown,
  onToggleShown,
}: {
  model: AgentModelDefinition;
  first: boolean;
  hidden: boolean;
  onToggleHidden: (modelId: string, nextHidden: boolean) => void;
  shown: boolean;
  /** Set only on a host that lets pickers show chosen models first. */
  onToggleShown?: ShownModelsEditor["toggle"];
}) {
  return (
    <View style={[styles.modelRow, !first && settingsStyles.rowBorder]}>
      <ModelCheckbox
        model={model}
        hidden={hidden}
        onToggleHidden={onToggleHidden}
        testID={`model-toggle-${model.id}`}
      />
      <ModelRowText model={model} hidden={hidden} />
      {onToggleShown ? (
        <ShownModelToggle model={model} shown={shown} onToggle={onToggleShown} />
      ) : null}
    </View>
  );
}

/** How many models pickers show first, and the way back to showing all of them. */
function ShownModelsBar({ count, onReset }: { count: number; onReset: () => void }) {
  const { t } = useTranslation();
  return (
    <SettingsRow
      label={
        count > 0
          ? t("settings.providers.models.shownCount", { count })
          : t("settings.providers.models.allShown")
      }
      testID="provider-shown-models-bar"
    >
      {/* Always drawn, so the first check does not move the list below. */}
      <Button
        variant="secondary"
        onPress={onReset}
        disabled={count === 0}
        accessibilityLabel={t("settings.providers.models.resetShownLabel")}
        testID="provider-shown-models-reset"
      >
        {t("settings.providers.models.resetShown")}
      </Button>
    </SettingsRow>
  );
}

/**
 * Whether pickers list this model first. A star, not a checkbox: the row's checkbox already
 * decides whether the model is in the pickers at all.
 */
function ShownModelToggle({
  model,
  shown,
  onToggle,
}: {
  model: AgentModelDefinition;
  shown: boolean;
  onToggle: ShownModelsEditor["toggle"];
}) {
  const handleToggle = useCallback(() => onToggle(model.id), [model.id, onToggle]);
  const accessibilityState = useMemo(() => ({ checked: shown }), [shown]);
  return (
    <PressHighlight
      onPress={handleToggle}
      hitSlop={8}
      style={styles.shownToggle}
      accessibilityRole="checkbox"
      accessibilityLabel={model.label}
      accessibilityState={accessibilityState}
      aria-checked={shown}
      testID={`provider-shown-model-${model.id}`}
    >
      <ThemedStar size={16} uniProps={shown ? shownStarMapping : unshownStarMapping} />
    </PressHighlight>
  );
}

function ModelRowText({ model, hidden }: { model: AgentModelDefinition; hidden: boolean }) {
  return (
    <>
      <Text style={[styles.modelTitle, hidden && styles.modelTitleHidden]} numberOfLines={1}>
        {model.label}
      </Text>
      <Text style={styles.monoHint} numberOfLines={1} selectable dataSet={CODE_SURFACE_DATASET}>
        {model.id}
      </Text>
      {model.description ? (
        <Text style={styles.descriptionInline} numberOfLines={1}>
          {model.description}
        </Text>
      ) : null}
    </>
  );
}

function CustomModelRow({
  model,
  first,
  hidden,
  deleting,
  onToggleHidden,
  onDelete,
}: {
  model: ProviderProfileModel;
  first: boolean;
  hidden: boolean;
  deleting: boolean;
  onToggleHidden: (modelId: string, nextHidden: boolean) => void;
  onDelete: (modelId: string) => void;
}) {
  const { t } = useTranslation();
  const compact = useIsCompactFormFactor();
  const handleDelete = useCallback(() => onDelete(model.id), [model.id, onDelete]);

  return (
    <View style={[styles.modelRow, !first && settingsStyles.rowBorder]}>
      <ModelCheckbox
        model={model}
        hidden={hidden}
        disabled={deleting}
        onToggleHidden={onToggleHidden}
        testID={`custom-model-toggle-${model.id}`}
      />
      <Text
        style={[styles.modelTitle, styles.customModelText, hidden && styles.modelTitleHidden]}
        numberOfLines={1}
      >
        {model.label}
      </Text>
      <Text
        style={[styles.monoHint, styles.customModelText]}
        numberOfLines={1}
        selectable
        dataSet={CODE_SURFACE_DATASET}
      >
        {model.id}
      </Text>
      <View style={styles.modelRowFiller} />
      <ToolbarButton
        label={t("settings.providers.models.removeModel", { id: model.id })}
        onPress={handleDelete}
        disabled={deleting}
        compact={compact}
      >
        <ThemedTrash
          size={paneContentToolbarIconSize(compact)}
          uniProps={destructiveColorMapping}
        />
      </ToolbarButton>
    </View>
  );
}

function AddCustomModelSheet({
  serverId,
  provider,
  additionalModels,
  visible,
  onClose,
}: {
  serverId: string;
  provider: string;
  additionalModels: ProviderProfileModel[];
  visible: boolean;
  onClose: () => void;
}) {
  const { t } = useTranslation();
  const { patchConfig } = useDaemonConfig(serverId);
  const [input, setInput] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);

  const trimmed = input.trim();
  const canAdd = trimmed.length > 0 && !additionalModels.some((model) => model.id === trimmed);

  useEffect(() => {
    if (!visible) {
      setInput("");
      setError(null);
    }
  }, [visible]);

  const handleAdd = useCallback(() => {
    if (!canAdd) return;
    setError(null);
    setSaving(true);
    void patchConfig({
      providers: {
        [provider]: {
          additionalModels: [...additionalModels, { id: trimmed, label: trimmed }],
        },
      },
    })
      .then(() => onClose())
      .catch((err: unknown) => {
        setError(err instanceof Error ? err.message : t("settings.providers.models.failedToSave"));
      })
      .finally(() => setSaving(false));
  }, [additionalModels, canAdd, onClose, patchConfig, provider, t, trimmed]);

  const header = useMemo<SheetHeader>(
    () => ({ title: t("settings.providers.models.addCustomTitle") }),
    [t],
  );

  return (
    <AdaptiveModalSheet
      header={header}
      visible={visible}
      onClose={onClose}
      desktopMaxWidth={420}
      snapPoints={ADD_SNAP_POINTS}
      testID="add-custom-model-sheet"
    >
      <View style={styles.formGroup}>
        <Text style={styles.formLabel}>{t("settings.providers.models.modelId")}</Text>
        <ThemedTextInput
          initialValue={input}
          resetKey={`add-custom-${visible}`}
          onChangeText={setInput}
          onSubmitEditing={handleAdd}
          placeholder={t("settings.providers.models.modelIdPlaceholder")}
          autoCapitalize="none"
          autoCorrect={false}
          returnKeyType="done"
          // @ts-expect-error - outlineStyle is web-only
          style={[styles.formInput, isWeb && { outlineStyle: "none" }]}
        />
        {error ? <Text style={styles.errorText}>{error}</Text> : null}
        <View style={styles.formActions}>
          <Button variant="secondary" onPress={onClose} disabled={saving}>
            {t("common.actions.cancel")}
          </Button>
          <Button variant="default" onPress={handleAdd} disabled={!canAdd} loading={saving}>
            {saving ? t("settings.providers.models.adding") : t("settings.providers.models.add")}
          </Button>
        </View>
      </View>
    </AdaptiveModalSheet>
  );
}

const ADD_SNAP_POINTS = ["40%"];

const styles = StyleSheet.create((theme) => ({
  // The search field sizes itself along a row.
  searchRow: {
    flexDirection: "row",
  },
  // Nine rows and part of a tenth, so a longer list visibly continues.
  discoveredList: {
    maxHeight: 320,
  },
  headerTrailing: {
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[1],
  },
  // The facts give way before the button does.
  headerFacts: {
    flexShrink: 1,
  },
  modelRow: {
    flexDirection: "row",
    alignItems: "center",
    paddingVertical: theme.spacing[2],
    paddingHorizontal: theme.spacing[4],
    gap: theme.spacing[3],
  },
  modelTitle: {
    color: theme.colors.foreground,
    fontSize: theme.fontSize.base,
    flexShrink: 0,
  },
  modelTitleHidden: {
    color: theme.colors.foregroundMuted,
  },
  // Pushed to the row's end, whether or not the model has a description.
  shownToggle: {
    marginLeft: "auto",
  },
  monoHint: {
    fontFamily: theme.fontFamily.mono,
    fontSize: theme.fontSize.code,
    color: theme.colors.foregroundMuted,
    flexShrink: 0,
  },
  descriptionInline: {
    flex: 1,
    fontSize: theme.fontSize.sm,
    color: theme.colors.foregroundMuted,
  },
  customModelText: {
    flexShrink: 1,
    minWidth: 0,
  },
  modelRowFiller: {
    flex: 1,
  },
  formGroup: {
    gap: theme.spacing[3],
  },
  formLabel: {
    fontSize: theme.fontSize.base,
    fontWeight: theme.fontWeight.medium,
    color: theme.colors.foreground,
  },
  formInput: {
    backgroundColor: theme.colors.surface2,
    borderRadius: theme.borderRadius.lg,
    paddingHorizontal: theme.spacing[4],
    paddingVertical: theme.spacing[3],
    color: theme.colors.foreground,
    borderWidth: 1,
    borderColor: theme.colors.border,
    fontSize: theme.fontSize.base,
  },
  errorText: {
    fontSize: theme.fontSize.sm,
    color: theme.colors.destructive,
  },
  formActions: {
    flexDirection: "row",
    justifyContent: "flex-end",
    gap: theme.spacing[2],
  },
}));
