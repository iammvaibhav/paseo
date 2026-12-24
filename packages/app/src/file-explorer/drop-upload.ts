import { readDesktopFileBytes } from "@/attachments/read-desktop-file-bytes";
import {
  selectedFileFromDesktopPath,
  selectedFileFromWebFile,
  type SelectedFile,
} from "@/attachments/selected-file";
import type { DroppedItem } from "@/components/file-drop/types";
import type { ExplorerEntry } from "@/stores/session-store";

interface DroppedExplorerFilesRuntime {
  readDesktopFileBytes: typeof readDesktopFileBytes;
}

const defaultRuntime: DroppedExplorerFilesRuntime = {
  readDesktopFileBytes,
};

/** Convert drop payloads into uploadable files (includes images — unlike composer drops). */
export async function droppedItemsToExplorerFiles(
  items: DroppedItem[],
  runtime: DroppedExplorerFilesRuntime = defaultRuntime,
): Promise<SelectedFile[]> {
  const files: SelectedFile[] = [];

  for (const item of items) {
    files.push(
      item.kind === "web-file"
        ? selectedFileFromWebFile(item.file)
        : selectedFileFromDesktopPath(item.path, runtime.readDesktopFileBytes),
    );
  }

  return files;
}

/**
 * Pick the directory under the explorer root that should receive a drop.
 * Prefer a selected directory; if a file is selected, use its parent; else root.
 */
export function resolveExplorerDropDirectoryPath(input: {
  selectedEntryPath: string | null | undefined;
  directories: ReadonlyMap<string, { entries: readonly ExplorerEntry[] }>;
}): string {
  const selected = input.selectedEntryPath?.trim();
  if (!selected || selected === "." || selected === "/") {
    return ".";
  }

  if (input.directories.has(selected)) {
    return selected;
  }

  for (const directory of input.directories.values()) {
    const entry = directory.entries.find((candidate) => candidate.path === selected);
    if (!entry) {
      continue;
    }
    if (entry.kind === "directory") {
      return selected;
    }
    return parentExplorerPath(selected);
  }

  return ".";
}

function parentExplorerPath(path: string): string {
  const normalized = path.replace(/\\/g, "/").replace(/\/+$/, "");
  const slash = normalized.lastIndexOf("/");
  if (slash <= 0) {
    return ".";
  }
  return normalized.slice(0, slash);
}
