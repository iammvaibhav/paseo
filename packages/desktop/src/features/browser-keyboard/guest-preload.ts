import { ipcRenderer } from "electron";
import type { BrowserKeyboardPolicy, BrowserShortcutPrefix } from "./policy.js";

const POLICY_CHANNEL = "paseo:browser-keyboard-policy";
const POLICY_REQUEST_CHANNEL = "paseo:browser-keyboard-policy-request";
const SHORTCUT_INPUT_CHANNEL = "paseo:browser-shortcut-input";

let browserId: string | null = null;
let policy: BrowserShortcutPrefix[] = [];
// Forwarded in the capture phase so a VS Code page never sees them.
let editorPaseoPolicy: BrowserShortcutPrefix[] = [];
let awaitingKeyUp = false;

interface BrowserKeyboardPolicyPayload extends BrowserKeyboardPolicy {
  browserId: string;
}

function matchPolicyPrefix(
  prefixes: BrowserShortcutPrefix[],
  event: KeyboardEvent,
): BrowserShortcutPrefix | undefined {
  const editable = isEditableTarget(event.target);
  return prefixes.find((prefix) => {
    if (
      prefix.alt !== event.altKey ||
      prefix.control !== event.ctrlKey ||
      prefix.meta !== event.metaKey ||
      prefix.shift !== event.shiftKey ||
      (prefix.editable === false && editable) ||
      (prefix.repeat === false && event.repeat)
    ) {
      return false;
    }
    if (prefix.key === undefined) {
      return matchesCode(prefix.code, event.code);
    }
    const eventKey = event.key.toLowerCase();
    if (eventKey === prefix.key) {
      return true;
    }
    if (prefix.shift && prefix.shiftedKey !== undefined && eventKey === prefix.shiftedKey) {
      return true;
    }
    return (prefix.alt || prefix.codeFallback === true) && matchesCode(prefix.code, event.code);
  });
}

function isEditableTarget(target: EventTarget | null): boolean {
  if (!(target instanceof Element)) {
    return false;
  }
  const element = target as HTMLElement;
  if (element.isContentEditable) {
    return true;
  }
  const tag = element.tagName.toLowerCase();
  return tag === "input" || tag === "textarea" || tag === "select";
}

function matchesCode(prefixCode: string, eventCode: string): boolean {
  if (prefixCode !== "Digit") {
    return prefixCode === eventCode;
  }
  return /^(?:Digit|Numpad)[1-9]$/.test(eventCode);
}

function sendShortcut(shortcutBrowserId: string, event: KeyboardEvent): void {
  ipcRenderer.send(SHORTCUT_INPUT_CHANNEL, {
    alt: event.altKey,
    browserId: shortcutBrowserId,
    code: event.code,
    control: event.ctrlKey,
    key: event.key,
    meta: event.metaKey,
    repeat: event.repeat,
    shift: event.shiftKey,
  });
}

function stageShortcutForward(event: KeyboardEvent): void {
  if (!event.isTrusted || event.defaultPrevented || !browserId) {
    return;
  }

  if (awaitingKeyUp && (event.code === "Escape" || event.key === "Escape")) {
    event.preventDefault();
    event.stopPropagation();
    awaitingKeyUp = false;
    ipcRenderer.send(SHORTCUT_INPUT_CHANNEL, {
      alt: event.altKey,
      browserId,
      code: "Escape",
      control: event.ctrlKey,
      key: "Escape",
      meta: event.metaKey,
      repeat: event.repeat,
      shift: event.shiftKey,
    });
    return;
  }

  const editorPrefix = matchPolicyPrefix(editorPaseoPolicy, event);
  if (editorPrefix) {
    event.preventDefault();
    event.stopImmediatePropagation();
    if (editorPrefix.holdRelease === true && (event.ctrlKey || event.altKey || event.metaKey)) {
      awaitingKeyUp = true;
    }
    sendShortcut(browserId, event);
    return;
  }

  const matchedPrefix = matchPolicyPrefix(policy, event);
  if (!matchedPrefix) {
    return;
  }

  const shortcutBrowserId = browserId;
  window.addEventListener(
    "keydown",
    (completedEvent) => {
      if (completedEvent !== event || completedEvent.defaultPrevented) {
        return;
      }
      completedEvent.preventDefault();
      if (
        matchedPrefix.holdRelease === true &&
        (completedEvent.ctrlKey || completedEvent.altKey || completedEvent.metaKey)
      ) {
        awaitingKeyUp = true;
      }
      sendShortcut(shortcutBrowserId, completedEvent);
    },
    { once: true },
  );
}

function forwardPendingKeyUp(event: KeyboardEvent): void {
  if (!event.isTrusted || !browserId || !awaitingKeyUp) {
    return;
  }
  if (!event.ctrlKey && !event.altKey && !event.metaKey) {
    awaitingKeyUp = false;
  }
  ipcRenderer.send(SHORTCUT_INPUT_CHANNEL, {
    alt: event.altKey,
    browserId,
    code: event.code,
    control: event.ctrlKey,
    key: event.key,
    meta: event.metaKey,
    phase: "up",
    repeat: event.repeat,
    shift: event.shiftKey,
  });
}

window.addEventListener("keydown", stageShortcutForward, { capture: true });
window.addEventListener("keyup", forwardPendingKeyUp, { capture: true });
window.addEventListener("blur", () => {
  awaitingKeyUp = false;
});

ipcRenderer.on(POLICY_CHANNEL, (_event, value: BrowserKeyboardPolicyPayload) => {
  if (!value || typeof value.browserId !== "string" || !Array.isArray(value.prefixes)) {
    return;
  }
  browserId = value.browserId;
  // A VS Code Web page keeps the editor-native shortcuts (Quick Open, Open
  // File): forwarding them would open Paseo's version over VS Code's own.
  // Kept inline: this sandboxed preload cannot import runtime modules.
  const isEditorPage =
    Array.isArray(value.editorOrigins) && value.editorOrigins.includes(window.location.origin);
  const editorKeys = new Set(
    isEditorPage && Array.isArray(value.editorPrefixes)
      ? value.editorPrefixes.map((prefix) => JSON.stringify(prefix))
      : [],
  );
  policy = value.prefixes.filter((prefix) => !editorKeys.has(JSON.stringify(prefix)));
  editorPaseoPolicy =
    isEditorPage && Array.isArray(value.editorPaseoPrefixes) ? value.editorPaseoPrefixes : [];
});

ipcRenderer.send(POLICY_REQUEST_CHANNEL);
