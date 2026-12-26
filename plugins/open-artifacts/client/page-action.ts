interface PageVersion {
  version: string;
  shownAt: string;
}

/** An older version in the chat opens the artifact; only a newer one can replace it. */
export function pageAction(page: PageVersion, saved: PageVersion | undefined) {
  if (!saved) return "save";
  return saved.version !== page.version && page.shownAt > saved.shownAt ? "update" : "open";
}
