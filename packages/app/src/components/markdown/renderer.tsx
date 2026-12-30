import {
  memo,
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type ComponentProps,
} from "react";
import { useTranslation } from "react-i18next";
import { Text, View } from "react-native";
import ChevronDown from "lucide-react-native/icons/chevron-down";
import ChevronRight from "lucide-react-native/icons/chevron-right";
import { EnrichedMarkdownText, type LinkPressEvent } from "react-native-enriched-markdown";
import { StyleSheet, withUnistyles } from "react-native-unistyles";
import {
  useAssistantFileLinkActions,
  useAssistantFileLinkEnvironment,
  type AssistantFileLinkSource,
} from "@/assistant-file-links";
import { useStableEvent } from "@/hooks/use-stable-event";
import { useResourceSaver } from "@/hooks/use-resource-saver";
import { LoadMediaButton } from "@/components/deferred-media";
import { matchCommandLink, useAgentCommandHints, type CommandHints } from "@/agent-commands";
import { useForgeShorthand } from "@/git/forge-shorthand";
import { classifyLink } from "@getpaseo/protocol/link-classification";
import { pluginOverviewUrl } from "@getpaseo/protocol/plugin-overview";
import { openExternalUrl } from "@/utils/open-external-url";
import { useOptionalToast } from "@/contexts/toast-context";
import { AttachmentLightbox, type ImageLightboxSource } from "@/components/attachment-lightbox";
import { PressHighlight } from "@/components/ui/press-highlight";
import type { Theme } from "@/styles/theme";
import { useIsCompactFormFactor } from "@/constants/layout";
import { isWeb } from "@/constants/platform";
import { MARKDOWN_BLOCK_GAP } from "@/styles/density";
import { MarkdownBlockStack } from "./block-stack";
import { splitDetailsBlocks, type MarkdownDetailsSegment } from "./details";
import {
  LinkMenu,
  useLinkMenuLongPress,
  type LinkMenuSubject,
  type LinkMenuWorkspace,
} from "./link-menu";
import { WEB_RENDERERS } from "./renderers";
import { useSelectionMenuItems, type MarkdownSelectionAction } from "./selection-actions";
import { createMarkdownStyles } from "./styles";
import { PENDING_MARKDOWN_IMAGE, type MarkdownDestinations } from "./source";
import {
  createStreamingMarkdownSplitter,
  createStreamingMarkdownStabilizer,
  PENDING_MARKDOWN_LINK,
} from "./streaming";
import { MarkdownStreamingContext } from "./streaming-context";
import {
  retainEphemeralMarkdownOccurrence,
  useMarkdownSource,
  type MarkdownImageContext,
} from "./images";
import { useMarkdownOccurrenceContext } from "./occurrence-context";

import { MermaidFence, splitMermaidFences } from "./fence/mermaid";

export type { MarkdownDestinations };
export type MarkdownSoftBreaks = "break" | "join";

const ThemedMarkdown = withUnistyles(EnrichedMarkdownText);
const ThemedChevronDown = withUnistyles(ChevronDown);
const ThemedChevronRight = withUnistyles(ChevronRight);
const MD4C_FLAGS = { latexMath: true, hardSoftBreaks: true, admonitions: true };
const JOINED_SOFT_BREAKS_MD4C_FLAGS = { ...MD4C_FLAGS, hardSoftBreaks: false };

const foregroundMutedColorMapping = (theme: Theme) => ({ color: theme.colors.foregroundMuted });
const markdownStyle =
  ({ compact, muted, blockGap }: { compact: boolean; muted: boolean; blockGap: number }) =>
  (theme: Theme) =>
    createMarkdownStyles(theme, {
      compact,
      muted,
      blockGap,
    });
