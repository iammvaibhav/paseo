import { isSyntaxThemeId, type SyntaxThemeId } from "@getpaseo/highlight/themes";
import type { ActiveTurnBehavior, LiveVoiceMode } from "@getpaseo/protocol/messages";
import {
  DEFAULT_NOTIFICATION_PREFERENCES,
  normalizeNotificationPreferences,
  type NotificationPreferences,
} from "@getpaseo/protocol/notification-preferences";
import type { QueryClient } from "@tanstack/react-query";
import type { DesktopSettings } from "@/desktop/settings/desktop-settings";
import type { AppLanguage } from "@/i18n/locales";
import type { SidebarNavPreference } from "@/sidebar-nav";
import {
  DEFAULT_USAGE_PREFERENCES,
  UsagePreferencesSchema,
  type UsagePreferences,
} from "@/usage/preferences";
import {
  DEFAULT_SIDEBAR_CHECKS_DISPLAY,
  type SidebarChecksDisplay,
} from "@/components/sidebar/display-preferences/checks-display";
import {
  DEFAULT_SIDEBAR_ROW_ITEMS,
  isChecksHiddenByLegacyRowItem,
  type SidebarRowItems,
} from "@/components/sidebar/display-preferences/row-items";
import {
  initialContentFontSize,
  initialUiBaseFontSize,
  resolvePresentationCapabilities,
  usesMobileContentFontMigration,
} from "@/constants/presentation";
import { pluginThemeSnapshotSchema, type PluginThemeSnapshot } from "@/plugins/themes/palette";
import {
  DEFAULT_CONTENT_MAX_WIDTH,
  DEFAULT_GLASS_TUNING,
  DEFAULT_THEME_PREFERENCE,
  FONT_SIZE,
  type GlassTuning,
  PLUGIN_THEME_PREFERENCE,
  THEME_OPTIONS,
  type ThemePreference,
} from "@/styles/theme";
import { z } from "zod";
import { APP_SETTINGS_KEY, LEGACY_SETTINGS_KEY } from "./keys";
import { migrateAppSettings } from "./migrations";

export { APP_SETTINGS_KEY } from "./keys";
export const APP_SETTINGS_QUERY_KEY = ["app-settings"];

export type SendShortcut = "enter" | "mod-enter";

export type SendBehavior = ActiveTurnBehavior | "queue";
// A stored "beta" from before Nightly reads as Stable until the user chooses Nightly.
export type ReleaseChannel = "stable" | "nightly";
export type ServiceUrlBehavior = "ask" | "in-app" | "external";
export type WorkspaceTitleSource = "title" | "branch";
export type PullRequestOpenLocation = "main" | "side" | "explorer";
/** What a sidebar workspace row shows in the space to the right of its title. */
export type SidebarWorkspaceTrailing = "timestamp" | "none";
/** How much of an agent's work the chat shows between the user's message and the reply. */
export type ChatDisplay = "full" | "collapseToolCalls" | "collapseTurns";
/** Where an ordinary file click opens on a host that has a VS Code Web URL (desktop app). */
export type FileOpener = "vscode-web" | "paseo";

export type AgentGridDirection = "horizontal" | "vertical";
export type MissionControlApprovalMode = "ask" | "auto";

export interface NewAgentDefaultsPreferences {
  projectMode: "last-used" | "fixed";
  fixedProjectKey?: string | null;
  serverId?: string | null;
  isolation?: string | null;
}

/** Settings saved without a usable theme predate `system`, so they keep the look they had. */
const EXISTING_INSTALL_THEME = "auto" satisfies ThemePreference;

const ThemePreferenceSchema = z.enum([
  ...THEME_OPTIONS.map((option) => option.name),
  EXISTING_INSTALL_THEME,
  PLUGIN_THEME_PREFERENCE,
]);
/** Where the theme picker lands when the persisted preference cannot be honoured. */

export const DEFAULT_TERMINAL_SCROLLBACK_LINES = 10_000;
export const MIN_TERMINAL_SCROLLBACK_LINES = 0;
export const MAX_TERMINAL_SCROLLBACK_LINES = 1_000_000;
export function defaultUiBaseFontSize(native: boolean): number {
  return resolvePresentationCapabilities({ isNative: native, isWeb: !native })
    .initialUiBaseFontSize;
}

export const DEFAULT_UI_BASE_FONT_SIZE = initialUiBaseFontSize;
export const MIN_UI_BASE_FONT_SIZE = 10;
export const MAX_UI_BASE_FONT_SIZE = 21;
export function defaultContentFontSize(native: boolean): number {
  return resolvePresentationCapabilities({ isNative: native, isWeb: !native })
    .initialContentFontSize;
}

