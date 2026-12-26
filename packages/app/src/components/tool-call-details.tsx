import { MarkdownRenderer } from "@/components/markdown/renderer";
import { useToolCallImageSource } from "@/tool-calls/image-source-context";
import { useCallback, useMemo, useRef, type ReactNode } from "react";
import {
  View,
  Text,
  ScrollView as RNScrollView,
  type NativeScrollEvent,
  type NativeSyntheticEvent,
  type StyleProp,
  type ViewStyle,
  type ScrollViewProps,
} from "react-native";
import { ScrollView as GHScrollView } from "react-native-gesture-handler";
import { StyleSheet } from "react-native-unistyles";
import { Image as ExpoImage } from "expo-image";
import type { TFunction } from "i18next";
import { useTranslation } from "react-i18next";
import type { ToolCallDetail, McpToolIdentity } from "@getpaseo/protocol/agent-types";
import { fleetToolLeafName } from "@getpaseo/protocol/tool-call-display";
import {
  buildPaseoToolDetailSections,
  type PaseoToolDetailSection,
} from "@getpaseo/protocol/paseo-tool-presentation/index";
import { buildLineDiff, parseUnifiedDiff, type DiffLine } from "@/utils/tool-call-parsers";
import { useHighlightedDiffLines } from "@/utils/diff-highlight";
import { hasMeaningfulToolCallDetail } from "@/utils/tool-call-detail-state";
import { inlineUnistylesStyle } from "@/styles/unistyles-inline-style";
import { CODE_SURFACE_DATASET } from "@/styles/code-surface";
import { plainToKeyedLines, useKeyedHighlightedLines } from "@/utils/highlight-cache";
import { parseEvalToolCallDetail, type EvalCell, type EvalDetailModel } from "@/utils/eval-detail";
import { parseWebSearchToolCallDetail, type WebSearchDetailModel } from "@/utils/web-search-detail";
import { parseHubToolCallDetail, type HubDetailModel } from "@/utils/hub-detail";
import { parsePreviewPageToolCallDetail } from "@/utils/preview-page-detail";
import { parseToolHiveToolCallDetail } from "@/utils/toolhive-detail";
import { ToolHiveDetail } from "./toolhive-tool-details";
import { PreviewPageDetail } from "./preview-page-detail";
import { HighlightedLines } from "./highlighted-content";
import { DiffViewer } from "./diff-viewer";
import { getCodeInsets } from "./code-insets";
import { isWeb } from "@/constants/platform";
import { ScrollView } from "@/components/ui/scroll-view";
import { FleetToolCallDetailBody } from "@/screens/mission-control/fleet-tool-details";

// Horizontal code scrolls through the shared ScrollView, which keeps its swipes from the mobile
// panels. Vertical section scrolling keeps its own scroller.
const SectionScrollView = isWeb ? RNScrollView : GHScrollView;

// expo-image is not a unistyles-aware component, so its box comes from the
// parent View and it only fills that box.
const EVAL_IMAGE_FILL = { position: "absolute", top: 0, left: 0, right: 0, bottom: 0 } as const;
// A capped detail scrolls as a whole. Only full-height sheets need section scrollers.
function DetailSectionBody({
  fillAvailableHeight,
  style,
  contentContainerStyle,
  children,
  ...scrollProps
}: ScrollViewProps & { fillAvailableHeight: boolean }) {
  const bodyStyle = useMemo(() => [style, contentContainerStyle], [style, contentContainerStyle]);
  if (fillAvailableHeight) {
    return (
      <SectionScrollView
        {...scrollProps}
        style={style}
        contentContainerStyle={contentContainerStyle}
      >
        {children}
      </SectionScrollView>
    );
  }
  return <View style={bodyStyle}>{children}</View>;
}

// ---- Content Component ----

interface ToolCallDetailsContentProps {
  /** Under a row of the timeline: text stands on a filled box, in line with the row's label. */
  borderless?: boolean;
  toolName?: string;
  mcp?: McpToolIdentity;
  detail?: ToolCallDetail;
  errorText?: string;
  maxHeight?: number;
  fillAvailableHeight?: boolean;
  showLoadingSkeleton?: boolean;
  resolveHost?: (host: string) => string;
  /** The text is still streaming in: keep long text scrolled to its newest line. */
  followTail?: boolean;
}

/** How close to the bottom (px) still counts as "at the bottom" for tail following. */
const FOLLOW_TAIL_SLOP = 24;

/**
 * The whole disclosure. A capped one scrolls as a whole and, while `followTail` is set, keeps its
 * newest line in view; scrolling up to reread stops the following, scrolling back down resumes it.
 */
function DetailBody({
  maxHeight,
  followTail,
  style,
  children,
}: {
  maxHeight: number | undefined;
  followTail: boolean;
  style: StyleProp<ViewStyle>;
  children: ReactNode;
}) {
  const scrollRef = useRef<RNScrollView>(null);
  const atBottomRef = useRef(true);
  const handleScroll = useCallback((event: NativeSyntheticEvent<NativeScrollEvent>) => {
    const { contentOffset, layoutMeasurement, contentSize } = event.nativeEvent;
    atBottomRef.current =
      contentOffset.y + layoutMeasurement.height >= contentSize.height - FOLLOW_TAIL_SLOP;
  }, []);
  const handleContentSizeChange = useCallback(() => {
    if (followTail && atBottomRef.current) scrollRef.current?.scrollToEnd({ animated: false });
  }, [followTail]);
  if (maxHeight === undefined) {
    return <View style={style}>{children}</View>;
  }
  return (
    <ScrollView
      ref={scrollRef as never}
      onScroll={followTail ? handleScroll : undefined}
      scrollEventThrottle={16}
      onContentSizeChange={handleContentSizeChange}
      style={inlineUnistylesStyle({ maxHeight })}
      contentContainerStyle={style}
      nestedScrollEnabled
    >
      {children}
    </ScrollView>
  );
}