const regularCompactLayoutStyle = markdownStyle({
  compact: false,
  muted: false,
  blockGap: MARKDOWN_BLOCK_GAP.compact,
});
const regularWideLayoutStyle = markdownStyle({
  compact: false,
  muted: false,
  blockGap: MARKDOWN_BLOCK_GAP.wide,
});
const compactCompactLayoutStyle = markdownStyle({
  compact: true,
  muted: false,
  blockGap: MARKDOWN_BLOCK_GAP.compact,
});
const compactWideLayoutStyle = markdownStyle({
  compact: true,
  muted: false,
  blockGap: MARKDOWN_BLOCK_GAP.wide,
});
const compactMutedCompactLayoutStyle = markdownStyle({
  compact: true,
  muted: true,
  blockGap: MARKDOWN_BLOCK_GAP.compact,
});
const compactMutedWideLayoutStyle = markdownStyle({
  compact: true,
  muted: true,
  blockGap: MARKDOWN_BLOCK_GAP.wide,
});

function pickMarkdownStyle({
  compact,
  muted,
  isCompactLayout,
}: {
  compact: boolean;
  muted: boolean;
  isCompactLayout: boolean;
}) {
  if (!compact) return isCompactLayout ? regularCompactLayoutStyle : regularWideLayoutStyle;
  if (muted) {
    return isCompactLayout ? compactMutedCompactLayoutStyle : compactMutedWideLayoutStyle;
  }
  return isCompactLayout ? compactCompactLayoutStyle : compactWideLayoutStyle;
}

export interface MarkdownRendererProps extends MarkdownImageContext {
  text: string;
  compact?: boolean;
  /** Muted text colour. Compact surfaces only. */
  muted?: boolean;
  selectable?: boolean;
  streaming?: boolean;
  agentCommands?: boolean;
  /**
   * Which link and image destinations are allowed.
   * - `"host"` (default): host/workspace file links, host images, and web URLs.
   * - `"https"`: absolute `https://` links and images only; never reads host files or recognizes local paths.
   */
  destinations?: MarkdownDestinations;
  /** Recognize workspace forge references such as `#123` when a forge context is present. Defaults to `true`. */
  forgeShorthand?: boolean;
  /** Whether single newlines inside a paragraph break the line (`"break"`, default) or join into one line (`"join"`). */
  softBreaks?: MarkdownSoftBreaks;
  /** Stable occurrence identity for workspace image acquisitions across virtualization remounts. */
  occurrenceKey?: string;
  /** Entries added to the selection menu. Native only: the web has the browser's own. */
  selectionActions?: MarkdownSelectionAction[];
  /** Where `text` starts in the document `selectionActions` are about, when it is a piece of one. */
  textStart?: number;
}

/** All Markdown surfaces share the same engine and source adaptation. */
export const MarkdownRenderer = memo(function MarkdownRenderer(props: MarkdownRendererProps) {
  const segments = useMemo(() => splitDetailsBlocks(props.text), [props.text]);
  if (segments.length === 1 && segments[0]?.kind === "markdown") {
    return <MarkdownBody {...props} />;
  }
  const last = segments.length - 1;
  return (
    <MarkdownBlockStack>
      {segments.map((segment, index) =>
        segment.kind === "details" ? (
          <MarkdownDetails
            key={segment.id}
            {...props}
            segment={segment}
            textStart={(props.textStart ?? 0) + segment.start}
            streaming={props.streaming && index === last}
          />
        ) : (
          <MarkdownBody
            key={segment.id}
            {...props}
            text={segment.source}
            textStart={(props.textStart ?? 0) + segment.start}
            streaming={props.streaming && index === last}
          />
        ),
      )}
    </MarkdownBlockStack>
  );
});

function MarkdownDetails({
  segment,
  ...props
}: MarkdownRendererProps & { segment: MarkdownDetailsSegment }) {
  const [open, setOpen] = useState(segment.open);
  const toggle = useCallback(() => setOpen((current) => !current), []);
  const accessibilityState = useMemo(() => ({ expanded: open }), [open]);
  return (
    <View style={detailsStyles.container}>
      <PressHighlight
        style={detailsStyles.summaryRow}
        onPress={toggle}
        accessibilityRole="button"
        accessibilityState={accessibilityState}
      >
        {open ? (
          <ThemedChevronDown size={14} uniProps={foregroundMutedColorMapping} />
        ) : (
          <ThemedChevronRight size={14} uniProps={foregroundMutedColorMapping} />
        )}
        <Text style={detailsStyles.summaryText}>{segment.summary}</Text>
      </PressHighlight>
      {open ? (
        <View style={detailsStyles.body}>
          <MarkdownRenderer {...props} text={segment.body} />
        </View>
      ) : null}
    </View>
  );
}

