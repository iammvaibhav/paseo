# Threads

A question beside a piece of text that the agent answers in place, without the question or the answer becoming part of its chat. A thread is on a message in the agent's chat, on a page the agent showed there, or on lines of a file. The code calls all of them doc threads (`doc_threads.*`): one store, one delivery, one `reply_to_thread` tool, one box.

[Review comments](glossary.md) on a diff are something else: drafts that live in the app, go to the agent together as one message, and are gone after sending.

## Who owns what

| Piece                                           | Owner                                                                 |
| ----------------------------------------------- | --------------------------------------------------------------------- |
| Threads, delivery, forks, where a thread sits   | The agent's daemon (`packages/server/src/server/doc-threads/`)        |
| The thread box, and threads in the chat         | `packages/app/src/threads/`; `ThreadBox` knows nothing about anchors  |
| Finding and lighting text inside an inline page | The page kit (`packages/protocol/src/page/kit.ts`)                    |
| Paseo's file viewer, toolbar menu, phone sheet  | `packages/app/src/file-threads/`                                      |
| VS Code Web                                     | The bridge extension (`scripts/code-server/paseo-bridge/comments.js`) |
| What the agent calls                            | `reply_to_thread`, `list_threads`, `comment_on_file`                  |

Clients keep no thread state except unsent text (`drafts.ts`) and which threads stand open (`open-threads.ts`); both survive a restart of the app. They list, send, and list again when `doc_threads.changed` arrives, so a thread started in one shows in the other. `doc_threads.answering` carries the pieces of an answer while the agent writes it.

## Who answers

**The same agent**, by default. The question is steered into the running turn. omp moves a command that is running to the background when a message arrives, so the agent answers within seconds even during a long command, and picks the command up again after. A provider that cannot steer gets the question when the turn ends.

**A fork**, with the toggle beside the field: a copy of the agent, branched off at this point, that only this thread talks to. A new thread can start with one, and a thread of the agent can go to one later. It is an ordinary agent with the original's tools, mode, model and MCP servers, and it is told only that it is a copy and where the thread is. The original's session is only read, so the agent is neither interrupted nor told, also not about what the fork changes.

