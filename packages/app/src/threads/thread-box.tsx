import {
  Fragment,
  createContext,
  useContext,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
  type Ref,
} from "react";
import {
  type ScrollView as NativeScrollView,
  Text,
  View,
  type NativeScrollEvent,
  type NativeSyntheticEvent,
} from "react-native";
import Check from "lucide-react-native/icons/check";
import GitFork from "lucide-react-native/icons/git-fork";
import Minus from "lucide-react-native/icons/minus";
import RotateCcw from "lucide-react-native/icons/rotate-ccw";
import X from "lucide-react-native/icons/x";
import { useTranslation } from "react-i18next";
import { StyleSheet, withUnistyles } from "react-native-unistyles";
import { MarkdownRenderer } from "@/components/markdown/renderer";
import { SyncedLoader } from "@/components/synced-loader";
import { PressHighlight } from "@/components/ui/press-highlight";
import { PhoneReplyDock } from "@/components/ui/phone-reply";
import { ScrollView } from "@/components/ui/scroll-view";
import { ToolbarButton } from "@/components/ui/pane-content-toolbar";
import { isWeb } from "@/constants/platform";
import { SPACING, type Theme } from "@/styles/theme";
import { promptLabel } from "./quick-prompts";
import type { ThreadProgress } from "./state";
import { ThreadComposer } from "./thread-composer";
import { ThreadTopic } from "@/topics/source";

const ThemedCheck = withUnistyles(Check);
const ThemedFork = withUnistyles(GitFork);
const ThemedMinus = withUnistyles(Minus);
const ThemedReopen = withUnistyles(RotateCcw);
const ThemedX = withUnistyles(X);
const ThemedLoader = withUnistyles(SyncedLoader);
const mutedIcon = (theme: Theme) => ({ color: theme.colors.foregroundMuted });

export const ThreadSheetMode = createContext(false);
export interface ThreadBoxMessage {
  id?: string;
  author: "user" | "agent";
  body: string;
  ts: string;
  /** `fork`: from here on a fork answers. */
  kind?: string;
}

export interface ThreadBoxProps {
  location?: { serverId: string; agentId: string; threadId: string };
  ref?: Ref<View>;
  /** The selected text; null when the box already stands at it. */
  quote: string | null;
  /** Opens what the quote names: the file of a thread on one. */
  onPressQuote?(): void;
  /** Stands in place of the quote, such as the lines of a file. */
  title?: string;
  messages: readonly ThreadBoxMessage[];
  progress: ThreadProgress | null;
  answeredByFork: boolean;
  closed: boolean;
  /** Left of the send button: the answerer toggle, or the summary action of a fork. */
  composerLeading?: ReactNode;
  /** Why a message from here cannot go to a fork. Null when it can, or goes to one anyway. */
  forkRefusal: string | null;
  /** Between the messages and the composer: what the agent asks before it goes on. */
  permissions?: ReactNode;
  /** Replaces the composer, such as the summary the user checks before it goes. */
  footer?: ReactNode;
  autoFocus: boolean;
  draft?: string;
  onDraftChange?(text: string): void;
  /** `toFork`: sent with the shortcut for a fork. */
  onSend(text: string, options: { toFork: boolean }): Promise<boolean>;
  onSendAgain(): void;
  /** Null for a thread that has not been started. */
  onSetClosed: ((closed: boolean) => void) | null;
  /** Puts the thread away; it is not done. */
  onMinimise?(): void;
  /** Puts away a box that has no frame to do it. */
  onDismiss?(): void;
}

/**
 * A thread: the quoted selection, the messages, and the field to write the next one. The same box
 * stands at a chat message, a page and a line of a file, so it knows nothing about its anchor.
 */
