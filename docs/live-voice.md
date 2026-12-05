# Live voice (Gemini Live)

Voice mode on a host with a Gemini key runs on Gemini Live (`gemini-4-live`) instead of the local STT → agent → TTS pipeline. You talk to a fast voice model about one agent; it answers from that agent's transcript, hands harder questions to the agent, and everything said lands in the agent's chat. User-facing config is in [public-docs/voice.md](../public-docs/voice.md#live-voice-gemini-live).

## Shape

- The Live WebSocket lives in the daemon (`packages/server/src/server/session/voice/live/`). The app keeps the old voice-mode transport: `set_voice_mode` starts and stops (and with a new `liveMode`, switches a running session), mic audio arrives as `voice_audio_chunk` (PCM16 16 kHz), model audio leaves as `audio_output` with `stream: true` (PCM16 24 kHz), and `voice.live.status` pushes `ready` / `asking_agent` / `reconnecting` / `error` with the mode.
- Why the daemon and not the browser with an ephemeral token: the key never leaves the host, the tools (`read_transcript`, `read_screen`, `ask_agent`, `tell_agent`) run next to `AgentManager`, transcripts persist even if the client drops, and the same transport already works through the relay and on the native audio engine. The cost is one extra hop on audio; Gemini's own first-audio latency (~570 ms) dominates.
- The app gates everything on `server_info.features.liveVoice`. With it, the composer's dictation mic becomes the one voice mode button, the trailing voice disc is gone, and voice mode may start while the agent is running. `features.liveVoiceModes` gates the Relay / Assistant switch, `features.liveVoiceView` the screen reports, and `features.liveVoiceRelayHold` the Space hold.

## Modes

A mode is a system instruction and a tool set, both fixed when a Gemini connection opens, so switching opens a fresh connection without a resumption handle. The session object, its pending reply and its transcript survive the switch.

- **Assistant** gets the latest part of the transcript as of the session start, and the conversation's first 2,000 characters when that part stops short of them, so it knows what the conversation is about. `read_transcript` reads up to three pages a call, counted back from the latest (page 0 includes the agent's turn in progress) or, with `from: "start"`, forward from the beginning. The instruction tells it to call `read_transcript` before answering what the agent is doing or decided, since the brief goes stale while the agent works.

  The transcript (`context.ts`) carries the agent's thoughts, because they are the only record of what a running turn is up to. The newest thoughts are kept whole up to `RECENT_THOUGHT_CHARS`, and older ones shrink to their start and end, so a long session does not spend its pages on old reasoning. A `show_page` call reads as the page's text (`page-text.ts`): from its `html` input, or from the page store for a `path` page. Text a script builds at runtime, such as a chart or a data-driven table, is not in the markup, so the voice model does not see it; a `url` page gives only its address.

  Pages are cut from a window of rows that doubles until the pages asked for are complete. A fixed window cut the page at its edge short, and the old 3,000-row cap left the start of a long chat out of reach: a 1,700-row chat took 33 calls, and the model gave up long before.

- **Relay** is silent. It gets no tools and no transcript, and is told to answer each utterance with "Sent."; that turn exists only to end the model's turn, and no audio of it is played. The daemon, not the model, sends the user's words: when the model's turn completes, the input transcription collected since the last send goes to the agent untouched, outside any batch, so no reply is injected or spoken. An interrupted model turn means the user kept talking, so the words keep collecting. Nothing is mirrored into the timeline; the prompt itself is the record.

  A hold (`voice.live.set_relay_hold.request`) keeps the words collecting across completed turns. Letting go sends `realtimeInput.audioStreamEnd`, which ends the user's turn at once, and sends the words when that turn completes, or after 1.5 seconds; without speech since the last completed turn, it sends at once.

In the app, while live voice runs, R and A switch to Relay and Assistant, and Space mutes the microphone in Assistant. In Relay, Space holds sending while it is down and sends on release; a tap holds until the next tap. These keys work outside text fields and in the composer the voice bar covers; otherwise they type as usual. Only the web app sees the key coming up, so the hold is web and desktop only.

## What the user has on screen

The app reports the row at the top of the agent's chat and whether the chat is at its latest (`voice.live.report_view.request`), at most every 250 ms while the user scrolls, and again whenever a session starts or moves. `read_screen` returns about two screens from that row down and the page numbers that hold it, and every `read_transcript` result carries the same page numbers as `screen`. Only the web strategy computes a reading row, so native reports nothing and `screen` stays null there.