The fork is a [background agent](agent-lifecycle.md#background-visibility) with the original as its parent. That keeps it out of tabs, lists, notifications and the original's notify targets, while everything else works as for any agent: its jobs and subagents go on after the answer, a daemon restart does not end it, and what it writes when a job finishes comes into the thread. If it asks for a permission, the request stands in the thread and the thread counts as unread. Closing the thread, or archiving the agent, archives the fork; a later message brings it back.

**Archive finished threads** in the threads list closes every thread of the chat that is done, the way **Archive finished subagents** does for subagents. The daemon decides when the request arrives (`isFinished` in `service.ts`), so a thread that has begun again stays open. The rule is the same for every kind of thread, and it is the one the dot in the list shows: `docThreadState` in `packages/protocol/src/doc-threads/state.ts` decides both. A thread with a dot stays, one without goes:

- Blue: an answer is on its way, or the fork or an agent it started has something left to do, such as a background job or a queued message.
- Red: the user's last message was not answered, or the fork failed later and the user has not seen that yet.
- Green: an answer he has not seen, or a thread whose box stands open; the tooltip says which. An open box may be scrolled out of view, and a click on its row brings it back. Once it is minimised, its thread has no dot.

Which boxes are open is known only to the device (`open-threads.ts`). A thread that is open on another device is therefore archived when nothing else keeps it. Its box stays there, closed, with the button to reopen the thread.

The toast's **Undo** brings back the threads and their marks. No list shows closed threads, but you can still read them with Find.

It starts with the model, effort, mode and options the original has at that moment, or with the provider the user has picked in the message field and not sent anything to yet. After that the two are independent.

**From the message field**, Cmd+Shift+Enter (Ctrl+Shift+Enter elsewhere) sends the text and its attachments to a new fork instead of the agent. Its thread is on the chat as a whole (subject kind `chat`), so it has no highlight and no mark. The box opens where the reader is and leaves the cursor in the field; on a phone, and after a restart, the thread is in the list only. If the fork cannot start, the host keeps no thread and the message comes back into the field. "Toggle maximize pane" has the same key everywhere else.

**In a thread's own field** the same key turns Fork on and sends, in the chat and in the file viewer. In a thread that a fork answers it sends like Enter. Where the agent cannot be forked, because of its provider or because it is archived, or the host is too old, it says why and keeps the text.

**A thread that goes to a fork later** (`answeredBy: "fork"` in a reply) stays the same thread, with a line above the first message the fork got. There is no way back; the summary is for that. What makes this work:

- The fork's first message contains the whole thread. The copied session has it too, but a compaction may have dropped it there, and a message still on its way to the agent is not in it.
- The agent answers what it was asked before, once, and the fork is told to leave that to it. Until then the thread counts as running. The answer goes above the line, whenever it comes (`LATE_ANSWER` in `store.ts`), and the fork hears of it with the user's next message.
- The daemon answers the request only when the fork has the message. If none can start, the thread is the agent's again and the app puts the text back.

| Provider      | Same agent | Fork                                     |
| ------------- | ---------- | ---------------------------------------- |
| omp           | Yes        | Yes, a clone of the session              |
| Claude Code   | Yes        | Yes, from a snapshot of the chat history |
| Codex, others | Yes        | No; the toggle is not shown              |

Only omp reports a tool's arguments while the model writes them, so only there the same agent's answer streams. On other providers it appears whole.

**Send summary to agent** has the fork write what its agent has to know. The user sees the text in a field and edits it; the agent gets exactly that, steered into its running turn like a message the user types, or as a new turn when it is idle. An edited summary is never replaced: it is part of the thread's draft and survives going back, closing the thread and a reload.

## In the chat

A thread is one row like a tool call's ("Answered in thread" and the question), grouped with its neighbours. The daemon stores that row instead of the prompt (`agent-messages/envelope.ts`), so search, live voice, transcripts and notifications never see the prompt. The app does the rest in `agent-stream/presentation.ts`: it hides the `reply_to_thread` call, folds follow-ups into the first row, and, in a turn that a thread started, leaves out what the agent writes up to each reply. Anything else the agent says or does in that turn shows, however short: the user can ask in a thread for something in the main chat. The same rule keeps such a turn from the agent's standing notify targets (`thread-turn.ts`). The prompt asks for "Done" at the end because omp retries a turn that ends without text. That word shows nowhere (`doc-threads/closing.ts` in the protocol), also when the agent writes a note or a status report between its reply and the word. For notifications and other agents, the last message is what the agent said before it in the same turn, or none. The stored history keeps it.

A comment on an [artifact](open-artifacts.md) is such a row too, with the same message kind. Its thread lives on the artifact, so the row opens the artifact there, and the row keeps the newest question itself. In such a turn the agent often reads or changes the artifact first. Those calls show, and what the agent says up to its reply, with one short closing line after it, still stays out of the chat (`threads/artifact-thread.ts`).

Cmd+F (Ctrl+F elsewhere) searches the current chat, including questions and answers in its open and closed threads. Matches in a thread follow its message or page. Threads on the whole chat come last. **Thread** beside the count means you are looking at a read-only preview. Moving on or closing Find restores your boxes without reopening the thread or marking the answer read.

### Shortcuts

| Keys                                        | Where                                                                                 |
| ------------------------------------------- | ------------------------------------------------------------------------------------- |
| Cmd+Shift+Enter, Ctrl+Shift+Enter elsewhere | The message field: sends the text to a new fork                                       |
| Tab or right Command alone (Mac)             | Chats, pages and Markdown previews, while text is selected                            |
| E, P, D                                     | Same selection: send Explain, Proof or Do it immediately                              |
| Cmd+Shift+M (Mac), Ctrl+Shift+M (else)      | Wherever a thread can be started, also in Paseo's source editor and VS Code's editors |

Cmd+Shift+M is taken elsewhere, and Paseo uses it only while text is selected. VS Code opens Problems with it: without a selection it still does, except in a thread's own field, where the key does nothing. Chrome opens its profile menu and Firefox its responsive view, but both ask the page first. Do not move it to Cmd+Option+M, which minimises all windows on macOS.

Select text and press **E** to ask for a plain explanation, **P** to ask for evidence, or **D** to send “Let's do it.” without confirmation. The letters beside **Start thread** do the same. Expand the label in the thread to read the full question. Change the prompts in **Settings → Shortcuts → Thread prompts** on each device. VS Code Web's Markdown preview has its own `paseo.threadPrompts` settings; reopen the preview after changing them. On a file, a new question goes to the first agent in the picker. Use **Start thread** to choose another.

The shortcuts read the selection without waiting for the button. The button shows when the mouse button or the last held key is released (`selection-end.web.ts`), and not while the selection still changes. VS Code does not tell an extension when a drag ends, and its code lens pushes the lines below it down, so in the raw editor the lens waits until the selection has stood still for 300 ms.

Only Cmd/Ctrl+Shift+M works in source editors. Shortcuts reuse an open thread on the same text; **Start thread** and VS Code's context menu always start another. In VS Code's text editor the shortcut focuses the thread, since an extension cannot focus its reply field. An inline page keeps its keys from the app, so the page kit uses the defaults even after a rebinding. If a browser extension such as Vimium takes P or D first, use the buttons or exclude Paseo in the extension.

### Clicking the lit text

A click on a thread's text opens it and makes it the active one, like its mark. Of several threads there, the one with the latest message comes first and every further click goes to the next. The text is only painted (CSS highlights), which gives it no events and no cursor, so `thread-clicks.web.ts` compares the pointer with the painted ranges; the page kit does the same for pages. A thread that is put away opens 250 ms after the click: a double click selects a word, and opening a thread moves the chat aside. A touch opens it without the cursor, which would bring up the keyboard.

Two places have no such text. The native apps light nothing in a message, only on pages. VS Code does not tell an extension about clicks in its text editor, only that the cursor moved, and opening a thread for that would get in the way of editing; there the icon beside the line opens it.

### Open threads

Open threads stand in the right margin like the comments of a Google Doc, any number of them, each beside its text. The chat moves left once, by what a box needs, with CSS `translate`, so line breaks and the reading position stay. Without room beside the text only the active thread shows, under its text; on a phone it is a sheet. `placement.ts` holds those rules, `margin.ts` the ones below.

- **One is active.** It is exactly beside its text; nothing else marks it. The others keep their text's order and full size, and are pushed up or down only as far as they would cover each other. No position is remembered, so a box is back beside its text as soon as its neighbour is put away.
- **The reader decides which.** Scrolling activates the thread nearest to the line two fifths of the way down the chat. A thread the user clicked or opened stays active until he has scrolled on a little, and one with text in its field until he sends or empties it.
- **A box always fits the chat.** A long thread scrolls inside its box. Low in the window the active box stands higher than its text, so that the reply field stays in view. It goes down with its text when it would otherwise keep other boxes above the window while the reader scrolls up to them.
- **Put away is not done.** Escape and the minus put the active thread away: the mark at its text and the list open it again. The tick closes the thread. Escape works wherever the focus is, also in a page; a menu or dialog on top takes it first.
- A thread on a file has no text in the chat. It opens where the reader is, and is not open again after a restart. Its file name opens the file at the line with the thread unfolded: in VS Code Web if the host has it, whatever the default file opener, else in Paseo's file view.
- **Every box can be reached.** Several boxes are often taller than the text beside them. At an end of the chat the wheel goes on to the boxes past that end, over the text too, and the text stays where it is (`pan` in `thread-margin.web.tsx`). Over a box the wheel first scrolls the thread in it. Scrolling the chat back puts the boxes back beside their text. A box the user opens, clicks or tabs into comes into view as a whole, and stays in view while its answer grows.
- **Threads without a text are one pile.** They stand together where the reader opened them, one under the other in the order of opening. While the agent writes at the end of the chat, the pile stays in its place in the window instead of going up with the text.

The boxes are inside the chat's scrolling content (`margin-host.ts`), so the browser moves them with the text. A box placed from a scroll handler lags behind by a frame. Because of that the boxes also reach down beside the message box: the scroll container itself is that much higher, cut to an L with `clip-path`, and its content has the same height added at the end (`composer-lane.web.ts`). A box that goes on below the window fades out at its edge. Where the message box is too wide for that, the boxes end above it. Heights change while an answer streams; only a new active thread, or one that opens or goes, animates.

An answer is unread until its box is in front of the user on any client: at least half of it on screen, in an app that has the focus (`use-mark-read.ts`). A box that stands open while he is somewhere else does not count; the daemon keeps that (`seen_messages`).

Native iOS and Android start a thread from the selection menu of an agent message (`message-selection-menu.tsx`). A native view reports only the chosen text and where it starts in that view. A message has many views: each table, quote and code block has its own, and streaming, `<details>` and diagrams cut the message into parts. `message-quote.ts` finds the text in what the message shows and stores the surroundings the web would store. If the same words stand at the same offset in two views of one part, the first one gets the thread.

iOS draws code blocks and tables, so nothing in them can be selected: a long press on one offers a thread on the whole block, beside Copy. On Android table cells take a selection and code blocks take nothing. Your own messages start no threads on a phone.

### On pages

The app cannot look into a page's frame. The kit reports the selection, the shortcut, and where each thread's passage is; the app draws the button, the marks and the box over the frame. Both sides find a passage the same way (`quote-range.ts` and `findPassage` in the kit): without whitespace, choosing between equal passages by the text around them. What a page reports is untrusted, so positions are clamped to its frame. A page from a URL has no kit and takes no threads.

A page reports where a thread is some time after it was asked: when a thread starts, and again when it is sent, because its id changes. Until then the app uses where the selection was, or where the same text was last (`PagePlaces`). Do not place a box at the start of the page meanwhile: a page can be many windows long, and what would bring the box into view from there keeps it away from its text later. A thread opened before its page has loaded waits for the report (`isPending`).

A passage in a closed part of the page is reported at the part's summary, or at the end of what is drawn before it, so the box stands where the part can be opened. `getBoundingClientRect` alone does not tell: text in a closed `<details>` has a size.

On iPhone the entry is in the WebView's own selection menu. A patch to `react-native-webview` adds it there: the library's `menuItems` replaces the menu, Copy included. That is still so on Android, so a page there offers no entry. The page reports its selection only when the app asks after a press of the entry, and lights its threads; there is no room for marks beside it.

## Threads on files

### Placing a thread

The daemon places threads, so both clients agree. A thread stores the lines it is about and up to three lines on each side; `placement.ts` finds them in the current text. Moved and re-indented lines keep their thread. When the lines themselves changed, the thread is `outdated`: it shows where they were, with what they said.

A client whose text is not the file on disk (unsaved edits, a Git revision in a diff) sends that text as `content` and gets placements for it.

### Markdown previews

A comment on rendered Markdown is stored on its source lines, so it is the same thread in Preview, Source and VS Code.

**In Paseo** (`packages/app/src/file-threads/preview/`) the preview's DOM says nothing about source lines. The words it shows are lined up with the words of the source (`words.ts`), which gives every shown word its line, both to anchor a selection and to light an existing thread. The native text view cannot be drawn on: there a comment starts from the selection menu, as in the chat, and a thread opens from the toolbar's list.

**In VS Code** a Markdown file opens in the extension's own preview (`paseo.markdownPreview`, `markdown-preview.js` and `media/`), because threads cannot live in VS Code's: a script there has no way to send anything out (command links and network access are off, and in code-server a `vscode:` link does not reach an extension), and VS Code loads that whole page again for every change that is not in the file, which would drop a half-written reply.

- The text comes from VS Code's Markdown engine (`markdown.api.render`) with the styles and scripts other extensions contribute, so it looks the same, math and diagrams included. A markdown-it plugin adds each block's source lines.
- The page holds its text, styles and script itself, and loads what other extensions add after the first paint. Each file it waits for is a round trip to the host, during which the editor is empty. VS Code builds a new page for each file it opens; a tab that stays open keeps its page (`retainContextWhenHidden`).
- Not there: scrolling together with the source editor, opening the source with a double click (it selects a word here), **Copy Image**, and the preview security setting. VS Code's own preview stays available under **Reopen Editor With…**, without threads.
- The extension switches `workbench.editorAssociations` from VS Code's preview to this one, once. VS Code Web remembers that in the client, so another client or browser profile switches it once more. Later choices are the user's. A deploy copies the deploy host's VS Code settings to the other Linux hosts, so that host has to have switched first.

## Delivery

- **Who gets it.** In a chat, its agent. On a file, the agent the user picks: any agent whose directory is the workspace, except subagents. With one there is no question. A follow-up goes to the thread's agent.
- **What it says.** Whose message it is and when it was written, the selected text, and an excerpt with the selection between ⟦ and ⟧: the line around it, for a short selection also the lines beside it, at most about 600 characters. A follow-up leaves the excerpt out, because the agent has read it; `list_threads`, a new fork and a summary have it. The excerpt is labelled as a quote, since a message or file can contain text that reads like an instruction.
- **Where the excerpt comes from.** For a message the daemon reads the text from the agent's timeline when the thread starts, finds the selection in it (`message-place.ts`) and saves the result, so later history changes do not matter. For a file it is the anchor's own lines; `anchor.selected` says which part of them was selected, because the quote is always whole lines. For a page, and for a thread from before this was saved, it is the text the client stored around the quote.
- **No reply.** When a turn started for a single thread ends without `reply_to_thread`, the daemon posts the agent's last message as the answer. After a steer it does not, because that message is about other work; the thread then offers **Send again**.
- **Restart.** `delivery` is in memory. After a daemon restart an unanswered thread also offers **Send again**.

## VS Code Web

The extension runs on the daemon's host and uses its owner socket, which only this user can open, so it needs no password. It finds the socket through `ownerEndpoint` in `$PASEO_HOME/paseo.pid` and talks to `/api/doc-threads/rpc` and `/api/doc-threads/events`. A code-server with another `PASEO_HOME` shows that daemon's threads.

- **Start thread** on a selection is a code lens under the selected lines, the only clickable thing an extension can put into the editor. It is also in the context menu, which a diff needs: diffs show no lenses.
- Enter sends and Shift+Enter makes a new line, through a keybinding limited to this extension's comments. Escape closes the open threads of the file, after VS Code's own uses of the key (find, suggestions, several cursors). VS Code does not tell an extension which thread is open, so it closes all of them.
- `POST /broker/open` takes a `thread` id and opens that thread with the file. It does not wait for the thread, which may still have to be listed.
- VS Code marks every line that takes comments with a line in the margin. That is the whole file here, so the extension makes `editorGutter.commentRangeForeground` transparent by default.
- The gutter `+` appears once the feed is connected. On a daemon without the feature there is none.
- In a diff only the new side takes comments.
- `comments.openView` is `never` by default, so the Comments panel does not open by itself. Run **Comments: Focus on Comments View** to see every thread of the project.
- VS Code empties the comment box before the daemon answers. If sending fails, the error offers **Copy Comment**.

## Checks

`chat-threads` in [verification](verification.md) runs a busy agent, several open threads, a fork, the summary, a page, a file and the window sizes. `file-threads` runs Paseo and VS Code against one daemon. Both use real agents. `page-thread-place` checks the boxes on a long page that changes its height and needs no model; with `ELECTRON_CDP` it runs in Electron. The extension's own tests: `node --test scripts/code-server/paseo-bridge/*.test.js`.