export function ThreadBox({
  ref,
  location,
  quote,
  onPressQuote,
  title,
  messages,
  progress,
  answeredByFork,
  closed,
  composerLeading,
  forkRefusal,
  permissions,
  footer,
  autoFocus,
  draft,
  onDraftChange,
  onSend,
  onSendAgain,
  onSetClosed,
  onMinimise,
  onDismiss,
}: ThreadBoxProps) {
  const { t } = useTranslation();
  const isNew = messages.length === 0;
  const docked = useContext(ThreadSheetMode);
  const toggleClosed = useCallback(() => onSetClosed?.(!closed), [closed, onSetClosed]);
  const composer = footer ?? (
    <ThreadComposer
      docked={docked}
      placeholder={isNew ? t("threads.newPlaceholder") : t("threads.replyPlaceholder")}
      autoFocus={autoFocus}
      initialText={draft}
      leading={composerLeading}
      forkRefusal={forkRefusal}
      onChangeText={onDraftChange}
      onSend={onSend}
      onEscape={onDismiss ?? onMinimise}
    />
  );
  return (
    <View ref={ref} style={docked ? styles.sheetBox : styles.box} testID="thread-box">
      <View style={[styles.header, docked && styles.sheetHeader]}>
        {quote ? (
          <View style={styles.quote} testID="thread-quote">
            <View style={styles.quoteBar} />
            <Text
              accessibilityRole={onPressQuote ? "link" : undefined}
              onPress={onPressQuote}
              style={styles.quoteText}
              numberOfLines={isNew ? 3 : 1}
              testID={onPressQuote ? "thread-open-file" : undefined}
            >
              {quote}
            </Text>
          </View>
        ) : (
          <View style={styles.quote}>
            <Text style={styles.muted} numberOfLines={1}>
              {title}
            </Text>
          </View>
        )}
        {answeredByFork && !isNew ? (
          <View style={styles.forkMark} testID="thread-fork-mark">
            <ThemedFork size={12} uniProps={mutedIcon} />
            <Text style={styles.muted}>{t("threads.fork")}</Text>
          </View>
        ) : null}
        {onMinimise ? (
          <ToolbarButton
            label={t("threads.minimise")}
            onPress={onMinimise}
            tooltipSide="top"
            testID="thread-minimise"
          >
            <ThemedMinus size={14} uniProps={mutedIcon} />
          </ToolbarButton>
        ) : null}
        {onSetClosed ? (
          <ToolbarButton
            label={closed ? t("threads.reopen") : t("threads.close")}
            onPress={toggleClosed}
            tooltipSide="top"
            testID="thread-close"
          >
            {closed ? (
              <ThemedReopen size={14} uniProps={mutedIcon} />
            ) : (
              <ThemedCheck size={14} uniProps={mutedIcon} />
            )}
          </ToolbarButton>
        ) : null}
        {onDismiss ? (
          <ToolbarButton
            label={t("common.actions.close")}
            onPress={onDismiss}
            tooltipSide="top"
            testID="thread-dismiss"
          >
            <ThemedX size={14} uniProps={mutedIcon} />
          </ToolbarButton>
        ) : null}
      </View>
      {isNew && !docked ? null : (
        <ThreadMessages
          location={location}
          messages={messages}
          progress={progress}
          onSendAgain={onSendAgain}
        />
      )}
      {docked ? (
        <PhoneReplyDock inSheet>
          {permissions}
          {composer}
        </PhoneReplyDock>
      ) : (
        <>
          {permissions}
          {composer}
        </>
      )}
    </View>
  );
}

