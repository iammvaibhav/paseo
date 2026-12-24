# File threads

A comment on a line of a file that the agent answers in place. The same threads show in Paseo's file viewer and in VS Code Web. The code calls them doc threads (`doc_threads.*`).

[Review comments](glossary.md) on a diff are something else: drafts that live in the app, go to the agent together as one message, and are gone after sending.

## Who owns what

| Piece                                          | Owner                                                                 |
| ---------------------------------------------- | --------------------------------------------------------------------- |
| Threads, delivery, where a thread sits         | The agent's daemon (`packages/server/src/server/doc-threads/`)        |
| The thread box                                 | `packages/app/src/threads/thread-view.tsx`; knows nothing about files |
| Paseo's file viewer, toolbar menu, phone sheet | `packages/app/src/file-threads/`                                      |
| VS Code Web                                    | The bridge extension (`scripts/code-server/paseo-bridge/comments.js`) |
| What the agent calls                           | `reply_to_thread`, `list_threads`, `comment_on_file`                  |

Clients keep no thread state. They list, send, and list again when `doc_threads.changed` arrives, so a thread started in one shows in the other.

## Placing a thread

The daemon places threads, so both clients agree. A thread stores the lines it is about and up to three lines on each side; `placement.ts` finds them in the current text. Moved and re-indented lines keep their thread. When the lines themselves changed, the thread is `outdated`: it shows where they were, with what they said.

A client whose text is not the file on disk (unsaved edits, a Git revision in a diff) sends that text as `content` and gets placements for it.

## Markdown previews

A comment on rendered Markdown is stored on its source lines, so it is the same thread in Preview, Source and VS Code.

**In Paseo** (`packages/app/src/file-threads/preview/`) the preview's DOM says nothing about source lines. The words it shows are lined up with the words of the source (`words.ts`), which gives every shown word its line, both to anchor a selection and to light an existing thread. The native text view cannot be drawn on: there a comment starts from the text selection menu, and a thread opens from the toolbar's list.

**In VS Code** it uses only what the preview offers other extensions: a markdown-it plugin draws the threads and writes each block's lines into the HTML, and a preview script hands the selected lines to the context menu through `data-vscode-context`. A preview script cannot call the extension, which is why commenting, replying and resolving are context menu entries. VS Code renders a preview only when its file changes, so the extension asks for a refresh when a thread did.

## Delivery

- **Who gets it.** The agent the user picks: any agent whose directory is the workspace, except subagents. With one there is no question. A follow-up goes to the thread's agent.
- **Busy agent.** The comment is steered into the running turn. A provider that cannot steer gets it when the turn ends. It never interrupts.
- **No reply.** When a turn started for a single thread ends without `reply_to_thread`, the daemon posts the agent's last message as the answer. After a steer it does not, because that message is about other work; the thread then offers **Send again**.
- **Restart.** `delivery` is in memory. After a daemon restart an unanswered thread also offers **Send again**.

In the agent's chat a comment is one collapsed row (`file-comment` in `agent-messages/envelope.ts`).

## VS Code Web

The extension runs on the daemon's host and uses its owner socket, which only this user can open, so it needs no password. It finds the socket through `ownerEndpoint` in `$PASEO_HOME/paseo.pid` and talks to `/api/doc-threads/rpc` and `/api/doc-threads/events`. A code-server with another `PASEO_HOME` shows that daemon's threads.

- The gutter `+` appears once the feed is connected. On a daemon without the feature there is none.
- In a diff only the new side takes comments.
- `comments.openView` is `never` by default, so the Comments panel does not open by itself. Run **Comments: Focus on Comments View** to see every thread of the project.
- VS Code empties the comment box before the daemon answers. If sending fails, the error offers **Copy Comment**.

## Checks

`file-threads` in [verification](verification.md) runs both clients against one daemon with real agents. The extension's own tests: `node --test scripts/code-server/paseo-bridge/*.test.js`.
