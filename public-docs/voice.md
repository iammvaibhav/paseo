---
title: Voice
description: Configure local-first ONNX or OpenAI speech models for dictation and hands-free voice mode in Paseo.
nav: Voice
order: 16
category: Features
---

# Voice

Paseo includes built-in voice support for dictating prompts into the composer and holding hands-free voice mode conversations with your coding environment.

Voice is local-first. You can run speech recognition and synthesis completely on your own machine with local ONNX models, or configure OpenAI (or any OpenAI-compatible endpoint) per site. For voice mode reasoning and orchestration, Paseo reuses any agent provider already installed and authenticated on your host.

## How voice works

- **Speech I/O:** dictation speech-to-text (`features.dictation.stt`), voice mode listening (`features.voiceMode.stt`), and voice mode speaking (`features.voiceMode.tts`) each choose `local` or `openai` independently. Voice mode speaking can also use [Fish Audio](#fish-audio-voice-tts).
- **Local speech runtime:** ONNX models executed on CPU by default.
- **Voice LLM orchestration:** a hidden agent session backed by your configured provider (`features.voiceMode.llm.provider` or `PASEO_VOICE_LLM_PROVIDER`), which accepts any valid configured provider ID on the host.
- **Voice output tool:** agents can also speak responses through the [`speak`](/docs/reference/mcp#speak) MCP tool.

Dictation is enabled by default. Voice mode stays off until you turn it on in **Settings → Host → Voice** or set `features.voiceMode.enabled` to `true`.

## Local speech

Local speech defaults to `parakeet-tdt-0.6b-v2-int8` for speech-to-text and `kokoro-en-v0_19` (`speakerId: 0`) for text-to-speech.

Missing models for enabled features download automatically at daemon startup into `$PASEO_HOME/models/local-speech`. Only missing files are downloaded. Open **Settings → Host → Voice** to inspect each local model's size and language coverage, or to download and delete models manually.

### Local STT models and language support

| Model ID                    | Languages                                  |
| --------------------------- | ------------------------------------------ |
| `parakeet-tdt-0.6b-v2-int8` | English only (default).                    |
| `parakeet-tdt-0.6b-v3-int8` | 25 European languages, automatic detection |
| `whisper-base`              | 99 languages                               |

The `language` field is passed to speech-to-text sessions for both providers. Local recognizers currently detect the spoken language themselves, so setting `language` does not expand a model's supported languages. Leave `features.dictation.stt.language` unset for automatic detection. When `features.voiceMode.stt.language` is omitted, Paseo uses the dictation language before falling back to `en`.

Default local configuration in `config.json`:

```json
{
  "version": 1,
  "features": {
    "dictation": {
      "stt": { "provider": "local", "model": "parakeet-tdt-0.6b-v2-int8" }
    },
    "voiceMode": {
      "llm": { "provider": "claude", "model": "haiku" },
      "stt": { "provider": "local", "model": "parakeet-tdt-0.6b-v2-int8" },
      "tts": { "provider": "local", "model": "kokoro-en-v0_19", "speakerId": 0 }
    }
  },
  "providers": {
    "local": {
      "modelsDir": "~/.paseo/models/local-speech"
    }
  }
}
```

For multilingual local dictation, select a multilingual model such as `parakeet-tdt-0.6b-v3-int8` or `whisper-base`:

```json
{
  "version": 1,
  "features": {
    "dictation": {
      "stt": { "provider": "local", "model": "parakeet-tdt-0.6b-v3-int8" }
    }
  }
}
```

## OpenAI speech

Set `provider` to `openai` and configure credentials inline at each site that uses it. Dictation, voice mode listening, and voice mode speaking each own their own `apiKey`, `baseUrl`, and `model`:

```json
{
  "version": 1,
  "features": {
    "dictation": {
      "stt": {
        "provider": "openai",
        "apiKey": "sk-...",
        "model": "gpt-transcribe"
      }
    },
    "voiceMode": {
      "enabled": true,
      "stt": {
        "provider": "openai",
        "apiKey": "sk-...",
        "baseUrl": "https://api.openai.com/v1",
        "model": "gpt-transcribe",
        "language": "en"
      },
      "tts": {
        "provider": "openai",
        "baseUrl": "https://your-server/v1",
        "model": "tts-1",
        "voice": "alloy"
      }
    }
  }
}
```

| Provider | Speech-to-text fields                                           | Text-to-speech fields                 |
| -------- | --------------------------------------------------------------- | ------------------------------------- |
| `local`  | `model`, `language`                                             | `model`, `speakerId`, `speed`         |
| `openai` | `apiKey`, `baseUrl`, `model`, `language`, `confidenceThreshold` | `apiKey`, `baseUrl`, `model`, `voice` |

Fields other than `provider` are optional; omit `model` to use the provider's default. OpenAI `model` and `voice` fields accept custom IDs for OpenAI-compatible servers. Saved API keys are write-only in the app.

OpenAI discontinued hosted Text-to-Speech (`/v1/audio/speech` on `api.openai.com`) on January 6, 2027. For `features.voiceMode.tts` with `provider: "openai"`, Paseo requires a custom non-OpenAI `baseUrl` (either on the site or through `OPENAI_TTS_BASE_URL` / `OPENAI_BASE_URL`). Existing `config.json` files without a custom `baseUrl` remain readable, and Paseo reports text-to-speech as unavailable until you switch to `local` or set an OpenAI-compatible server URL.

A saved inline `apiKey` or `baseUrl` takes precedence over environment variables. When a saved `baseUrl` points to a custom OpenAI-compatible server (any host other than `api.openai.com`), Paseo uses only that site's saved `apiKey` (never falling back to `OPENAI_STT_API_KEY`, `OPENAI_TTS_API_KEY`, or `OPENAI_API_KEY`), omits `OpenAI-Organization` and `OpenAI-Project`, and allows running without an API key. Without a saved `baseUrl`, speech-to-text checks `OPENAI_STT_BASE_URL`, text-to-speech checks `OPENAI_TTS_BASE_URL`, and both fall back to `OPENAI_BASE_URL`; an env-provided custom URL can use env keys or run without one. For `api.openai.com` speech-to-text, Paseo checks `OPENAI_STT_API_KEY` and falls back to `OPENAI_API_KEY`.

On `api.openai.com`, speech-to-text defaults to `gpt-transcribe` and upgrades retiring model IDs (`whisper-1`, `gpt-4o-transcribe`, `gpt-4o-mini-transcribe`, and dated snapshots) to `gpt-transcribe` at runtime without changing `config.json`. On custom `baseUrl` servers, Paseo keeps the configured `model` unchanged (or defaults to `whisper-1` when omitted). These credentials apply only to Paseo speech traffic.

Legacy `providers.openai` settings load automatically into OpenAI sites that lack inline values and migrate to the inline shape on the next save. A legacy key with no OpenAI site to receive it is dropped with a warning.

Under the configured OpenAI `baseUrl`, Paseo calls:

- Dictation STT: `/v1/audio/transcriptions`
- Voice mode STT: `/v1/audio/transcriptions`
- Voice mode TTS (custom OpenAI-compatible `baseUrl` required): `/v1/audio/speech`

## Fish Audio voice TTS {#fish-audio-voice-tts}

You can use Fish Audio for **voice mode TTS only** (STT/dictation remain local or OpenAI).

```json
{
  "version": 1,
  "features": {
    "voiceMode": {
      "enabled": true,
      "tts": {
        "provider": "fish",
        "model": "s2.1-pro-free",
        "voice": "933563129e564b19a115bedd57b7406a",
        "speed": 1.35
      }
    }
  },
  "providers": {
    "fish": {
      "apiKey": "..."
    }
  }
}
```

Environment variables:

- `PASEO_VOICE_TTS_PROVIDER=fish`
- `FISH_AUDIO_API_KEY` (or `providers.fish.apiKey`)
- optional: `FISH_AUDIO_TTS_MODEL`, `FISH_AUDIO_TTS_VOICE`, `FISH_AUDIO_TTS_LATENCY` (`low` | `balanced` | `normal`), `FISH_AUDIO_TTS_SPEED`, `FISH_AUDIO_BASE_URL`

Defaults when Fish is selected: model `s2.1-pro-free`, Sarah voice id `933563129e564b19a115bedd57b7406a`, `latency=balanced`, `speed=1.35`, streamed MP3.

## Live voice (Gemini Live)

With a Gemini API key on the host, voice mode runs on Gemini Live (`gemini-4-live`) instead of the speech providers above. The composer shows one voice mode button in place of the dictation microphone (dictation keeps its keyboard shortcut). Live voice needs no local speech models, so it works with dictation and the local voice pipeline turned off.

The voice bar has two modes. Switching keeps the session, and the button starts in the mode you used last. On a keyboard, press R for Relay and A for Assistant while voice runs (not while you type in a text field).

- **Assistant** talks with you about the agent. It knows how the conversation began and its latest part, including the agent's thinking and the text of pages it showed, and it reads the latest part, including a turn still running, when you ask what the agent is doing or decided. It can read back to the start of the conversation, and in the web and desktop apps it knows what you have on screen in the chat, so "what does this say" works after you scroll up. What it cannot see there it sends to the agent on its own, as "Said by voice: …": anything to do, how something is going right now, and every question it cannot answer from the chat. You can have several requests open at once and keep talking; each answer is spoken when it arrives. It can also search the whole chat for something said earlier, and it hangs up when you say goodbye. What you say and what it answers appear in the agent's chat, marked as voice, and the agent sees that conversation with your next message.
- **Relay** is silent. Everything you say goes to the agent word for word, with no prefix, as soon as you stop talking. The agent's reply stays in the chat. To pause without sending, hold Space while you talk and let go to send, or tap Space once and tap it again to send.

In both modes a message reaches the agent at once, even while it is working: it steers into the running turn, or waits for the turn to end when the agent cannot take messages mid-turn. Voice never cancels the agent's work. In Assistant, the agent's answer is spoken when it is written, and when the agent takes long you hear that it is still working. Voice never approves anything for you: when the agent needs a yes, it asks you.

Say "switch me to the deploy agent", "hand me over to Guitar" or "let me talk to the one that's running", and the call moves there. The agent's chat opens, the voice says who you are with, and everything you say from then on goes to that agent. "Switch me back" returns to the agent before it, and again to come back here. It works for agents in any project and on any host, in both modes. When several agents fit, the voice asks which one you mean. You can add what you want: "switch me to Guitar and ask how long I practiced".

The voice bar shows the agent's name and a button that switches back. Opening another chat to look at it does not move the call: a bar above the message box says who you are talking to, and a tap on the name takes you there. The voice button in that chat moves the call to it.

An agent you left goes on working. The voice says when it has answered, and tells you the answer when you are back. Agents can be on any of your connected hosts: the call stays on the host where you started it, with that host's voice provider, and remembers what was said.

Each call is logged and recorded on its host for 7 days, so that a drop in the sound can be explained later: `paseo voice calls` on that host lists them. Nothing is uploaded. Turn it off with **Record voice calls** in the host's voice settings, or for one call with a tap on the dot in the voice bar.

"Go to the last tab", "switch to the terminal" and "which tabs are open?" work the same way. All of this happens on the device you are calling from.

Assistant sends a request to the agent without a word; the voice bar shows that the agent is working, and the next thing you hear is its answer.

The microphone button, or Space in Assistant, mutes you.

The key stays on the host; the app never receives it. Set either:

- `GEMINI_API_KEY` in the daemon's environment, or
- **Settings > Mission Control > Routing > Gemini API key** (`routingSecrets.geminiApiKey` in the Mission Control config). It is copied to every host in a fleet and accepts an Aside vault reference (`aside://<account>/<itemId>`).

Optional per-host settings:

```json
{
  "version": 1,
  "features": {
    "liveVoice": { "enabled": true, "model": "gemini-4-live", "voice": "Puck" }
  }
}
```

Set `enabled: false` (or `PASEO_LIVE_VOICE_ENABLED=0`) to keep a host on the local voice pipeline. Live sessions use Gemini's fast mode and resume across Gemini's ~10-minute connection limit. On a free-tier key, Google may use the audio and transcripts to improve its products.

### Grok instead of Gemini

Live voice can run on Grok with your own Grok Build login, without an API key. Pick it for each host under **Settings > Host > Voice > Live voice**, together with the voice, or in `~/.paseo/config.json`:

```json
{
  "features": {
    "liveVoice": { "provider": "grok", "grok": { "voice": "liora" } }
  }
}
```

It has the same abilities and modes as Gemini. What you say and the agent's chat then go to xAI, on your account. The host reads the login from the omp auth broker, set as `auth.broker` in `~/.omp/agent/config.yml`.

When Grok cannot be used, Gemini takes over the call and tells you so. The voice bar shows how long the call lasts, and when it ends the chat says how long it used Grok, together with the last 7 days on that host.

## Transcription prompt

With the OpenAI provider (including compatible servers), Paseo sends no transcription prompt by default. Whisper-family models treat `prompt` as transcript context, so instruction text can distort output or bias the detected language. Omitting it does not prevent every hallucination on silence or background noise.

To bias OpenAI dictation toward project vocabulary, export `PASEO_DICTATION_TRANSCRIPTION_PROMPT` before starting the daemon from that shell. An empty or whitespace-only value is treated as unset. Local providers ignore this variable, and voice mode never sends a prompt.

```bash
export PASEO_DICTATION_TRANSCRIPTION_PROMPT="Vocabulary: Paseo, TypeScript."
```

## Live reload and environment overrides

Changes to `features.dictation.*` and `features.voiceMode.*` apply live when you save in **Settings → Host → Voice** or run `paseo reload`, unless a deployment environment variable overrides that path. Changing `providers.local.modelsDir` requires `paseo daemon restart`.

`PASEO_VOICE_LLM_PROVIDER` accepts any valid provider ID configured on the host, including built-in and custom providers. For the complete list of speech and voice environment variables, see [Environment variables](/docs/reference/configuration#environment-variables).

## Operational notes

Voice mode can launch and control agent sessions. Treat spoken prompts with the same care as typed agent instructions, especially when referencing working directories or destructive operations.
