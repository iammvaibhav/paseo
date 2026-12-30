import { useEffect, useRef, useState } from "react";
import { useResourceSaver } from "@/hooks/use-resource-saver";

import {
  advanceTextReveal,
  beginTextReveal,
  isTextRevealPacingSupported,
  isTextRevealSettled,
  nextTextRevealFrame,
  retargetTextReveal,
  visibleRevealedText,
  withholdPartialClosingFence,
} from "@/agent-stream/text-reveal";
export type MarkdownPhase = "streaming" | "complete";

/**
 * Binds the paced reveal in @/agent-stream/text-reveal to a frame clock.
 *
 * All of the policy — what is revealed when, and where it is safe to cut — lives
 * in that module and is tested there. This hook only owns the requestAnimationFrame
 * wiring.
 */
export function useRevealedText(text: string, phase: MarkdownPhase): string {
  const resourceSaver = useResourceSaver();
  const pace =
    !resourceSaver &&
    phase === "streaming" &&
    isTextRevealPacingSupported() &&
    typeof requestAnimationFrame === "function";
  const initial = beginTextReveal(text);
  const stateRef = useRef(initial);
  const [, forceRender] = useState(0);
  const frameRef = useRef<number | null>(null);
  const lastFrameAtRef = useRef<number | null>(null);

  // An unpaced arrival is already painted in full. Settling it in an effect used to
  // schedule a second render of the same text on runtimes without Intl.Segmenter.
  stateRef.current = pace ? retargetTextReveal(stateRef.current, text) : initial;

  useEffect(() => {
    if (!pace || isTextRevealSettled(stateRef.current)) {
      lastFrameAtRef.current = null;
      return;
    }

    const tick = (timestamp: number) => {
      frameRef.current = null;
      const frame = nextTextRevealFrame(lastFrameAtRef.current, timestamp);
      if (!frame) {
        frameRef.current = requestAnimationFrame(tick);
        return;
      }
      lastFrameAtRef.current = frame.frameAtMs;

      const next = advanceTextReveal(stateRef.current, frame.elapsedMs);
      if (next !== stateRef.current) {
        stateRef.current = next;
        forceRender((count) => count + 1);
      }
      if (!isTextRevealSettled(stateRef.current)) {
        frameRef.current = requestAnimationFrame(tick);
      }
    };

    frameRef.current = requestAnimationFrame(tick);
    return () => {
      if (frameRef.current !== null) {
        cancelAnimationFrame(frameRef.current);
        frameRef.current = null;
      }
    };
  }, [text, pace]);

  if (phase !== "streaming") return text;
  if (!resourceSaver && !isTextRevealPacingSupported()) return withholdPartialClosingFence(text);
  return visibleRevealedText(stateRef.current, { streaming: true });
}
