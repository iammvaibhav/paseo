import { useCallback, useMemo, type ReactElement } from "react";
import { Pressable, Text, View } from "react-native";
import { StyleSheet } from "react-native-unistyles";
import ScrollText from "lucide-react-native/icons/scroll-text";
import { withUnistyles } from "react-native-unistyles";
import type { Theme } from "@/styles/theme";
import { MarkdownRenderer } from "@/components/markdown/renderer";
import { openHistoryAskAgentLink } from "@/history-ask/open-agent-link";
import { formatTimeAgo } from "@/utils/time";

const PASEO_SYSTEM_OPEN_TAG = "<paseo-system>";
const PASEO_SYSTEM_CLOSE_TAG = "</paseo-system>";
const FLEET_DIGEST_COUNT_PATTERN = /^Fleet digest:\s*(\d+)\s+events?\.?$/i;
const ENTRY_LINE_PATTERN = /^-\s*\[([^\]]*)\]\s*(.*)$/;
const DEEP_LINK_PATTERN = /paseo:\/\/\S+/;
const TITLE_HOST_PATTERN = /^(.*?)\s*\(([^)]*)\)\s*$/;
// First line of a notify-on-finish body (server agent-prompt.ts `formatFinishNotificationBody`).
const AGENT_FINISH_PATTERN =
  /^Agent (\S+) \((.*)\) (finished|errored|needs permission|was closed)\.$/;
const AGENT_RESPONSE_PATTERN = /<agent-response>\n?([\s\S]*?)\n?<\/agent-response>/;

export type AgentFinishReason = "finished" | "errored" | "needs permission" | "was closed";

/** A notify-on-finish envelope: a child agent's state change and its last reply. */
export interface AgentFinishNotification {
  agentId: string;
  title: string;
  reason: AgentFinishReason;
  response: string | null;
}

export interface PaseoSystemEntry {
  kind: string | null;
  headline: string;
  agentTitle: string | null;
  hostName: string | null;
  link: string | null;
  detail: string | null;
}

export interface PaseoSystemDigest {
  /** True when the body carries the "Fleet digest: N events." header. */
  isDigest: boolean;
  count: number | null;
  entries: PaseoSystemEntry[];
  /** Lines that belong to no digest entry (generic notification bodies). */
  bodyLines: string[];
}

/** Any user-role message starting with the paseo-system envelope must never render raw. */
export function isPaseoSystemMessage(text: string): boolean {
  return text.trimStart().startsWith(PASEO_SYSTEM_OPEN_TAG);
}

function findDeepLink(line: string): string | null {
  const match = line.match(DEEP_LINK_PATTERN);
  return match ? match[0] : null;
}

function parseTitleHost(value: string): { agentTitle: string | null; hostName: string | null } {
  const match = value.match(TITLE_HOST_PATTERN);
  if (!match) {
    return { agentTitle: value.trim(), hostName: null };
  }
  const agentTitle = match[1]?.trim();
  const hostName = match[2]?.trim();
  return {
    agentTitle: agentTitle || null,
    hostName: hostName || null,
  };
}

function parseEntryLine(kind: string, rest: string): PaseoSystemEntry {
  const parts = rest.split(/\s+[—–]\s+/).map((part) => part.trim());
  const headline = parts[0] ?? rest.trim();
  const titleHostPart = parts.slice(1).find((part) => !DEEP_LINK_PATTERN.test(part));
  const titleHost = titleHostPart
    ? parseTitleHost(titleHostPart)
    : { agentTitle: null, hostName: null };
  return {
    kind: kind || null,
    headline,
    agentTitle: titleHost.agentTitle,
    hostName: titleHost.hostName,
    link: findDeepLink(rest),
    detail: null,
  };
}

/** Data-derived React list key for digest entries; headlines alone may repeat. */
function paseoEntryListKey(entry: PaseoSystemEntry): string {
  return [entry.kind, entry.headline, entry.agentTitle, entry.hostName, entry.link, entry.detail]
    .map((part) => part ?? "")
    .join("\u0001");
}

