import type {
  AssistantMessageItem,
  StreamItem,
  UserMessageItem,
  VoiceCallItem,
} from "@/types/stream";

type VoiceLine = UserMessageItem | AssistantMessageItem;

/** Lines without a call id come from an older host: a longer pause means another call. */
const CALL_PAUSE_MS = 10 * 60_000;
/** The host's line at the end of a call with Grok. */
const CALL_NOTICE = /^Voice call with \w+: ([^.]+)\.\s*(.*)$/s;
const TASK =
  /^(?:Said|Asked) by voice: ([\s\S]*?)\s*(?:\(Your reply is read aloud by [\s\S]*\))?\s*$/;

/** What the user asked in a message that the voice sent to the agent; null for any other. */
export function voiceTaskRequest(item: StreamItem): string | null {
  if (item.kind !== "user_message" || item.voiceMirrorKind || item.sender) return null;
  return TASK.exec(item.text)?.[1] ?? null;
}

function spokenLine(item: StreamItem): VoiceLine | null {
  const isLine = item.kind === "user_message" || item.kind === "assistant_message";
  return isLine && item.voiceMirrorKind ? item : null;
}

function callIdOf(item: VoiceLine): string | null {
  return /^voice:([^:]+):/.exec(item.messageId ?? item.id)?.[1] ?? null;
}

interface Call {
  id: string | null;
  /** Its first row holds the length; later rows of the same call continue it. */
  startedAt: number;
  endedAt: number;
  isOver: boolean;
  notice: VoiceCallItem["notice"];
}

interface Row {
  first: StreamItem;
  lines: VoiceLine[];
  call: Call;
  isContinued: boolean;
}

interface Fold {
  row: Row | null;
  /** The row that holds the length of the call `row` belongs to. */
  firstRow: Row | null;
  /** The agent or the user wrote something in the chat since the row, so it takes no new question. */
  isPassed: boolean;
}

/**
 * Shows the lines of a voice call as one row where the call started. What the user says after a
 * message in the chat starts another row, so that it stands below what it is about; what the voice
 * says does not, since it only repeats the agent. A task stays where it is and is listed in the
 * call as well.
 */
function foldRows(items: readonly StreamItem[], fold: Fold): (StreamItem | Row)[] {
  return items.flatMap<StreamItem | Row>((item) => {
    const line = spokenLine(item);
    if (line) return foldLine(line, fold);
    const notice = item.kind === "notification" && CALL_NOTICE.exec(item.message);
    if (notice) return foldNotice(item, { length: notice[1]!, detail: notice[2]! }, fold);
    if (item.kind !== "user_message" && item.kind !== "assistant_message") return [item];
    if (
      item.kind === "user_message" &&
      voiceTaskRequest(item) !== null &&
      isRecent(fold.row, item)
    ) {
      fold.row!.lines.push(item);
    } else {
      fold.isPassed = true;
    }
    return [item];
  });
}

function isRecent(row: Row | null, item: StreamItem): boolean {
  return (
    row !== null && !row.call.isOver && item.timestamp.getTime() - row.call.endedAt < CALL_PAUSE_MS
  );
}

/** Starts a row, of a new call or of the one the last row belongs to. Returns it for the chat. */
function openRow(first: StreamItem, fold: Fold, id: string | null, continued?: Call): [Row] {
  const at = first.timestamp.getTime();
  const call = continued ?? { id, startedAt: at, endedAt: at, isOver: false, notice: null };
  const row: Row = { first, lines: [], call, isContinued: continued !== undefined };
  fold.row = row;
  fold.isPassed = false;
  if (!continued) fold.firstRow = row;
  return [row];
}

function foldLine(line: VoiceLine, fold: Fold): Row[] {
  const id = callIdOf(line);
  const { row } = fold;
  const isSameCall = id ? row?.call.id === id : isRecent(row, line);
  let opened: Row[] = [];
  if (!row || !isSameCall) opened = openRow(line, fold, id);
  else if (fold.isPassed && line.kind === "user_message")
    opened = openRow(line, fold, id, row.call);
  fold.row!.lines.push(line);
  fold.row!.call.endedAt = line.timestamp.getTime();
  return opened;
}

