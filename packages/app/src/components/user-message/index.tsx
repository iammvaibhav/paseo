import { useState, useCallback, useLayoutEffect, useMemo, useRef, type ReactNode } from "react";
import { Text, View, type LayoutChangeEvent, type ViewStyle } from "react-native";
import { StyleSheet } from "react-native-unistyles";
import { useTranslation } from "react-i18next";
import Webhook from "lucide-react-native/icons/webhook";
import type { AgentMessage } from "@getpaseo/protocol/agent-message";
import { HostAccountAvatar } from "@/accounts";
import { Button } from "@/components/ui/button";
import { CONTROL_HEIGHTS } from "@/components/ui/control-geometry";
import { EdgeFade } from "@/components/ui/edge-fade";
import { useProviderIcon } from "@/components/provider-icons";
import { useSessionStore } from "@/stores/session-store";
import type { ResolvedAuthor } from "@/types/stream";
import { navigateToAgent } from "@/utils/navigate-to-agent";
import { isNative } from "@/constants/platform";
import { useDisclosureHold } from "@/agent-stream/disclosure";
import { readCurrentViewportSnapshot } from "@/shell-layout/viewport-context";
import { applyOrDeferLayoutUpdate, useLayoutCommitDeferral } from "@/utils/layout-commit-deferral";
import { useUserMessageExpanded } from "./expansion-context";
import {
  buildPreviewOverflowCacheKey,
  rememberMessagePreviewOverflow,
  resolveInitialMessagePreviewOverflow,
  resolveUserMessageTextWidth,
  USER_MESSAGE_PREVIEW_HEIGHT,
  USER_MESSAGE_COLLAPSED_HEIGHT,
} from "./preview-height";

// Show more and show less sit under the text they open and close.
const TRIGGER_BELOW_CONTENT = { triggerEdge: "bottom" } as const;
// Native View still clips with "scroll", but Yoga measures its children without
// the height cap. "hidden" caps the measured body too, hiding the expand control.
// Overlay the control so the first layout and the measured layout have the same height.
const previewStyle: ViewStyle = {
  maxHeight: USER_MESSAGE_COLLAPSED_HEIGHT,
  overflow: isNative ? "scroll" : "hidden",
};
// Web fades the text itself, so the fade matches any bubble fill, including glass tints.
const FADE_MASK = `linear-gradient(to bottom, black ${USER_MESSAGE_PREVIEW_HEIGHT - 48}px, transparent ${USER_MESSAGE_PREVIEW_HEIGHT}px)`;
// React Native Web passes CSS mask properties through; ViewStyle has no type for them.
const webFadeStyle = { maskImage: FADE_MASK, WebkitMaskImage: FADE_MASK } as unknown as ViewStyle;

function resolveMessagePreviewSeed(
  itemId: string,
  text: string | undefined,
  hasAttachments: boolean,
): { cacheKey: string | null; resetKey: string; initialOverflowing: boolean } {
  if (text === undefined && !hasAttachments) {
    return { cacheKey: null, resetKey: itemId, initialOverflowing: false };
  }
  const viewport = readCurrentViewportSnapshot();
  const textWidth = resolveUserMessageTextWidth(viewport.width);
  const resolvedText = text ?? "";
  const cacheKey = buildPreviewOverflowCacheKey({
    itemId,
    textLength: resolvedText.length,
    hasAttachments,
    textWidth,
    fontScale: viewport.fontScale,
  });
  const initialOverflowing = resolveInitialMessagePreviewOverflow({
    cacheKey,
    text: resolvedText,
    hasAttachments,
    textWidth,
    fontScale: viewport.fontScale,
  });
  return { cacheKey, resetKey: cacheKey, initialOverflowing };
}

/** Caps a long message at the preview height, with a control to read the rest. */
export function MessagePreview({
  itemId,
  isWhole = false,
  text,
  hasAttachments = false,
  children,
}: {
  itemId: string;
  /** Optional plain-text prompt content used to decide initial overflow before layout. */
  text?: string;
  /** Whether an attachment row renders above the text inside the preview body. */
  hasAttachments?: boolean;
  isWhole?: boolean;
  children: ReactNode;
}) {
  const { t } = useTranslation();
  const { expanded: isOpened, toggle: toggleExpanded } = useUserMessageExpanded(itemId);
  const expanded = isWhole || isOpened;
  const bodyRef = useRef<View>(null);
  const { cacheKey, resetKey, initialOverflowing } = resolveMessagePreviewSeed(
    itemId,
    text,
    hasAttachments,
  );
  const [overflowState, setOverflowState] = useState(() => ({
    key: resetKey,
    overflowing: initialOverflowing,
  }));
  if (overflowState.key !== resetKey) {
    setOverflowState({ key: resetKey, overflowing: initialOverflowing });
  }
  const overflowing =
    overflowState.key === resetKey ? overflowState.overflowing : initialOverflowing;
  const overflowingRef = useRef(overflowing);
  overflowingRef.current = overflowing;
  const deferral = useLayoutCommitDeferral();
  // A hidden panel lays out at zero height, which says nothing about the message.
  const applyBodyHeight = useCallback(
    (height: number, fromLayoutEffect = false): (() => void) | undefined => {
      if (height <= 0) return undefined;
      const nextOverflowing = height > USER_MESSAGE_PREVIEW_HEIGHT;
      if (cacheKey) {
        rememberMessagePreviewOverflow(cacheKey, nextOverflowing);
      }
      if (nextOverflowing === overflowingRef.current) return undefined;
      if (fromLayoutEffect) {
        return applyOrDeferLayoutUpdate(deferral, () => {
          overflowingRef.current = nextOverflowing;
          setOverflowState({ key: resetKey, overflowing: nextOverflowing });
        });
      }
      overflowingRef.current = nextOverflowing;
      setOverflowState({ key: resetKey, overflowing: nextOverflowing });
      return undefined;
    },
    [cacheKey, deferral, resetKey],
  );
  // Measure in the commit that mounts the body: when the render-time estimate/cache already matches
  // the real height, no state update fires (zero SyncLane split leak and zero flash). Otherwise
  // `useLayoutEffect` corrects it synchronously outside split switches or defers borderline misses.
  useLayoutEffect(() => {
    return applyBodyHeight(bodyRef.current!.getBoundingClientRect().height, true);
  }, [applyBodyHeight]);
  const measure = useCallback(
    (event: LayoutChangeEvent) => {
      applyBodyHeight(event.nativeEvent.layout.height, false);
    },
    [applyBodyHeight],
  );
  const hold = useDisclosureHold();
  const toggle = useCallback(
    () => hold(toggleExpanded, TRIGGER_BELOW_CONTENT),
    [hold, toggleExpanded],
  );
  const accessibilityState = useMemo(() => ({ expanded }), [expanded]);
  return (
    <View style={!expanded && previewStyle}>
      <View style={!isNative && overflowing && !expanded ? webFadeStyle : undefined}>
        <View ref={bodyRef} style={styles.body} onLayout={measure}>
          {children}
        </View>
      </View>
      {overflowing && !isWhole ? (
        <View style={!expanded && styles.collapsedControl} testID="user-message-preview-control">
          {isNative && !expanded ? (
            <EdgeFade
              edge="bottom"
              solidFraction={0}
              backdrop="surfaceUserMessage"
              style={styles.fade}
            />
          ) : null}
          <Button
            variant="ghost"
            size="sm"
            style={[styles.toggle, expanded && styles.expandedToggle]}
            accessibilityState={accessibilityState}
            onPress={toggle}
          >
            {t(expanded ? "turnSummary.showLess" : "turnSummary.showMore")}
          </Button>
        </View>
      ) : null}
    </View>
  );
}

