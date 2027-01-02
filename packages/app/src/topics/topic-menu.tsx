import { useCallback } from "react";
import ArrowDown from "lucide-react-native/icons/arrow-down";
import ArrowUp from "lucide-react-native/icons/arrow-up";
import CircleCheck from "lucide-react-native/icons/circle-check";
import Merge from "lucide-react-native/icons/merge";
import Copy from "lucide-react-native/icons/copy";
import ArrowUpRight from "lucide-react-native/icons/arrow-up-right";
import { Text, View } from "react-native";
import { useHostLabel } from "@/runtime/host-runtime";
import { participants } from "./model";
import { openTopicSource } from "./navigation";
import { buildInternalLink } from "@getpaseo/protocol/internal-link";
import { copyToClipboard } from "@/utils/copy-to-clipboard";
import { useToast } from "@/contexts/toast-context";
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
import type { Topic, TopicAgent } from "./types";

const ThemedArrowUp = withUnistyles(ArrowUp);
const ThemedArrowDown = withUnistyles(ArrowDown);
const ThemedMerge = withUnistyles(Merge);
const ThemedCopy = withUnistyles(Copy);
const copyIcon = <ThemedCopy size={ICON_SIZE.sm} uniProps={mutedIconColorMapping} />;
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

const ThemedOpen = withUnistyles(ArrowUpRight);
const openIcon = <ThemedOpen size={ICON_SIZE.sm} uniProps={mutedIconColorMapping} />;

function AgentLink({
  person,
  menu,
  showHost,
}: {
  person: TopicAgent;
  menu: boolean;
  showHost: boolean;
}) {
  const host = useHostLabel(person.serverId);
  const name = showHost && host !== person.serverId ? `${person.name} · ${host}` : person.name;
  const open = useCallback(() => openTopicSource(person), [person]);
  if (menu)
    return (
      <DropdownMenuItem leading={openIcon} onSelect={open} testID={`topic-open-${person.agentId}`}>
        Open {name}
      </DropdownMenuItem>
    );
  return (
    <Text
      accessibilityRole="link"
      accessibilityLabel={`Open ${name}`}
      onPress={open}
      style={peopleStyles.name}
      testID={`topic-agent-${person.agentId}`}
    >
      {name} ↗
    </Text>
  );
}

function agentLinks(topic: Topic, menu: boolean) {
  const people = participants(topic);
  const multipleHosts = people.some((person) => person.serverId !== topic.owner.serverId);
  return people.map((person) => (
    <AgentLink
      key={`${person.serverId}:${person.agentId}`}
      person={person}
      menu={menu}
      showHost={multipleHosts}
    />
  ));
}
export function TopicPeople({ topic }: { topic: Topic }) {
  return <View style={peopleStyles.people}>{agentLinks(topic, false)}</View>;
}
const peopleStyles = StyleSheet.create((theme) => ({
  people: {
    flexDirection: "row",
    flexWrap: "wrap",
    alignItems: "center",
    columnGap: theme.spacing[4],
    rowGap: theme.spacing[1],
  },
  name: {
    color: theme.colors.foregroundMuted,
    fontSize: theme.fontSize.sm,
    fontWeight: theme.fontWeight.medium,
    paddingVertical: theme.spacing[1],
  },
}));

export function TopicReferenceItems({ topic }: { topic: Topic }) {
  const toast = useToast();
  const copy = useCallback(() => {
    const url = buildInternalLink({ kind: "route", route: `/topics?topicId=${topic.id}` });
    void copyToClipboard(`${topic.title} — ${url}`)
      .then(() => toast.copied("Reference copied"))
      .catch(() => toast.error("Unable to copy reference"));
  }, [topic.title, topic.id, toast]);
  return (
    <>
      {agentLinks(topic, true)}
      <DropdownMenuItem leading={copyIcon} onSelect={copy} testID={`topic-copy-${topic.id}`}>
        Copy reference
      </DropdownMenuItem>
    </>
  );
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
      <TopicReferenceItems topic={topic} />
      <DropdownMenuSeparator />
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