export const DEFAULT_CONTENT_FONT_SIZE = initialContentFontSize;
export const MIN_CONTENT_FONT_SIZE = 10;
export const MAX_CONTENT_FONT_SIZE = 21;
/** Agent Grid tiles: independent of the full-agent content size. */
export const DEFAULT_AGENT_GRID_FONT_SIZE = 12;
export const MIN_AGENT_GRID_FONT_SIZE = MIN_CONTENT_FONT_SIZE;
export const MAX_AGENT_GRID_FONT_SIZE = MAX_CONTENT_FONT_SIZE;
export const DEFAULT_AGENT_GRID_DIRECTION: AgentGridDirection = "vertical";
export const DEFAULT_AGENT_GRID_VISIBLE_COUNT = 6;
export const MIN_AGENT_GRID_VISIBLE_COUNT = 1;
export const MAX_AGENT_GRID_VISIBLE_COUNT = 16;
export const DEFAULT_MISSION_CONTROL_APPROVAL_MODE: MissionControlApprovalMode = "ask";
export const DEFAULT_NEW_AGENT_DEFAULTS: NewAgentDefaultsPreferences = {
  projectMode: "last-used",
  fixedProjectKey: null,
  serverId: null,
  isolation: null,
};
export const DEFAULT_CODE_FONT_SIZE = 12; // == FONT_SIZE.code
export const MIN_CODE_FONT_SIZE = 9;
export const MAX_CODE_FONT_SIZE = 22; // line-height 1.5×22=33 stays safe
export const MAX_FONT_FAMILY_LENGTH = 200;
export { DEFAULT_CONTENT_MAX_WIDTH };
const WIDE_CONTENT_MAX_WIDTH = 1200;
const legacyContentMaxWidthSchema = clampedNumber(600, 4000);
const contentWidthPresetSchema = z.enum(["default", "wide", "full"]);
export type ContentWidthPreset = z.infer<typeof contentWidthPresetSchema>;
type ContentWidth = ContentWidthPreset | number;

export interface AppSettings {
  theme: ThemePreference;
  /** Which contributed theme `theme: "plugin"` selects. */
  pluginThemeId: string | null;
  /** The last applied contributed theme, painted until its host's plugins load. */
  pluginThemeSnapshot: PluginThemeSnapshot | null;
  language: AppLanguage;
  sendBehavior: SendBehavior;
  serviceUrlBehavior: ServiceUrlBehavior;
  terminalScrollbackLines: number;
  uiFontFamily: string; // "" = platform default UI stack
  monoFontFamily: string; // "" = platform default mono stack
  uiBaseFontSize: number; // clamped px, platform default 14 or 15
  contentFontSize: number; // clamped px, platform default 15 or 16
  /** Mission Control Agent Grid transcripts only; independent of contentFontSize. */
  agentGridFontSize: number; // clamped px, default 12
  codeFontSize: number; // clamped px, default 12
  agentGridDirection: AgentGridDirection;
  agentGridVisibleCount: number;
  agentGridHoverComposer: boolean;
  /** Numbers preserve widths saved before presets were introduced. */
  contentWidth: ContentWidth;
  syntaxTheme: SyntaxThemeId; // default "one"
  /** Glass theme strengths in percent (macOS desktop app with Mono). */
  glassTuning: GlassTuning;
  workspaceTitleSource: WorkspaceTitleSource;
  sidebarWorkspaceTrailing: SidebarWorkspaceTrailing;
  sidebarRowItems: SidebarRowItems;
  sidebarChecksDisplay: SidebarChecksDisplay;
  /** Plugin workspace row badge items by `<pluginId>/<itemId>`; a missing key shows. */
  sidebarPluginRowBadgeItems: Record<string, boolean>;
  /** Top-level sidebar rows in display order; empty means the default order, all visible. */
  sidebarNavItems: SidebarNavPreference[];
  /** Sidebar footer items in display order; empty means the default order, all visible. */
  sidebarFooterItems: SidebarNavPreference[];
  /** How usage reads and which windows the sidebar summary shows. */
  usage: UsagePreferences;
  resourceSaver: boolean;
  autoExpandReasoning: boolean;
  chatDisplay: ChatDisplay;
  chatOutlineEnabled: boolean;
  vimKeybindings: boolean;
  /**
   * Where file clicks, file links, and Changes clicks open when the host has a VS Code Web URL.
   * Explicit side-pane opens and hosts without the URL always use Paseo.
   */
  fileOpener: FileOpener;
  /**
   * Origin the sidebar itsaplan embed loads (e.g. `https://dev.netbird.cloud:8443`).
   * Empty derives it from the host profile.
   */
  itsaplanOrigin: string;
  sendShortcut: SendShortcut;
  muteAudioWhileDictating: boolean;
  filePanelAssociations: Record<string, string>;
  /** Desktop-only preferences for implicit opens into the ordinary side pane. */
  openInSidePane: OpenInSidePanePreferences;
  pullRequestOpenLocation: PullRequestOpenLocation;
  missionControlApprovalMode: MissionControlApprovalMode;
  missionControlVerbose: boolean;
  /** The live voice mode the voice button starts in: the one used last. */
  liveVoiceMode: LiveVoiceMode;
  newAgentDefaults: NewAgentDefaultsPreferences;
  notifications: NotificationPreferences;
}

export type AppSettingsUpdate =
  | Partial<AppSettings>
  | ((current: AppSettings) => Partial<AppSettings>);