interface DetailStyles {
  fillAvailableHeight: boolean;
  sectionFillStyle: StyleProp<ViewStyle>;
  codeBlockFillStyle: StyleProp<ViewStyle>;
  codeVerticalScrollStyle: StyleProp<ViewStyle>;
  scrollAreaFillStyle: StyleProp<ViewStyle>;
  scrollAreaStyle: StyleProp<ViewStyle>;
  /** Around text that wraps, on the box itself. */
  textInsetStyle: StyleProp<ViewStyle>;
  /** Around text that scrolls sideways: above and below, with `insetStyle` inside the scroller. */
  codeAreaStyle: StyleProp<ViewStyle>;
  /** Left and right. Also for headings and content without a box, to line up with the boxes. */
  insetStyle: typeof styles.boxInset | null;
  fullBleedContainerStyle: StyleProp<ViewStyle>;
  loadingContainerStyle: StyleProp<ViewStyle>;
  shouldFill: boolean;
  isFullBleed: boolean;
}

function resolveIsFullBleed(detail: ToolCallDetail | undefined): boolean {
  return detail?.type === "edit" || detail?.type === "shell" || detail?.type === "write";
}

function resolveShouldFill(
  detail: ToolCallDetail | undefined,
  fillAvailableHeight: boolean,
  isEval: boolean,
): boolean {
  if (!fillAvailableHeight) return false;
  if (isEval) return true;
  const t = detail?.type;
  return t === "shell" || t === "edit" || t === "write" || t === "read";
}

function useDetailStyles({
  detail,
  fillAvailableHeight,
  borderless,
  isEval,
}: {
  detail: ToolCallDetail | undefined;
  fillAvailableHeight: boolean;
  borderless: boolean;
  /** Eval, web search, hub and ToolHive details fill the sheet like a full-bleed body. */
  isEval: boolean;
}): DetailStyles {
  const isFullBleed = resolveIsFullBleed(detail);
  const shouldFill = resolveShouldFill(detail, fillAvailableHeight, isEval);
  const codeBlockStyle = isFullBleed ? styles.fullBleedBlock : styles.diffContainer;

  const sectionFillStyle = useMemo(
    () => [styles.section, shouldFill && styles.fillHeight],
    [shouldFill],
  );
  const codeBlockFillStyle = useMemo(
    () => [codeBlockStyle, shouldFill && styles.fillHeight],
    [codeBlockStyle, shouldFill],
  );
  const codeVerticalScrollStyle = useMemo(
    () => [styles.codeVerticalScroll, shouldFill && styles.fillHeight],
    [shouldFill],
  );
  const scrollAreaStyle = borderless ? styles.borderless : styles.scrollArea;
  const scrollAreaFillStyle = useMemo(
    () => [scrollAreaStyle, shouldFill && styles.fillHeight],
    [scrollAreaStyle, shouldFill],
  );
  // Boxes and sheets have edges to keep clear of. A permission card's text stands on the card.
  const isInset = borderless || fillAvailableHeight;
  const fullBleedContainerStyle = useMemo(
    () => [
      isFullBleed ? styles.fullBleedContainer : styles.paddedContainer,
      shouldFill && styles.fillHeight,
    ],
    [isFullBleed, shouldFill],
  );
  const loadingContainerStyle = useMemo(
    () => [styles.loadingContainer, fillAvailableHeight && styles.fillHeight],
    [fillAvailableHeight],
  );

  return {
    fillAvailableHeight,
    sectionFillStyle,
    codeBlockFillStyle,
    codeVerticalScrollStyle,
    scrollAreaFillStyle,
    scrollAreaStyle,
    textInsetStyle: isInset ? styles.boxText : styles.scrollContent,
    codeAreaStyle: isInset ? styles.boxCodeArea : styles.scrollContent,
    insetStyle: isInset ? styles.boxInset : null,
    fullBleedContainerStyle,
    loadingContainerStyle,
    shouldFill,
    isFullBleed,
  };
}

function useEditDiffLines(detail: Extract<ToolCallDetail, { type: "edit" }>): DiffLine[] {
  const baseDiffLines = useMemo(() => {
    if (detail.unifiedDiff) {
      return parseUnifiedDiff(detail.unifiedDiff);
    }
    return buildLineDiff(detail.oldString ?? "", detail.newString ?? "");
  }, [detail]);
  return useHighlightedDiffLines(baseDiffLines, detail.filePath);
}

/** Text that scrolls sideways. Its inset scrolls along, so long lines run to the box's edges. */
function CodeScroll({ ds, children }: { ds: DetailStyles; children: ReactNode }) {
  return (
    <ScrollView horizontal nestedScrollEnabled showsHorizontalScrollIndicator>
      <View style={ds.insetStyle}>{children}</View>
    </ScrollView>
  );
}

function CodeBoxSection({ text, ds }: { text: string; ds: DetailStyles }) {
  return (
    <View style={styles.section}>
      <DetailSectionBody
        fillAvailableHeight={ds.fillAvailableHeight}
        style={ds.scrollAreaStyle}
        contentContainerStyle={ds.codeAreaStyle}
        nestedScrollEnabled
        showsVerticalScrollIndicator
      >
        <CodeScroll ds={ds}>
          <Text selectable style={styles.scrollText} dataSet={CODE_SURFACE_DATASET}>
            {text}
          </Text>
        </CodeScroll>
      </DetailSectionBody>
    </View>
  );
}

interface ShellDetailProps {
  command: string;
  output: string | null | undefined;
  ds: DetailStyles;
}