The model pulls the view; nothing pushes it. A `clientContent` turn sent mid-session can interrupt the model, and `realtimeInput.text` makes it answer out loud.

## Moving to another agent

Live voice follows the agent the user is on. When the composer taking input belongs to another agent, the app moves the session 600 ms later, so tabbing through agents does not move it at every step. On the same host, `set_voice_mode` for another agent on a running session calls `switchAgent`: the Gemini connection and the conversation stay, the voice rows said so far go to the previous agent's chat, and a reply that agent still owes is still spoken, introduced as coming from it. Assistant gets a `[Switched agent]` message with the new agent's header and latest transcript, and names the agent in one sentence. Relay moves silently. On another host, the session stops and a new one starts.

The app makes the new agent active before it asks, so the daemon's statuses for it are taken, and goes back to the previous agent if the daemon refuses. Moves run one at a time.

## Gemini Live rules that cost time to learn

- Fast mode only: never send `thinkingConfig`. With `thinkingLevel` LOW/MEDIUM/HIGH the model never emits `toolCall` on our free-tier key (Google says billing-enabled projects work).
- Tool `scheduling` goes inside `response` (`{ output, scheduling: "WHEN_IDLE" }`). Answer every call id exactly once; an unanswered call stalls the session. `SILENT` has open upstream bugs, so it is not used.
- The model occasionally calls `ask_agent` twice for one question; the session drops a repeat of the same text within 15 seconds.
- Connections last about 10 minutes. `goAway` precedes the close; the session reconnects with the last `sessionResumption` handle. A reply that comes in meanwhile waits and is sent on the resumed connection.
- The free tier allows 65k tokens per minute. Keep the system instruction compact; `read_transcript` pages the rest on demand.
- Old clients finish an `audio_output` group only on `isLastChunk`, so each model turn ends with a 10 ms silence chunk marked last. Never send an empty chunk: the web engine cannot create a zero-length buffer.

## Playback in the app

The web engine plays the stream through one AudioWorklet that reads a ring buffer (`packages/app/src/audio/pcm-stream-player.web.ts`), in a playback context that runs at 24 kHz. Never go back to one `AudioBufferSourceNode` per chunk: Chrome 152, the engine of Electron 44, sometimes replaces the start of such a chunk with one 128-sample block repeated about 100 times ([chromium 557605837](https://issues.chromium.org/issues/557605837)). Users hear beeps and sustained tones over the voice, while the PCM the daemon sent is clean, so recording what was sent does not show it. The buffer holds 120 seconds because Gemini sends a whole turn in a burst. The native engine is not affected.

## Voice rows in the agent timeline

Each heard utterance and each spoken reply is appended as a `user_message` / `assistant_message` with `voiceMirrorKind: "qa"` and a `voice:` message id (`packages/server/src/server/agent/voice-mirror.ts`). They render in the chat with a Voice / Gemini Live label. They are not prompts: no rewind anchor, no provider-history prompt, never the agent's last reply.

The agent's model sees them through one hidden `chat_history` attachment ("Voice conversation") on the next prompt that reaches the provider: a run start or an accepted steer, including a voice message itself. Slash commands and `<paseo-message>` envelopes never carry it (a prefix would break the envelope parse on provider replay). A per-agent watermark marks what was delivered; after a daemon restart, voice rows after the last delivered user prompt count as undelivered.

## Messages to the agent

`ask_agent` sends `Asked by voice: <question>`, `tell_agent` sends `Said by voice: <message>`, and relay mode sends the user's words as they are. All are plain prompts, not labelled envelopes, because only a plain prompt can carry the voice conversation.

A message goes out the moment it is made, even while the agent works: a busy agent that can steer takes it into its running turn, any other busy agent gets it when that turn ends, and an idle agent runs it; nothing cancels a turn. The OMP `/steer` out-of-band path is skipped because it bypasses steer admission and so the context. Never hold a message until an earlier reply is in: the first version did, and every later message was refused for as long as the agent's turn ran, while the voice model told the user it was "queued".

The tool call is answered at once with how the message was delivered (`delivered` into the running turn or as a new turn, or `queued`), so the voice model can say exactly that. Everything sent before the agent replies shares one batch (`agent-relay.ts`); when every message has reached the agent and it has no run in flight, the batch reads the agent's last own message after the last of them (a failed turn reports its error instead of an older message) and injects it as `[Agent reply] …` through `realtimeInput.text`. Approval requests arrive the same way as `[Agent needs approval] …`.