export interface OpenInSidePanePreferences {
  explorerFiles: boolean;
  diffs: boolean;
  chatFiles: boolean;
  diffFiles: boolean;
  subagents: boolean;
}

export const DEFAULT_OPEN_IN_SIDE_PANE_PREFERENCES: OpenInSidePanePreferences = {
  explorerFiles: false,
  diffs: false,
  chatFiles: false,
  diffFiles: false,
  subagents: false,
};

export interface Settings extends AppSettings {
  manageBuiltInDaemon: boolean;
  releaseChannel: ReleaseChannel;
}

export const DEFAULT_CLIENT_SETTINGS: AppSettings = {
  theme: DEFAULT_THEME_PREFERENCE,
  pluginThemeId: null,
  pluginThemeSnapshot: null,
  language: "system",
  sendBehavior: "steer",
  serviceUrlBehavior: "ask",
  terminalScrollbackLines: DEFAULT_TERMINAL_SCROLLBACK_LINES,
  uiFontFamily: "",
  monoFontFamily: "",
  uiBaseFontSize: DEFAULT_UI_BASE_FONT_SIZE,
  contentFontSize: DEFAULT_CONTENT_FONT_SIZE,
  agentGridFontSize: DEFAULT_AGENT_GRID_FONT_SIZE,
  codeFontSize: DEFAULT_CODE_FONT_SIZE,
  agentGridDirection: DEFAULT_AGENT_GRID_DIRECTION,
  agentGridVisibleCount: DEFAULT_AGENT_GRID_VISIBLE_COUNT,
  agentGridHoverComposer: false,
  contentWidth: "default",
  syntaxTheme: "one",
  glassTuning: DEFAULT_GLASS_TUNING,
  workspaceTitleSource: "title",
  sidebarWorkspaceTrailing: "timestamp",
  sidebarRowItems: DEFAULT_SIDEBAR_ROW_ITEMS,
  sidebarChecksDisplay: DEFAULT_SIDEBAR_CHECKS_DISPLAY,
  sidebarPluginRowBadgeItems: {},
  sidebarNavItems: [],
  sidebarFooterItems: [],
  usage: DEFAULT_USAGE_PREFERENCES,
  resourceSaver: false,
  autoExpandReasoning: false,
  chatDisplay: "collapseTurns",
  chatOutlineEnabled: true,
  vimKeybindings: false,
  fileOpener: "vscode-web",
  itsaplanOrigin: "",
  sendShortcut: "enter",
  muteAudioWhileDictating: true,
  filePanelAssociations: {},
  openInSidePane: DEFAULT_OPEN_IN_SIDE_PANE_PREFERENCES,
  pullRequestOpenLocation: "explorer",
  // Same order as the stored-settings schema: the persisted JSON is compared as a string.
  notifications: DEFAULT_NOTIFICATION_PREFERENCES,
  missionControlApprovalMode: DEFAULT_MISSION_CONTROL_APPROVAL_MODE,
  missionControlVerbose: false,
  liveVoiceMode: "assistant",
  newAgentDefaults: DEFAULT_NEW_AGENT_DEFAULTS,
};
export const DEFAULT_APP_SETTINGS: Settings = {
  ...DEFAULT_CLIENT_SETTINGS,
  manageBuiltInDaemon: true,
  releaseChannel: "stable",
};

function clampedNumber(min: number, max: number) {
  return z
    .unknown()
    .transform((value) => parseClampedFontSize(value, { min, max }))
    .pipe(z.number());
}

function sanitizedFontFamily() {
  return z.unknown().transform(sanitizeFontFamily).pipe(z.string());
}

const SidebarRowItemsSchema = z
  .looseObject({
    branch: z.boolean().catch(DEFAULT_SIDEBAR_ROW_ITEMS.branch),
    project: z.boolean().catch(DEFAULT_SIDEBAR_ROW_ITEMS.project),
    host: z.boolean().catch(DEFAULT_SIDEBAR_ROW_ITEMS.host),
    changeRequest: z.boolean().catch(DEFAULT_SIDEBAR_ROW_ITEMS.changeRequest),
    services: z.boolean().optional().catch(undefined),
    labels: z.boolean().catch(DEFAULT_SIDEBAR_ROW_ITEMS.labels),
    waitingCount: z.boolean().catch(DEFAULT_SIDEBAR_ROW_ITEMS.waitingCount),
    // COMPAT(sidebarRowItemsChecks): migrated in v0.3.0, remove after 2027-08-05.
    checks: z.boolean().optional().catch(undefined),
    // COMPAT(sidebarRowItemsScripts): migrated in v0.3.0, remove after 2027-08-05.
    scripts: z.boolean().optional().catch(undefined),
  })
  .catch(DEFAULT_SIDEBAR_ROW_ITEMS);

type StoredAppSettingsFallback = AppSettings & {
  uiFontSize?: number;
  compactToolCalls?: boolean;
  toolCallDetailLevel?: "overview" | "detailed";
  manageBuiltInDaemon?: boolean;
  releaseChannel?: ReleaseChannel;
  needsWrite: boolean;
};

