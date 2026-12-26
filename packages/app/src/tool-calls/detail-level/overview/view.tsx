import React, {
  Children,
  isValidElement,
  memo,
  useCallback,
  useEffect,
  useMemo,
  type ReactNode,
} from "react";
import { View } from "react-native";
import ChevronRight from "lucide-react-native/icons/chevron-right";
import { StyleSheet } from "react-native-unistyles";
import type { ToolCallDetail } from "@getpaseo/protocol/agent-types";
import { useDisclosureHold } from "@/agent-stream/disclosure";
import { EXPANDABLE_BADGE_ICON_SLOT, ExpandableBadge } from "@/components/message";
import { ToolCallDetailsContent } from "@/components/tool-call-details";
import { useToolCallSheet } from "@/components/tool-call-sheet";
import { useIsCompactFormFactor } from "@/constants/layout";
import { useRevealedText } from "@/hooks/use-revealed-text";
import { useToolCallExpanded } from "@/tool-calls/expansion-context";
import { buildToolCallPresentation } from "@/tool-calls/presentation";
import { useTargetAgentTitle } from "@/tool-calls/use-target-agent-title";
import type { StreamItem, ThoughtItem, ToolCallItem } from "@/types/stream";
import { resolveToolCallIcon } from "@/utils/tool-call-icon";
import { describeToolCall } from "../grouping";
import { useOverviewSummaryLabel } from "./label";
import type { OverviewSummary, OverviewToolCallGroup } from "./model";
import { OverviewToolCallGroupSheet } from "./sheet";

export const TOOL_CALL_RUN_DETAIL_MAX_HEIGHT = 400;
const EMPTY_SUMMARY: OverviewSummary = {
  thoughtCount: 0,
  editedFileCount: 0,
  commandCount: 0,
  readFileCount: 0,
  searchCount: 0,
  fetchCount: 0,
  otherToolCount: 0,
  paseoActions: {},
  failedCount: 0,
};

export interface ToolCallRunRowProps {
  item: Extract<StreamItem, { kind: "tool_call" | "thought" }>;
  group: OverviewToolCallGroup | undefined;
  isGroupExpanded: boolean;
  isLastInSequence: boolean;
  cwd?: string;
  serverId?: string;
  autoExpandReasoning: boolean;
  /** Open state a lone row follows until the reader toggles it. */
  autoExpanded?: boolean;
  onGroupExpandedChange: (groupId: string, expanded: boolean) => void;
  onOpenFilePath?: (filePath: string) => void;
  onInlineDetailsExpandedChangeByItemId?: (itemId: string, expanded: boolean) => void;
  children?: ReactNode;
}

function getLoneItemDescriptor(item: ToolCallItem | ThoughtItem, revealedThoughtText: string) {
  if (item.kind === "thought") {
    const detail: ToolCallDetail = {
      type: "unknown",
      input: revealedThoughtText.trimEnd(),
      output: null,
    };
    return {
      toolName: "thinking",
      mcp: undefined,
      status: item.status === "ready" ? ("completed" as const) : ("executing" as const),
      error: null as unknown,
      detail,
      metadata: undefined,
    };
  }
  const descriptor = describeToolCall(item);
  return {
    toolName: descriptor.name,
    mcp: descriptor.mcp,
    status: descriptor.status,
    error: descriptor.error,
    detail: descriptor.detail,
    metadata: descriptor.metadata,
  };
}

function resolveBadgeDisplay(input: {
  group: OverviewToolCallGroup | undefined;
  aggregateSummary: string;
  loneDescriptor: ReturnType<typeof getLoneItemDescriptor>;
  lonePresentation: ReturnType<typeof buildToolCallPresentation>;
}) {
  if (input.group) {
    return {
      testID: "tool-call-group",
      label: input.aggregateSummary,
      secondaryLabel: undefined,
      icon: ChevronRight,
      isLoading: input.group.isLoading,
      isError: false,
      canOpenDetails: true,
    };
  }
  return {
    testID: "tool-call-badge",
    label: input.lonePresentation.displayName,
    secondaryLabel: input.lonePresentation.summary,
    icon: input.lonePresentation.icon,
    isLoading:
      input.loneDescriptor.status === "running" || input.loneDescriptor.status === "executing",
    isError: input.loneDescriptor.status === "failed",
    canOpenDetails: input.lonePresentation.canOpenDetails,
  };
}

