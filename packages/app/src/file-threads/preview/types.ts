import type { ReactNode } from "react";
import type { TextContextMenuItem } from "react-native-enriched-markdown";
import type { FileComments } from "../use-file-comments";

export interface PreviewCommentsProps {
  /** Null on a host without file threads. */
  comments: FileComments | null;
  source: string;
  /** Renders the document, with the entries to add to its text selection menu (native). */
  children(selectionActions?: TextContextMenuItem[]): ReactNode;
}
