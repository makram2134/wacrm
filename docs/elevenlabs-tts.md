# ElevenLabsOfficial TTS

Voice replies (AI auto-replies and the inbox composer's Send-as-voice
button) can use
[ElevenLabsOfficial](https://elevenlabsofficial.com) text-to-speech
instead of Gemini TTS. When ElevenLabs is not configured — or a voice
has no ElevenLabs voice saved yet — replies fall back to Gemini, so
enabling it is additive: nothing that works today stops working.

## What it supports

- **Sync TTS** — one-shot generation for short replies.
- **Async TTS** — long text is queued as a provider job and polled
  until the audio is ready (jobs are tracked in
  `elevenlabs_tts_jobs`, migration 085).
- **Composer Send-as-voice** — typing a reply and sending it as a
  WhatsApp voice note, generated with ElevenLabs.
- **AI voice replies** — auto-replies go out as voice notes with the
  ElevenLabs voice for the chat's voice mode (male → registry male
  voice, female → registry female voice).
- **Voice registry** — one male and one female voice per account,
  saved in Settings. Voice IDs are stored byte-for-byte, exactly as
  the provider returns them — never edit, trim, or rebuild one.

Cloning, library browsing beyond the in-app picker, and history are
NOT in this build.

## Setup

Apply migration `085_elevenlabs_tts.sql` first — it creates
`elevenlabs_settings`, `elevenlabs_voices`, and
`elevenlabs_tts_jobs` (plus the `redeem_invitation` guard update).

### 1. The API key — two places, env wins

| Where                        | How                                                                                                             |
| ---------------------------- | --------------------------------------------------------------------------------------------------------------- |
| Vercel env vars (Production) | `ELEVENLABSOFFICIAL_API_KEY` (and optionally `ELEVENLABSOFFICIAL_BASE_URL`). See `.env.example`.                |
| App Settings                 | Settings → API keys → ElevenLabsOfficial TTS → paste the key (stored AES-256-GCM-encrypted, never shown again). |

When the env var is set it takes priority over the key saved in
Settings. Set the key in **one** place; use the env var when the
operator (not each account admin) owns the key, and Settings when
each account brings its own key.

The base URL defaults to `https://elevenlabsofficial.com`. Only
change it if the provider tells you to.

### 2. The voices — named by the user, later

Until the user names the male/female voice models, the registry is
empty and every voice reply uses Gemini. To add a voice: Settings →
API keys → ElevenLabsOfficial TTS → Voice registry → pick a voice
from the library, or paste its voice ID, choose the engine
(`el` / `elpro` / `hailuo` / `cartesia`), and save. Mark one voice
per gender as the default; the default is what voice replies use.

## Key rotation (safe)

1. Create / rotate the key at elevenlabsofficial.com. **The old key
   stops working immediately** — do this when you are ready to update
   wacrm in the same sitting.
2. Update the key in Vercel env vars (Production) **and/or** in
   Settings → API keys → ElevenLabsOfficial TTS, whichever place(s)
   you use. (If both are set, update both — the env key wins, so a
   stale env key would keep being used.)
3. Redeploy (only needed for the Vercel env-var change).
4. Check the connection status in the same Settings section — it
   shows the plan, credits, and unlocked engines for the new key.

Never paste a real key into chat, docs, or a committed file. The API
never returns the key value — Settings only ever shows
"Configured" / "Not configured".

## Troubleshooting

- **"Not configured" in Settings** — no key in env vars and none
  saved in Settings. Add one (see above).
- **Voice replies still sound like Gemini** — the registry has no
  voice for that gender yet. Save a male/female voice (see above).
- **"The ElevenLabs … table is not installed yet"** — migration 085
  has not been applied. Apply it, then retry.
- **A saved key stops working** — it was probably rotated at
  elevenlabsofficial.com. Re-enter the new key (rotation steps
  above). A key that cannot be decrypted (mismatched
  `ENCRYPTION_KEY`) is treated as "not configured" and logged
  server-side; re-entering the key fixes it.
