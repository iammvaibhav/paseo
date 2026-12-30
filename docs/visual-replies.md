# Visual replies

Agents answer with structure, not prose: bullets, `<details>` evidence, mermaid diagrams, Flint chart fences, and inline HTML pages. The reply-format rules live in the daemon append prompt (Flotilla's `bundles/paseo/append-system-prompt.md`, see [deploy](deploy.md#routine-steps)). This doc covers what renders those formats and the rules that keep them working.

## Collapsible evidence

Assistant text renders block by block (`utils/split-markdown-blocks.ts`), and markdown-it ends an HTML block at the first blank line. The splitter keeps everything between `<details>` and its `</details>` in one block, so a body with paragraphs, lists, or fences stays inside its toggle. An unclosed element (a reply still streaming) keeps the rest of the reply in one block until it closes.

Only a block that contains `<details` goes through the HTML parser (`components/markdown/html-ish.ts`). Other assistant text stays plain markdown, so prose such as `Array<string>` or `a<b` outside a code span keeps rendering as text.

## Chart and page theme

Charts in chat and pages in chat paint with one token set, `PageThemeTokens` (`packages/protocol/src/page/theme.ts`), which the app builds from the active theme (`components/page-frame/page-theme.ts`).

- Every backend gets a transparent background. On the glass theme, `surface1`–`surface3` are washes, and `floating`/`cover` come from `theme.glass`, so nothing paints an opaque block.
- Flint writes the ECharts and Plotly default palettes and the `tableau10` Vega scheme into the specs it compiles, and a spec color outranks any theme. `recolorChartSpec` swaps those defaults for the theme palette. A raw `echarts`/`vegalite`/`plotly` fence keeps the colors its author wrote.
- The theme crosses component boundaries as a JSON string (`uniProps`), so a chart or page redraws only when a color changes.
- Never use `backdrop-filter` in a page. On macOS it turns off the window vibrancy and the whole window goes dark.

## Inline pages

Two Paseo MCP tools (`packages/server/src/server/page-tools/`):

| Tool           | Does                                                                                                                                                                             |
| -------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `show_page`    | Puts a page in the reply from `path`, `html`, or `url`. A `path` page is copied into the daemon's page store (`$PASEO_HOME/pages/pg_<hash>.html`) and the result carries its id. |
| `preview_page` | Renders the same page (`path`, `html`, or `url`) in the daemon's headless Chromium and returns a screenshot, the content height, and console output.                             |

The page rules, the kit API, and the library list are in the `show_page` tool description, not the system prompt, so they cost tokens only when an agent uses the tool. The library list names Mermaid with a loading pattern (`mermaid.render()` per diagram), because a page with diagrams in tabs is the common case and `render()` measures in a scratch element, so hidden tabs still lay out.

### A frame loads once it is on screen

A page runs its scripts once, on load. Loaded under a `display: none` ancestor it has no layout, so a page that measures on load lays out zeros: Mermaid throws `svg element not in render tree` and leaves a pile of "Syntax error in text" diagrams at the bottom of the page. The web frame waits for its iframe to get a layout box before it sets `srcdoc` (`useRendered` in `components/page-frame/page-frame.web.tsx`); the native frame waits for its retained panel to be shown, because native keeps a hidden panel's chat live.

### The chat is the only vertical scroll

An inline HTML page is as tall as its content, however long. Its frame never scrolls vertically and draws no vertical scrollbar; a wheel over the page moves the chat. The `height` argument applies to `url` pages only. A page scrolls inside its frame in three cases: a `url` page (a running app at another origin cannot be measured, so it keeps its 640 px default or the given height), the full-size viewer, and a page the growth limit stopped.

- **Height comes from `<body>`, not from `documentElement.scrollHeight`**, which never reports less than the frame. The kit makes `<body>` a `flow-root`: the margin of a last `<p>` collapses out of a plain body, and leaving it out of the height is what once gave nearly every page a scrollbar for its last 9 px.
- **An inline page has no viewport height.** With the real one, a `100vh` section and its frame grow each other. The kit rewrites `vh` units in the page's styles to a 640 px viewport, drops `min-height: 100vh`, and lets percent heights on `html` and `body` resolve to the content. It cannot rewrite `window.innerHeight` or a cross-origin stylesheet, so it also detects growth that waits for the frame, stops it at 640 px, and lets that page scroll. 200,000 px is the backstop.
- **Growth above the reader** is the chat's job: its reading anchor keeps the text in place when a row above it resizes. `pageStateStore` also keeps each page's last height, so a remounted frame starts at its size instead of growing from 160 px under the reader. A frame off screen gets no animation frames or resize notifications, so the kit also measures on a timer after a mutation. The anchor is a chat row: content that grows inside the page being read, above the reader, still moves the text below it.
- **The chat cannot see input inside an iframe.** It stops following the newest message when it sees an upward wheel, so the kit reports upward scrolling over a page (`scroll-up`) and the frame replays it as a wheel event. Without that, the chat's next layout pulls the reader back to the bottom.
- **Sticky and fixed elements** resolve against the whole page, because the frame is the whole page. Sticky headers do not stick, and a `position: fixed` dialog lands in the middle of the page, not of the window. The tool description tells agents so.
- **Fragment links** (`#id`) go through `scrollIntoView`, which also scrolls the chat. Followed as links, they would resolve against the app's URL and load the app into the frame.

### Full-size viewer

- The header uses `WindowChromeSafeArea`, so the title starts after the macOS traffic lights, and it is as tall as the app's header row, which keeps the page below the drag strips of the headers underneath. An iframe gets no `no-drag` from the `index.html` backstop, so a page under a drag strip would not take clicks.
- On the glass theme the cover is translucent, so the backdrop also takes the glass frost filter; without it the app behind the page stays readable.
- Escape closes it. With focus inside the page, the kit reports an Escape that no page handler consumed (`preventDefault`); the inline frame ignores the report, so Escape in an inline page stays with the page.

### Why `path`

A page is often 10–30 KB. With only `html`, every preview and the final show repeats that markup as tool-call output, so agents saved the page to a file and called the tools from omp `eval`. A call from inside `eval` is recorded as `eval`, so nothing rendered. `path` makes the cheap call the direct one: write the file once, `preview_page({ path })`, edit, preview again, `show_page({ title, path })`.

The client renders from the `show_page` call in the transcript: `html` and `url` from its input, a `path` page by fetching its id with `page.content.get`. The id is in the result text, because providers return MCP results in different shapes and text survives all of them. The store is content-addressed, so a page shown twice is stored once, and later edits to the file do not change a page already shown. Nothing deletes stored pages yet, whatever their size.

A `path` page can be up to 25 MB, so a film can carry its voice as a data URL. The number only guards against the wrong file. `html` stops at 512,000 characters, because the model writes those out. The client asks for a stored page in 512 KB parts (`offset` and `nextOffset` of `page.content.get`): messages to a client go out one after another, and a 20 MB page in one message stopped the daemon for up to half a second and held up everything else on a phone's connection for 17 seconds, past the request's own timeout. A client from before the parts still gets the whole page in one message.

The app keeps pages it has read in memory, up to 60 million characters together, so a row that scrolls back in does not fetch its page again. Its document does load again. [Resource Saver](agent-stream-performance.md#resource-saver) waits for a tap and keeps up to 6 million characters. Both keep the most recent page even if it exceeds the limit.

`show_page` rejects `html` or a file with no tag (`$(cat page.html)` passed as text), and the card shows a note instead of rendering a rejected call.

### The kit

`buildPageDocument` (`packages/protocol/src/page/kit.ts`) puts the kit first in the page head: `--paseo-*` CSS variables, base styles, helper classes, and a script that reports the content height, routes links and `window.open` to the host, applies live theme updates, and exposes `paseo.chart(el, spec)`. `paseo.chart` loads pinned ECharts and Flint builds from jsDelivr and applies the same ECharts theme as chat charts. The daemon preview and the client use the same builder, so the agent previews what the reader sees.

### Reader state survives remounts

The reader's vertical place in an inline page is the chat's scroll position, which the chat keeps while its tab stays mounted. A chat that remounts after its tab was evicted returns to the place too: `readingPlaceStore` (`agent-stream/reading-place-store.ts`) keeps the row the reader was at and the offset into it, and the web viewport holds that place until the reader scrolls, so rows above it can load late. A reader who left at the end has no place and follows the newest message. iOS and Android do not restore the place yet. What is left to the page is sideways scroll, scrollable elements, and its interactive state. Two things reset those, and they need different fixes:

- **A hidden frame (the common one).** Switching to another tab hides the chat with `display: none` but keeps it mounted. Electron's Chromium drops the viewport scroll of an iframe under a `display: none` ancestor without reloading it; plain Chromium (Playwright) keeps it, so only the desktop app shows the bug. A hidden frame runs no observers, so the page cannot notice. `PageFrame` (web) watches its own box and posts `visibility` messages (`PageHostVisibilityMessage`); the kit ignores scroll events while hidden (the reset arrives as a scroll event to 0 after the frame is shown, before any message) and re-applies the saved offsets on `visible: true`. Scrollers inside the page (`overflow: auto` elements) keep their offsets. Only Electron shows the reset, so `show-page-hidden-tab-scroll` passes on the harness Chromium either way; run it against Electron (`ELECTRON_CDP`, launcher in `scripts/verify/electron-cdp-launch.cjs`) to see it fail without the fix.
- **A remount.** The pane keeps at most three tabs mounted (`useMountedTabSet`, `cap: 3`) and the chat's virtual list unmounts rows that scroll far away. The frame then loads a fresh document, which the state restore below handles.

The kit reports the reader's state to the host as `state` messages: scroll offsets (the page's own and its scrollable elements'), form values, open `<details>`, and selected tabs (`[role=tab][aria-selected=true]`, `[aria-pressed=true]`, `button.active`), plus whatever the page stores with `paseo.state.set(key, value)`. The host keeps the last report per page in `pageStateStore`, keyed by `stateKey` (`server:agent:stream item id`, passed by `ShowPageCard`), and passes it to `buildPageDocument({ state })` on the next mount.

The store is in memory, except for pages that sent something with `paseo.send`: those are saved on the device (30 at most), so the answers are still in the page after an app reload. Another device starts such a page fresh; the messages are in the chat on all of them.

Restore runs after the page's own load: each piece is applied once its element exists, and scroll is retried until the content is tall enough (up to 5 seconds). Nothing is reported while it runs, so a scroll clamped by half-built content cannot overwrite the saved position. The reader's first trusted input ends the restore. Elements are matched by id, else by child indexes from `<body>`, so a page whose structure changes between loads restores what still matches. A page with other UI state keeps it in `paseo.state`. The full-size viewer shares the `stateKey`, except for scroll positions: it opens with what the reader entered inline, and the inline frame loads again after closing when he changed something there.

### Sending to the agent

`paseo.send(data, { label })` in a page sends what the reader entered to the agent whose chat shows the page. It is an ordinary message of his (`use-send-to-agent.ts`): it starts a turn or steers the running one, its bubble says `From page “<title>”: <label>`, and the JSON goes along as a text attachment that tells the agent it is form input. It needs nothing from the daemon, so it works with older hosts. An app from before this has no `paseo.send`, and the page's call throws.

- **Only the reader sends.** The kit takes one trusted click or key press per send, so nothing goes out while a page loads, when restored fields fire their `change` events, or in a loop. The app also stops at 20 a minute per chat.
- **Only the document the app built sends.** It carries a key that the kit removes from its script element before the page's scripts run. A `url` page, or a site the page went to inside its frame, has none. This does not hold against a script in the page that sets out to replace `window.parent` or the WebView bridge and waits for a first send; the limit per minute does.
- **A page that cannot send says why.** The promise resolves to `{ ok: false, error }`, and the app shows a toast as well, because the page may ignore the result. That covers a host that is offline, an archived chat, and a fork: a native fork carries the rows of the original chat, whose agent showed the page. The daemon marks such a fork with the time (`paseo.forked-at`), and a page from before it does not send.
- **Nothing comes back into the page.** The agent answers in the chat or shows a new page.
- `preview_page` prints the call to the console, and says when it came without a click.

### Media starts paused

Opening a workspace, switching tabs, or scrolling a page back into view remounts its frame, so anything that starts on load replays every time. Media in a page therefore waits for the reader:

- A `url` that names a video file (`.mp4`, `.m4v`, `.mov`, `.webm`, `.ogv`) renders as a kit page with a paused `<video controls>` (`buildVideoPageHtml`). Framed as is, the file opens in the browser's media document, which Chromium and WebKit mark `autoplay`.
- The kit removes `autoplay` from `<video>` and `<audio>` and rejects `play()` with `NotAllowedError` until the page sees a trusted pointer, touch, or key event. Native controls do not call `play()`, so they always work.

Electron allows autoplay without a gesture, so the app's browser tests launch Chromium with `--autoplay-policy=no-user-gesture-required` to match.

### Sandbox

| Surface                   | Sandbox                                                                                                                                                                                      |
| ------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| HTML page (web, Electron) | `srcdoc` iframe, `allow-scripts allow-forms`. Opaque origin: no access to the app, its storage, or the daemon session. No popups and no modal dialogs. Network is open.                      |
| URL page (web, Electron)  | Adds `allow-same-origin`, `allow-modals`, and `allow-downloads`, because a real app needs its own storage and dialogs. `allow-same-origin` is dropped when the URL has the app's own origin. |
| iOS, Android              | Transparent `react-native-webview`. Top-level navigation away from the page opens in the browser.                                                                                            |

Match `color-scheme` on the iframe element and in the document. If they differ, Chromium paints an opaque canvas behind the frame.

### Threads

The reader can ask about text on a page: the kit reports the selection and finds the passages, the app draws the rest. See [threads.md](threads.md#on-pages).

### Localhost URLs

`http://localhost:5173` in `show_page` names the agent's machine. When the reader is on that machine (a local socket or a loopback endpoint), the client loads the URL as is. Otherwise the client sends `page.proxy.open.request`, gated on `server_info.features.pagePortProxy`, and loads `http://<daemon host>:<proxy port>/…`.

`PagePortProxy` opens one raw TCP listener per target port on the daemon's listen host, so HTTP, WebSockets, and root-relative asset paths work unchanged. A dev server has no auth, so a listener admits only loopback and the IP addresses that asked for it over an authenticated direct session. Relay and SSH-tunnel clients get an error: the proxy port is not reachable through them.

### Preview browser

The preview uses Playwright's managed Chromium headless shell. When it is missing, the first `preview_page` call starts `playwright-core install --only-shell chromium` (about 100 MB) and tells the agent to call again in a minute. The browser closes after two idle minutes.

## Verification

`node scripts/verify/run.mjs visual-replies --up` seeds a mock agent (`mockTimelineTurns`) whose reply uses every format, runs a real `preview_page` capture, and drives the web UI: the details toggle, a transparent chart canvas, an interactive HTML page with a working `paseo.chart`, an embedded localhost app, and the full-size viewer. Set `VISUAL_REPLIES_KEEP_APP=1` with `--keep` to leave the demo app running.

`node scripts/verify/run.mjs show-page-viewer --up` covers the viewer itself: a runtime-Mermaid page that arrives under a hidden chat, and the full-size viewer's backdrop, header geometry and Escape handling, as the macOS desktop app on the glass theme (a faked desktop host), in a plain browser, and at phone width.

`node scripts/verify/run.mjs show-page-send --up --no-itsaplan --no-code-server` answers a quiz page with a real agent: idle and running, wide and at phone width, after a reload, in the full-size viewer, in a fork and in an archived chat.

`node scripts/verify/run.mjs show-page-large --up --no-itsaplan --no-code-server` shows a 20 MB page with sound inside: it arrives in parts, plays, is not fetched again after its row scrolled away, and says that it is loading when that takes long.

`node scripts/verify/run.mjs show-page-inline-height --up` covers the frame height with classic scrollbars drawn: a page like the one first reported, `<details>`, a late chart, wide tables, a 27,000 px page, viewport-sized and endlessly growing pages, growth above the reader, tab switches, row remounts, phone and wide panes, both themes, a URL page, and the full-size viewer. `show-page-scroll` covers page state across tab eviction and row remounts, and `show-page-hidden-tab-scroll` covers the hidden frame on Electron.