function ShellDetailSection({ command, output, ds }: ShellDetailProps) {
  const normalizedCommand = command.replace(/\n+$/, "");
  const commandOutput = (output ?? "").replace(/^\n+/, "");
  const hasOutput = commandOutput.length > 0;
  // Laid out like a file read: plain lines on the row's own surface, no boxed block.
  return (
    <View style={ds.sectionFillStyle}>
      <DetailSectionBody
        fillAvailableHeight={ds.fillAvailableHeight}
        style={ds.scrollAreaFillStyle}
        contentContainerStyle={ds.codeAreaStyle}
        nestedScrollEnabled
        showsVerticalScrollIndicator
      >
        <CodeScroll ds={ds}>
          <View dataSet={CODE_SURFACE_DATASET}>
            <Text selectable style={styles.scrollText}>
              <Text style={styles.shellPrompt}>$ </Text>
              {normalizedCommand}
              {hasOutput ? `\n\n${commandOutput}` : ""}
            </Text>
          </View>
        </CodeScroll>
      </DetailSectionBody>
    </View>
  );
}

function EvalCellMeta({ cell }: { cell: EvalCell }) {
  const parts: string[] = [];
  if (cell.durationMs !== null) {
    parts.push(
      cell.durationMs >= 1000 ? `${(cell.durationMs / 1000).toFixed(1)}s` : `${cell.durationMs}ms`,
    );
  }
  if (cell.exitCode !== null && cell.exitCode !== 0) {
    parts.push(`exit ${cell.exitCode}`);
  }
  if (cell.status === "running" || cell.status === "pending") {
    parts.push(cell.status);
  }
  if (parts.length === 0) {
    return null;
  }
  return (
    <Text style={[styles.evalMetaText, cell.status === "error" && styles.errorText]}>
      {parts.join(" · ")}
    </Text>
  );
}

function EvalCellBlock({ cell }: { cell: EvalCell }) {
  const keyedLines = useKeyedHighlightedLines(cell.code, cell.highlightExtension);
  return (
    <View style={styles.evalCell}>
      <View style={styles.evalCellHeader}>
        <Text style={styles.evalLanguageText}>{cell.languageLabel}</Text>
        {cell.title ? (
          <Text style={styles.evalTitleText} numberOfLines={1}>
            {cell.title}
          </Text>
        ) : null}
        <View style={styles.evalHeaderSpacer} />
        <EvalCellMeta cell={cell} />
      </View>
      <ScrollView
        horizontal
        nestedScrollEnabled
        showsHorizontalScrollIndicator
        contentContainerStyle={styles.codeHorizontalContent}
      >
        <View style={styles.codeLine} dataSet={CODE_SURFACE_DATASET}>
          {keyedLines ? (
            <HighlightedLines lines={keyedLines} />
          ) : (
            <Text selectable style={styles.scrollText}>
              {cell.code}
            </Text>
          )}
        </View>
      </ScrollView>
      {cell.output ? (
        <View style={styles.evalOutput}>
          <ScrollView
            horizontal
            nestedScrollEnabled
            showsHorizontalScrollIndicator
            contentContainerStyle={styles.codeHorizontalContent}
          >
            <View style={styles.codeLine} dataSet={CODE_SURFACE_DATASET}>
              <Text selectable style={styles.scrollText}>
                {cell.output}
              </Text>
            </View>
          </ScrollView>
        </View>
      ) : null}
    </View>
  );
}

function EvalDetailSection({ model, ds }: { model: EvalDetailModel; ds: DetailStyles }) {
  return (
    <View style={ds.sectionFillStyle}>
      <DetailSectionBody
        fillAvailableHeight={ds.fillAvailableHeight}
        style={ds.codeVerticalScrollStyle}
        contentContainerStyle={styles.evalStack}
        nestedScrollEnabled
        showsVerticalScrollIndicator
      >
        {model.notice ? <Text style={styles.evalNoticeText}>{model.notice}</Text> : null}
        {model.cells.map((cell) => (
          <EvalCellBlock key={cell.key} cell={cell} />
        ))}
        {model.displayOutputs.map((output, position) => (
          <View key={output.key} style={styles.evalCell}>
            <View style={styles.evalCellHeader}>
              <Text style={styles.evalLanguageText}>{`display[${position + 1}]`}</Text>
            </View>
            <ScrollView
              horizontal
              nestedScrollEnabled
              showsHorizontalScrollIndicator
              contentContainerStyle={styles.codeHorizontalContent}
            >
              <View style={styles.codeLine} dataSet={CODE_SURFACE_DATASET}>
                <Text selectable style={styles.scrollText}>
                  {output.text}
                </Text>
              </View>
            </ScrollView>
          </View>
        ))}
        {model.images.map((image, position) => (
          <View key={image.key} style={styles.evalCell}>
            <View style={styles.evalCellHeader}>
              <Text style={styles.evalLanguageText}>{`image[${position + 1}]`}</Text>
            </View>
            <View style={styles.evalImage}>
              <ExpoImage
                source={image.source}
                style={EVAL_IMAGE_FILL}
                contentFit="contain"
                contentPosition="left"
              />
            </View>
          </View>
        ))}
      </DetailSectionBody>
    </View>
  );
}
function WebSearchDetailSection({ model, ds }: { model: WebSearchDetailModel; ds: DetailStyles }) {
  return (
    <View style={ds.sectionFillStyle}>
      <DetailSectionBody
        fillAvailableHeight={ds.fillAvailableHeight}
        style={ds.codeVerticalScrollStyle}
        contentContainerStyle={styles.evalStack}
        nestedScrollEnabled
        showsVerticalScrollIndicator
      >
        <View style={styles.evalCell}>
          <View style={styles.evalCellHeader}>
            <Text style={styles.evalLanguageText}>query</Text>
            <Text style={styles.evalTitleText} numberOfLines={2} selectable>
              {model.query}
            </Text>
          </View>
          {model.intent && model.intent !== model.query ? (
            <View style={styles.webSearchIntentBox}>
              <Text style={styles.evalLanguageText}>intent</Text>
              <Text style={styles.plainText} selectable>
                {model.intent}
              </Text>
            </View>
          ) : null}
        </View>

        {model.webResults && model.webResults.length > 0 ? (
          <View style={styles.evalCell}>
            <View style={styles.evalCellHeader}>
              <Text style={styles.evalLanguageText}>results</Text>
            </View>
            <View style={styles.webSearchResultsStack}>
              {model.webResults.map((result, idx) => (
                <View key={result.url || idx} style={styles.webSearchResultRow}>
                  <Text selectable style={styles.webResultTitle}>
                    {result.title || result.url}
                  </Text>
                  {result.url ? (
                    <Text selectable style={styles.webResultUrl}>
                      {result.url}
                    </Text>
                  ) : null}
                  {result.snippet ? (
                    <Text selectable style={styles.webResultSnippet}>
                      {result.snippet}
                    </Text>
                  ) : null}
                </View>
              ))}
            </View>
          </View>
        ) : null}

        {model.content ? (
          <View style={styles.evalCell}>
            <View style={styles.evalCellHeader}>
              <Text style={styles.evalLanguageText}>content</Text>
            </View>
            <ScrollView
              horizontal
              nestedScrollEnabled
              showsHorizontalScrollIndicator
              contentContainerStyle={styles.codeHorizontalContent}
            >
              <View style={styles.codeLine} dataSet={CODE_SURFACE_DATASET}>
                <Text selectable style={styles.scrollText}>
                  {model.content}
                </Text>
              </View>
            </ScrollView>
          </View>
        ) : null}

        {model.annotations && model.annotations.length > 0 ? (
          <View style={styles.evalCell}>
            <View style={styles.evalCellHeader}>
              <Text style={styles.evalLanguageText}>annotations</Text>
            </View>
            <View style={styles.scrollContent}>
              <Text selectable style={styles.scrollText} dataSet={CODE_SURFACE_DATASET}>
                {model.annotations.join("\n\n")}
              </Text>
            </View>
          </View>
        ) : null}
      </DetailSectionBody>
    </View>
  );
}

