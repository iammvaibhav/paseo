# Live voice (Gemini Live and Grok)

Voice mode on a host with a Gemini key runs on a realtime voice model instead of the local STT → agent → TTS pipeline: Gemini Live (`gemini-4-live`), or [Grok](#grok) where the host's settings say so. You talk to a fast voice model about one agent; it answers from that agent's transcript, hands everything it cannot see to the agent, and everything said lands in the agent's chat. User-facing config is in [public-docs/voice.md](../public-docs/voice.md#live-voice-gemini-live).

## Shape

- `LiveVoiceSession` holds the conversation and everything a provider does not know about: tools, tasks, transcripts, modes. A provider is a `VoiceModelConnection` (`voice-model.ts`) that turns its wire format into the same events, so both share the instruction and the tools. `VoiceLine` picks the provider and falls back.
- The Live WebSocket lives in the daemon (`packages/server/src/server/session/voice/live/`). The app keeps the old voice-mode transport: `set_voice_mode` starts and stops (and with a new `liveMode`, switches a running session), mic audio arrives as `voice_audio_chunk` (PCM16 16 kHz), model audio leaves as `audio_output` with `stream: true` (PCM16 24 kHz), and `voice.live.status` pushes `ready` / `asking_agent` / `reconnecting` / `error` with the mode.
- Why the daemon and not the browser with an ephemeral token: the key never leaves the host, the tools run next to `AgentManager`, transcripts persist even if the client drops, and the same transport already works through the relay and on the native audio engine. The cost is one extra hop on audio; Gemini's own first-audio latency (~570 ms) dominates.
- The app gates everything on `server_info.features.liveVoice`. With it, the composer's dictation mic becomes the one voice mode button, the trailing voice disc is gone, and voice mode may start while the agent is running. `features.liveVoiceModes` gates the Relay / Assistant switch, `features.liveVoiceView` the screen reports, and `features.liveVoiceRelayHold` the Space hold.

## Modes

A mode is a system instruction and a tool set, both fixed when a Gemini connection opens, so switching opens a fresh connection without a resumption handle. The session object, its pending reply and its transcript survive the switch.

- **Assistant** gets the latest part of the transcript as of the session start, and the conversation's first 2,000 characters when that part stops short of them, so it knows what the conversation is about. `read_transcript` reads up to three pages a call, counted back from the latest (page 0 includes the agent's turn in progress) or, with `from: "start"`, forward from the beginning.

  Transcripts carry age lines (`[3 h ago]`) wherever time passed. Without them the model took "the test is running" from hours ago for the current status, because nothing told it the text was old.

  The transcript (`context.ts`) carries the agent's thoughts, because they are the only record of what a running turn is up to. The newest thoughts are kept whole up to `RECENT_THOUGHT_CHARS`, and older ones shrink to their start and end, so a long session does not spend its pages on old reasoning. A `show_page` call reads as the page's text (`page-text.ts`): from its `html` input, or from the page store for a `path` page. Text a script builds at runtime, such as a chart or a data-driven table, is not in the markup, so the voice model does not see it; a `url` page gives only its address.

  Pages are cut from a window of rows that doubles until the pages asked for are complete. A fixed window cut the page at its edge short, and the old 3,000-row cap left the start of a long chat out of reach: a 1,700-row chat took 33 calls, and the model gave up long before.

  `search_conversations` finds what was said about a topic anywhere in this agent's chat. It matches an answer together with its question, since an answer like "we settled on Hetzner" lacks the words that were asked. It stays inside this agent: a call about a personal agent must not pull a work agent's chat into the voice provider, so other agents' chats go through `send_task`.

- **Relay** is silent. It gets no tools and no transcript, and is told to answer each utterance with "Sent."; that turn exists only to end the model's turn, and no audio of it is played. The daemon, not the model, sends the user's words: when the model's turn completes, the input transcription collected since the last send goes to the agent untouched, outside any batch, so no reply is injected or spoken. An interrupted model turn means the user kept talking, so the words keep collecting. Nothing is mirrored into the timeline; the prompt itself is the record. The voice speaks only to say where a [switch](#moving-to-another-agent) led.

  A hold (`voice.live.set_relay_hold.request`) keeps the words collecting across completed turns. Letting go sends `realtimeInput.audioStreamEnd`, which ends the user's turn at once, and sends the words when that turn completes, or after 1.5 seconds; without speech since the last completed turn, it sends at once.

