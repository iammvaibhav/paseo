const STYLE_ID = "paseo-thread-composer-lane";
const LANE = "data-thread-lane";
const HEIGHT = "--paseo-thread-lane-height";
const LEFT = "--paseo-thread-lane-left";
/** On the scroll container, while a thread goes on below the window: how high the fade is there. */
const FADES = "data-thread-fade";
const FADE = "--paseo-thread-fade";
/** Between the message box and the threads, and the room their shadow has on the left. */
const GAP = 8;

// The chat's scroll container goes on below the text, down to the window's edge, and is cut to an
// L: beside the message box it shows the threads, and the message box stays free. The space at the
// end of the content is as high as the message box, so the text ends and scrolls where it did. The
// scroll padding makes Page Down go on by the text that shows. It must not apply to a field beside
// the message box: the browser would scroll the chat with every letter.
const RULE = `
[${LANE}] [data-composer-dock="content"]{z-index:1;}
[${LANE}] [data-composer-dock="content"]>*{overflow:visible;}
[${LANE}] [data-testid="agent-chat-scroll"]{
  height:calc(100% + var(${HEIGHT}))!important;
  clip-path:polygon(0 0,100% 0,100% 100%,var(${LEFT}) 100%,var(${LEFT}) calc(100% - var(${HEIGHT})),0 calc(100% - var(${HEIGHT})));
}
[${LANE}] [data-testid="agent-chat-scroll"]:not(:has([data-thread-margin]:focus-within)){
  scroll-padding-bottom:var(${HEIGHT});
}
[${LANE}] [data-testid="agent-chat-scroll"][${FADES}]{
  mask:linear-gradient(#000,#000) 0 0/var(${LEFT}) 100% no-repeat,linear-gradient(#000 calc(100% - var(${FADE})),transparent) var(${LEFT}) 0/calc(100% - var(${LEFT})) 100% no-repeat;
}
[${LANE}] [data-chat-rail-rows]::after{content:"";flex:none;height:var(${HEIGHT});}`;

export interface ComposerLane {
  /**
   * Gives the threads the space beside the message box too, if they do not cover it there. `left`
   * is where they start in the chat's content, `shift` how far that has moved to the left.
   */
  open(input: { left: number; shift: number }): void;
  /** The chat ends above the message box again. */
  close(): void;
  release(): void;
}

/** How far a chat's scroll container goes on below its text, beside the message box. */
export function laneHeight(scroller: HTMLElement): number {
  return Number.parseFloat(getComputedStyle(scroller).getPropertyValue(HEIGHT)) || 0;
}

export function setLaneFade(scroller: HTMLElement, height: number): void {
  if (height > 0) scroller.style.setProperty(FADE, `${height}px`);
  else scroller.style.removeProperty(FADE);
  scroller.toggleAttribute(FADES, height > 0);
}

/** `onChange`: the message box grew or shrank. */
export function createComposerLane(rows: HTMLElement, onChange: () => void): ComposerLane {
  const surface = rows.closest<HTMLElement>("[data-chat-rail-surface]");
  const content = rows.closest<HTMLElement>('[data-composer-dock="content"]');
  const composer = content?.nextElementSibling;
  if (!surface || !content || !composer) return CLOSED;
  if (!document.getElementById(STYLE_ID)) {
    const style = document.createElement("style");
    style.id = STYLE_ID;
    style.textContent = RULE;
    document.head.appendChild(style);
  }
  const close = () => {
    surface.removeAttribute(LANE);
    surface.style.removeProperty(HEIGHT);
    surface.style.removeProperty(LEFT);
  };
  const observer = new ResizeObserver(onChange);
  observer.observe(content);
  return {
    open({ left, shift }) {
      const height =
        surface.getBoundingClientRect().bottom - content.getBoundingClientRect().bottom;
      if (height < 1 || composerRight(composer) + GAP > left) {
        close();
        return;
      }
      surface.style.setProperty(HEIGHT, `${height}px`);
      surface.style.setProperty(LEFT, `${left - shift - GAP}px`);
      surface.setAttribute(LANE, "");
    },
    close,
    release() {
      observer.disconnect();
      close();
    },
  };
}

const CLOSED: ComposerLane = { open: () => {}, close: () => {}, release: () => {} };

/** The right edge of the widest thing in the message area, where it stands when it has not moved. */
function composerRight(composer: Element): number {
  const lanes = [...composer.querySelectorAll('[data-chat-rail-lane="true"]')];
  return Math.max(
    0,
    ...lanes.flatMap((lane) =>
      [...lane.children].map(
        (child) => child.getBoundingClientRect().right - lane.getBoundingClientRect().left,
      ),
    ),
  );
}
