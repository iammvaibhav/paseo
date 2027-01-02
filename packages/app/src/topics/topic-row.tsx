import { memo, useCallback, useMemo, type ReactNode, type Ref } from "react";
import { Text, View } from "react-native";
import EllipsisVertical from "lucide-react-native/icons/ellipsis-vertical";
import { StyleSheet, withUnistyles } from "react-native-unistyles";
import { useRowPointer } from "@/components/settings/row-header";
import { useRowAffordanceVisibility } from "@/components/settings/row-header-menu";
import { Checkbox, useCheckboxSpaceKey } from "@/components/ui/checkbox";
import { DropdownMenu, DropdownMenuContent } from "@/components/ui/dropdown-menu";
import { FOCUS_RING_INSET } from "@/components/ui/icon-button-chrome";
import { TOUCH_TARGET } from "@/components/ui/control-geometry";
import { mutedIconColorMapping } from "@/components/ui/icon-color";
import { ToolbarButton } from "@/components/ui/pane-content-toolbar";
import { PressRow, type PressRowProps } from "@/components/ui/press-row";
import { isNative, isWeb } from "@/constants/platform";
import { useShowsRowControlsWithoutHover } from "@/hooks/hover-reveal";
import { ICON_SIZE } from "@/styles/theme";
import { topicRowDataset } from "./list-keys";
import { peopleLine, rowDate } from "./model";
import { TopicReferenceItems, TopicMenuItems, type TopicRowActions } from "./topic-menu";
import type { Topic } from "./types";

const ThemedEllipsis = withUnistyles(EllipsisVertical);
const MENU_WIDTH = 180;

// A hold starts a drag on a touch screen. Claiming the long press keeps its release from opening
// the topic.
const claimLongPress = isNative ? () => {} : undefined;

interface TopicRowFrameProps {
  topic: Topic;
  /** Names the row in tests. One topic can have several rows in the log. */
  rowId: string;
  accessibilityLabel: string;
  selected: boolean;
  /** Tab stops at one row of the list; arrow keys reach the others. */
  isTabStop: boolean;
  onPress(): void;
  /** Set while rows are being picked: the row is a checkbox then. */
  checked?: boolean;
  menu?: ReactNode;
  /** Reports the selected row, for the list to bring it on screen. */
  selectedRef?: Ref<View>;
  onFocusWithin?: PressRowProps["onFocusWithin"];
  onBlurWithin?: PressRowProps["onBlurWithin"];
  pointer: ReturnType<typeof useRowPointer>;
  children: ReactNode;
}