function useToolCallRunPresentation(input: {
  item: ToolCallRunRowProps["item"];
  group: ToolCallRunRowProps["group"];
  cwd: string | undefined;
  serverId: string | undefined;
}) {
  const { item, group, cwd, serverId } = input;
  const revealedThoughtText = useRevealedText(
    item.kind === "thought" ? item.text : "",
    item.kind === "thought" && item.status !== "ready" ? "streaming" : "complete",
  );
  const loneDescriptor = useMemo(
    () => getLoneItemDescriptor(item, revealedThoughtText),
    [item, revealedThoughtText],
  );
  const targetAgentTitle = useTargetAgentTitle({
    serverId,
    toolName: loneDescriptor.toolName,
    mcp: loneDescriptor.mcp,
    detail: loneDescriptor.detail,
  });
  const lonePresentation = useMemo(
    () =>
      buildToolCallPresentation({
        toolName: loneDescriptor.toolName,
        mcp: loneDescriptor.mcp,
        status: loneDescriptor.status,
        error: loneDescriptor.error ?? null,
        detail: loneDescriptor.detail,
        metadata: loneDescriptor.metadata,
        cwd,
        targetAgentTitle,
        resolveIcon: resolveToolCallIcon,
      }),
    [cwd, loneDescriptor, targetAgentTitle],
  );
  const aggregateSummary = useOverviewSummaryLabel(group?.summary ?? EMPTY_SUMMARY);
  return {
    loneDescriptor,
    lonePresentation,
    aggregateSummary,
  };
}

/**
 * Unified 1..N tool-run row shell. Keeps a single `<ExpandableBadge>` mounted as a lone tool call
 * (or thought) grows into a multi-call group, preserving card geometry, hover/shimmer state, and
 * any expanded tool details inside.
 */