function withOccurrenceKeys<T>(
  items: readonly T[],
  keyOf: (item: T) => string,
): Array<{ key: string; item: T }> {
  const occurrences = new Map<string, number>();
  return items.map((item) => {
    const base = keyOf(item);
    const occurrence = occurrences.get(base) ?? 0;
    occurrences.set(base, occurrence + 1);
    return { key: `${base}\u0001${occurrence}`, item };
  });
}

function stripEnvelope(text: string): string {
  return text
    .trim()
    .replace(new RegExp(`^${PASEO_SYSTEM_OPEN_TAG}\\s*`, "i"), "")
    .replace(new RegExp(`\\s*${PASEO_SYSTEM_CLOSE_TAG}\\s*$`, "i"), "")
    .trim();
}

/** Parse a notify-on-finish envelope; null for any other `<paseo-system>` body. */
export function parseAgentFinishNotification(text: string): AgentFinishNotification | null {
  const body = stripEnvelope(text);
  const firstLine = body.split("\n", 1)[0]?.trim() ?? "";
  const match = firstLine.match(AGENT_FINISH_PATTERN);
  if (!match) return null;
  const response = body.match(AGENT_RESPONSE_PATTERN)?.[1]?.trim();
  return {
    agentId: match[1] ?? "",
    title: match[2] ?? "",
    reason: (match[3] ?? "finished") as AgentFinishReason,
    response: response || null,
  };
}

/**
 * Parse a `<paseo-system>` envelope into digest entries.
 *
 * Digest body shape (produced by the daemon's digest builder):
 *
 *   Fleet digest: N events.
 *
 *   - [kind] headline — agentTitle (hostName) — paseo://h/{serverId}/agent/{agentId}
 *     detail continuation lines…
 *
 * Non-digest envelopes (chat mentions, notify-on-finish) carry
 * a plain reason body; those surface as `bodyLines`.
 */
export function parsePaseoSystemMessage(text: string): PaseoSystemDigest {
  const lines = stripEnvelope(text).split("\n");
  const entries: PaseoSystemEntry[] = [];
  const bodyLines: string[] = [];
  let count: number | null = null;
  let currentEntry: PaseoSystemEntry | null = null;

  for (const rawLine of lines) {
    const line = rawLine.trimEnd();
    const trimmed = line.trim();
    if (!trimmed) {
      continue;
    }
    if (currentEntry === null) {
      const countMatch = trimmed.match(FLEET_DIGEST_COUNT_PATTERN);
      if (countMatch) {
        count = Number(countMatch[1]);
        continue;
      }
    }
    const entryMatch = trimmed.match(ENTRY_LINE_PATTERN);
    if (entryMatch) {
      currentEntry = parseEntryLine(entryMatch[1] ?? "", entryMatch[2] ?? "");
      entries.push(currentEntry);
      continue;
    }
    if (currentEntry) {
      currentEntry.detail = currentEntry.detail ? `${currentEntry.detail}\n${line}` : line;
      continue;
    }
    bodyLines.push(line);
  }

  return {
    isDigest: count !== null,
    count: count ?? (entries.length > 0 ? entries.length : null),
    entries,
    bodyLines,
  };
}

const ThemedScrollText = withUnistyles(ScrollText);
const mutedIconMapping = (theme: Theme) => ({ color: theme.colors.foregroundMuted });

interface PaseoSystemRowProps {
  text: string;
  timestamp: number;
}

/**
 * Inbound `<paseo-system>` machinery (fleet digests,
 * notify-on-finish). Normal (non-verbose) mode never renders these — they are
 * pure machinery duplicating the feed cards; verbose mode shows them as a
 * plain expanded block. Never a collapsed divider: nothing status-like is
 * collapsed behind a divider (card-consistency spec); collapse is reserved
 * for proofs and pretty-rendered tool bodies.
 */
export function PaseoSystemRow({ text, timestamp }: PaseoSystemRowProps): ReactElement {
  const finish = useMemo(() => parseAgentFinishNotification(text), [text]);
  if (finish) {
    return <AgentFinishCard notification={finish} timestamp={timestamp} />;
  }
  return <PaseoSystemDigestRow text={text} timestamp={timestamp} />;
}

const AGENT_FINISH_DOT_STYLE: Record<AgentFinishReason, "dotDone" | "dotFailed" | "dotBlocked"> = {
  finished: "dotDone",
  errored: "dotFailed",
  "needs permission": "dotBlocked",
  "was closed": "dotBlocked",
};