const DEFAULT_STORED_APP_SETTINGS = {
  ...DEFAULT_CLIENT_SETTINGS,
  needsWrite: false,
} satisfies StoredAppSettingsFallback;

const StoredAppSettingsSchema = z
  .looseObject({
    theme: ThemePreferenceSchema.catch(EXISTING_INSTALL_THEME),
    pluginThemeId: z.string().nullable().catch(null),
    pluginThemeSnapshot: pluginThemeSnapshotSchema.nullable().catch(null),
    language: z
      .enum(["system", "ar", "en", "es", "fr", "ja", "ko", "pt-BR", "ru", "zh-CN"])
      .catch("system"),
    sendBehavior: z.enum(["interrupt", "steer", "queue"]).catch("steer"),
    serviceUrlBehavior: z.enum(["ask", "in-app", "external"]).catch("ask"),
    terminalScrollbackLines: clampedNumber(
      MIN_TERMINAL_SCROLLBACK_LINES,
      MAX_TERMINAL_SCROLLBACK_LINES,
    ).catch(DEFAULT_TERMINAL_SCROLLBACK_LINES),
    uiFontFamily: sanitizedFontFamily().catch(""),
    monoFontFamily: sanitizedFontFamily().catch(""),
    uiBaseFontSize: clampedNumber(MIN_UI_BASE_FONT_SIZE, MAX_UI_BASE_FONT_SIZE)
      .optional()
      .catch(undefined),
    contentFontSize: clampedNumber(MIN_CONTENT_FONT_SIZE, MAX_CONTENT_FONT_SIZE)
      .optional()
      .catch(DEFAULT_CONTENT_FONT_SIZE),
    agentGridFontSize: clampedNumber(MIN_AGENT_GRID_FONT_SIZE, MAX_AGENT_GRID_FONT_SIZE).catch(
      DEFAULT_AGENT_GRID_FONT_SIZE,
    ),
    codeFontSize: clampedNumber(MIN_CODE_FONT_SIZE, MAX_CODE_FONT_SIZE).catch(
      DEFAULT_CODE_FONT_SIZE,
    ),
    agentGridDirection: z.enum(["horizontal", "vertical"]).catch(DEFAULT_AGENT_GRID_DIRECTION),
    agentGridVisibleCount: clampedNumber(
      MIN_AGENT_GRID_VISIBLE_COUNT,
      MAX_AGENT_GRID_VISIBLE_COUNT,
    ).catch(DEFAULT_AGENT_GRID_VISIBLE_COUNT),
    agentGridHoverComposer: z.boolean().catch(false),
    // COMPAT(uiFontSizeScale): replaced by the literal base size in v0.4, remove after 2027-08-17.
    uiFontSize: clampedNumber(11, 24).optional().catch(undefined),
    contentWidth: contentWidthPresetSchema
      .or(legacyContentMaxWidthSchema)
      .optional()
      .catch(undefined),
    // COMPAT(contentMaxWidth): preserve the previous numeric preference.
    contentMaxWidth: legacyContentMaxWidthSchema.nullish().catch(undefined),
    syntaxTheme: z.string().refine(isSyntaxThemeId).catch("one"),
    glassTuning: z
      .object({
        window: clampedNumber(0, 100).catch(DEFAULT_GLASS_TUNING.window),
        chat: clampedNumber(0, 100).catch(DEFAULT_GLASS_TUNING.chat),
        darkness: clampedNumber(0, 100).catch(DEFAULT_GLASS_TUNING.darkness),
        floating: clampedNumber(0, 100).catch(DEFAULT_GLASS_TUNING.floating),
        overlay: clampedNumber(0, 100).catch(DEFAULT_GLASS_TUNING.overlay),
        panels: clampedNumber(0, 300).catch(DEFAULT_GLASS_TUNING.panels),
      })
      .catch(DEFAULT_GLASS_TUNING),
    workspaceTitleSource: z.enum(["title", "branch"]).catch("title"),
    sidebarWorkspaceTrailing: z
      .enum(["timestamp", "none"])
      // COMPAT(sidebarDiffTrailing): diff-stat choice removed in v0.11; remove after 2027-04-08.
      .or(z.literal("diff").transform(() => "none" as const))
      .catch("timestamp"),
    sidebarRowItems: SidebarRowItemsSchema,
    sidebarChecksDisplay: z
      .enum(["iconAndText", "icon", "none"])
      .optional()
      .catch(DEFAULT_SIDEBAR_CHECKS_DISPLAY),
    sidebarPluginRowBadgeItems: z.record(z.string(), z.boolean()).catch({}),
    sidebarNavItems: z.array(z.object({ key: z.string(), visible: z.boolean() })).catch([]),
    sidebarFooterItems: z.array(z.object({ key: z.string(), visible: z.boolean() })).catch([]),
    usage: UsagePreferencesSchema,
    resourceSaver: z.boolean().catch(false),
    autoExpandReasoning: z.boolean().catch(false),
    chatDisplay: z.enum(["full", "collapseToolCalls", "collapseTurns"]).optional().catch("full"),
    // COMPAT(toolCallDetailLevel): replaced by chatDisplay in v0.13, remove after 2027-04-24.
    toolCallDetailLevel: z
      .enum(["overview", "detailed"])
      .or(z.literal("concise").transform(() => "overview" as const))
      .optional()
      .catch(undefined),
    // COMPAT(compactToolCalls): migrated in v0.1.105, remove after 2027-01-12.
    compactToolCalls: z.boolean().optional().catch(undefined),
    chatOutlineEnabled: z.boolean().catch(true),
    vimKeybindings: z.boolean().catch(false),
    // A new key on purpose: the old `defaultFileOpener` never took effect while a host had a
    // VS Code Web URL, so its stored values are not choices anyone saw. Dropped on the next write.
    fileOpener: z.enum(["vscode-web", "paseo"]).catch("vscode-web"),
    itsaplanOrigin: z.string().catch(""),
    sendShortcut: z.enum(["enter", "mod-enter"]).catch("enter"),
    muteAudioWhileDictating: z.boolean().catch(DEFAULT_CLIENT_SETTINGS.muteAudioWhileDictating),
    filePanelAssociations: z.record(z.string(), z.string()).catch({}),
    openInSidePane: z
      .object({
        explorerFiles: z.boolean().catch(false),
        diffs: z.boolean().optional(),
        // COMPAT(diffDestinationPreference): legacy split preferences, remove after 2027-02-26.
        explorerChanges: z.boolean().optional(),
        changesLinks: z.boolean().optional(),
        chatFiles: z.boolean().catch(false),
        diffFiles: z.boolean().catch(false),
        subagents: z.boolean().catch(false),
        // COMPAT(pullRequestOpenLocation): legacy side-pane toggle, remove after 2027-02-26.
        pullRequests: z.boolean().optional(),
      })
      .transform(({ explorerChanges, changesLinks, pullRequests, ...preferences }) => ({
        ...preferences,
        diffs: preferences.diffs ?? explorerChanges ?? changesLinks ?? false,
        legacyPullRequestsInSidePane: pullRequests,
      }))
      .catch({
        ...DEFAULT_OPEN_IN_SIDE_PANE_PREFERENCES,
        legacyPullRequestsInSidePane: undefined,
      }),
    pullRequestOpenLocation: z.enum(["main", "side", "explorer"]).optional(),
    notifications: z
      .unknown()
      .transform((value) => normalizeNotificationPreferences(value))
      .catch(DEFAULT_NOTIFICATION_PREFERENCES),
    // COMPAT(explorerSidebarRouting): replaced by source-specific side-pane preferences in v0.6.
    openSupportingTabsInSidePanel: z.boolean().optional().catch(undefined),
    // COMPAT(rendererDesktopSettings): these fields used to share this renderer-owned key.
    manageBuiltInDaemon: z.boolean().optional().catch(undefined),
    releaseChannel: z.enum(["stable", "nightly"]).optional().catch(undefined),
    missionControlApprovalMode: z
      .enum(["ask", "auto"])
      .catch(DEFAULT_MISSION_CONTROL_APPROVAL_MODE),
    missionControlVerbose: z.boolean().catch(false),
    liveVoiceMode: z.enum(["assistant", "relay"]).catch("assistant"),
    newAgentDefaults: z
      .object({
        projectMode: z.enum(["last-used", "fixed"]).catch("last-used"),
        fixedProjectKey: z.string().nullable().optional().catch(null),
        serverId: z.string().nullable().optional().catch(null),
        isolation: z.string().nullable().optional().catch(null),
      })
      .catch(DEFAULT_NEW_AGENT_DEFAULTS),
  })
  // eslint-disable-next-line complexity -- settings schema transformation
  .transform(({ contentMaxWidth, ...stored }) => {
    const { legacyPullRequestsInSidePane, ...openInSidePane } = stored.openInSidePane;
    const needsWrite =
      contentMaxWidth !== undefined ||
      (stored.uiBaseFontSize === undefined && stored.uiFontSize !== undefined) ||
      stored.contentFontSize === undefined;
    const uiBaseFontSize =
      stored.uiBaseFontSize ??
      (stored.uiFontSize === undefined
        ? DEFAULT_UI_BASE_FONT_SIZE
        : Math.round((FONT_SIZE.base * stored.uiFontSize) / 16));
    const sidebarChecksDisplay =
      stored.sidebarChecksDisplay ??
      (isChecksHiddenByLegacyRowItem(stored.sidebarRowItems)
        ? "none"
        : DEFAULT_SIDEBAR_CHECKS_DISPLAY);
    const groupsToolCalls = stored.toolCallDetailLevel
      ? stored.toolCallDetailLevel === "overview"
      : stored.compactToolCalls === true;
    const chatDisplay = stored.chatDisplay ?? (groupsToolCalls ? "collapseToolCalls" : "full");
    return {
      ...stored,
      contentWidth: stored.contentWidth ?? contentMaxWidth ?? "default",
      openInSidePane,
      pullRequestOpenLocation:
        stored.pullRequestOpenLocation ?? (legacyPullRequestsInSidePane ? "side" : "explorer"),
      uiBaseFontSize,
      contentFontSize: stored.contentFontSize ?? uiBaseFontSize,
      agentGridFontSize: stored.agentGridFontSize ?? DEFAULT_AGENT_GRID_FONT_SIZE,
      agentGridDirection: stored.agentGridDirection ?? DEFAULT_AGENT_GRID_DIRECTION,
      agentGridVisibleCount: stored.agentGridVisibleCount ?? DEFAULT_AGENT_GRID_VISIBLE_COUNT,
      agentGridHoverComposer: stored.agentGridHoverComposer ?? false,
      missionControlApprovalMode:
        stored.missionControlApprovalMode ?? DEFAULT_MISSION_CONTROL_APPROVAL_MODE,
      missionControlVerbose: stored.missionControlVerbose ?? false,
      newAgentDefaults: stored.newAgentDefaults ?? DEFAULT_NEW_AGENT_DEFAULTS,
      sidebarChecksDisplay,
      sidebarRowItems: {
        ...stored.sidebarRowItems,
        services:
          stored.sidebarRowItems.services ??
          (stored.sidebarRowItems.scripts === false ? false : DEFAULT_SIDEBAR_ROW_ITEMS.services),
      },
      chatDisplay,
      needsWrite,
    };
  })
  .catch(DEFAULT_STORED_APP_SETTINGS);