interface EditDetailProps {
  detail: Extract<ToolCallDetail, { type: "edit" }>;
  ds: DetailStyles;
}

function EditDetailSection({ detail, ds }: EditDetailProps) {
  const diffLines = useEditDiffLines(detail);
  return (
    <View style={ds.sectionFillStyle}>
      <View style={ds.codeBlockFillStyle}>
        <DiffViewer diffLines={diffLines} fillAvailableHeight={ds.shouldFill} />
      </View>
    </View>
  );
}

interface ScrollableContentProps {
  content: string;
  ds: DetailStyles;
  wrapInSectionFill?: boolean;
  // Drives syntax highlighting (extension only) and, with startLine, a gutter.
  filePath?: string | null;
  startLine?: number;
}

function ScrollableTextSection({
  content,
  ds,
  wrapInSectionFill = true,
  filePath,
  startLine,
}: ScrollableContentProps) {
  const highlighted = useKeyedHighlightedLines(content, filePath);
  const keyedLines = useMemo(() => {
    if (highlighted) return highlighted;
    // Preserve line-number gutters on file-backed Read blocks while syntax highlighting loads or
    // when it is unavailable, keeping the MAX_HIGHLIGHT_CHARS cap enforced inside plainToKeyedLines.
    if (!filePath || startLine === undefined) return null;
    return plainToKeyedLines(content);
  }, [content, filePath, highlighted, startLine]);
  const body = (
    <DetailSectionBody
      fillAvailableHeight={ds.fillAvailableHeight}
      style={ds.scrollAreaFillStyle}
      contentContainerStyle={ds.codeAreaStyle}
      nestedScrollEnabled
      showsVerticalScrollIndicator={true}
    >
      <CodeScroll ds={ds}>
        {keyedLines ? (
          <HighlightedLines lines={keyedLines} startLine={startLine} />
        ) : (
          <Text selectable style={styles.scrollText} dataSet={CODE_SURFACE_DATASET}>
            {content}
          </Text>
        )}
      </CodeScroll>
    </DetailSectionBody>
  );
  if (!wrapInSectionFill) return body;
  return <View style={ds.sectionFillStyle}>{body}</View>;
}

interface FetchDetailProps {
  url: string;
  result: string | null | undefined;
  ds: DetailStyles;
}

function FetchDetailSection({ url, result, ds }: FetchDetailProps) {
  return (
    <View style={ds.sectionFillStyle}>
      <DetailSectionBody
        fillAvailableHeight={ds.fillAvailableHeight}
        style={ds.scrollAreaFillStyle}
        contentContainerStyle={ds.codeAreaStyle}
        nestedScrollEnabled
        showsVerticalScrollIndicator
      >
        <CodeScroll ds={ds}>
          <Text selectable style={styles.scrollText} dataSet={CODE_SURFACE_DATASET}>
            {result ? `${url}\n\n${result}` : url}
          </Text>
        </CodeScroll>
      </DetailSectionBody>
    </View>
  );
}

function ScrollablePlainTextSection({ text, ds }: { text: string; ds: DetailStyles }) {
  return (
    <View style={styles.section}>
      <DetailSectionBody
        fillAvailableHeight={ds.fillAvailableHeight}
        style={ds.scrollAreaStyle}
        contentContainerStyle={ds.textInsetStyle}
        nestedScrollEnabled
        showsVerticalScrollIndicator
      >
        <Text selectable style={styles.plainText}>
          {/* Models end thoughts with runs of blank lines; they would render as dead space. */}
          {text.replace(/^\s*\n/, "").trimEnd()}
        </Text>
      </DetailSectionBody>
    </View>
  );
}

interface SearchDetail {
  query?: string;
  content?: string;
  filePaths?: string[];
  webResults?: { title: string; url: string }[];
  annotations?: string[];
}

function buildSearchSections(detail: SearchDetail, ds: DetailStyles): ReactNode[] {
  const texts = [
    { key: "search-content", text: detail.content },
    { key: "search-files", text: detail.filePaths?.join("\n") },
    {
      key: "search-web-results",
      text: detail.webResults?.map((entry) => `${entry.title}\n${entry.url}`).join("\n\n"),
    },
    { key: "search-annotations", text: detail.annotations?.join("\n\n") },
  ];
  const out: ReactNode[] = [];
  for (const { key, text } of texts) {
    if (text) out.push(<CodeBoxSection key={key} text={text} ds={ds} />);
  }
  if (out.length === 0 && detail.query) {
    return [<ScrollablePlainTextSection key="search-query" text={detail.query} ds={ds} />];
  }
  return out;
}