function foldNotice(item: StreamItem, notice: VoiceCallItem["notice"], fold: Fold): Row[] {
  const opened = isRecent(fold.row, item) ? [] : openRow(item, fold, null);
  fold.row!.call.notice = notice;
  fold.row!.call.isOver = true;
  return opened;
}

function isRow(entry: StreamItem | Row): entry is Row {
  return "lines" in entry && "call" in entry;
}

function sameItem(left: VoiceCallItem, right: VoiceCallItem): boolean {
  return (
    left.durationMs === right.durationMs &&
    left.isContinued === right.isContinued &&
    left.notice?.length === right.notice?.length &&
    left.notice?.detail === right.notice?.detail &&
    left.lines.length === right.lines.length &&
    left.lines.every((line, index) => line === right.lines[index])
  );
}

/** Builds the rows' items, and hands back the previous object for a row that did not change. */
function createItemCache() {
  const previous = new Map<string, VoiceCallItem>();
  return (row: Row): VoiceCallItem => {
    const { first, lines, call, isContinued } = row;
    const item: VoiceCallItem = {
      kind: "voice_call",
      id: first.id,
      ...(first.timelineCursor ? { timelineCursor: first.timelineCursor } : {}),
      timestamp: first.timestamp,
      lines: [...lines],
      isContinued,
      durationMs: isContinued ? 0 : call.endedAt - call.startedAt,
      notice: isContinued ? null : call.notice,
    };
    const known = previous.get(item.id);
    if (known && sameItem(known, item)) return known;
    previous.set(item.id, item);
    return item;
  };
}

export interface FoldedVoiceCalls {
  tail: StreamItem[];
  head: StreamItem[];
}

/**
 * The history is folded once for each version of it. Rows of the live head that belong to a call
 * in the history change that call's row alone.
 */
export function createVoiceCallFold(): (
  tail: StreamItem[],
  head: StreamItem[],
) => FoldedVoiceCalls {
  const itemOf = createItemCache();
  const extendedItemOf = createItemCache();
  let source: StreamItem[] | undefined;
  let history: StreamItem[] = [];
  let historyFold: Fold = { row: null, firstRow: null, isPassed: false };
  let extended: { base: StreamItem[]; items: VoiceCallItem[]; tail: StreamItem[] } | null = null;

  return (tail, head) => {
    if (source !== tail) {
      source = tail;
      historyFold = { row: null, firstRow: null, isPassed: false };
      const rows = foldRows(tail, historyFold);
      history = historyFold.row
        ? rows.map((entry) => (isRow(entry) ? itemOf(entry) : entry))
        : tail;
    }
    if (
      !head.some(
        (item) =>
          spokenLine(item) || item.kind === "notification" || voiceTaskRequest(item) !== null,
      )
    ) {
      return { tail: history, head };
    }
    // The head folds on a copy: it is folded again from the history with its next version.
    const { row, firstRow, isPassed } = historyFold;
    const call = row && { ...row.call };
    const rowCopy = row && call && { ...row, call, lines: [...row.lines] };
    const firstCopy = firstRow === row ? rowCopy : firstRow && call && { ...firstRow, call };
    const headRows = foldRows(head, { row: rowCopy, firstRow: firstCopy, isPassed });
    const items = [firstCopy, rowCopy].flatMap((copy) => (copy ? [extendedItemOf(copy)] : []));
    const liveHead = headRows.map((entry) => (isRow(entry) ? itemOf(entry) : entry));
    const isKnown =
      extended?.base === history && items.every((item, index) => item === extended?.items[index]);
    if (!isKnown) {
      extended = {
        base: history,
        items,
        tail: history.map(
          (item) =>
            (item.kind === "voice_call" && items.find((candidate) => candidate.id === item.id)) ||
            item,
        ),
      };
    }
    return { tail: extended!.tail, head: liveHead };
  };
}
