# Secret card

A secret card shows the user a password, code or key an agent has, without the value entering the transcript or the model's context. It is the opposite direction of [secure input](secure-input.md). Agents learn when to use it from the `show_secret` tool description, `skills/paseo/SKILL.md` and the daemon append prompt ("Secrets"); this doc is for people changing the feature.

## Flow

1. The agent pipes the value to `paseo secret show`, or calls `show_secret` with a file or a `secretRef`. Both return a ref and a status. Neither takes a value as an argument, because arguments show in `ps` and in the transcript.
2. `SecretCardService` (`packages/server/src/server/secret-card/secret-card-service.ts`) keeps the values in memory and appends a `tool_call` row named `secret_card` to the agent's timeline. The row holds the title, the field labels, the ref and the expiry.
3. The app renders that row as `SecretCard` (`packages/app/src/secret-card/`) and asks the host whether the card is still live.
4. Reveal and Copy each send `secret_card.reveal.request` with a key pair made for that request. The daemon seals the one value to the public key.
5. The values go at the expiry (10 minutes by default, 4 hours at most), on Dismiss, on `revoke_secret` or `paseo secret revoke`, and when the daemon stops. The daemon pushes `secret_card.changed`, so every client's card changes at once.

## Why the row is a tool call

The daemon adds the row itself, so a card from a shell pipe and one from the tool look the same, and the row is stored, synced and paged like any other. An app that predates the card shows it as a plain tool step with the title, so the user knows to update. The row is not the agent's own `show_secret` call, which stays a tool step.

## Why the value is sealed

The connection is already encrypted over the relay, but frames are plain JSON to whatever carries them: a [connected host](connected-hosts.md) that routes to the agent's host, a trace log, a message observer. Sealing makes the value ciphertext in all of them. It does not authenticate the client.

## Who can read a value

The daemon answers a reveal only for a client that says it is the app (`isPersonClient` in `session.ts`): not the CLI, a peer daemon, an MCP client, a plugin or a Hub. No tool, command or HTTP route returns a value.

This is a guard rail, not a boundary. Agents run as the daemon's user and can use its credentials, so a program that claims to be the app gets an answer, and one that reads the daemon's memory needs none. An agent that shows a secret also had the means to read it at its source. What the card adds is a trace: it shows how often its values were read, when, and by which client, and the daemon logs each read.

## Input

`normalizeSecretValue` (`packages/protocol/src/secret-card/value.ts`) removes one trailing newline and refuses empty, binary and larger than 64 KB values. A title, description or label that contains a value is refused too, because those are saved, and so are two fields with one label. Errors name the field, never the content.

## On screen and on the clipboard

- A revealed value hides after a minute, when the app goes to the background, and when the card ends. It is never in the query cache or a store.
- The desktop app marks the copy `org.nspasteboard.ConcealedType`, which clipboard managers on macOS skip, and clears it after 60 seconds unless something else was copied since. It checks a marker type of its own instead of reading the clipboard (`packages/desktop/src/features/secret-clipboard.ts`).
- A browser and the phone apps make an ordinary copy and do not clear it: they cannot tell whether the clipboard still holds the secret without reading it, and reading prompts the user.

## Limits

- An agent that prints the value instead of piping it puts it in the transcript. Only the instructions prevent that.
- An agent that drives the web UI in a browser can press Reveal and take a screenshot. The read shows on the card.
- The daemon's memory can reach the swap file or a core dump. The buffers are zeroed when a card ends; copies in JavaScript strings are not.

## Verification

`scripts/verify/checks/secret-card.mjs` asks a real omp agent for a login without naming the card, then covers reveal, copy, a second client, revoking, expiry, a daemon restart and an agent on a peer host. It scans process arguments, browser frames, both Paseo homes, the logs and the omp transcript for the value. Run it with `PASEO_VERIFY_LOG_LEVEL=trace`, and build the web UI in the worktree first.