/** One run of Markdown between `<details>` blocks: streaming split into sealed parts and a tail. */
const MarkdownBody = memo(function MarkdownBody(props: MarkdownRendererProps) {
  const [split] = useState(createStreamingMarkdownSplitter);
  const [stabilizeTail] = useState(() => createStreamingMarkdownStabilizer().stabilize);
  // Head and tail are one message: an image keeps its acquisition when its block moves into the head.
  const ownOccurrence = useId();
  const occurrenceContext = useMarkdownOccurrenceContext();
  const stableOccurrence = props.occurrenceKey ?? occurrenceContext.occurrenceKey;
  const isEphemeral = stableOccurrence === undefined || occurrenceContext.ephemeral === true;
  const imageOccurrence = stableOccurrence ?? ownOccurrence;
  useEffect(
    () => (isEphemeral ? retainEphemeralMarkdownOccurrence(imageOccurrence) : undefined),
    [imageOccurrence, isEphemeral],
  );
  const Part = props.agentCommands ? CommandMarkdownPart : MarkdownPart;
  const { head, tail } = props.streaming ? split(props.text) : { head: [], tail: "" };
  // Without a head, the whole message is the first part.
  const parts =
    head.length === 0
      ? [{ text: props.text, streaming: props.streaming }]
      : head.map((text) => ({ text, streaming: false }));
  const stableTail = head.length === 0 ? "" : stabilizeTail(tail);
  // The first part stays mounted from the first streamed frame to the completed message, so
  // completion and every boundary move re-render it instead of replacing it. That needs the same
  // children shape in every render: the parts, then the tail slot. Sealed head parts keep their
  // text, so they do not render again. A part is keyed by where it starts in the message, which
  // never changes while it streams.
  const { textStart = 0 } = props;
  let partStart = 0;
  return (
    <MarkdownBlockStack>
      {parts.map((part) => {
        const start = partStart;
        partStart += part.text.length;
        return (
          <Part
            key={start}
            {...props}
            text={part.text}
            textStart={textStart + start}
            streaming={part.streaming}
            imageOccurrence={imageOccurrence}
            ephemeralOccurrence={isEphemeral}
          />
        );
      })}
      {stableTail.trim().length > 0 ? (
        <Part
          key="tail"
          {...props}
          text={stableTail}
          textStart={textStart + partStart}
          streaming
          preStabilized
          imageOccurrence={imageOccurrence}
          ephemeralOccurrence={isEphemeral}
        />
      ) : null}
    </MarkdownBlockStack>
  );
});

interface MarkdownPartProps extends MarkdownRendererProps {
  preStabilized?: boolean;
  /** Identity of the message's image acquisitions, shared by its parts. */
  imageOccurrence: string;
  ephemeralOccurrence?: boolean;
}

const CommandMarkdownPart = memo(function CommandMarkdownPart(props: MarkdownPartProps) {
  const commandHints = useAgentCommandHints();
  return <MarkdownPart {...props} commandHints={commandHints} />;
});

type ReadMarkdownLink =
  | { kind: "web"; url: string }
  | { kind: "command"; command: string }
  | { kind: "source"; source: AssistantFileLinkSource }
  | { kind: "inert" };

/** The text view, with the native gestures of the link menu and the entries of the selection menu. */
function MarkdownText({
  selectionActions,
  textStart,
  ...props
}: ComponentProps<typeof ThemedMarkdown> &
  Pick<MarkdownRendererProps, "selectionActions"> & { markdown: string; textStart: number }) {
  const linkMenuGestures = useLinkMenuLongPress(props.markdown);
  const menuItems = useSelectionMenuItems(selectionActions, props.markdown, textStart);
  return <ThemedMarkdown {...props} {...linkMenuGestures} contextMenuItems={menuItems} />;
}

