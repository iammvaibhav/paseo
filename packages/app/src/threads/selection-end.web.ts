/**
 * Tells when the user has finished selecting: at once when the mouse button is released, or the
 * last key that was held, Shift and Cmd included. In between, nothing should follow the selection
 * around.
 */
export function observeSelectionEnd({
  isOwn,
  onSelecting,
  onSelected,
}: {
  /** Whether a press is on what is shown for the selection, which leaves it as it is. */
  isOwn(target: Node): boolean;
  onSelecting(by: "pointer" | "keys"): void;
  /** There may be nothing selected. `pointer` is where the mouse button was released. */
  onSelected(pointer?: { x: number; y: number }): void;
}): () => void {
  let isPressed = false;
  let isKeyHeld = false;
  let hasChanged = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const change = () => {
    if (isPressed) return;
    if (!isKeyHeld) {
      onSelected();
      return;
    }
    hasChanged = true;
    onSelecting("keys");
  };
  const press = (event: PointerEvent) => {
    if (event.target instanceof Node && isOwn(event.target)) return;
    clearTimeout(timer);
    isPressed = true;
    onSelecting("pointer");
  };
  const release = ({ clientX, clientY }: PointerEvent) => {
    if (!isPressed) return;
    isPressed = false;
    // A click into the selection clears it right after this event.
    timer = setTimeout(() => onSelected({ x: clientX, y: clientY }));
  };
  const keyDown = () => {
    isKeyHeld = true;
  };
  const releaseKeys = () => {
    isKeyHeld = false;
    if (hasChanged && !isPressed) onSelected();
    hasChanged = false;
  };
  const keyUp = ({ altKey, ctrlKey, metaKey, shiftKey }: KeyboardEvent) => {
    // A Mac reports no release of a letter while Cmd is down, but that of Cmd.
    if (!altKey && !ctrlKey && !metaKey && !shiftKey) releaseKeys();
  };
  document.addEventListener("selectionchange", change);
  document.addEventListener("pointerdown", press, true);
  document.addEventListener("pointerup", release, true);
  document.addEventListener("pointercancel", release, true);
  window.addEventListener("keydown", keyDown, true);
  window.addEventListener("keyup", keyUp, true);
  // The key is released in another window, or in a page's frame.
  window.addEventListener("blur", releaseKeys);
  return () => {
    clearTimeout(timer);
    document.removeEventListener("selectionchange", change);
    document.removeEventListener("pointerdown", press, true);
    document.removeEventListener("pointerup", release, true);
    document.removeEventListener("pointercancel", release, true);
    window.removeEventListener("keydown", keyDown, true);
    window.removeEventListener("keyup", keyUp, true);
    window.removeEventListener("blur", releaseKeys);
  };
}