export const ToolCallRunRow = memo(function ToolCallRunRow({
  item,
  group,
  isGroupExpanded,
  isLastInSequence,
  cwd,
  serverId,
  autoExpandReasoning,
  autoExpanded,
  onGroupExpandedChange,
  onOpenFilePath,
  onInlineDetailsExpandedChangeByItemId,
  children,
}: ToolCallRunRowProps) {
  const isCompact = useIsCompactFormFactor();
  const hold = useDisclosureHold();
  const { openToolCall } = useToolCallSheet();

  // A toggle stores the reader's choice; until then the row follows autoExpanded.
  const { expanded: loneExpanded, toggle: toggleLoneExpanded } = useToolCallExpanded({
    callId: item.id,
    defaultExpanded: autoExpanded ?? (item.kind === "thought" ? autoExpandReasoning : false),
    standalone: true,
  });

  const { loneDescriptor, lonePresentation, aggregateSummary } = useToolCallRunPresentation({
    item,
    group,
    cwd,
    serverId,
  });

  const isGrouped = group !== undefined;
  const isThoughtForceInline = !isGrouped && item.kind === "thought" && autoExpandReasoning;
  const shouldRenderInline = !isCompact || isThoughtForceInline;
  const isExpanded = isGrouped
    ? shouldRenderInline && isGroupExpanded
    : shouldRenderInline && loneExpanded;

  const isInlineLoneExpanded = shouldRenderInline && !isGrouped && loneExpanded;
  useEffect(() => {
    onInlineDetailsExpandedChangeByItemId?.(item.id, isInlineLoneExpanded);
  }, [isInlineLoneExpanded, item.id, onInlineDetailsExpandedChangeByItemId]);
  useEffect(() => {
    return () => {
      onInlineDetailsExpandedChangeByItemId?.(item.id, false);
    };
  }, [item.id, onInlineDetailsExpandedChangeByItemId]);

  const handleOpenFile = useMemo(() => {
    if (isGrouped) return undefined;
    const openFilePath = lonePresentation.openFilePath;
    if (!openFilePath || !onOpenFilePath) return undefined;
    return () => onOpenFilePath(openFilePath);
  }, [isGrouped, lonePresentation.openFilePath, onOpenFilePath]);

  const groupId = group?.run.id ?? item.id;
  const handleToggle = useCallback(() => {
    if (isGrouped) {
      const apply = () => onGroupExpandedChange(groupId, !isGroupExpanded);
      if (isCompact) apply();
      else hold(apply);
      return;
    }
    if (!shouldRenderInline) {
      openToolCall({
        toolName: loneDescriptor.toolName,
        mcp: loneDescriptor.mcp,
        displayName: lonePresentation.displayName,
        summary: lonePresentation.summary,
        detail: lonePresentation.detail,
        errorText: lonePresentation.errorText,
        icon: lonePresentation.icon,
        showLoadingSkeleton: lonePresentation.isLoadingDetails,
      });
    } else {
      hold(toggleLoneExpanded);
    }
  }, [
    groupId,
    hold,
    isCompact,
    isGroupExpanded,
    isGrouped,
    loneDescriptor.mcp,
    loneDescriptor.toolName,
    lonePresentation.detail,
    lonePresentation.displayName,
    lonePresentation.errorText,
    lonePresentation.icon,
    lonePresentation.isLoadingDetails,
    lonePresentation.summary,
    onGroupExpandedChange,
    openToolCall,
    shouldRenderInline,
    toggleLoneExpanded,
  ]);

  const closeGroup = useCallback(() => {
    onGroupExpandedChange(groupId, false);
  }, [groupId, onGroupExpandedChange]);

  const renderDetails = useCallback(() => {
    if (!shouldRenderInline) return null;
    if (isGrouped) {
      // The steps hang off a rail under the summary's chevron, each on its own branch.
      const steps = Children.toArray(children);
      return (
        <View style={styles.tree}>
          {steps.map((step, index) => (
            <View
              key={isValidElement(step) && step.key !== null ? step.key : index}
              style={styles.branch}
            >
              <View style={index === steps.length - 1 ? styles.railEnd : styles.rail} />
              <View style={styles.twig} />
              {step}
            </View>
          ))}
        </View>
      );
    }
    return (
      <ToolCallDetailsContent
        borderless
        toolName={loneDescriptor.toolName}
        mcp={loneDescriptor.mcp}
        detail={lonePresentation.detail}
        errorText={lonePresentation.errorText}
        maxHeight={TOOL_CALL_RUN_DETAIL_MAX_HEIGHT}
        showLoadingSkeleton={lonePresentation.isLoadingDetails}
      />
    );
  }, [
    children,
    isGrouped,
    loneDescriptor.mcp,
    loneDescriptor.toolName,
    lonePresentation.detail,
    lonePresentation.errorText,
    lonePresentation.isLoadingDetails,
    shouldRenderInline,
  ]);

  const badge = resolveBadgeDisplay({
    group,
    aggregateSummary,
    loneDescriptor,
    lonePresentation,
  });

  return (
    <>
      <ExpandableBadge
        testID={badge.testID}
        label={badge.label}
        secondaryLabel={badge.secondaryLabel}
        icon={badge.icon}
        isLoading={badge.isLoading}
        isError={badge.isError}
        isExpanded={isExpanded}
        isLastInSequence={isLastInSequence}
        onToggle={badge.canOpenDetails ? handleToggle : undefined}
        onOpenFile={handleOpenFile}
        renderDetails={badge.canOpenDetails && shouldRenderInline ? renderDetails : undefined}
        nestedDetails={isGrouped}
      />
      {isCompact && isGrouped ? (
        <OverviewToolCallGroupSheet
          visible={isGroupExpanded}
          summary={aggregateSummary}
          onClose={closeGroup}
        >
          {children}
        </OverviewToolCallGroupSheet>
      ) : null}
    </>
  );
});
ToolCallRunRow.displayName = "ToolCallRunRow";

// Badge geometry: a row's icon sits after the row padding (8) and is 22 wide, and the
// header line is centered 17px down (6 padding + 22 / 2).
const ROW_PADDING = 8;
const ICON_CENTER_X = ROW_PADDING + (EXPANDABLE_BADGE_ICON_SLOT - 4) / 2;
const HEADER_CENTER_Y = 17;
// Child badges pull out by 13 (their container margin); this puts their icon past the twig.
const BRANCH_INDENT = 25;
const TWIG_WIDTH = 14;

const styles = StyleSheet.create((theme) => ({
  tree: {
    marginLeft: ICON_CENTER_X,
  },
  branch: {
    position: "relative",
    paddingLeft: BRANCH_INDENT,
  },
  rail: {
    position: "absolute",
    left: 0,
    top: 0,
    bottom: 0,
    width: theme.borderWidth[1],
    backgroundColor: theme.colors.surface3,
  },
  // The last step's rail stops at its twig, closing the tree.
  railEnd: {
    position: "absolute",
    left: 0,
    top: 0,
    height: HEADER_CENTER_Y + 1,
    width: theme.borderWidth[1],
    backgroundColor: theme.colors.surface3,
  },
  twig: {
    position: "absolute",
    left: 0,
    top: HEADER_CENTER_Y,
    width: TWIG_WIDTH,
    height: theme.borderWidth[1],
    backgroundColor: theme.colors.surface3,
  },
}));