/** A child agent's finish, shown like the agent's own reply: its title, state, and last message. */
function AgentFinishCard({
  notification,
  timestamp,
}: {
  notification: AgentFinishNotification;
  timestamp: number;
}): ReactElement {
  return (
    <View style={styles.container}>
      <View style={styles.finishCard}>
        <View style={styles.finishHeader}>
          <View style={[styles.finishDot, styles[AGENT_FINISH_DOT_STYLE[notification.reason]]]} />
          <Text style={styles.finishTitle} numberOfLines={1}>
            {notification.title || notification.agentId}
          </Text>
          <Text style={styles.finishReason} numberOfLines={1}>
            {notification.reason}
          </Text>
          <Text style={styles.timestamp} numberOfLines={1}>
            {formatTimeAgo(new Date(timestamp))}
          </Text>
        </View>
        {notification.response ? <MarkdownRenderer text={notification.response} compact /> : null}
      </View>
    </View>
  );
}

function PaseoSystemDigestRow({ text, timestamp }: PaseoSystemRowProps): ReactElement {
  const parsed = useMemo(() => parsePaseoSystemMessage(text), [text]);
  const keyedEntries = useMemo(
    () => withOccurrenceKeys(parsed.entries, paseoEntryListKey),
    [parsed.entries],
  );
  const keyedBodyLines = useMemo(
    () => withOccurrenceKeys(parsed.bodyLines, (line) => line),
    [parsed.bodyLines],
  );

  const countLabel = parsed.count !== null ? `${parsed.count}` : "";
  const label = parsed.isDigest
    ? `Fleet digest · ${countLabel} event${parsed.count === 1 ? "" : "s"}`
    : "System notification";

  return (
    <View style={styles.container}>
      <View style={styles.headerRow}>
        <ThemedScrollText size={14} uniProps={mutedIconMapping} />
        <Text style={styles.label} numberOfLines={1}>
          {label}
        </Text>
        <Text style={styles.timestamp} numberOfLines={1}>
          {formatTimeAgo(new Date(timestamp))}
        </Text>
      </View>
      <View style={styles.body}>
        {keyedEntries.map(({ key, item }) => (
          <PaseoSystemEntryRow key={key} entry={item} />
        ))}
        {keyedBodyLines.map(({ key, item }) => (
          <Text key={key} style={styles.bodyLine}>
            {item}
          </Text>
        ))}
      </View>
    </View>
  );
}

function PaseoSystemEntryRow({ entry }: { entry: PaseoSystemEntry }): ReactElement {
  return (
    <View style={styles.entryRow}>
      {entry.kind ? <Text style={styles.entryKind}>{entry.kind}</Text> : null}
      <View style={styles.entryBody}>
        <Text style={styles.entryHeadline}>{entry.headline}</Text>
        {entry.agentTitle || entry.hostName ? (
          <View style={styles.entryMetaRow}>
            <DigestEntryAgentChip entry={entry} />
            {entry.hostName ? (
              <Text style={styles.entryHost} numberOfLines={1}>
                {entry.hostName}
              </Text>
            ) : null}
          </View>
        ) : null}
        {entry.detail ? <Text style={styles.entryDetail}>{entry.detail}</Text> : null}
      </View>
    </View>
  );
}

function DigestEntryAgentChip({ entry }: { entry: PaseoSystemEntry }): ReactElement | null {
  const handleOpenAgent = useCallback(() => {
    if (entry.link) {
      openHistoryAskAgentLink(entry.link, entry.agentTitle);
    }
  }, [entry.agentTitle, entry.link]);
  if (!entry.link && !entry.agentTitle) {
    return null;
  }
  if (entry.link) {
    return (
      <Pressable
        onPress={handleOpenAgent}
        accessibilityRole="button"
        accessibilityLabel={`Open agent ${entry.agentTitle ?? "from digest"}`}
        style={styles.entryLinkChip}
      >
        <Text style={styles.entryLinkChipText} numberOfLines={1}>
          {entry.agentTitle ?? "Open agent"}
        </Text>
      </Pressable>
    );
  }
  return (
    <Text style={styles.entryAgent} numberOfLines={1}>
      {entry.agentTitle}
    </Text>
  );
}