type StoredAppSettings = z.output<typeof StoredAppSettingsSchema>;
export type PersistedAppSettings = Omit<StoredAppSettings, "needsWrite">;

export interface KeyValueStorage {
  getItem(key: string): Promise<string | null>;
  setItem(key: string, value: string): Promise<void>;
  removeItem(key: string): Promise<void>;
}

export interface DesktopSettingsBridge {
  isElectron(): boolean;
  loadDesktopSettings(): Promise<DesktopSettings>;
  migrateLegacyDesktopSettings(input: {
    manageBuiltInDaemon?: boolean;
    releaseChannel?: ReleaseChannel;
  }): Promise<void>;
}

export interface SettingsDeps {
  storage: KeyValueStorage;
  desktop: DesktopSettingsBridge;
}

const pendingMutationsByClient = new WeakMap<QueryClient, Promise<void>>();

/**
 * Serializes settings mutations per `QueryClient` so overlapping saves/resets (including during
 * an untouched zero-timestamp startup seed) always observe the preceding result before merging
 * and writing to cache and storage.
 */
function enqueueSettingsMutation(
  queryClient: QueryClient,
  operation: () => Promise<void>,
): Promise<void> {
  const previous = pendingMutationsByClient.get(queryClient) ?? Promise.resolve();
  const next = previous.then(operation, operation);
  pendingMutationsByClient.set(queryClient, next);
  return next.finally(() => {
    if (pendingMutationsByClient.get(queryClient) === next) {
      pendingMutationsByClient.delete(queryClient);
    }
  });
}

