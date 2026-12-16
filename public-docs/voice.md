---
title: Voice
description: Paseo voice architecture, local-first model execution, and provider configuration.
nav: Voice
order: 41
category: Configuration
---

# Voice

Paseo has first-class voice support for dictation and voice mode conversations with your coding environment.

## Philosophy

Voice is local-first. You can run speech fully on-device, or choose OpenAI for speech features. For voice reasoning/orchestration, Paseo reuses agent providers already installed and authenticated on your machine.

This keeps credentials and execution in your environment and avoids introducing a separate cloud-only voice stack.

## Architecture

- Speech I/O: STT and TTS providers per feature (`local`, `openai`, or Fish Audio for TTS)
- Local speech runtime: ONNX models executed on CPU by default
- Voice LLM orchestration: hidden agent session using your configured provider (`claude`, `codex`, or `opencode`)
- Tooling path: MCP stdio bridge for voice tools and agent control

## Local Speech

Local speech defaults to model IDs `parakeet-tdt-0.6b-v2-int8` (STT) and `kokoro-en-v0_19` (TTS, speaker 0 / voice 00).

Dictation is on by default. Voice mode is off until you turn it on in **Settings > Voice** or set `features.voiceMode.enabled: true`.

Missing models for enabled features are downloaded at daemon startup into `$PASEO_HOME/models/local-speech`. Downloads happen only for missing files. **Settings > Voice** lists every local model with its size and languages, and lets you download or delete each one.

### Local STT models and language support

**Settings > Voice** lists every local STT model with the languages it supports. The default, `parakeet-tdt-0.6b-v2-int8`, is English-only. For other languages, pick a multilingual model such as `parakeet-tdt-0.6b-v3-int8` (25 European languages) or `whisper-base` (99 languages). The `language` field is passed to STT sessions for both providers. Local recognizers currently detect the spoken language themselves; setting `language` does not expand a model’s supported languages.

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

For multilingual local dictation, set a multilingual model. No `language` field is needed:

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

For either STT provider, set `features.dictation.stt.language` for dictation and `features.voiceMode.stt.language` for voice mode. Leave the dictation language unset for automatic detection. If voice language is omitted, Paseo uses the dictation language before falling back to `en`.

## OpenAI Voice Option

Set `provider` to `openai` and enter credentials at each use site that needs them.
Dictation, listening and speaking each own their key, base URL and model:

```json
{
  "version": 1,
  "features": {
    "dictation": {
      "stt": { "provider": "openai", "apiKey": "sk-...", "model": "gpt-4o-mini-transcribe" }
    },
    "voiceMode": {
      "enabled": true,
      "stt": {
        "provider": "openai",
        "apiKey": "sk-...",
        "baseUrl": "https://api.openai.com/v1",
        "model": "gpt-4o-transcribe",
        "language": "en"
      },
      "tts": { "provider": "openai", "apiKey": "sk-...", "model": "tts-1", "voice": "alloy" }
    }
  }
}
```

| Provider | Speech-to-text fields                                           | Text-to-speech fields                 |
| -------- | --------------------------------------------------------------- | ------------------------------------- |
| `local`  | `model`, `language`                                             | `model`, `speakerId`, `speed`         |
| `openai` | `apiKey`, `baseUrl`, `model`, `language`, `confidenceThreshold` | `apiKey`, `baseUrl`, `model`, `voice` |

Fields other than `provider` are optional. Omit `model` to use the provider's default.
OpenAI model and voice names accept custom IDs from compatible servers. Keys saved
on the host are write-only in the app.

A saved `apiKey` or `baseUrl` wins over env settings. Without a saved value, STT
uses `OPENAI_STT_API_KEY` / `OPENAI_STT_BASE_URL`, TTS uses
`OPENAI_TTS_API_KEY` / `OPENAI_TTS_BASE_URL`, and both fall back to
`OPENAI_API_KEY` / `OPENAI_BASE_URL`. These settings affect Paseo speech traffic.

Existing `providers.openai` settings load automatically into OpenAI use sites that
lack inline values. Endpoint settings take precedence over the old shared settings.
The next save writes the inline shape. A legacy key without an OpenAI site to
receive it is dropped with a warning; enter a key when you later select OpenAI.

Paseo uses these paths under the configured OpenAI base URL:

- dictation STT: `/v1/audio/transcriptions`
- voice mode STT: `/v1/audio/transcriptions`
- voice mode TTS: `/v1/audio/speech`

## Fish Audio Voice TTS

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

- **Assistant** talks with you about the agent. It knows how the conversation began and its latest part, including the agent's thinking and the text of pages it showed, and it reads the latest part, including a turn still running, when you ask what the agent is doing or decided. It can read back to the start of the conversation, and in the web and desktop apps it knows what you have on screen in the chat, so "what does this say" works after you scroll up. Say "think deeply" or "ask the agent" and it sends your question as "Asked by voice: …"; say "tell the agent …" and it passes your words on as "Said by voice: …". What you say and what it answers appear in the agent's chat, marked as voice, and the agent sees that conversation with your next message.
- **Relay** is silent. Everything you say goes to the agent word for word, with no prefix, as soon as you stop talking. The agent's reply stays in the chat. To pause without sending, hold Space while you talk and let go to send, or tap Space once and tap it again to send.

In both modes a message reaches the agent at once, even while it is working: it steers into the running turn, or waits for the turn to end when the agent cannot take messages mid-turn. Voice never cancels the agent's work. In Assistant, the agent's reply is spoken when its turn ends.

Switching to another agent, by tab or in the side panel, keeps the conversation going: voice moves to that agent, and Assistant tells you which agent you are on. A reply the previous agent still owes is still spoken. On an agent on another host, a new conversation starts.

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

## Environment Variables

Provider, enablement, model, language, voice and tuning env vars override config.
Keys and base URLs follow the fallback rule above.

- `PASEO_DICTATION_ENABLED`, `PASEO_VOICE_MODE_ENABLED`, feature enablement
- `STT_MODEL`, model override for both OpenAI STT sites
- `STT_CONFIDENCE_THRESHOLD`, confidence threshold for both OpenAI STT sites
- `TTS_MODEL`, `TTS_VOICE`, OpenAI speaking model and voice

- `PASEO_VOICE_LLM_PROVIDER`, voice agent provider override
- `PASEO_DICTATION_STT_PROVIDER`, `PASEO_VOICE_STT_PROVIDER`, `PASEO_VOICE_TTS_PROVIDER`, speech provider selection (`local`, `openai`, or `fish` for voice TTS)
- `OPENAI_STT_API_KEY`, `OPENAI_STT_BASE_URL`, OpenAI speech-to-text endpoint (dictation + voice mode STT)
- `OPENAI_TTS_API_KEY`, `OPENAI_TTS_BASE_URL`, OpenAI text-to-speech endpoint (voice mode TTS)
- `FISH_AUDIO_API_KEY`, Fish Audio text-to-speech credentials (voice mode TTS)
- `FISH_AUDIO_TTS_MODEL`, `FISH_AUDIO_TTS_VOICE`, `FISH_AUDIO_TTS_LATENCY`, `FISH_AUDIO_TTS_SPEED`, optional Fish TTS knobs
- `GEMINI_API_KEY`, Gemini API key for live voice (Gemini Live)
- `PASEO_LIVE_VOICE_ENABLED`, live voice enablement
- `PASEO_LOCAL_MODELS_DIR`, local model storage directory
- `PASEO_DICTATION_LOCAL_STT_MODEL`, local dictation STT model ID
- `PASEO_VOICE_LOCAL_STT_MODEL`, `PASEO_VOICE_LOCAL_TTS_MODEL`, local voice STT/TTS model IDs
- `PASEO_DICTATION_LANGUAGE`, dictation STT language
- `PASEO_DICTATION_TRANSCRIPTION_PROMPT`, dictation prompt. Set it to an empty string to omit `prompt` for OpenAI-compatible endpoints that do not accept it.
- `PASEO_VOICE_LANGUAGE`, voice mode STT language; falls back to `PASEO_DICTATION_LANGUAGE` when unset
- `PASEO_VOICE_LOCAL_TTS_SPEAKER_ID`, `PASEO_VOICE_LOCAL_TTS_SPEED`, optional local voice TTS tuning

## Operational Notes

Voice mode can launch and control agents. Treat voice prompts with the same care as direct agent instructions, especially when specifying working directories or destructive operations.