In the app, while live voice runs, R and A switch to Relay and Assistant, and Space mutes the microphone in Assistant. In Relay, Space holds sending while it is down and sends on release; a tap holds until the next tap. These keys work outside text fields and in the composer the voice bar covers; otherwise they type as usual. Only the web app sees the key coming up, so the hold is web and desktop only.

## What the user has on screen

The app reports the row at the top of the agent's chat and whether the chat is at its latest (`voice.live.report_view.request`), at most every 250 ms while the user scrolls, and again whenever a session starts or moves. `read_screen` returns about two screens from that row down and the page numbers that hold it, and every `read_transcript` result carries the same page numbers as `screen`. Only the web strategy computes a reading row, so native reports nothing and `screen` stays null there.

The model pulls the view; nothing pushes it. A `clientContent` turn sent mid-session can interrupt the model, and `realtimeInput.text` makes it answer out loud.

## Moving to another agent

A call moves when the user says so ("switch me to Guitar", "switch me back"), taps the back button in the voice bar, or taps the voice button in another agent's chat. Opening another chat to look at it does not move the call: a bar above that chat's composer names the agent on the call, and a tap on the name goes there. Whatever moves the call, the voice says "You're with …", in Relay too.

**The call stays on the host it started on.** One session, with its voice model and everything said so far, talks to agents on any host of the fleet; a switch only changes which agent it is about. The voice model recognises the wish and passes the name as heard; no agent is asked. The daemon sends `voice.live.screen.request`, the app finds the agent among those of every host it is connected to (`packages/app/src/voice/screen/`), sends `set_voice_mode` for it on the call's host, shows the chat, and answers. The tool's answer carries the new agent's header and latest transcript as a `[Switched agent]` note, and the voice rows said so far go to the previous agent's chat.

- **An agent on another host** comes with its host as `agentServerId`. The session works on `VoiceAgents` (`live/agents.ts`) and does not know where an agent runs: `FleetAgents` serves the ones here directly and the others over the connection the daemons keep between each other. The agent's host needs neither live voice nor a key.
- **The link** (`voice.agent_link.*`, `live/fleet-agents.ts` here and `live/agent-links.ts` there) opens when the user goes to the agent and ends with the call. The agent's host pushes what it does: state, prompts and steps without their details, a complete text, a wish for approval. Its chat is read there and only the text for the voice model comes back, so a long chat costs no more than on one host. The peer connection carries `daemon.manage`, as every fleet tool does; the link gives no other right.
- **The provider is the one of the call's host.** What an agent on another host wrote and what the user says to it go to that service. A call started on a host set to Grok sends all of it to that Grok account, whatever host the agents are on.
- **The agent's host drops out:** after 4 s the voice says so and the call goes on; "switch me back" works. What was said waits for its chat. When the host is back, the link opens again and the voice says that too.
- **The call's host drops out:** the call ends with it after 15 s, and the app offers a new one with the same agent when that agent's own host can take it. While the app reaches no host at all it is the device that is offline, and the call waits. Handing the conversation to another host was built first and dropped: it cost a second longer per switch, and every pending answer had to be handed over too.
- **Back** is the agent the user talked to by voice before this one, so saying it again returns. The app keeps the list, across hosts and into the next call. When that agent is archived or its host is offline, the voice says so and the call stays.
- **A name** is matched loosely, by spelling and by sound. Among agents that fit about as well, the ones the user talked to in the last 14 days go first, then the ones the current chat mentions by id or link, then the rest. Two of the same kind are asked about, at most three by name. "That agent" is the one the chat mentioned last.
- **The command reaches no agent.** Its words are dropped from the voice rows. What the user wants from the new agent, said in the same sentence, comes as `task` and is sent once the call is there; a `send_task` made while the switch runs waits for it.
- **An agent the user left** goes on working. When it answers, the voice says "Wren has answered", no more, and tells the answer when the user is back.

**Only the user switches.** The session refuses a switch when the user has not spoken since the last message from an agent or Paseo, and one that follows a read of a chat unless their words ask for it. It also refuses when their words do not ask to be switched (`asksToSwitch` in `switch-command.ts`): the model takes "is the Guitar agent still running?" for a switch now and then, whatever the instruction says, and then has to send it as a message.