function serializeUnknownValue(value: unknown): string {
  try {
    return typeof value === "string" ? value : JSON.stringify(value, null, 2);
  } catch {
    return String(value);
  }
}

interface UnknownDetail {
  input: unknown;
  output: unknown;
}

function buildUnknownSections(detail: UnknownDetail, ds: DetailStyles, t: TFunction): ReactNode[] {
  const plainInputText =
    typeof detail.input === "string" && detail.output === null ? detail.input : null;

  if (plainInputText !== null) {
    return [<ScrollablePlainTextSection key="unknown-plain-text" text={plainInputText} ds={ds} />];
  }

  const sectionsFromTopLevel = [
    { title: t("toolCallDetails.input"), value: detail.input },
    { title: t("toolCallDetails.output"), value: detail.output },
  ].filter((entry) =>
    hasMeaningfulToolCallDetail({
      type: "unknown",
      input: entry.value ?? null,
      output: null,
    }),
  );

  const out: ReactNode[] = [];
  for (const section of sectionsFromTopLevel) {
    const value = serializeUnknownValue(section.value);
    if (!value.length) {
      continue;
    }
    out.push(
      <View key={`${section.title}-header`} style={[styles.groupHeader, ds.insetStyle]}>
        <Text style={styles.groupHeaderText}>{section.title}</Text>
      </View>,
    );
    out.push(<CodeBoxSection key={`${section.title}-value`} text={value} ds={ds} />);
  }
  return out;
}

function PaseoDetailSection({ section }: { section: PaseoToolDetailSection }) {
  return (
    <View style={styles.paseoSection}>
      <Text style={styles.paseoSectionTitle}>{section.title}</Text>
      {section.kind === "prose" ? (
        <Text selectable style={styles.paseoProse}>
          {section.text}
        </Text>
      ) : (
        <View style={styles.paseoFields}>
          {section.fields.map((field) => (
            <View key={field.label} style={styles.paseoFieldRow}>
              <Text style={styles.paseoFieldLabel}>{field.label}</Text>
              <Text selectable style={styles.paseoFieldValue}>
                {field.value}
              </Text>
            </View>
          ))}
        </View>
      )}
    </View>
  );
}

function buildPaseoUnknownSections(
  toolName: string | undefined,
  mcp: McpToolIdentity | undefined,
  detail: UnknownDetail,
): ReactNode[] | null {
  if (!toolName) return null;
  const sections = buildPaseoToolDetailSections(toolName, detail.input, detail.output, mcp);
  if (!sections) return null;
  return sections.map((section) => <PaseoDetailSection key={section.title} section={section} />);
}
function HubDetailSection({ model, ds }: { model: HubDetailModel; ds: DetailStyles }) {
  return (
    <View style={[ds.sectionFillStyle, ds.insetStyle]} testID="hub-tool-details">
      <View style={styles.section}>
        <View style={styles.groupHeader}>
          <Text style={styles.groupHeaderText}>
            {[
              `Hub · ${model.op}`,
              model.target,
              model.timeoutMs !== undefined
                ? `${Math.round(model.timeoutMs / 1000)}s timeout`
                : undefined,
            ]
              .filter((part): part is string => Boolean(part && part.length > 0))
              .join(" · ")}
          </Text>
        </View>
        <View style={styles.section}>
          {model.application ? (
            <Text selectable style={styles.scrollText} dataSet={CODE_SURFACE_DATASET}>
              {`application: ${model.application}`}
            </Text>
          ) : null}
          {model.args && model.args.length > 0 ? (
            <Text selectable style={styles.scrollText} dataSet={CODE_SURFACE_DATASET}>
              {`args: ${model.args.join(" ")}`}
            </Text>
          ) : null}
          {model.to ? (
            <Text selectable style={styles.scrollText} dataSet={CODE_SURFACE_DATASET}>
              {`to: ${model.to}`}
            </Text>
          ) : null}
          {model.from ? (
            <Text selectable style={styles.scrollText} dataSet={CODE_SURFACE_DATASET}>
              {`from: ${model.from}`}
            </Text>
          ) : null}
          {model.pattern ? (
            <Text selectable style={styles.scrollText} dataSet={CODE_SURFACE_DATASET}>
              {`pattern: ${model.pattern}`}
            </Text>
          ) : null}
          {model.text ? (
            <Text selectable style={styles.plainText}>
              {model.text}
            </Text>
          ) : null}
        </View>
      </View>
      {model.jobs.map((job) => (
        <View key={job.key} style={styles.section}>
          <Text selectable style={styles.sectionTitle}>
            {[job.id, job.status].filter((part) => part.length > 0).join(" · ")}
          </Text>
          {job.label ? (
            <Text selectable style={styles.scrollText} dataSet={CODE_SURFACE_DATASET}>
              {job.label}
            </Text>
          ) : null}
          {job.type || job.durationMs !== undefined ? (
            <Text style={styles.rangeText}>
              {[
                job.type ? `[${job.type}]` : undefined,
                job.durationMs !== undefined ? `${Math.round(job.durationMs / 1000)}s` : undefined,
              ]
                .filter((part): part is string => Boolean(part))
                .join(" · ")}
            </Text>
          ) : null}
        </View>
      ))}
      {model.notice ? (
        <View style={styles.section}>
          <Text selectable style={styles.plainText}>
            {model.notice}
          </Text>
        </View>
      ) : null}
    </View>
  );
}

