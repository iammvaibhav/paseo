/** What one bridge call answered, as the guest script reports it. */
export interface BridgeReply {
  ok?: boolean;
  status?: number;
  error?: string;
  /**
   * The page had a VS Code window and the bridge no longer finds it, or code-server answers with
   * no bridge behind it: the window's session is gone (code-server restarted, or the reconnection
   * grace ran out). Only a reload brings the window back.
   */
  windowLost?: boolean;
  [key: string]: unknown;
}

/** How long a call keeps retrying while the page's window is not registered yet. */
export const BRIDGE_WINDOW_WAIT_MS = 15_000;

/**
 * Guest-page script that POSTs one payload to a paseo-bridge route (open, run a
 * command, switch project). Run it in the VS Code Web page with
 * `webview.executeJavaScript`: the fetch is same-origin, through code-server's
 * `/proxy/<port>/` reverse proxy, and resolves to a `BridgeReply`. Every value is
 * JSON-encoded, so paths cannot break out of the script.
 *
 * Every call names the page's own window. An extension host outlives its page,
 * so without that a call made right after a reload reaches the previous page's
 * window, which has no page left to show an editor in. The first call sends the
 * page's age; the reply names the window that answered, which the page keeps in
 * `window.__paseoBridgeWindow` and sends from then on (extension.js,
 * selectPageWindow). The global goes away with the document, so a reload starts
 * over.
 *
 * `payload.folder` names the project the request is for; when absent, the
 * page's own `?folder=` fills it in (a single-folder window). A window that is
 * still booting has no registered extension host yet (503, or no listener), so
 * the script retries for `waitMs`.
 */
export function buildBridgePostScript(
  route: string,
  payload: Record<string, unknown>,
  waitMs: number = BRIDGE_WINDOW_WAIT_MS,
): string {
  return `(async () => {
    const payload = ${JSON.stringify(payload)};
    if (!payload.folder) {
      const folder = new URL(window.location.href).searchParams.get("folder");
      if (folder) payload.folder = folder;
    }
    // Chromium's error page (chrome-error://) after a failed load: no bridge
    // behind it, and the persistent webview reloads itself.
    if (!/^https?:$/.test(window.location.protocol)) {
      return { ok: false, error: "page not loaded" };
    }
    const deadline = Date.now() + ${waitMs};
    let last = { ok: false, error: "bridge unavailable" };
    let answered = false;
    let fromBridge = false;
    while (Date.now() < deadline) {
      const known = window.__paseoBridgeWindow;
      const body = { ...payload, pageAgeMs: Math.max(0, Date.now() - performance.timeOrigin) };
      if (known) {
        body.windowId = known.id;
        body.windowStartedAt = known.startedAt;
      }
      try {
        const r = await fetch(${JSON.stringify(route)}, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(body),
        });
        const reply = await r.json().catch(() => null);
        answered = true;
        // Only a bridge reply carries a boolean "ok". code-server's proxy answers
        // 500 with its own page while nothing listens on the broker port.
        fromBridge = reply !== null && typeof reply.ok === "boolean";
        last = { ...(fromBridge ? reply : {}), ok: r.ok === true, status: r.status };
        if (fromBridge && reply.window && typeof reply.window.id === "string") {
          window.__paseoBridgeWindow = reply.window;
        }
        if (fromBridge && r.status !== 503) return last;
      } catch (e) {
        // Network down: VS Code reconnects (or gives up) on its own.
        answered = false;
        last = { ok: false, error: String(e && e.message ? e.message : e) };
      }
      await new Promise((resolve) => setTimeout(resolve, 250));
    }
    if (window.__paseoBridgeWindow && answered && (!fromBridge || last.status === 503)) {
      last.windowLost = true;
    }
    return last;
  })()`;
}