function resolveHostImageContext(
  destinations: MarkdownDestinations,
  imageContext: MarkdownImageContext,
  environment: ReturnType<typeof useAssistantFileLinkEnvironment>,
): MarkdownImageContext {
  if (destinations === "https") return {};
  const environmentMatchesHost =
    !imageContext.serverId || imageContext.serverId === environment.serverId;
  const client =
    imageContext.client ??
    (environmentMatchesHost && environment.client?.readFileConditional
      ? {
          readFileConditional: environment.client.readFileConditional.bind(environment.client),
        }
      : undefined);
  return {
    workspaceRoot: environmentMatchesHost ? environment.workspaceRoot : undefined,
    serverId: environment.serverId,
    ...imageContext,
    client,
  };
}

function resolveLinkMenuWorkspace(
  environment: ReturnType<typeof useAssistantFileLinkEnvironment>,
  httpsOnly: boolean,
): LinkMenuWorkspace | null {
  if (httpsOnly || !environment.workspaceRoot) return null;
  if (environment.workspace) {
    return { workspace: environment.workspace, workspaceRoot: environment.workspaceRoot };
  }
  if (!environment.serverId) return null;
  return {
    workspace: null,
    serverId: environment.serverId,
    workspaceRoot: environment.workspaceRoot,
  };
}

