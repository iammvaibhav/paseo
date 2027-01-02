import { useCallback } from "react";
import ArrowDown from "lucide-react-native/icons/arrow-down";
import ArrowUp from "lucide-react-native/icons/arrow-up";
import CircleCheck from "lucide-react-native/icons/circle-check";
import Merge from "lucide-react-native/icons/merge";
import type { PressableStateCallbackType } from "react-native";
import { StyleSheet, withUnistyles } from "react-native-unistyles";
import {
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { Icon, type IconName } from "@/components/ui/icon";
import {
  iconButtonChromeHang,
  useIconButtonChromeGlyphSize,
  useIconButtonChromeHitSlop,
  useIconButtonChromeScope,
  useIconButtonChromeStyle,
} from "@/components/ui/icon-button-chrome";
import { mutedIconColorMapping } from "@/components/ui/icon-color";
import { useIsCompactFormFactor } from "@/constants/layout";
import { ICON_SIZE } from "@/styles/theme";
import type { Topic } from "./types";

const ThemedArrowUp = withUnistyles(ArrowUp);
const ThemedArrowDown = withUnistyles(ArrowDown);
const ThemedMerge = withUnistyles(Merge);
const ThemedClose = withUnistyles(CircleCheck);
const upIcon = <ThemedArrowUp size={ICON_SIZE.sm} uniProps={mutedIconColorMapping} />;
const downIcon = <ThemedArrowDown size={ICON_SIZE.sm} uniProps={mutedIconColorMapping} />;
const mergeIcon = <ThemedMerge size={ICON_SIZE.sm} uniProps={mutedIconColorMapping} />;
const closeIcon = <ThemedClose size={ICON_SIZE.sm} uniProps={mutedIconColorMapping} />;

/** What the list can do with one open topic. Stable across renders, so rows stay memoized. */
export interface TopicRowActions {
  move(topic: Topic, step: -1 | 1): void;
  merge(topic: Topic): void;
  close(topic: Topic): void;
}

/** The same actions behind a row's ⋮ and the open topic's ⋯. */
export function TopicMenuItems({
  topic,
  actions,
  canMoveUp,
  canMoveDown,
  showClose,
}: {
  topic: Topic;
  actions: TopicRowActions;
  canMoveUp: boolean;
  canMoveDown: boolean;
  /** Off where the page already has a Close topic button. */
  showClose: boolean;
}) {
  const moveUp = useCallback(() => actions.move(topic, -1), [actions, topic]);
  const moveDown = useCallback(() => actions.move(topic, 1), [actions, topic]);
  const merge = useCallback(() => actions.merge(topic), [actions, topic]);
  const close = useCallback(() => actions.close(topic), [actions, topic]);
  return (
    <>
      <DropdownMenuItem
        leading={upIcon}
        disabled={!canMoveUp}
        onSelect={moveUp}
        testID={`topic-move-up-${topic.id}`}
      >
        Move up
      </DropdownMenuItem>
      <DropdownMenuItem
        leading={downIcon}
        disabled={!canMoveDown}
        onSelect={moveDown}
        testID={`topic-move-down-${topic.id}`}
      >
        Move down
      </DropdownMenuItem>
      <DropdownMenuSeparator />
      <DropdownMenuItem leading={mergeIcon} onSelect={merge} testID={`topic-merge-${topic.id}`}>
        Merge into…
      </DropdownMenuItem>
      {showClose ? (
        <DropdownMenuItem leading={closeIcon} onSelect={close} testID={`topic-close-${topic.id}`}>
          Close topic
        </DropdownMenuItem>
      ) : null}
    </>
  );
}

type TriggerState = PressableStateCallbackType & { hovered?: boolean; open?: boolean };
// The frame reaches past the glyph, so the glyph sits on the header's trailing rail.
const TRIGGER_HANG = iconButtonChromeHang("small");

/** A header icon that opens a menu. `active` marks one whose choices are narrowing the list. */
export function HeaderMenuTrigger({
  icon,
  label,
  active = false,
  testID,
}: {
  icon: IconName;
  label: string;
  active?: boolean;
  testID: string;
}) {
  const compact = useIsCompactFormFactor();
  const inPill = useIconButtonChromeScope() === "pill";
  const style = useIconButtonChromeStyle({
    size: "small",
    compact,
    active,
    style: inPill ? undefined : styles.trigger,
  });
  const glyphSize = useIconButtonChromeGlyphSize("small", compact);
  const hitSlop = useIconButtonChromeHitSlop("small");
  const renderGlyph = useCallback(
    ({ hovered, open }: TriggerState) => (
      <Icon
        name={icon}
        bareSize={glyphSize}
        tone={active || hovered || open ? "foreground" : undefined}
      />
    ),
    [active, glyphSize, icon],
  );
  return (
    <DropdownMenuTrigger
      accessibilityRole="button"
      accessibilityLabel={label}
      hitSlop={hitSlop}
      style={style}
      testID={testID}
    >
      {renderGlyph}
    </DropdownMenuTrigger>
  );
}

const styles = StyleSheet.create({
  trigger: { marginVertical: TRIGGER_HANG, marginRight: TRIGGER_HANG },
});