**A switch never depends on the model.** When the whole sentence was the command and the model starts to answer without having called the tool, the session drops that answer and makes the switch (`takeMissedSwitch`). After several switches the model otherwise says "there are no previous agents" now and then.

**Relay** has no tools, so there `switch-command.ts` reads the switch out of the user's words. The whole utterance has to be the command; anything else goes to the agent untouched.

## Recordings: why the sound stopped

Every call is logged and recorded on the host where it runs, in `<PASEO_HOME>/voice-calls/` (folders 0700, files 0600), and deleted after 7 days; the oldest go earlier beyond 1 GB. It is never uploaded, and `CACHEDIR.TAG` keeps backup tools away. The switch is Settings → host → Voice → **Record voice calls** (`features.liveVoice.recordCalls`, on by default), and a tap on the dot in the voice bar stops the recording of the call that runs.

```bash
paseo voice calls                                     # calls on this host, how often the sound stopped
paseo voice calls show 3b32702d                       # each time it stopped, and why
paseo voice calls show 3b32702d --at 18:42            # everything around then, on the user's clock
paseo voice calls export 3b32702d --at 18:42 --file m.wav # microphone, voice model, what the app played
```

- `mic.pva` is what the microphone sent, `model.pva` what the voice model sent, each chunk with the time it came (`live/recording/track.ts`). What was held back and never heard is in there as turn 0. The third channel of an export is laid out from what the app reports about its playback, not recorded at the speaker.
- `log.jsonl` has the model's connections with close codes, each interruption with its cause and how much was heard, tool calls, what the voice was told, freezes of the daemon with their start, and the `app.*` events (`packages/app/src/voice/call-trace.ts`): playback, an empty queue, a device that stands still, microphone, level, round trip.
- `soundStop` in `live/recording/read.ts` puts a stop into words. A cut "by the microphone" without words of the user after it was noise or the voice's own echo.
- The recorder writes in the background and gives up on an error, a slow disk or less than 2 GB free; the call goes on without it.

## Gemini Live rules that cost time to learn