const MarkdownPart = memo(function MarkdownPart({
  text,
  compact = false,
  muted = false,
  selectable = true,
  streaming = false,
  preStabilized = false,
  agentCommands: _agentCommands,
  destinations = "host",
  forgeShorthand = true,
  softBreaks = "break",
  commandHints = null,
  occurrenceKey: _occurrenceKey,
  imageOccurrence,
  ephemeralOccurrence,
  selectionActions,
  textStart = 0,
  ...imageContext
}: MarkdownPartProps & { commandHints?: CommandHints | null }) {
  const httpsOnly = destinations === "https";
  const environment = useAssistantFileLinkEnvironment();
  const actions = useAssistantFileLinkActions();
  const workspaceForgeShorthand = useForgeShorthand();
  const activeForgeShorthand = forgeShorthand ? workspaceForgeShorthand : null;
  const stabilizerRef = useRef<ReturnType<typeof createStreamingMarkdownStabilizer> | null>(null);
  const stabilizedText = useMemo(() => {
    if (!streaming || preStabilized) return text;
    return (stabilizerRef.current ??= createStreamingMarkdownStabilizer()).stabilize(text);
  }, [streaming, preStabilized, text]);
  const resourceSaver = useResourceSaver();
  const [requestedImages, setRequestedImages] = useState<string | null>(null);
  const loadImages = useCallback(() => setRequestedImages(imageOccurrence), [imageOccurrence]);
  const { markdown, imageSources, linkRecognition, linkSource, deferred } = useMarkdownSource(
    stabilizedText,
    resolveHostImageContext(destinations, imageContext, environment),
    {
      commandNames: commandHints?.names,
      forgeReferencePattern: activeForgeShorthand?.pattern,
      destinations,
    },
    imageOccurrence,
    {
      ephemeral: ephemeralOccurrence,
      streaming,
      deferImages: resourceSaver && requestedImages !== imageOccurrence,
    },
  );
  const { t } = useTranslation();
  const toast = useOptionalToast();
  const [image, setImage] = useState<ImageLightboxSource | null>(null);
  // What a link is, for pressing it and for its menu alike.
  const readLink = useStableEvent(({ url, sourceType }: LinkPressEvent): ReadMarkdownLink => {
    if (streaming && url === PENDING_MARKDOWN_LINK) return { kind: "inert" };
    const command = commandHints && matchCommandLink(url, sourceType, commandHints.names);
    if (command) return { kind: "command", command };
    const forgeUrl = sourceType === "text" ? activeForgeShorthand?.resolve(url) : null;
    if (forgeUrl) return { kind: "web", url: forgeUrl };
    if (httpsOnly) {
      // The parser still autolinks bare http, www and email text; only https links open.
      const safe = pluginOverviewUrl(url);
      return safe ? { kind: "web", url: safe } : { kind: "inert" };
    }
    return { kind: "source", source: linkSource(url, sourceType) };
  });
  const pressLink = useStableEvent((event: LinkPressEvent) => {
    const link = readLink(event);
    if (link.kind === "web") {
      void openExternalUrl(link.url).catch((error) => {
        console.warn("[MarkdownRenderer] Failed to open external URL", error);
        toast?.error(t("workspace.linkActions.openFailed"));
      });
    } else if (link.kind === "command") {
      commandHints?.insert(link.command);
    } else if (link.kind === "source") {
      actions.open(link.source, "preferred");
    }
  });
  const describeLink = useStableEvent((pressed: LinkPressEvent): LinkMenuSubject | null => {
    const link = readLink(pressed);
    const linkWorkspace = resolveLinkMenuWorkspace(environment, httpsOnly);
    const describeUrl = (url: string): LinkMenuSubject | null => {
      const classified = classifyLink(url);
      if (classified.kind === "block") return null;
      return {
        kind: "link",
        linkKind: classified.kind,
        url: classified.url,
        workspace: linkWorkspace,
      };
    };
    if (link.kind === "web") return describeUrl(link.url);
    if (link.kind !== "source") return null;
    const inspection = actions.inspect(link.source);
    if (inspection?.kind === "url") return describeUrl(inspection.url);
    if (!inspection || !linkWorkspace) return null;
    return { kind: "path", source: link.source, inspection, workspace: linkWorkspace };
  });
  const pressImage = useStableEvent(({ url }: { url: string }) => {
    if (url !== PENDING_MARKDOWN_IMAGE) setImage({ type: "uri", uri: url });
  });
  const closeImage = useStableEvent(() => setImage(null));
  const isCompactLayout = useIsCompactFormFactor();
  const segments = useMemo(
    () =>
      isWeb
        ? [{ kind: "markdown", id: "0", source: markdown, start: 0 }]
        : splitMermaidFences(markdown),
    [markdown],
  );
  return (
    <MarkdownStreamingContext.Provider value={streaming}>
      <LinkMenu describeLink={describeLink}>
        <MarkdownBlockStack imageSources={imageSources}>
          {segments.map((segment) =>
            segment.kind === "mermaid" ? (
              <MermaidFence key={`${segment.kind}:${segment.id}`} code={segment.source} />
            ) : (
              <MarkdownText
                key={`${segment.kind}:${segment.id}`}
                markdown={segment.source}
                uniProps={pickMarkdownStyle({ compact, muted, isCompactLayout })}
                flavor="github"
                selectable={selectable}
                md4cFlags={softBreaks === "join" ? JOINED_SOFT_BREAKS_MD4C_FLAGS : MD4C_FLAGS}
                linkRecognition={linkRecognition}
                enableTaskListItemToggle={false}
                enableLinkPreview={false}
                enableBlockContextMenu={false}
                // JS reveal owns pacing; native fade animation is a separate experiment.
                streamingAnimation={false}
                onLinkPress={pressLink}
                onImagePress={pressImage}
                selectionActions={selectionActions}
                textStart={textStart + segment.start}
                renderers={isWeb ? WEB_RENDERERS : undefined}
              />
            ),
          )}
        </MarkdownBlockStack>
      </LinkMenu>
      {deferred ? <LoadMediaButton onPress={loadImages} /> : null}
      {image ? <AttachmentLightbox source={image} onClose={closeImage} /> : null}
    </MarkdownStreamingContext.Provider>
  );
});

const detailsStyles = StyleSheet.create((theme) => ({
  container: {
    borderWidth: theme.borderWidth[1],
    borderColor: theme.colors.border,
    borderRadius: theme.borderRadius.md,
    overflow: "hidden",
  },
  summaryRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[1],
    paddingHorizontal: theme.spacing[2],
    paddingVertical: theme.spacing[2],
    backgroundColor: theme.colors.surface2,
  },
  summaryText: {
    flex: 1,
    minWidth: 0,
    color: theme.colors.foreground,
    fontSize: theme.fontSize.base,
    fontWeight: theme.fontWeight.normal,
    lineHeight: 18,
  },
  body: {
    paddingHorizontal: theme.spacing[2],
    paddingVertical: theme.spacing[2],
  },
}));
