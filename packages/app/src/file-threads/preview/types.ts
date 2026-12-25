import type { ReactNode } from "react";
import type { MarkdownSelectionAction } from "@/components/markdown/selection-actions";
import type { FileComments } from "../use-file-comments";

export interface PreviewCommentsProps {
  /** Null on a host without file threads. */
  comments: FileComments | null;
  source: string;
  /** Renders the document, with the entries to add to its selection menu (native). */
  children(selectionActions?: MarkdownSelectionAction[]): ReactNode;
}
