const STYLE_ID = "paseo-chat-rail-shift";
const SHIFTED = "data-chat-rail-shift";
const DURATION_MS = 180;

/** Set on the element that holds the chat's rows, which are not a rail lane. */
export const CHAT_ROWS_ATTRIBUTE = "data-chat-rail-rows";

// `translate` changes no layout: lines break where they did and the scroll position stays. The
// rule applies only while a chat is shifted, because a translated element is a containing block
// for the fixed elements inside it.
const RULE = `
[${SHIFTED}] [data-chat-rail-lane="true"],[${SHIFTED}] [${CHAT_ROWS_ATTRIBUTE}]{translate:var(--paseo-chat-rail-shift,0px) 0;transition:translate ${DURATION_MS}ms ease;}
[${SHIFTED}] [data-chat-rail-lane="true"] [data-chat-rail-lane="true"]{translate:none;}
@media (prefers-reduced-motion:reduce){[${SHIFTED}] [data-chat-rail-lane="true"],[${SHIFTED}] [${CHAT_ROWS_ATTRIBUTE}]{transition:none;}}`;

export interface ChatRailShift {
  set(pixels: number): void;
  /** Moves the chat back. */
  release(): void;
}

const pending = new WeakMap<HTMLElement, ReturnType<typeof setTimeout>>();

/** Moves the text, the message box and what is above it to the left together. */
export function createChatRailShift(within: Element): ChatRailShift {
  const surface = within.closest<HTMLElement>("[data-chat-rail-surface]");
  if (!document.getElementById(STYLE_ID)) {
    const style = document.createElement("style");
    style.id = STYLE_ID;
    style.textContent = RULE;
    document.head.appendChild(style);
  }
  const move = (pixels: number) => {
    if (!surface) return;
    if (pixels > 0 && !surface.hasAttribute(SHIFTED)) {
      surface.setAttribute(SHIFTED, "");
      // The transition needs a start.
      surface.style.setProperty("--paseo-chat-rail-shift", "0px");
      void surface.offsetWidth;
    }
    surface.style.setProperty("--paseo-chat-rail-shift", `${-pixels}px`);
  };
  return {
    set(pixels) {
      if (surface) clearTimeout(pending.get(surface));
      move(pixels);
    },
    release() {
      if (!surface?.hasAttribute(SHIFTED)) return;
      move(0);
      clearTimeout(pending.get(surface));
      pending.set(
        surface,
        setTimeout(() => {
          surface.removeAttribute(SHIFTED);
          surface.style.removeProperty("--paseo-chat-rail-shift");
        }, DURATION_MS + 50),
      );
    },
  };
}