const SHEET_MESSAGES = { paddingHorizontal: SPACING[4], gap: SPACING[2] };
/** Follows the newest text until the reader scrolls up. */
export function ThreadMessages({
  embedded = false,
  offline = false,
  location,
  messages,
  progress,
  onSendAgain,
}: {
  embedded?: boolean;
  offline?: boolean;
  location?: ThreadBoxProps["location"];
  messages: readonly ThreadBoxMessage[];
  progress: ThreadProgress | null;
  onSendAgain(): void;
}) {
  const docked = useContext(ThreadSheetMode);
  const scrollRef = useRef<NativeScrollView>(null);
  const followsRef = useRef(true);
  const scroll = useCallback((y: number) => {
    followsRef.current = false;
    scrollRef.current?.scrollTo({ y, animated: false });
  }, []);
  const follow = useCallback(() => {
    if (followsRef.current) scrollRef.current?.scrollToEnd({ animated: false });
  }, []);
  const handleScroll = useCallback((event: NativeSyntheticEvent<NativeScrollEvent>) => {
    const { contentOffset, contentSize, layoutMeasurement } = event.nativeEvent;
    followsRef.current = contentSize.height - contentOffset.y - layoutMeasurement.height < 24;
  }, []);
  const latest = messages.at(-1);
  const previous = useRef(latest?.ts);
  useEffect(() => {
    // A new outgoing message takes priority over reading older messages. Opening
    // a thread at an explicit source, or receiving a status update, does not.
    const sent = latest?.author === "user" && previous.current !== latest.ts;
    previous.current = latest?.ts;
    if (!sent) return;
    followsRef.current = true;
    follow();
  }, [follow, latest?.author, latest?.ts]);
  const retry = progress?.state === "failed" && progress.canSendAgain && latest?.author === "user";
  const status = progress ? (
    <ThreadProgressRow progress={progress} onSendAgain={onSendAgain} offline={offline} />
  ) : null;
  return (
    <ScrollView
      ref={scrollRef}
      style={docked ? styles.fill : [styles.scroller, embedded && styles.embedded]}
      contentContainerStyle={docked ? SHEET_MESSAGES : styles.messages}
      onLayout={docked || embedded ? follow : undefined}
      nestedScrollEnabled={embedded}
      keyboardShouldPersistTaps="handled"
      onContentSizeChange={follow}
      onScroll={handleScroll}
      scrollEventThrottle={32}
      testID="thread-messages"
    >
      <ThreadTranscript
        messages={messages}
        location={location}
        scroll={scroll}
        retry={retry ? status : null}
      />
      {retry ? null : status}
    </ScrollView>
  );
}

export function ThreadTranscript({
  messages,
  forFind = false,
  retry,
  location,
  scroll,
}: {
  messages: readonly ThreadBoxMessage[];
  forFind?: boolean;
  retry?: ReactNode;
  location?: ThreadBoxProps["location"];
  scroll?: (y: number) => void;
}) {
  return messages.map((message, index) => {
    const body = (
      <>
        <ThreadMessage message={message} forFind={forFind} />
        {index === messages.length - 1 ? retry : null}
      </>
    );
    return (
      <Fragment key={message.id ?? `${message.author}:${message.ts}`}>
        {message.kind === "fork" ? <ForkLine /> : null}
        {location && message.id && scroll ? (
          <ThreadTopic {...location} commentId={message.id} scroll={scroll}>
            {body}
          </ThreadTopic>
        ) : (
          body
        )}
      </Fragment>
    );
  });
}

/** The agent answered above it, a fork answers below. */
function ForkLine() {
  const { t } = useTranslation();
  return (
    <View style={styles.forkLine} testID="thread-fork-line">
      <View style={styles.rule} />
      <ThemedFork size={12} uniProps={mutedIcon} />
      <Text style={styles.muted}>{t("threads.forkBegins")}</Text>
      <View style={styles.rule} />
    </View>
  );
}

const MESSAGE_TEXT = { messageText: "true" };

function ThreadMessage({ message, forFind }: { message: ThreadBoxMessage; forFind: boolean }) {
  const docked = useContext(ThreadSheetMode);
  const [expanded, setExpanded] = useState(false);
  const toggle = useCallback(() => setExpanded((value) => !value), []);
  const state = useMemo(() => ({ expanded }), [expanded]);
  if (message.author === "user") {
    // Find searches the question itself, not its collapsed quick-prompt label.
    const label = forFind ? null : promptLabel(message.body);
    return (
      <View
        style={[styles.bubble, docked && styles.sheetBubble]}
        testID="thread-message-user"
        dataSet={MESSAGE_TEXT}
      >
        {label ? (
          <Text
            accessibilityRole="button"
            accessibilityState={state}
            onPress={toggle}
            style={styles.bubbleText}
          >
            {label} {expanded ? "▴" : "▾"}
          </Text>
        ) : null}
        {!label || expanded ? (
          <Text selectable style={styles.bubbleText}>
            {message.body}
          </Text>
        ) : null}
      </View>
    );
  }
  return (
    <View testID="thread-message-agent" dataSet={MESSAGE_TEXT}>
      <MarkdownRenderer text={message.body} compact />
    </View>
  );
}