function replaceAppSettingsCache(queryClient: QueryClient, next: AppSettings): void {
  // Cancel any in-flight startup read synchronously before mutating so it cannot clobber `next`
  // (cache or storage), without yielding a microtask between consecutive functional updates.
  if (queryClient.isFetching({ queryKey: APP_SETTINGS_QUERY_KEY }) > 0) {
    void queryClient.cancelQueries({ queryKey: APP_SETTINGS_QUERY_KEY });
  }
  queryClient.setQueryData<AppSettings>(APP_SETTINGS_QUERY_KEY, next);
}

/**
 * Builds the `useLocalQuery` options for app settings. When `initialSettings` is seeded from a
 * synchronous startup read, `refetchOnMount` returns `"always"` for the untouched seed
 * (`dataUpdatedAt === 0`) because `staleTimeMs: "untilInvalidated"` uses `staleTime: Infinity`.
 * After the single reconciliation fetch succeeds (`dataUpdatedAt > 0`), remounts skip the read
 * unless invalidated.
 */
export function createAppSettingsQueryOptions(input: {
  initialSettings: AppSettings | null;
  queryFn: (context: { signal: AbortSignal }) => Promise<AppSettings>;
}) {
  const { initialSettings, queryFn } = input;
  return {
    queryKey: APP_SETTINGS_QUERY_KEY,
    queryFn,
    dataShape: "value" as const,
    staleTimeMs: "untilInvalidated" as const,
    refetchOnMount: initialSettings
      ? (query: { state: { isInvalidated: boolean; dataUpdatedAt: number } }) => {
          if (query.state.dataUpdatedAt === 0) return "always" as const;
          return query.state.isInvalidated;
        }
      : false,
    ...(initialSettings ? { initialData: initialSettings, initialDataUpdatedAt: 0 } : {}),
    gcTime: Infinity,
  };
}