const styles = StyleSheet.create((theme) => ({
  container: {
    paddingVertical: theme.spacing[2],
  },
  finishCard: {
    gap: theme.spacing[1],
    borderWidth: theme.borderWidth[1],
    borderColor: theme.colors.border,
    borderRadius: theme.borderRadius.lg,
    backgroundColor: theme.colors.surface1,
    paddingHorizontal: theme.spacing[3],
    paddingVertical: theme.spacing[2],
  },
  finishHeader: {
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[2],
    minWidth: 0,
  },
  finishDot: {
    width: 7,
    height: 7,
    borderRadius: theme.borderRadius.full,
    flexShrink: 0,
  },
  dotDone: {
    backgroundColor: theme.colors.statusDotSuccess,
  },
  dotFailed: {
    backgroundColor: theme.colors.statusDotDanger,
  },
  dotBlocked: {
    backgroundColor: theme.colors.statusDotWarning,
  },
  finishTitle: {
    flexShrink: 1,
    fontFamily: theme.fontFamily.ui,
    fontSize: theme.fontSize.base,
    fontWeight: theme.fontWeight.medium,
    color: theme.colors.foreground,
  },
  finishReason: {
    flex: 1,
    fontFamily: theme.fontFamily.ui,
    fontSize: theme.fontSize.sm,
    color: theme.colors.foregroundMuted,
  },
  headerRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[2],
    minHeight: 28,
    paddingVertical: theme.spacing[1],
    paddingHorizontal: theme.spacing[2],
    borderRadius: theme.borderRadius.md,
    borderWidth: 1,
    borderColor: theme.colors.border,
    backgroundColor: theme.colors.surface1,
  },
  label: {
    flexShrink: 1,
    fontFamily: theme.fontFamily.ui,
    fontSize: theme.fontSize.sm,
    fontWeight: theme.fontWeight.medium,
    color: theme.colors.foregroundMuted,
  },
  timestamp: {
    fontFamily: theme.fontFamily.ui,
    fontSize: theme.fontSize.xs,
    color: theme.colors.foregroundExtraMuted,
  },
  body: {
    marginTop: theme.spacing[1],
    paddingHorizontal: theme.spacing[2],
    gap: theme.spacing[1],
  },
  bodyLine: {
    fontFamily: theme.fontFamily.ui,
    fontSize: theme.fontSize.sm,
    lineHeight: 20,
    color: theme.colors.foregroundMuted,
  },
  entryRow: {
    flexDirection: "row",
    gap: theme.spacing[2],
    paddingVertical: theme.spacing[1],
  },
  entryKind: {
    fontFamily: theme.fontFamily.mono,
    fontSize: theme.fontSize.xs,
    color: theme.colors.foregroundExtraMuted,
    textTransform: "uppercase",
  },
  entryBody: {
    flex: 1,
    minWidth: 0,
    gap: theme.spacing[0.5],
  },
  entryHeadline: {
    fontFamily: theme.fontFamily.ui,
    fontSize: theme.fontSize.sm,
    lineHeight: 20,
    color: theme.colors.foreground,
  },
  entryMetaRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[2],
  },
  entryLinkChip: {
    borderRadius: theme.borderRadius.sm,
    backgroundColor: theme.colors.surface2,
    paddingHorizontal: theme.spacing[2],
    paddingVertical: 2,
    alignSelf: "flex-start",
  },
  entryLinkChipText: {
    fontFamily: theme.fontFamily.ui,
    fontSize: theme.fontSize.xs,
    color: theme.colors.foreground,
  },
  entryAgent: {
    fontFamily: theme.fontFamily.ui,
    fontSize: theme.fontSize.xs,
    color: theme.colors.foregroundMuted,
  },
  entryHost: {
    fontFamily: theme.fontFamily.ui,
    fontSize: theme.fontSize.xs,
    color: theme.colors.foregroundExtraMuted,
  },
  entryDetail: {
    fontFamily: theme.fontFamily.ui,
    fontSize: theme.fontSize.sm,
    lineHeight: 20,
    color: theme.colors.foregroundMuted,
  },
}));