export function MessageSender({
  sender,
  serverId,
}: {
  sender: AgentMessage["sender"];
  serverId?: string;
}) {
  if (sender.kind === "client") return <ClientSender name={sender.title ?? sender.id} />;
  return <AgentSender sender={sender} serverId={serverId} />;
}

function renderClientIcon(color: string) {
  return <Webhook size={16} color={color} />;
}

/** A named caller that is not an agent (grok-bot, an n8n flow): nothing to open. */
function ClientSender({ name }: { name: string }) {
  const { t } = useTranslation();
  return (
    <Button
      variant="ghost"
      size="sm"
      leftIcon={renderClientIcon}
      style={styles.sender}
      textStyle={styles.senderText}
      numberOfLines={1}
      accessibilityRole="text"
    >
      {t("turnSummary.sentBy", { name })}
    </Button>
  );
}

function AgentSender({ sender, serverId }: { sender: AgentMessage["sender"]; serverId?: string }) {
  const { t } = useTranslation();
  const host = sender.serverId ?? serverId;
  const agent = useSessionStore((state) => {
    const session = host ? state.sessions[host] : undefined;
    return session?.agents.get(sender.id) ?? session?.agentDetails.get(sender.id);
  });
  const ProviderIcon = useProviderIcon(agent?.provider ?? "", host);
  const renderProviderIcon = useCallback(
    (color: string) => <ProviderIcon size={16} color={color} />,
    [ProviderIcon],
  );
  const openSender = useCallback(() => {
    if (host) navigateToAgent({ serverId: host, agentId: sender.id });
  }, [host, sender.id]);
  return (
    <Button
      variant="ghost"
      size="sm"
      leftIcon={renderProviderIcon}
      style={styles.sender}
      textStyle={styles.senderText}
      numberOfLines={1}
      disabled={!host}
      onPress={openSender}
    >
      {t("turnSummary.sentBy", { name: agent?.title ?? sender.title ?? sender.id })}
    </Button>
  );
}

const AUTHOR_AVATAR_SIZE = 18;

/**
 * Who wrote a prompt, on the line above its bubble where `MessageSender` sits for an agent.
 * Draws nothing without an author, which is how a solo thread stays as it was.
 */
export function MessageAuthor({
  serverId,
  author,
}: {
  serverId?: string;
  author: ResolvedAuthor | null;
}) {
  if (!serverId || !author) {
    return null;
  }
  return (
    <View style={styles.author} testID="user-message-author">
      <HostAccountAvatar
        serverId={serverId}
        accountId={author.accountId}
        label={author.label}
        avatarRevision={author.avatarRevision}
        size={AUTHOR_AVATAR_SIZE}
      />
      <Text style={styles.authorName} numberOfLines={1}>
        {author.label}
      </Text>
    </View>
  );
}

const styles = StyleSheet.create((theme) => ({
  body: { flexShrink: 0 },
  author: {
    height: CONTROL_HEIGHTS.sm,
    maxWidth: "100%",
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[1.5],
  },
  authorName: {
    flexShrink: 1,
    color: theme.colors.foregroundMuted,
    fontSize: theme.fontSize.sm,
  },
  sender: { paddingRight: 0, borderRightWidth: 0, maxWidth: "100%" },
  senderText: { flexShrink: 1 },
  toggle: { alignSelf: "flex-start", paddingHorizontal: 0, minHeight: 0, borderWidth: 0 },
  expandedToggle: { marginTop: theme.spacing[2] },
  collapsedControl: {
    position: "absolute",
    bottom: 0,
    left: 0,
    right: 0,
    backgroundColor: isNative ? theme.colors.surfaceUserMessage : "transparent",
  },
  fade: { position: "absolute", bottom: "100%", left: 0, right: 0, height: theme.spacing[12] },
}));
