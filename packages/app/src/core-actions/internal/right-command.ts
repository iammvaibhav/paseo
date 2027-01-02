type Key = Pick<
  KeyboardEvent,
  "code" | "repeat" | "altKey" | "ctrlKey" | "shiftKey" | "isComposing"
>;

// Decide on release: macOS can omit the letter's keyup in Cmd+C, but not its keydown.
export function trackRightCommand() {
  let pending = false;
  const cancel = () => {
    pending = false;
  };
  return {
    cancel,
    down(event: Key) {
      if (event.code === "MetaRight" && event.repeat) return;
      pending =
        event.code === "MetaRight" &&
        !event.altKey &&
        !event.ctrlKey &&
        !event.shiftKey &&
        !event.isComposing;
    },
    up(event: Pick<KeyboardEvent, "code" | "metaKey">) {
      const alone = pending && event.code === "MetaRight" && !event.metaKey;
      cancel();
      return alone;
    },
  };
}