- Fast mode only: never send `thinkingConfig`. With `thinkingLevel` LOW/MEDIUM/HIGH the model never emits `toolCall` on our free-tier key (Google says billing-enabled projects work).
- Tool `scheduling` goes inside `response` (`{ output, scheduling: "WHEN_IDLE" }`). Answer every call id exactly once; an unanswered call stalls the session. `SILENT` keeps the model quiet most of the time, not always; see [Sending is silent](#sending-is-silent).
- The model occasionally calls `send_task` twice for one request; the session drops a repeat within 15 seconds. Until the user speaks again, one that only starts with the same sentence counts as a repeat too.
- Connections last about 10 minutes. `goAway` precedes the close; the session reconnects with the last `sessionResumption` handle. A reply that comes in meanwhile waits and is sent on the resumed connection.
- The free tier allows 65k tokens per minute. Keep the system instruction compact; `read_transcript` pages the rest on demand.
- Old clients finish an `audio_output` group only on `isLastChunk`, so each model turn ends with a 10 ms silence chunk marked last. Never send an empty chunk: the web engine cannot create a zero-length buffer.

## Grok

Grok runs on xAI's documented realtime endpoint (`wss://api.x.ai/v1/realtime`) with the user's own Grok Build login, not an API key. xAI has not approved Paseo for that login, so a 401 or 403 ends it for the call: Gemini takes over, and nothing knocks again.

- **The login.** The omp auth broker on the controller host holds it, and `omp-grok-refresher` renews it there. `grok-login.ts` reads the access token once per connection and never refreshes: refresh tokens work once, so a refresh from here signs the whole fleet out. The token is not logged, stored or sent to a client.
- **Which hosts.** Only a host whose own `features.liveVoice.provider` is `"grok"`. The setting is per host and not in the central config, so switching one host does not switch the others. A call uses the provider of the host it started on, also for agents on [other hosts](#moving-to-another-agent).
- **Fallback.** When the login cannot be read, xAI refuses, or a lost connection does not come back, Gemini takes over with the transcript and the last lines of the call. It says so out loud, and a line in the chat gives the reason.
- **Playback clock.** Grok writes a whole answer in a second or two and leaves the playing to the client. `GrokLiveConnection` counts what the user has heard, reports a turn complete when its audio has played, and on an interruption sends `conversation.item.truncate` with the heard milliseconds. The transcript keeps only the words that were said. Gemini paces its own turns.
- **Tool results.** Only one response may run at a time, and `response.create` before every result of a response is in makes Grok miss the others. Grok says "I'm asking" together with the call, so a delivered `send_task` asks for no second sentence; a failed one does.
- **Call length.** xAI's meter shows no usage for voice. When a call ends, the chat says how long it used Grok, and the total of the last 7 days on that host (`grok-voice-usage.json`).

## Audio in the app

Closing the chat you're talking to, closing the window or putting the desktop to sleep ends the call. Looking at another chat doesn't. Hangup releases the microphone and playback locally without waiting for the host. Waking the desktop doesn't start a new call.

The web engine plays the stream through one AudioWorklet that reads a ring buffer (`packages/app/src/audio/pcm-stream-player.web.ts`), in a playback context that runs at 24 kHz. Never go back to one `AudioBufferSourceNode` per chunk: Chrome 152, the engine of Electron 44, sometimes replaces the start of such a chunk with one 128-sample block repeated about 100 times ([chromium 557605837](https://issues.chromium.org/issues/557605837)). Users hear beeps and sustained tones over the voice, while the PCM the daemon sent is clean, so recording what was sent does not show it. The buffer holds 120 seconds because Gemini sends a whole turn in a burst. The native engine is not affected.

## Voice rows in the agent timeline

Each heard utterance and each spoken reply is appended as a `user_message` / `assistant_message` with `voiceMirrorKind: "qa"` and a `voice:` message id (`packages/server/src/server/agent/voice-mirror.ts`). The id also holds the call (`voice:<call>:<uuid>`). The app folds the lines of a call into one row when it draws the chat (`packages/app/src/agent-stream/voice-call/model.ts`), so stored chats need no change; chats from before the call id are split at a pause of ten minutes. What the user says after a message in the chat starts a continued row below it; what the voice says does not, because it repeats the agent. A task sent by voice is a row of its own that opens to the full text the agent got, and the Grok call length goes into the call's row. They are not prompts: no rewind anchor, no provider-history prompt, never the agent's last reply.

The agent's model sees them through one hidden `chat_history` attachment ("Voice conversation") on the next prompt that reaches the provider: a run start or an accepted steer, including a voice message itself. Slash commands and `<paseo-message>` envelopes never carry it (a prefix would break the envelope parse on provider replay). A per-agent watermark marks what was delivered; after a daemon restart, voice rows after the last delivered user prompt count as undelivered.

## Who answers

The voice only talks; the agent does the work and keeps the approvals. The voice has `send_task`, `read_transcript`, `read_screen`, `search_conversations`, `end_call`, `switch_agent` and `switch_back` for [moving the call](#moving-to-another-agent), and `select_tab` for [tabs](#tabs-on-screen). It gets no ToolHive, shell or web: a second set of hands would need the agent's safety rules too.

The instruction gives it one list of choices for each thing the user says: send it, look it up, switch, or answer. Two parts of it came out of real calls and are easy to break:

- Say what the agent can do before anything else. A model told only about itself answers "I can't open applications".
- "Never say you don't know" needs "send it" next to it, or the model fills the gap with a guess.

Before you change the instruction or a tool description, run the [behaviour check](#behaviour-check).

## Tasks

`send_task` sends `Said by voice: <request>`, and relay mode sends the user's words as they are. Both are plain prompts, not labelled envelopes, because only a plain prompt can carry the voice conversation.

A task goes out the moment it is made, even while the agent works: a busy agent that can steer takes it into its running turn, any other busy agent gets it when that turn ends, and an idle agent runs it; nothing cancels a turn. The OMP `/steer` out-of-band path is skipped because it bypasses steer admission and so the context. Never hold a task until an earlier reply is in: the first version did, and every later message was refused for as long as the agent's turn ran, while the voice model told the user it was "queued".

The tool call is answered at once with the task's number and how it was delivered (`delivered` or `queued`), or with an error that starts with "Not sent". Everything sent before the agent replies shares one batch (`agent-relay.ts`):

- When every task has reached the agent and it has no run in flight, the batch reads everything the agent wrote after the first task, not only its last message: with two open tasks the first answer is an earlier message. A failed turn reports its error instead of an older message.
- Every text the agent finishes is passed on 0.7 seconds later as an `[Agent update]`, also when the turn goes on; one that ends the turn goes out as the reply. omp says where a message ends (`assistant_message_ended`). For other providers a text is finished when the agent takes its next step. The turn's end is no substitute: omp keeps a turn open while a subagent runs, so an agent that had answered counted as still working for as long as that took.
- After such a text nothing is owed: the bar stops waiting, "still working" is not said, and the user's next words join the open turn. A line under 200 characters followed by more steps of the agent, other than waiting, was no answer, and the wait goes on.
- Until then the user hears after 30 seconds, 2 minutes, and then every 5 minutes that there is no answer yet, twice at most.
- After the reply, `LateTexts` passes on what the agent writes when a subagent or a background job wakes it again, until somebody else sends it something.

Replies arrive as `[Agent reply] To task 2 ("…")`, approval requests as `[Agent needs approval] …`, all through `realtimeInput.text`. They wait for a pause: text sent while the model or the user talks cuts the sentence off.

The model sometimes says "I'm asking the agent" or "I've told it" without calling `send_task`, most of all late in a call, and no wording of the instruction stops that fully. The session compares what was said (`claims.ts`) with what was sent and tells the model when nothing was, which makes it call.

Gemini now and then writes down its own previous line as what the user said, words it never got to speak included, and the user's real words are gone: no transcript, and usually no fitting answer. They cannot be recovered. `leaked-line.ts` recognises the line, the session keeps it out of the chat, and the voice asks the user to say it again unless it had already sent the request. The daemon logs `live_voice.words_lost`.

`end_call` hangs up once the goodbye has played, and stays on the line when the user talks over it. The session ends with the `error` status without a message, which every app version handles as an end without an error.

An idle agent can be unloaded during a call. The session loads it again before it saves voice rows; before that, those calls left no trace in the chat.

## Sending is silent

The user hears nothing about a send: not before, not with it, not after. The voice bar shows that the agent works, and the next words are its answer. The voice speaks about sending when it failed, when the agent needs the user, or when asked.

The instruction, the tool results and `SILENT` scheduling (on Grok: no `response.create`) ask for this, and the model still says "I'm keeping an eye on it" now and then. So after a delivered `send_task`, until the user or the agent says something, none of its speech is played unless the user also asked the voice something ("?" or "tell me"); otherwise it fills the silence with small talk and noise. An answer of the agent does not wait for speech nobody hears. When the user did ask, the session holds each sentence back until it is whole and drops the rest of the turn from the first talk about sending or waiting on (`after-send.ts`). It is not written to the chat either. Anything else plays: "the codename is Blue Heron, and I want the notes in French" is an answer and a task in one.

## Tabs on screen

`select_tab` switches between the open tabs of the workspace on screen, over the same `voice.live.screen.request` as [a switch between agents](#moving-to-another-agent). The tools exist only in a call whose client sent `liveScreen`; the request goes to the socket that has the call, so other devices do not jump.

- Positions count in the pane in use. Names and kinds are looked up in all panes.
- The tab of another agent takes the call along. A file or a terminal does not.
- Tabs need the screen, so a hidden or locked app says so. A switch between agents does not, and the chat is there when the app comes back.

## Behaviour check

`pnpm --filter @getpaseo/server eval:live-voice` asks the real voice model what went wrong in real calls and counts the right answers (`packages/server/scripts/live-voice-eval/`). The agent behind it is a script, so nothing is touched. The cases cover what must go to the agent, what must not, and what the voice may not claim. `--spoken` says the lines as audio, `--only call` replays whole calls, and `--live-dir` runs an older copy of `voice/live` for a before number.

`--provider grok --spoken` runs it on your Grok login; that counts against the weekly allowance and stops after 9 minutes.

It uses the same Gemini key and quota as real calls, about two calls at a time. Failures often need the turns before them: a line that passes alone can fail as the seventh in a call, so judge a change by the calls.