function buildDetailSections(
  toolName: string | undefined,
  mcp: McpToolIdentity | undefined,
  detail: ToolCallDetail | undefined,
  ds: DetailStyles,
  t: TFunction,
  evalModel: EvalDetailModel | null,
  webSearchModel: WebSearchDetailModel | null,
  hubModel: HubDetailModel | null,
): ReactNode[] {
  if (!detail) return [];
  if (evalModel) {
    return [<EvalDetailSection key="eval" model={evalModel} ds={ds} />];
  }
  if (webSearchModel) {
    return [<WebSearchDetailSection key="web-search" model={webSearchModel} ds={ds} />];
  }
  if (detail.type === "shell") {
    return [
      <ShellDetailSection key="shell" command={detail.command} output={detail.output} ds={ds} />,
    ];
  }
  if (detail.type === "worktree_setup" || detail.type === "sub_agent") return [];
  if (detail.type === "edit") {
    return [<EditDetailSection key="edit" detail={detail} ds={ds} />];
  }
  if (detail.type === "write") {
    return [
      <View key="write" style={ds.sectionFillStyle}>
        {detail.content ? (
          <ScrollableTextSection
            content={detail.content}
            ds={ds}
            wrapInSectionFill={false}
            filePath={detail.filePath}
          />
        ) : null}
      </View>,
    ];
  }
  if (detail.type === "read") {
    return buildReadSections(detail, ds);
  }
  if (detail.type === "search") {
    return buildSearchSections(detail, ds);
  }
  if (detail.type === "fetch") {
    return [<FetchDetailSection key="fetch" url={detail.url} result={detail.result} ds={ds} />];
  }
  if (detail.type === "plain_text") {
    if (!detail.text) return [];
    return [<ScrollablePlainTextSection key="plain-text" text={detail.text} ds={ds} />];
  }
  if (hubModel) {
    return [<HubDetailSection key="hub" model={hubModel} ds={ds} />];
  }
  if (detail.type === "unknown") {
    return buildPaseoUnknownSections(toolName, mcp, detail) ?? buildUnknownSections(detail, ds, t);
  }
  return [];
}

function buildReadSections(
  detail: Extract<ToolCallDetail, { type: "read" }>,
  ds: DetailStyles,
): ReactNode[] {
  if (IMAGE_FILE_PATTERN.test(detail.filePath)) {
    return [<ReadImageSection key="read-image" filePath={detail.filePath} ds={ds} />];
  }
  if (!detail.content) return [];
  return [
    <ScrollableTextSection
      key="read"
      content={detail.content}
      ds={ds}
      filePath={detail.filePath}
      startLine={detail.offset ?? 1}
    />,
  ];
}

const IMAGE_FILE_PATTERN = /\.(png|jpe?g|gif|webp|bmp|avif)$/i;

/** A read of an image file shows the image itself, loaded from the agent's host. */
function ReadImageSection({ filePath, ds }: { filePath: string; ds: DetailStyles }) {
  const source = useToolCallImageSource();
  // Angle brackets keep spaces and parentheses in the path inside the image destination.
  const markdown = useMemo(() => `![${filePath}](<${filePath}>)`, [filePath]);
  return (
    <View style={[styles.readImage, ds.insetStyle]}>
      <MarkdownRenderer
        text={markdown}
        compact
        client={source?.client}
        serverId={source?.serverId}
        workspaceRoot={source?.workspaceRoot}
      />
    </View>
  );
}

function ErrorSection({ errorText, ds }: { errorText: string; ds: DetailStyles }) {
  const { t } = useTranslation();
  return (
    <View style={styles.section}>
      <Text style={[styles.sectionTitle, styles.errorText, ds.insetStyle]}>
        {t("toolCallDetails.error")}
      </Text>
      <View style={[ds.scrollAreaStyle, ds.codeAreaStyle]}>
        <CodeScroll ds={ds}>
          <Text
            selectable
            style={[styles.scrollText, styles.errorText]}
            dataSet={CODE_SURFACE_DATASET}
          >
            {errorText}
          </Text>
        </CodeScroll>
      </View>
    </View>
  );
}

function LoadingSkeleton({ containerStyle }: { containerStyle: StyleProp<ViewStyle> }) {
  return (
    <View style={containerStyle}>
      <View style={styles.loadingLineWide} />
      <View style={styles.loadingLineMedium} />
      <View style={styles.loadingLineShort} />
    </View>
  );
}

interface SpecialDetailBodyProps<Model> {
  model: Model;
  ds: DetailStyles;
  errorText: string | undefined;
  maxHeight: number | undefined;
  followTail: boolean;
}

function PreviewPageDetailBody({
  model,
  ds,
  errorText,
  maxHeight,
  followTail,
}: SpecialDetailBodyProps<NonNullable<ReturnType<typeof parsePreviewPageToolCallDetail>>>) {
  const { t } = useTranslation();
  return (
    <DetailBody maxHeight={maxHeight} followTail={followTail} style={ds.fullBleedContainerStyle}>
      <View style={ds.insetStyle}>
        <PreviewPageDetail model={model} />
      </View>
      {model.html ? (
        <View style={styles.section}>
          <Text style={[styles.previewSourceTitle, ds.insetStyle]}>
            {t("toolCallDetails.previewPage.source")}
          </Text>
          <ScrollableTextSection content={model.html} ds={ds} filePath="page.html" />
        </View>
      ) : null}
      {errorText ? <ErrorSection errorText={errorText} ds={ds} /> : null}
    </DetailBody>
  );
}

function ToolHiveDetailBody({
  model,
  ds,
  errorText,
  maxHeight,
  followTail,
}: SpecialDetailBodyProps<NonNullable<ReturnType<typeof parseToolHiveToolCallDetail>>>) {
  return (
    <DetailBody maxHeight={maxHeight} followTail={followTail} style={ds.fullBleedContainerStyle}>
      <ToolHiveDetail
        model={model}
        fillStyle={ds.sectionFillStyle}
        scrollStyle={ds.codeVerticalScrollStyle}
      />
      {errorText ? <ErrorSection errorText={errorText} ds={ds} /> : null}
    </DetailBody>
  );
}