export function ThreadProgressRow({
  progress,
  onSendAgain,
  offline = false,
}: {
  progress: ThreadProgress;
  offline?: boolean;
  onSendAgain(): void;
}) {
  const { t } = useTranslation();
  if (progress.state === "failed") {
    return (
      <View style={[styles.progress, progress.canSendAgain && styles.retry]} testID="thread-failed">
        <Text style={styles.failure}>{progress.error}</Text>
        {progress.canSendAgain ? (
          <PressHighlight
            accessibilityRole="button"
            onPress={onSendAgain}
            disabled={offline}
            hitSlop={8}
            testID="thread-send-again"
          >
            <Text style={styles.retryAction}>{t("threads.sendAgain")}</Text>
          </PressHighlight>
        ) : null}
      </View>
    );
  }
  if (progress.state === "answering" && progress.text) {
    return (
      <View testID="thread-answering">
        <MarkdownRenderer text={progress.text} compact streaming />
      </View>
    );
  }
  return (
    <View style={styles.progress} testID="thread-waiting">
      <ThemedLoader size={12} uniProps={mutedIcon} />
      <Text style={styles.muted}>
        {progress.state === "waiting" ? t("threads.waiting") : t("threads.answering")}
      </Text>
    </View>
  );
}

const styles = StyleSheet.create((theme) => ({
  box: { flexShrink: 1, minHeight: 0, padding: theme.spacing[3], gap: theme.spacing[3] },
  sheetBox: { flex: 1, minHeight: 0 },
  // Yoga gives an explicit flexGrow: 0 precedence over flex: 1. Override the
  // floating box's shrink-to-fit policy when the transcript has a fixed slot.
  embedded: { flexGrow: 1, flexBasis: 0, minHeight: 0 },
  fill: { flex: 1, minHeight: 0, _web: { overscrollBehavior: "contain" } },
  sheetHeader: { paddingHorizontal: theme.spacing[4], paddingVertical: theme.spacing[1.5] },
  sheetBubble: { maxWidth: "100%" },
  header: { flexDirection: "row", alignItems: "center", gap: theme.spacing[2] },
  quote: { flex: 1, minWidth: 0, flexDirection: "row", gap: theme.spacing[2] },
  quoteBar: {
    width: 2,
    borderRadius: theme.borderRadius.full,
    backgroundColor: theme.colors.accentBright,
  },
  quoteText: {
    flex: 1,
    minWidth: 0,
    color: theme.colors.foregroundMuted,
    fontSize: theme.fontSize.sm,
    lineHeight: Math.round(theme.fontSize.sm * 1.5),
    ...(isWeb ? { overflowWrap: "anywhere" as const } : {}),
  },
  forkMark: { flexDirection: "row", alignItems: "center", gap: theme.spacing[1], height: 20 },
  forkLine: { flexDirection: "row", alignItems: "center", gap: theme.spacing[1.5] },
  rule: { flex: 1, height: theme.borderWidth[1], backgroundColor: theme.colors.border },
  muted: { flexShrink: 1, color: theme.colors.foregroundMuted, fontSize: theme.fontSize.sm },
  scroller: {
    flexGrow: 0,
    flexShrink: 1,
    // Numbers of two digits stand left of a list's text, where the scroller would cut them off.
    marginHorizontal: -theme.spacing[2],
    // The end of a long answer must not move the chat behind it.
    ...(isWeb ? ({ overscrollBehavior: "contain" } as object) : {}),
  },
  messages: { gap: theme.spacing[3], minWidth: 0, paddingHorizontal: theme.spacing[2] },
  bubble: {
    alignSelf: "flex-end",
    maxWidth: "85%",
    minWidth: 0,
    backgroundColor: theme.colors.surfaceUserMessage,
    borderRadius: theme.borderRadius.xl,
    paddingHorizontal: theme.spacing[3],
    paddingVertical: theme.spacing[1.5],
  },
  bubbleText: {
    color: theme.colors.foreground,
    fontSize: theme.fontSize.base,
    lineHeight: Math.round(theme.fontSize.base * 1.4),
    ...(isWeb ? { overflowWrap: "anywhere" as const } : {}),
  },
  progress: { flexDirection: "row", alignItems: "center", gap: theme.spacing[2], minHeight: 20 },
  retry: { justifyContent: "flex-end", marginTop: theme.spacing[1] },
  retryAction: {
    color: theme.colors.foreground,
    fontSize: theme.fontSize.sm,
    fontWeight: theme.fontWeight.medium,
    paddingVertical: theme.spacing[1],
  },
  failure: { flexShrink: 1, color: theme.colors.destructive, fontSize: theme.fontSize.sm },
}));