export async function saveAppSettings(input: {
  queryClient: QueryClient;
  updates: AppSettingsUpdate;
  deps: SettingsDeps;
}): Promise<void> {
  return enqueueSettingsMutation(input.queryClient, async () => {
    // An untouched startup seed (`dataUpdatedAt === 0`) may hold fallback defaults rather than the
    // persisted settings (e.g. legacy `@paseo:settings` recovery or a failed sync read). Only merge
    // synchronously against settled cache data; otherwise load from storage first.
    const queryState = input.queryClient.getQueryState<AppSettings>(APP_SETTINGS_QUERY_KEY);
    const storedCurrent =
      queryState?.data !== undefined && queryState.dataUpdatedAt > 0
        ? queryState.data
        : await loadAppSettingsFromStorage(input.deps);
    const current = normalizeAppSettings(storedCurrent);
    const updates = typeof input.updates === "function" ? input.updates(current) : input.updates;
    const merged = { ...current, ...updates };
    const next =
      merged.theme === PLUGIN_THEME_PREFERENCE ? merged : { ...merged, pluginThemeSnapshot: null };
    replaceAppSettingsCache(input.queryClient, next);
    await writeAppSettings(
      input.deps.storage,
      (await readSettingsObject(input.deps.storage, APP_SETTINGS_KEY)) ??
        StoredAppSettingsSchema.parse({}),
      next,
    );
  });
}

export async function resetAppSettings(input: {
  queryClient: QueryClient;
  deps: SettingsDeps;
}): Promise<void> {
  return enqueueSettingsMutation(input.queryClient, async () => {
    const next = { ...DEFAULT_CLIENT_SETTINGS };
    replaceAppSettingsCache(input.queryClient, next);
    await input.deps.storage.setItem(APP_SETTINGS_KEY, JSON.stringify(next));
  });
}

export async function loadAppSettingsFromStorage(
  deps: SettingsDeps,
  options: { signal?: AbortSignal } = {},
): Promise<AppSettings> {
  try {
    const read = await readAppSettings(deps, options.signal);
    if (options.signal?.aborted) {
      return read.settings;
    }
    if (read.needsWrite) {
      await writeAppSettings(deps.storage, read.stored, read.settings);
    }
    if (options.signal?.aborted) {
      return read.settings;
    }
    const { needsWrite: _needsWrite, ...stored } = read.stored;
    return await migrateAppSettings(read.settings, deps.storage, stored, {
      native: usesMobileContentFontMigration,
      signal: options.signal,
    });
  } catch (error) {
    console.error("[AppSettings] Failed to load settings:", error);
    throw error;
  }
}

/**
 * Reads whichever of the settings blobs exists, without migrating. `needsWrite` covers the reads
 * that produce settings the stored blob does not already spell out.
 */
async function readAppSettings(
  deps: SettingsDeps,
  signal?: AbortSignal,
): Promise<{ settings: AppSettings; needsWrite: boolean; stored: StoredAppSettings }> {
  const stored = await readSettingsObject(deps.storage, APP_SETTINGS_KEY, signal);
  if (stored) {
    return {
      settings: normalizeAppSettings(stored),
      // COMPAT(uiFontSizeScale): persist the converted base size, remove after 2027-08-17.
      needsWrite: stored.needsWrite,
      stored,
    };
  }

  const legacyStored = await readSettingsObject(deps.storage, LEGACY_SETTINGS_KEY, signal);
  if (legacyStored) {
    return {
      settings: {
        ...DEFAULT_CLIENT_SETTINGS,
        ...pickAppSettingsFromLegacy(legacyStored),
      } satisfies AppSettings,
      needsWrite: true,
      stored: legacyStored,
    };
  }

  const defaultStored = StoredAppSettingsSchema.parse({});
  return { settings: DEFAULT_CLIENT_SETTINGS, needsWrite: true, stored: defaultStored };
}

export async function loadSettingsFromStorage(deps: SettingsDeps): Promise<Settings> {
  const legacyDesktopSettings = deps.desktop.isElectron()
    ? await loadLegacyDesktopSettingsFromStorage(deps.storage)
    : null;
  const appSettings = await loadAppSettingsFromStorage(deps);

  if (!deps.desktop.isElectron()) {
    return {
      ...DEFAULT_APP_SETTINGS,
      ...appSettings,
    };
  }

  if (legacyDesktopSettings) {
    await deps.desktop.migrateLegacyDesktopSettings(legacyDesktopSettings);
  }

  const desktopSettings = await deps.desktop.loadDesktopSettings();
  return {
    ...DEFAULT_APP_SETTINGS,
    ...appSettings,
    manageBuiltInDaemon: desktopSettings.daemon.manageBuiltInDaemon,
    releaseChannel: desktopSettings.releaseChannel,
  };
}

export function normalizeAppSettings(value: unknown): AppSettings {
  const {
    needsWrite: _needsWrite,
    manageBuiltInDaemon: _manageBuiltInDaemon,
    releaseChannel: _releaseChannel,
    compactToolCalls: _compactToolCalls,
    toolCallDetailLevel: _toolCallDetailLevel,
    uiFontSize: _uiFontSize,
    ...settings
  } = StoredAppSettingsSchema.parse(value);
  return settings;
}