/** The pressable shape every topic row shares: its fill, selection mark, checkbox and menu slot. */
export function TopicRowFrame({
  topic,
  rowId,
  accessibilityLabel,
  selected,
  isTabStop,
  onPress,
  checked,
  menu,
  selectedRef,
  onFocusWithin,
  onBlurWithin,
  pointer,
  children,
}: TopicRowFrameProps) {
  const picking = checked !== undefined;
  const spaceKey = useCheckboxSpaceKey(onPress, !picking);
  const touch = useShowsRowControlsWithoutHover();
  const copyMenu = useMemo(
    () =>
      !picking && topic.state === "settled" ? (
        <View style={touch ? styles.touchMenu : styles.menu}>
          <DropdownMenu compactMode="sheet">
            <ToolbarButton
              kind="menu"
              style={touch ? styles.touchButton : undefined}
              label={`Actions for ${topic.title}`}
              testID={`topic-menu-${topic.id}`}
            >
              <ThemedEllipsis size={ICON_SIZE.sm} uniProps={mutedIconColorMapping} />
            </ToolbarButton>
            <DropdownMenuContent side="bottom" align="end" width={MENU_WIDTH}>
              <TopicReferenceItems topic={topic} />
            </DropdownMenuContent>
          </DropdownMenu>
        </View>
      ) : undefined,
    [picking, topic, touch],
  );
  const accessibilityState = useMemo(
    () => (picking ? { checked } : { selected }),
    [checked, picking, selected],
  );
  const webProps = useMemo(
    () =>
      isWeb
        ? {
            tabIndex: isTabStop || picking ? (0 as const) : (-1 as const),
            dataSet: topicRowDataset(topic.id),
            ...(selected && !picking ? { "aria-current": "true" as const } : null),
            ...(picking ? { "aria-checked": checked } : null),
          }
        : null,
    [checked, isTabStop, picking, selected, topic.id],
  );
  const mark = useMemo(
    () => (selected && !picking ? <View style={styles.mark} /> : null),
    [picking, selected],
  );
  return (
    <PressRow
      ref={selected ? selectedRef : undefined}
      {...webProps}
      {...spaceKey}
      {...pointer.handlers}
      style={[
        styles.row,
        pointer.engaged && styles.rowHovered,
        selected && !picking && styles.rowSelected,
      ]}
      highlightStyle={styles.rowPressed}
      pressTargetStyle={styles.pressTarget}
      contentStyle={styles.content}
      decoration={mark}
      actions={menu ?? copyMenu}
      onFocusWithin={onFocusWithin}
      onBlurWithin={onBlurWithin}
      onPress={onPress}
      onLongPress={claimLongPress}
      accessibilityRole={picking ? "checkbox" : "button"}
      accessibilityLabel={accessibilityLabel}
      accessibilityState={accessibilityState}
      testID={`topic-row-${rowId}`}
      pressTestID={`topic-row-press-${rowId}`}
    >
      {picking ? <Checkbox checked={checked} /> : null}
      <View
        style={[
          styles.text,
          topic.state === "settled" && !pointer.engaged && !selected && styles.quiet,
        ]}
      >
        {children}
      </View>
    </PressRow>
  );
}

export interface TopicRowProps {
  topic: Topic;
  today: number;
  selected: boolean;
  isTabStop: boolean;
  checked?: boolean;
  dragging?: boolean;
  canMoveUp: boolean;
  canMoveDown: boolean;
  actions: TopicRowActions;
  selectedRef?: Ref<View>;
  onOpen(topicId: string): void;
  onToggle(topic: Topic): void;
}

/** An open topic in the list: its name and date, where it stands, and who is on it. */
export const TopicRow = memo(function TopicRow({
  topic,
  today,
  selected,
  isTabStop,
  checked,
  dragging = false,
  canMoveUp,
  canMoveDown,
  actions,
  selectedRef,
  onOpen,
  onToggle,
}: TopicRowProps) {
  const pointer = useRowPointer(dragging);
  const { shown, menuProps, onFocus, onBlur } = useRowAffordanceVisibility(pointer.engaged);
  const isTouch = useShowsRowControlsWithoutHover();
  const picking = checked !== undefined;
  const press = useCallback(() => {
    if (picking) onToggle(topic);
    else onOpen(topic.id);
  }, [onOpen, onToggle, picking, topic]);

  const showMenu = (shown || isTouch) && !picking && topic.state !== "settled";
  const menu = useMemo(
    () =>
      showMenu ? (
        <View style={isTouch ? styles.touchMenu : styles.menu}>
          <DropdownMenu {...menuProps} compactMode="sheet">
            <ToolbarButton
              kind="menu"
              style={isTouch ? styles.touchButton : undefined}
              label={`Actions for ${topic.title}`}
              testID={`topic-menu-${topic.id}`}
            >
              <ThemedEllipsis size={ICON_SIZE.sm} uniProps={mutedIconColorMapping} />
            </ToolbarButton>
            <DropdownMenuContent side="bottom" align="end" width={MENU_WIDTH}>
              <TopicMenuItems
                topic={topic}
                actions={actions}
                canMoveUp={canMoveUp}
                canMoveDown={canMoveDown}
                showClose
              />
            </DropdownMenuContent>
          </DropdownMenu>
        </View>
      ) : null,
    [actions, canMoveDown, canMoveUp, menuProps, showMenu, topic, isTouch],
  );

  const date = rowDate(topic, today);
  const outcome = topic.state === "settled" ? topic.outcomes.at(-1) : undefined;
  const line =
    outcome?.line === "Closed by Vaibhav"
      ? (topic.description ?? topic.line)
      : (outcome?.line ?? topic.line);
  const people = peopleLine(topic);
  return (
    <TopicRowFrame
      topic={topic}
      rowId={topic.id}
      accessibilityLabel={`${topic.title}, ${line}, ${date}, ${people}`}
      selected={selected}
      isTabStop={isTabStop}
      onPress={press}
      checked={checked}
      menu={menu}
      // The copy under the pointer is not the row to scroll to.
      selectedRef={dragging ? undefined : selectedRef}
      onFocusWithin={onFocus}
      onBlurWithin={onBlur}
      pointer={pointer}
    >
      <TopicRowHeading
        title={topic.title}
        trailing={date}
        urgent={topic.state !== "settled" && topic.priority === "high"}
      />
      <Text style={styles.line} numberOfLines={1}>
        {line}
      </Text>
      <Text style={styles.people} numberOfLines={1}>
        {people}
      </Text>
    </TopicRowFrame>
  );
});

