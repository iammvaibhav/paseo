# Live voice (Gemini Live)

Voice mode on a host with a Gemini key runs on Gemini Live (`gemini-4-live`) instead of the local STT → agent → TTS pipeline. You talk to a fast voice model about one agent; it answers from that agent's transcript, hands harder questions to the agent, and everything said lands in the agent's chat. User-facing config is in [public-docs/voice.md](../public-docs/voice.md#live-voice-gemini-live).

## Shape

- The Live WebSocket lives in the daemon (`packages/server/src/server/session/voice/live/`). The app keeps the old voice-mode transport: `set_voice_mode` starts and stops, mic audio arrives as `voice_audio_chunk` (PCM16 16 kHz), model audio leaves as `audio_output` with `stream: true` (PCM16 24 kHz), and `voice.live.status` pushes `ready` / `asking_agent` / `reconnecting` / `error`.
- Why the daemon and not the browser with an ephemeral token: the key never leaves the host, the tools (`read_transcript`, `ask_agent`) run next to `AgentManager`, transcripts persist even if the client drops, and the same transport already works through the relay and on the native audio engine. The cost is one extra hop on audio; Gemini's own first-audio latency (~570 ms) dominates.
- The app gates everything on `server_info.features.liveVoice`. With it, the composer mic starts and stops voice mode instead of dictating, and voice mode may start while the agent is running.

## Gemini Live rules that cost time to learn

- Fast mode only: never send `thinkingConfig`. With `thinkingLevel` LOW/MEDIUM/HIGH the model never emits `toolCall` on our free-tier key (Google says billing-enabled projects work).
- Tool `scheduling` goes inside `response` (`{ output, scheduling: "WHEN_IDLE" }`). Answer every call id exactly once; an unanswered call stalls the session. `SILENT` has open upstream bugs, so it is not used.
- The model occasionally calls `ask_agent` twice for one question; the session dedupes while one is pending.
- Connections last about 10 minutes. `goAway` precedes the close; the session reconnects with the last `sessionResumption` handle. Call ids from before a resume cannot be answered, so a late agent reply is injected as `realtimeInput.text` instead.
- The free tier allows 65k tokens per minute. Keep the system instruction compact; `read_transcript` pages the rest on demand.
- Old clients finish an `audio_output` group only on `isLastChunk`, so each model turn ends with a 10 ms silence chunk marked last. Never send an empty chunk: the web engine cannot create a zero-length buffer.

## Voice rows in the agent timeline

Each heard utterance and each spoken reply is appended as a `user_message` / `assistant_message` with `voiceMirrorKind: "qa"` and a `voice:` message id (`packages/server/src/server/agent/voice-mirror.ts`). They render in the chat with a Voice / Gemini Live label. They are not prompts: no rewind anchor, no provider-history prompt, never the agent's last reply.

The agent's model sees them through one hidden `chat_history` attachment ("Voice conversation") on the next prompt that reaches the provider: a run start or an accepted steer, including the `ask_agent` question itself. Slash commands and `<paseo-message>` envelopes never carry it (a prefix would break the envelope parse on provider replay). A per-agent watermark marks what was delivered; after a daemon restart, voice rows after the last delivered user prompt count as undelivered.

`ask_agent` sends a plain prompt, `Asked by voice: <question>`, not a labelled envelope, because only a plain prompt can carry the voice conversation. A busy agent that can steer takes it into its running turn, any other busy agent gets it when that turn ends, and an idle agent runs it; it never cancels a turn. The OMP `/steer` out-of-band path is skipped because it bypasses steer admission and so the context. The reply is the agent's last own message after the question; a failed turn reports its error instead of an older message.
