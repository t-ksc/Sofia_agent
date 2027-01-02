# Optional voice workflow

VoiceWorkflow is an optional, provider-agnostic speech pipeline. The host supplies speech-to-text and optionally text-to-speech providers. Transcribed text is passed to a host callback that should call Sofia through its normal runtime and policy path.

## Privacy and safety

- No provider is bundled and no audio is sent anywhere unless the host configures a provider.
- Audio is processed in memory and is not persisted by this class.
- Input MIME type, byte size, duration metadata, transcript length, provider output, and stage timeouts are validated.
- The duration limit trusts the host-supplied duration metadata; a production adapter should independently inspect media duration and decode safely.
- Keep provider credentials outside source control. Explain provider retention and processing terms to users before enabling external services.
- This is a voice workflow foundation. Discord voice-channel conversations are implemented separately in `src/voice/` and reuse the same STT/TTS provider interfaces.

## Discord voice channels

When `DISCORD_GATEWAY_ENABLED=true`, Sofia can join a Discord voice channel, listen, and speak:

- `/join`, `เข้าห้องเสียง`, or `มาคุยในห้องเสียง` joins the caller's current voice channel.
- `/leave` or `ออกจากห้องเสียง` leaves.
- Slash commands are acknowledged immediately on both the HTTP Interactions endpoint (`type: 5`) and Gateway `INTERACTION_CREATE`. Sofia then joins voice and edits `/webhooks/{app_id}/{token}/messages/@original` with a Thai female reply.
- If the caller is not in a voice channel, Sofia looks up `GET /guilds/{guild}/voice-states/{user}` after the gateway cache miss and replies in Thai.
- Speech-to-text uses an OpenAI-compatible `/audio/transcriptions` endpoint. Set `SOFIA_STT_BASE_URL`, `SOFIA_STT_API_KEY`, and `SOFIA_STT_MODEL`, or leave them unset to reuse `SOFIA_BASE_URL` / `SOFIA_PROVIDER_API_KEY`.
- If the main model endpoint has no audio routes, set `HF_TOKEN` and either `SOFIA_SPEECH_PROVIDER=huggingface` or leave the provider on auto. Hugging Face STT uses `POST https://router.huggingface.co/v1/audio/transcriptions` with `openai/whisper-large-v3-turbo` by default (`SOFIA_HF_STT_MODEL`) and `language=th`. Audio is converted to 16 kHz mono WAV with ffmpeg first.
- Text-to-speech uses `/audio/speech`. Set `SOFIA_TTS_BASE_URL`, `SOFIA_TTS_API_KEY`, `SOFIA_TTS_MODEL`, and `SOFIA_TTS_VOICE`. If `SOFIA_TTS_VOICE` is unset, Sofia defaults to a female voice for the chosen provider (`nova` on OpenAI-compatible endpoints).
- Hugging Face TTS tries `facebook/mms-tts-tha` (`SOFIA_HF_TTS_MODEL`). A non-2xx TTS probe, including `400 Model not supported`, is treated as unavailable. With `SOFIA_TTS_FALLBACK=edge`, Sofia then uses Microsoft Edge `th-TH-PremwadeeNeural` and does not retry Hugging Face TTS for 30 minutes.
- If Hugging Face STT returns 401/402/403/404 or 5xx, or `SOFIA_SPEECH_PROVIDER=local`, Sofia transcribes locally with whisper.cpp. The default model is `ggml-base-q5_1` (`SOFIA_LOCAL_STT_MODEL`), downloaded on first use into `/var/lib/sofia/models`. Audio is resampled to 16 kHz mono WAV with ffmpeg.
- Spoken replies follow Sofia's female persona: Thai uses ค่ะ/คะ and the self-reference โซเฟีย, never ครับ or ผม.
- By default only `DISCORD_ALLOWED_USER_IDS` are transcribed. Set `SOFIA_VOICE_OPEN=true` to answer everyone in the channel.
- Voice turns share conversation memory with the linked Discord text channel. Long jobs are announced by voice and detailed in that text channel.
- If `@discordjs/voice` or Opus/sodium libraries fail to load, Sofia logs the failure and keeps text chat running.
- At startup Sofia idempotently registers `/join` and `/leave` (guild-scoped when `DISCORD_GUILD_ID` is set, otherwise global) and logs `voice.stt.available` / `voice.tts.available` with the probe HTTP status.
