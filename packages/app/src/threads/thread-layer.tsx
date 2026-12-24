import type { ThreadLayerProps } from "./thread-layer-props";
import { ThreadSheet } from "./thread-sheet";

export function ThreadLayer({ children }: ThreadLayerProps) {
  return (
    <>
      {children}
      <ThreadSheet />
    </>
  );
}
