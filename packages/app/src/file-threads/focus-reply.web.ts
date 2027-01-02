/** Puts the cursor into the reply field of the thread shown in `box`. */
export function focusReply(box: HTMLElement | null): void {
  box?.querySelector("textarea")?.focus({ preventScroll: true });
}