/**
 * Boxes start left of the row's label by their own inset, so the text in them lines up with it.
 */
export function ToolCallDetailsContent(props: ToolCallDetailsContentProps) {
  if (!props.borderless) return <DetailsContent {...props} />;
  return (
    <View style={styles.boxOutdent}>
      <DetailsContent {...props} />
    </View>
  );
}

function DetailsContent({
  toolName,
  mcp,
  detail,
  errorText,
  maxHeight,
  borderless = false,
  fillAvailableHeight = false,
  showLoadingSkeleton = false,
  resolveHost,
  followTail = false,
}: ToolCallDetailsContentProps) {
  const { t } = useTranslation();
  const resolvedMaxHeight = fillAvailableHeight ? undefined : (maxHeight ?? 300);
  const evalModel = useMemo(() => parseEvalToolCallDetail(detail), [detail]);
  const webSearchModel = useMemo(
    () => parseWebSearchToolCallDetail(detail, toolName),
    [detail, toolName],
  );
  const hubModel = useMemo(() => parseHubToolCallDetail(detail, toolName), [detail, toolName]);
  const previewPageModel = useMemo(
    () => parsePreviewPageToolCallDetail(detail, toolName),
    [detail, toolName],
  );
  const toolHiveModel = useMemo(
    () => parseToolHiveToolCallDetail(detail, toolName),
    [detail, toolName],
  );
  // The allowance belongs to the whole disclosure, rather than each section.
  const ds = useDetailStyles({
    detail,
    fillAvailableHeight,
    borderless,
    isEval:
      evalModel !== null || webSearchModel !== null || hubModel !== null || toolHiveModel !== null,
  });

  if (previewPageModel) {
    return (
      <PreviewPageDetailBody
        model={previewPageModel}
        ds={ds}
        errorText={errorText}
        maxHeight={resolvedMaxHeight}
        followTail={followTail}
      />
    );
  }
  if (toolHiveModel) {
    return (
      <ToolHiveDetailBody
        model={toolHiveModel}
        ds={ds}
        errorText={errorText}
        maxHeight={resolvedMaxHeight}
        followTail={followTail}
      />
    );
  }

  const sections: ReactNode[] = buildDetailSections(
    toolName,
    mcp,
    detail,
    ds,
    t,
    evalModel,
    webSearchModel,
    hubModel,
  );
  if (errorText) {
    sections.push(<ErrorSection key="error" errorText={errorText} ds={ds} />);
  }

  // The fleet body renders ONLY for fleet dispatch tools. A JSX element is
  // always truthy, so the old `toolName ? <FleetToolCallDetailBody/> : null`
  // guard let `fleetBody !== null` pass for every tool call and swallowed the
  // standard sections (thought cards expanded to an empty body).
  const fleetBody =
    toolName && fleetToolLeafName(toolName) ? (
      <FleetToolCallDetailBody toolName={toolName} detail={detail} resolveHost={resolveHost} />
    ) : null;
  if (fleetBody !== null) {
    return <View style={ds.fullBleedContainerStyle}>{fleetBody}</View>;
  }

  if (sections.length === 0) {
    if (showLoadingSkeleton) {
      return <LoadingSkeleton containerStyle={ds.loadingContainerStyle} />;
    }
    return <Text style={styles.emptyStateText}>{t("toolCallDetails.empty")}</Text>;
  }

  return (
    <DetailBody
      maxHeight={resolvedMaxHeight}
      followTail={followTail}
      style={ds.fullBleedContainerStyle}
    >
      {sections}
    </DetailBody>
  );
}

// ---- Styles ----