function pickAppSettingsFromLegacy(legacy: StoredAppSettings): AppSettings {
  const settings = normalizeAppSettings(legacy);
  return {
    ...settings,
    // The legacy key rendered content on the interface ramp. Freeze that
    // rendered value into the new independent preference during migration.
    contentFontSize: legacy.uiBaseFontSize,
  };
}

export function parseTerminalScrollbackLines(value: unknown): number | null {
  let numericValue = NaN;
  if (typeof value === "number") {
    numericValue = value;
  } else if (typeof value === "string" && value.trim().length > 0) {
    numericValue = Number(value);
  }
  if (!Number.isFinite(numericValue)) {
    return null;
  }
  return Math.min(
    MAX_TERMINAL_SCROLLBACK_LINES,
    Math.max(MIN_TERMINAL_SCROLLBACK_LINES, Math.floor(numericValue)),
  );
}

export function resolveContentMaxWidth({
  contentWidth,
}: Pick<AppSettings, "contentWidth">): number | undefined {
  switch (contentWidth) {
    case "default":
      return DEFAULT_CONTENT_MAX_WIDTH;
    case "wide":
      return WIDE_CONTENT_MAX_WIDTH;
    case "full":
      return undefined;
    default:
      return contentWidth;
  }
}

export function parseClampedFontSize(
  value: unknown,
  bounds: { min: number; max: number },
): number | null {
  let numericValue = NaN;
  if (typeof value === "number") {
    numericValue = value;
  } else if (typeof value === "string" && value.trim().length > 0) {
    numericValue = Number(value);
  }
  if (!Number.isFinite(numericValue)) {
    return null;
  }
  return Math.min(bounds.max, Math.max(bounds.min, Math.floor(numericValue)));
}

export function sanitizeFontFamily(value: unknown): string | null {
  if (typeof value !== "string") {
    return null;
  }
  const trimmed = value.trim();
  if (trimmed.length === 0) {
    return ""; // explicit empty = default
  }
  if (trimmed.length > MAX_FONT_FAMILY_LENGTH) {
    return null;
  }
  if (/[;{}<>]/.test(trimmed)) {
    return null; // would break the web CSS font-family declaration
  }
  if ([...trimmed].some((char) => char.charCodeAt(0) <= 0x1f)) {
    return null; // control chars would corrupt the font-family string
  }
  // Unistyles serializes theme values into one shared stylesheet. An unfinished
  // string, escape, comment, or block consumes the declarations that follow.
  let quote: string | null = null;
  let escaped = false;
  for (const char of trimmed) {
    if (escaped) {
      escaped = false;
    } else if (char === "\\") {
      escaped = true;
    } else if (quote !== null) {
      if (char === quote) quote = null;
    } else if (char === "'" || char === '"') {
      quote = char;
    } else if (/[()[\]/*]/.test(char)) {
      return null;
    }
  }
  return quote === null && !escaped ? trimmed : null;
}

async function loadLegacyDesktopSettingsFromStorage(storage: KeyValueStorage): Promise<{
  manageBuiltInDaemon?: boolean;
  releaseChannel?: ReleaseChannel;
} | null> {
  const stored = await loadRendererSettingsPayload(storage);
  if (!stored) {
    return null;
  }

  const result: {
    manageBuiltInDaemon?: boolean;
    releaseChannel?: ReleaseChannel;
  } = {};

  if (stored.manageBuiltInDaemon !== undefined) {
    result.manageBuiltInDaemon = stored.manageBuiltInDaemon;
  }
  if (stored.releaseChannel !== undefined) {
    result.releaseChannel = stored.releaseChannel;
  }

  return Object.keys(result).length > 0 ? result : null;
}

async function loadRendererSettingsPayload(
  storage: KeyValueStorage,
): Promise<StoredAppSettings | null> {
  const current = await readSettingsObject(storage, APP_SETTINGS_KEY);
  if (current) {
    return current;
  }

  return readSettingsObject(storage, LEGACY_SETTINGS_KEY);
}

async function readSettingsObject(
  storage: KeyValueStorage,
  key: string,
  signal?: AbortSignal,
): Promise<StoredAppSettings | null> {
  const raw = await storage.getItem(key);
  if (raw === null) {
    return null;
  }

  let decoded: unknown;
  try {
    decoded = JSON.parse(raw);
  } catch {
    if (signal?.aborted) {
      return null;
    }
    console.warn(`[AppSettings] Removing corrupt ${key}: invalid JSON.`);
    await storage.removeItem(key);
    return null;
  }
  return StoredAppSettingsSchema.parse(decoded);
}

async function writeAppSettings(
  storage: KeyValueStorage,
  stored: StoredAppSettings,
  settings: AppSettings,
): Promise<void> {
  const { needsWrite: _needsWrite, ...persistedStored } = stored;
  const storedSidebarRowItems = persistedStored.sidebarRowItems;
  await storage.setItem(
    APP_SETTINGS_KEY,
    JSON.stringify({
      ...persistedStored,
      ...settings,
      sidebarRowItems: { ...storedSidebarRowItems, ...settings.sidebarRowItems },
    }),
  );
}