/** A row's first line, shared with the log so both lists read as one. */
export function TopicRowHeading({
  title,
  trailing,
  urgent = false,
}: {
  title: string;
  trailing: string;
  urgent?: boolean;
}) {
  return (
    <View style={styles.titleLine}>
      <Text style={styles.title} numberOfLines={1}>
        {title}
      </Text>
      <Text style={[styles.trailing, urgent && styles.trailingUrgent]}>{trailing}</Text>
    </View>
  );
}

const MARK_WIDTH = 3;

const styles = StyleSheet.create((theme) => ({
  row: {
    flexDirection: "row",
    alignItems: "center",
    marginHorizontal: theme.spacing[2],
    paddingHorizontal: theme.spacing[3],
    paddingVertical: theme.spacing[3],
    borderRadius: theme.borderRadius.lg,
  },
  rowHovered: {
    backgroundColor: theme.colors.surfaceHover,
  },
  rowSelected: {
    backgroundColor: theme.colors.surfaceSelected,
  },
  rowPressed: {
    backgroundColor: theme.colors.interactionHighlight,
  },
  pressTarget: {
    borderRadius: theme.borderRadius.lg,
    // The list clips what is drawn outside a row, so the focus ring stays inside it.
    outlineOffset: FOCUS_RING_INSET,
  },
  mark: {
    position: "absolute",
    left: 0,
    top: theme.spacing[4],
    bottom: theme.spacing[4],
    width: MARK_WIDTH,
    borderRadius: theme.borderRadius.full,
    backgroundColor: theme.colors.accentBright,
    pointerEvents: "none",
  },
  content: {
    flex: 1,
    minWidth: 0,
    alignItems: "center",
    gap: theme.spacing[3],
  },
  text: {
    flex: 1,
    minWidth: 0,
    gap: theme.spacing[1],
  },
  quiet: { opacity: 0.8 },
  titleLine: {
    flexDirection: "row",
    alignItems: "baseline",
    gap: theme.spacing[3],
  },
  title: {
    flex: 1,
    minWidth: 0,
    color: theme.colors.foreground,
    fontSize: theme.fontSize.base,
  },
  trailing: {
    flexShrink: 0,
    color: theme.colors.foregroundMuted,
    fontSize: theme.fontSize.sm,
  },
  trailingUrgent: {
    color: theme.colors.statusWarning,
  },
  line: {
    color: theme.colors.foregroundMuted,
    fontSize: theme.fontSize.base,
  },
  // The ⋮ ends this line when the row is pointed at, so the line always leaves it room.
  people: {
    paddingRight: theme.spacing[6],
    color: theme.colors.foregroundExtraMuted,
    fontSize: theme.fontSize.sm,
  },
  touchMenu: {
    width: TOUCH_TARGET,
    flexShrink: 0,
    marginRight: -theme.spacing[2],
    marginLeft: theme.spacing[1],
  },
  touchButton: { width: TOUCH_TARGET, height: TOUCH_TARGET },
  menu: {
    position: "absolute",
    right: theme.spacing[2],
    bottom: theme.spacing[2],
  },
}));