const styles = StyleSheet.create((theme) => {
  const insets = getCodeInsets(theme);

  return {
    paddedContainer: {
      gap: theme.spacing[4],
      padding: 0,
    },
    fullBleedContainer: {
      gap: theme.spacing[2],
      padding: 0,
    },
    groupHeader: {
      flexDirection: "row",
      alignItems: "center",
      gap: theme.spacing[2],
      paddingTop: theme.spacing[2],
    },
    groupHeaderText: {
      color: theme.colors.foregroundMuted,
      fontSize: theme.fontSize.base,
      fontWeight: theme.fontWeight.normal,
    },
    paseoSection: {
      gap: theme.spacing[3],
      paddingHorizontal: insets.padding,
      paddingVertical: theme.spacing[4],
      borderBottomWidth: theme.borderWidth[1],
      borderBottomColor: theme.colors.border,
    },
    previewSourceTitle: {
      fontSize: theme.fontSize.sm,
      fontWeight: theme.fontWeight.medium,
      color: theme.colors.foregroundMuted,
    },
    paseoSectionTitle: {
      color: theme.colors.foreground,
      fontSize: theme.fontSize.base,
      fontWeight: theme.fontWeight.medium,
    },
    paseoProse: {
      color: theme.colors.foreground,
      fontSize: theme.fontSize.content,
      lineHeight: Math.round(theme.fontSize.content * 1.5),
      overflowWrap: "anywhere",
    },
    paseoFields: {
      gap: theme.spacing[3],
    },
    paseoFieldRow: {
      flexDirection: "row",
      alignItems: "flex-start",
      gap: theme.spacing[4],
    },
    paseoFieldLabel: {
      width: 120,
      color: theme.colors.foregroundMuted,
      fontSize: theme.fontSize.sm,
      lineHeight: Math.round(theme.fontSize.base * 1.5),
    },
    paseoFieldValue: {
      flex: 1,
      minWidth: 0,
      color: theme.colors.foreground,
      fontSize: theme.fontSize.base,
      lineHeight: Math.round(theme.fontSize.base * 1.5),
      overflowWrap: "anywhere",
    },
    section: {
      gap: theme.spacing[2],
    },
    readImage: {
      maxWidth: 480,
    },
    fillHeight: {
      flex: 1,
      minHeight: 0,
    },
    plainText: {
      fontFamily: theme.fontFamily.ui,
      fontSize: theme.fontSize.base,
      color: theme.colors.foregroundMuted,
      lineHeight: 22,
      overflowWrap: "anywhere",
    },
    sectionTitle: {
      color: theme.colors.foregroundMuted,
      fontSize: theme.fontSize.sm,
      fontWeight: theme.fontWeight.semibold,
      textTransform: "uppercase",
      letterSpacing: 0.5,
    },
    rangeText: {
      color: theme.colors.foregroundMuted,
      fontSize: theme.fontSize.sm,
    },
    diffContainer: {
      borderWidth: theme.borderWidth[1],
      borderColor: theme.colors.border,
      borderRadius: theme.borderRadius.base,
      overflow: "hidden",
      backgroundColor: theme.colors.surface2,
    },
    fullBleedBlock: {
      borderWidth: 0,
      borderRadius: 0,
      overflow: "hidden",
      backgroundColor: theme.colors.surface1,
    },
    codeVerticalScroll: {},
    codeVerticalContent: {
      flexGrow: 1,
      paddingBottom: insets.extraBottom,
    },
    codeHorizontalContent: {
      paddingRight: insets.extraRight,
    },
    codeLine: {
      minWidth: "100%",
      paddingHorizontal: insets.padding,
      paddingVertical: insets.padding,
    },
    borderless: {
      backgroundColor: theme.colors.surface2,
    },
    // Plain text and raw output read as text under the row's label, not as a boxed panel.
    scrollArea: {},
    scrollContent: {
      paddingVertical: theme.spacing[1],
    },
    // One inset for every detail, the one diffs, Eval cells and ToolHive details have.
    boxOutdent: {
      marginLeft: -insets.padding,
      flexShrink: 1,
      minWidth: 0,
    },
    boxInset: {
      paddingHorizontal: insets.padding,
    },
    boxCodeArea: {
      paddingVertical: theme.spacing[2],
    },
    boxText: {
      paddingHorizontal: insets.padding,
      paddingVertical: theme.spacing[2],
    },
    scrollText: {
      fontFamily: theme.fontFamily.mono,
      fontSize: theme.fontSize.code,
      color: theme.colors.foreground,
      lineHeight: 18,
      ...(isWeb
        ? {
            whiteSpace: "pre",
            overflowWrap: "normal",
          }
        : null),
    },
    shellPrompt: {
      color: theme.colors.foregroundMuted,
    },
    evalStack: {
      gap: theme.spacing[2],
      paddingBottom: insets.extraBottom,
    },
    evalCell: {
      borderWidth: theme.borderWidth[1],
      borderColor: theme.colors.border,
      borderRadius: theme.borderRadius.base,
      overflow: "hidden",
      backgroundColor: theme.colors.surface2,
    },
    evalCellHeader: {
      flexDirection: "row",
      alignItems: "center",
      gap: theme.spacing[2],
      paddingHorizontal: theme.spacing[3],
      paddingVertical: theme.spacing[2],
      borderBottomWidth: theme.borderWidth[1],
      borderBottomColor: theme.colors.border,
    },
    evalHeaderSpacer: {
      flex: 1,
    },
    evalLanguageText: {
      fontFamily: theme.fontFamily.mono,
      fontSize: theme.fontSize.xs,
      color: theme.colors.foregroundMuted,
    },
    evalTitleText: {
      flexShrink: 1,
      fontSize: theme.fontSize.xs,
      color: theme.colors.foreground,
    },
    evalMetaText: {
      fontFamily: theme.fontFamily.mono,
      fontSize: theme.fontSize.xs,
      color: theme.colors.foregroundMuted,
    },
    evalOutput: {
      borderTopWidth: theme.borderWidth[1],
      borderTopColor: theme.colors.border,
      backgroundColor: theme.colors.surface1,
    },
    evalNoticeText: {
      fontSize: theme.fontSize.xs,
      color: theme.colors.foregroundMuted,
    },
    evalImage: {
      width: "100%",
      height: 220,
      borderRadius: theme.borderRadius.base,
      backgroundColor: theme.colors.surface2,
    },
    webSearchIntentBox: {
      paddingHorizontal: theme.spacing[3],
      paddingVertical: theme.spacing[2],
      gap: theme.spacing[1],
      borderTopWidth: theme.borderWidth[1],
      borderTopColor: theme.colors.border,
      backgroundColor: theme.colors.surface1,
    },
    webSearchResultsStack: {
      padding: theme.spacing[3],
      gap: theme.spacing[3],
    },
    webSearchResultRow: {
      gap: theme.spacing[1],
    },
    webResultTitle: {
      fontSize: theme.fontSize.sm,
      fontWeight: theme.fontWeight.medium,
      color: theme.colors.foreground,
    },
    webResultUrl: {
      fontFamily: theme.fontFamily.mono,
      fontSize: theme.fontSize.xs,
      color: theme.colors.foregroundMuted,
    },
    webResultSnippet: {
      fontSize: theme.fontSize.xs,
      color: theme.colors.foreground,
      lineHeight: 18,
    },
    errorText: {
      color: theme.colors.destructive,
    },
    emptyStateText: {
      padding: insets.padding,
      color: theme.colors.foregroundMuted,
      fontSize: theme.fontSize.base,
      fontStyle: "italic",
    },
    loadingContainer: {
      gap: theme.spacing[2],
      padding: theme.spacing[3],
    },
    loadingLineWide: {
      height: 12,
      width: "100%",
      borderRadius: theme.borderRadius.full,
      backgroundColor: theme.colors.surface3,
    },
    loadingLineMedium: {
      height: 12,
      width: "72%",
      borderRadius: theme.borderRadius.full,
      backgroundColor: theme.colors.surface3,
    },
    loadingLineShort: {
      height: 12,
      width: "48%",
      borderRadius: theme.borderRadius.full,
      backgroundColor: theme.colors.surface3,
    },
  };
});
