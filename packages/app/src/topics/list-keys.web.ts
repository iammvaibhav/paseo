import { useEffect } from "react";
import { hasActiveOverlay } from "@/keyboard";
import { isImeComposingKeyboardEvent } from "@/utils/keyboard-ime";
import type { TopicListKeysInput } from "./list-keys";

export const TOPIC_LIST_DATASET = { topicList: "true" };
export const TOPIC_SEARCH_DATASET = { topicSearch: "true" };
export const topicRowDataset = (topicId: string) => ({ topicRow: topicId });

const LIST = '[data-topic-list="true"]';
const ROW = "[data-topic-row]";
const FOCUS_WAIT_FRAMES = 20;
const SEARCH = '[data-topic-search="true"]';

function visibleRows(list: HTMLElement): HTMLElement[] {
  // A list hidden behind an open topic has no layout.
  if (list.offsetParent === null) return [];
  return [...list.querySelectorAll<HTMLElement>(ROW)];
}

export function focusTopicRow(topicId: string): void {
  // Leaving a topic shows the list again a few frames later; a hidden row cannot take focus.
  let framesLeft = FOCUS_WAIT_FRAMES;
  function focusWhenShown() {
    const row = document.querySelector<HTMLElement>(
      `${LIST} [data-topic-row="${CSS.escape(topicId)}"]`,
    );
    if (row && row.offsetParent !== null) {
      row.focus();
      return;
    }
    framesLeft -= 1;
    if (framesLeft > 0) requestAnimationFrame(focusWhenShown);
  }
  requestAnimationFrame(focusWhenShown);
}

/** Where an arrow key starts from, or null when the key belongs to something else. */
function startIndex(target: Element | null, rows: readonly HTMLElement[]): number | null {
  const focusedRow = target?.closest<HTMLElement>(ROW);
  if (focusedRow) return rows.indexOf(focusedRow);
  if (target?.closest(SEARCH)) return -1;
  if (target && target !== document.body) return null;
  return rows.findIndex((row) => row.getAttribute("aria-current") === "true");
}

/** Arrows walk the rows, Enter opens one (the row's own press), Escape goes back to the list. */
export function useTopicListKeys({ active, onEscape }: TopicListKeysInput): void {
  useEffect(() => {
    if (!active) return;
    function onKeyDown(event: KeyboardEvent) {
      if (event.defaultPrevented || hasActiveOverlay() || isImeComposingKeyboardEvent(event)) {
        return;
      }
      if (event.metaKey || event.ctrlKey || event.altKey || event.shiftKey) return;
      const target = event.target instanceof Element ? event.target : null;
      if (event.key === "Escape") {
        // A field empties or leaves itself first.
        if (target?.matches("input, textarea")) return;
        if (onEscape()) event.preventDefault();
        return;
      }
      if (event.key !== "ArrowDown" && event.key !== "ArrowUp") return;
      const list = document.querySelector<HTMLElement>(LIST);
      if (!list) return;
      const rows = visibleRows(list);
      const from = startIndex(target, rows);
      if (from === null) return;
      const to = event.key === "ArrowDown" ? from + 1 : from - 1;
      if (to < 0 || to >= rows.length) return;
      event.preventDefault();
      rows[to].focus();
    }
    document.addEventListener("keydown", onKeyDown);
    return () => document.removeEventListener("keydown", onKeyDown);
  }, [active, onEscape]);
}
